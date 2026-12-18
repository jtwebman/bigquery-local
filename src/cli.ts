#!/usr/bin/env node
/**
 * bigquery-local CLI entry point.
 *
 * Boots two listeners:
 *   - REST API on `--port` (default 9050), backed by DuckDB at `--database`
 *     (default `:memory:`). Speaks the BigQuery REST API.
 *   - gRPC on `--grpc-port` (default 9060). Every RPC returns
 *     `UNIMPLEMENTED` (status 12) — enough that the official
 *     `@google-cloud/bigquery-storage` client gets a clean error rather
 *     than a hang.
 *
 * Both run until SIGTERM/SIGINT, then shut down in parallel.
 *
 * `--log-level` and `--log-format` are parsed for forward-compat — they
 * are used the moment a logging layer lands. `--data-from-yaml` is
 * reserved for seed-data loading.
 */
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import pkg from '../package.json' with { type: 'json' };
import { createDb, createGrpcServer, createServer, ensureMetaSchema } from './index.ts';
import { loadSeedFromFile } from './seed.ts';

const VERSION = pkg.version;

const USAGE = `Usage: bigquery-local [options]

Options:
  --project=<id>         Default project id (informational; routes accept any).
                         Repeatable: --project=foo --project=bar declares both.
  --port=<n>             REST API port (default: 9050; 0 = pick a free port).
  --grpc-port=<n>        gRPC port for the Storage Read and Write APIs (default: 9060).
  --database=<path>      DuckDB file path (default: ":memory:").
  --log-level=<level>    Accepted for drop-in compatibility; no effect.
  --log-format=<fmt>     Accepted for drop-in compatibility; no effect.
  --data-from-yaml=<f>   YAML seed file loaded once at startup (datasets +
                         tables + initial rows). See README for the shape.
  -v, --version          Print version and exit.
  -h, --help             Print this help text and exit.
`;

interface CliOptions {
  /** Declared project ids. Informational — the server accepts any project
   * id at request time, scoped by URL path. Declaring projects here is
   * mainly for human-readable startup logging. Defaults to `['local']`. */
  projects: string[];
  port: number;
  grpcPort: number;
  database: string;
  logLevel: string;
  logFormat: string;
  dataFromYaml: string | undefined;
}

function defaults(): CliOptions {
  return {
    projects: ['local'],
    port: 9050,
    grpcPort: 9060,
    database: ':memory:',
    logLevel: 'info',
    logFormat: 'text',
    dataFromYaml: undefined,
  };
}

function parseInt10(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${flag} must be a non-negative integer (got "${raw}").`);
  }
  return n;
}

export function parseArgs(argv: readonly string[]): { options: CliOptions; exit?: string } {
  const options = defaults();
  // Track whether the user explicitly set `--project`. The first time we see
  // it, we *replace* the default `['local']`; subsequent times we append.
  let projectSeen = false;
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') return { options, exit: USAGE };
    if (arg === '-v' || arg === '--version') return { options, exit: `${VERSION}\n` };
    if (!arg.startsWith('--')) {
      throw new Error(`Unknown argument: "${arg}". Run --help for usage.`);
    }
    const eq = arg.indexOf('=');
    if (eq === -1) {
      throw new Error(`Flag "${arg}" requires a value (use --flag=value).`);
    }
    const key = arg.slice(2, eq);
    const value = arg.slice(eq + 1);
    switch (key) {
      case 'project':
        if (value === '') {
          throw new Error('--project requires a non-empty value.');
        }
        if (!projectSeen) {
          options.projects = [value];
          projectSeen = true;
        } else {
          options.projects.push(value);
        }
        break;
      case 'port':
        options.port = parseInt10(value, '--port');
        break;
      case 'grpc-port':
        options.grpcPort = parseInt10(value, '--grpc-port');
        break;
      case 'database':
        options.database = value;
        break;
      case 'log-level':
        options.logLevel = value;
        break;
      case 'log-format':
        options.logFormat = value;
        break;
      case 'data-from-yaml':
        options.dataFromYaml = value;
        break;
      default:
        throw new Error(`Unknown flag: --${key}. Run --help for usage.`);
    }
  }
  return { options };
}

async function main(): Promise<void> {
  let parsed: { options: CliOptions; exit?: string };
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(2);
  }
  if (parsed.exit !== undefined) {
    process.stdout.write(parsed.exit);
    process.exit(0);
  }
  const { options } = parsed;

  // Shared DuckDB instance: the HTTP server's tables/datasets/jobs and the
  // gRPC server's BigQueryRead service have to see the same data.
  const db = await createDb({ path: options.database });
  await ensureMetaSchema(db);
  const server = await createServer({ db });
  await server.listen(options.port);
  const grpcServer = createGrpcServer({ db });
  await grpcServer.listen(options.grpcPort);
  // `projects` is informational — comma-joined for the human-readable banner.
  process.stdout.write(
    `bigquery-local ${VERSION} listening on ${server.url} (projects=${options.projects.join(',')}, database=${options.database})\n`,
  );
  process.stdout.write(`bigquery-local ${VERSION} gRPC on ${grpcServer.url}\n`);

  // Seed file: load once after the server is up. Seed errors are fatal —
  // booting half-seeded is worse than not booting at all (clients would see
  // partial state). Use the first declared project as the default for
  // datasets that don't specify one.
  if (options.dataFromYaml !== undefined) {
    try {
      const defaultProject = options.projects[0] ?? 'local';
      await loadSeedFromFile(server.url, options.dataFromYaml, defaultProject);
      process.stdout.write(`bigquery-local ${VERSION} seeded from ${options.dataFromYaml}\n`);
    } catch (err) {
      process.stderr.write(
        `bigquery-local seed load failed: ${err instanceof Error ? err.message : 'unknown error'}\n`,
      );
      await Promise.all([server.close(), grpcServer.close()]);
      await db.close();
      process.exit(1);
    }
  }

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`Received ${signal}, shutting down...\n`);
    void (async () => {
      try {
        await Promise.all([server.close(), grpcServer.close()]);
        await db.close();
        process.exit(0);
      } catch (err) {
        /* node:coverage ignore next 3 */
        process.stderr.write(`Shutdown error: ${(err as Error).message}\n`);
        process.exit(1);
      }
    })();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

// Only auto-run when invoked directly (so unit tests can import `parseArgs`
// without booting the server as a side effect). `process.argv[1]` may be a
// symlink — when npm installs the package it creates `node_modules/.bin/<name>`
// pointing at `dist/cli.js`, and `import.meta.url` is the *resolved* file URL.
// Resolve the symlink before comparing.
const entryPath = process.argv[1] ?? '';
const entryUrl = entryPath ? pathToFileURL(realpathSync(entryPath)).href : '';
if (import.meta.url === entryUrl) {
  void main();
}
