#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { auditIndexHealth } from './analyzers/index-health.js';
import {
  formatIncidentReportMarkdown,
  generateIncidentReport,
} from './analyzers/incident-report.js';
import { analyzeQueryPlan } from './analyzers/plan-analyzer.js';
import { startStdioMcpServer } from './mcp/server.js';
import {
  formatCollectionQueriesMarkdown,
  getReadOnlyCollectionQueries,
} from './queries/collection-queries.js';
import type {
  DatabaseEngine,
  IncidentSnapshot,
  IndexHealthInput,
} from './types.js';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readFile?: (filePath: string) => string;
  startMcp?: () => Promise<void>;
}

const HELP_TEXT = `ai-dba (v0.1.0) — Read-only PostgreSQL & MySQL incident triage CLI & MCP server

Usage:
  ai-dba analyze-plan <plan.json> [--format json|markdown]
  ai-dba triage --snapshot <snapshot.json> [--format json|markdown]
  ai-dba audit-indexes <catalog.json> [--format json|markdown]
  ai-dba queries [--engine postgresql|mysql] [--format json|markdown]
  ai-dba mcp
  ai-dba --help | --version
`;

function parseOptions(args: string[]): {
  positionals: string[];
  format: 'json' | 'markdown';
  engine: DatabaseEngine;
  snapshotPath?: string;
  help: boolean;
  version: boolean;
} {
  const positionals: string[] = [];
  let format: 'json' | 'markdown' = 'markdown';
  let engine: DatabaseEngine = 'postgresql';
  let snapshotPath: string | undefined;
  let help = false;
  let version = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--version' || arg === '-v') {
      version = true;
    } else if (arg === '--format' || arg === '-f') {
      const next = args[i + 1];
      if (next === 'json' || next === 'markdown') {
        format = next;
        i += 1;
      } else {
        throw new Error(`Invalid --format value "${next ?? ''}". Expected json or markdown.`);
      }
    } else if (arg.startsWith('--format=')) {
      const value = arg.slice('--format='.length);
      if (value === 'json' || value === 'markdown') {
        format = value;
      } else {
        throw new Error(`Invalid --format value "${value}". Expected json or markdown.`);
      }
    } else if (arg === '--engine' || arg === '-e') {
      const next = args[i + 1];
      if (next === 'postgresql' || next === 'mysql') {
        engine = next;
        i += 1;
      } else {
        throw new Error(`Invalid --engine value "${next ?? ''}". Expected postgresql or mysql.`);
      }
    } else if (arg.startsWith('--engine=')) {
      const value = arg.slice('--engine='.length);
      if (value === 'postgresql' || value === 'mysql') {
        engine = value;
      } else {
        throw new Error(`Invalid --engine value "${value}". Expected postgresql or mysql.`);
      }
    } else if (arg === '--snapshot' || arg === '-s') {
      const next = args[i + 1];
      if (!next) {
        throw new Error('Missing file path after --snapshot.');
      }
      snapshotPath = next;
      i += 1;
    } else if (arg.startsWith('--snapshot=')) {
      snapshotPath = arg.slice('--snapshot='.length);
    } else {
      positionals.push(arg);
    }
  }

  return { positionals, format, engine, snapshotPath, help, version };
}

export async function runCli(
  argv: string[],
  io: CliIo = {
    stdout: (text) => process.stdout.write(`${text}\n`),
    stderr: (text) => process.stderr.write(`${text}\n`),
  },
): Promise<number> {
  const readJson = (filePath: string): unknown => {
    const abs = resolve(filePath);
    const raw = io.readFile ? io.readFile(abs) : readFileSync(abs, 'utf8');
    return JSON.parse(raw) as unknown;
  };

  try {
    const parsed = parseOptions(argv);
    if (parsed.version) {
      io.stdout('0.1.0');
      return 0;
    }
    if (parsed.help || parsed.positionals.length === 0) {
      io.stdout(HELP_TEXT.trimEnd());
      return 0;
    }

    const [command, targetPath] = parsed.positionals;

    switch (command) {
      case 'analyze-plan': {
        if (!targetPath) {
          io.stderr('Missing required <plan.json> path.');
          return 1;
        }
        const plan = readJson(targetPath);
        const analysis = analyzeQueryPlan(plan);
        if (parsed.format === 'json') {
          io.stdout(JSON.stringify(analysis, null, 2));
        } else {
          const report = generateIncidentReport({
            incidentId: targetPath,
            engine: analysis.engine,
            plan,
          });
          io.stdout(formatIncidentReportMarkdown(report));
        }
        return 0;
      }

      case 'triage': {
        const snapshotFile = parsed.snapshotPath ?? targetPath;
        if (!snapshotFile) {
          io.stderr('Missing required --snapshot <snapshot.json> path.');
          return 1;
        }
        const snapshot = readJson(snapshotFile) as IncidentSnapshot;
        const report = generateIncidentReport(snapshot);
        if (parsed.format === 'json') {
          io.stdout(JSON.stringify(report, null, 2));
        } else {
          io.stdout(formatIncidentReportMarkdown(report));
        }
        return 0;
      }

      case 'audit-indexes': {
        if (!targetPath) {
          io.stderr('Missing required <catalog.json> path.');
          return 1;
        }
        const catalog = readJson(targetPath) as IndexHealthInput;
        const analysis = auditIndexHealth(catalog);
        if (parsed.format === 'json') {
          io.stdout(JSON.stringify(analysis, null, 2));
        } else {
          const report = generateIncidentReport({
            incidentId: targetPath,
            engine: analysis.engine,
            indexHealth: catalog,
          });
          io.stdout(formatIncidentReportMarkdown(report));
        }
        return 0;
      }

      case 'queries': {
        const queries = getReadOnlyCollectionQueries(parsed.engine);
        if (parsed.format === 'json') {
          io.stdout(
            JSON.stringify(
              {
                engine: parsed.engine,
                count: queries.length,
                queries,
              },
              null,
              2,
            ),
          );
        } else {
          io.stdout(formatCollectionQueriesMarkdown(queries, parsed.engine));
        }
        return 0;
      }

      case 'mcp': {
        if (io.startMcp) {
          await io.startMcp();
        } else {
          await startStdioMcpServer();
        }
        return 0;
      }

      default: {
        io.stderr(`Unknown command "${command}". Run "ai-dba --help" for usage.`);
        return 1;
      }
    }
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

const isEntryPoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntryPoint) {
  runCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) {
      process.exitCode = code;
    }
  });
}
