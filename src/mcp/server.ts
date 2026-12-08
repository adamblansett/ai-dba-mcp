import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { auditIndexHealth } from '../analyzers/index-health.js';
import {
  formatIncidentReportMarkdown,
  generateIncidentReport,
} from '../analyzers/incident-report.js';
import { analyzeLockTree } from '../analyzers/lock-tree.js';
import { analyzeQueryPlan } from '../analyzers/plan-analyzer.js';
import {
  formatCollectionQueriesMarkdown,
  getReadOnlyCollectionQueries,
} from '../queries/collection-queries.js';
import type {
  IncidentSnapshot,
  IndexHealthInput,
  LockSnapshotInput,
} from '../types.js';

export const MCP_TOOL_NAMES = [
  'triage_incident_snapshot',
  'analyze_query_plan',
  'inspect_lock_tree',
  'audit_index_health',
  'get_readonly_collection_queries',
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export interface McpToolTextResponse {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const formatSchema = z.enum(['json', 'markdown']).default('json');

const incidentSnapshotSchema = z.object({
  snapshot: z
    .record(z.unknown())
    .describe(
      'Incident snapshot object containing optional locks, plan, and indexHealth payloads.',
    ),
  format: formatSchema.optional(),
});

const analyzePlanSchema = z.object({
  plan: z
    .unknown()
    .describe(
      'PostgreSQL EXPLAIN (FORMAT JSON) or MySQL EXPLAIN FORMAT=JSON payload.',
    ),
  seqScanRowThreshold: z.number().int().positive().optional(),
  nestedLoopRowsThreshold: z.number().int().positive().optional(),
  statsDriftMultiplier: z.number().positive().optional(),
});

const inspectLockTreeSchema = z.object({
  snapshot: z
    .record(z.unknown())
    .describe(
      'Lock snapshot with PostgreSQL sessions or MySQL performance_schema dataLocks.',
    ),
});

const auditIndexHealthSchema = z.object({
  catalog: z
    .record(z.unknown())
    .describe(
      'Index metadata snapshot containing indexes and optional foreignKeys arrays.',
    ),
});

const getReadOnlyCollectionQueriesSchema = z.object({
  engine: z
    .enum(['postgresql', 'mysql'])
    .default('postgresql')
    .describe('Target database engine: postgresql or mysql.'),
  format: formatSchema.optional(),
});

function okJson(payload: unknown): McpToolTextResponse {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function okText(text: string): McpToolTextResponse {
  return {
    content: [{ type: 'text', text }],
  };
}

function errorText(message: string): McpToolTextResponse {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

export async function runMcpTool(
  name: McpToolName,
  args: Record<string, unknown>,
): Promise<McpToolTextResponse> {
  try {
    switch (name) {
      case 'triage_incident_snapshot': {
        const parsed = incidentSnapshotSchema.parse(args);
        const report = generateIncidentReport(
          parsed.snapshot as unknown as IncidentSnapshot,
        );
        if (parsed.format === 'markdown') {
          return okText(formatIncidentReportMarkdown(report));
        }
        return okJson(report);
      }

      case 'analyze_query_plan': {
        const parsed = analyzePlanSchema.parse(args);
        const analysis = analyzeQueryPlan(parsed.plan, {
          seqScanRowThreshold: parsed.seqScanRowThreshold,
          nestedLoopRowsThreshold: parsed.nestedLoopRowsThreshold,
          statsDriftMultiplier: parsed.statsDriftMultiplier,
        });
        return okJson(analysis);
      }

      case 'inspect_lock_tree': {
        const parsed = inspectLockTreeSchema.parse(args);
        const analysis = analyzeLockTree(
          parsed.snapshot as unknown as LockSnapshotInput,
        );
        return okJson(analysis);
      }

      case 'audit_index_health': {
        const parsed = auditIndexHealthSchema.parse(args);
        const analysis = auditIndexHealth(
          parsed.catalog as unknown as IndexHealthInput,
        );
        return okJson(analysis);
      }

      case 'get_readonly_collection_queries': {
        const parsed = getReadOnlyCollectionQueriesSchema.parse(args);
        const queries = getReadOnlyCollectionQueries(parsed.engine);
        if (parsed.format === 'markdown') {
          return okText(formatCollectionQueriesMarkdown(queries, parsed.engine));
        }
        return okJson({
          engine: parsed.engine,
          count: queries.length,
          queries,
        });
      }
    }
  } catch (err) {
    return errorText(err instanceof Error ? err.message : String(err));
  }
}

export function createAiDbaMcpServer(): McpServer {
  const server = new McpServer({
    name: 'ai-dba-mcp',
    version: '0.1.0',
  });

  server.tool(
    'triage_incident_snapshot',
    'Generate a read-only incident triage report combining lock trees, query plans, and index health.',
    incidentSnapshotSchema.shape,
    async (args) => runMcpTool('triage_incident_snapshot', args),
  );

  server.tool(
    'analyze_query_plan',
    'Diagnose bottlenecks in PostgreSQL EXPLAIN (FORMAT JSON) or MySQL EXPLAIN FORMAT=JSON outputs.',
    analyzePlanSchema.shape,
    async (args) => runMcpTool('analyze_query_plan', args),
  );

  server.tool(
    'inspect_lock_tree',
    'Build blocking/blocked PID trees, detect cycles, and flag idle-in-transaction root blockers.',
    inspectLockTreeSchema.shape,
    async (args) => runMcpTool('inspect_lock_tree', args),
  );

  server.tool(
    'audit_index_health',
    'Detect duplicate/redundant indexes, unused indexes (idx_scan = 0), and missing foreign-key indexes.',
    auditIndexHealthSchema.shape,
    async (args) => runMcpTool('audit_index_health', args),
  );

  server.tool(
    'get_readonly_collection_queries',
    'Return strictly read-only SQL collection templates for lock trees, index health, missing FK indexes, and bloat/autovacuum.',
    getReadOnlyCollectionQueriesSchema.shape,
    async (args) => runMcpTool('get_readonly_collection_queries', args),
  );

  return server;
}

export async function startStdioMcpServer(): Promise<void> {
  const server = createAiDbaMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
