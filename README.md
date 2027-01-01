# `@adamblansett/ai-dba-mcp`

Read-only PostgreSQL & MySQL live incident triage, lock/blocking-tree analysis, bloat & index-health inspection, and `EXPLAIN (FORMAT JSON)` query plan diagnostics via CLI and `stdio` MCP server.

Designed to complement static migration linters (such as `pg-migration-guard-mcp`) with safe, non-destructive runtime observability.

> **Important Database Diagnostics Disclaimer (Validate Recommendations First):**
> `ai-dba-mcp` is a read-only database triage and diagnostics aid provided **"as is"**, without warranty of any kind, under the MIT License. Index audits, lock-tree diagnostics, and `EXPLAIN` recommendations **do not guarantee database availability, performance, or zero-downtime safety**; test changes in staging and maintain verified backups before altering production databases.
> **AI & Automated Output Notice:** AI models and automated tools can make mistakes—outputs may be inaccurate, incomplete, outdated, or hallucinated and do not constitute financial, investment, accounting, tax, legal, or other professional advice. Always verify results independently with a qualified professional before acting or relying on them.
> **No Liability (Use at Your Own Risk):** Neither the author nor any contributors shall be held liable for any direct, indirect, incidental, consequential, financial, or other damages, losses, penalties, or decisions arising from the use of or reliance on this software or its outputs.

---

## 60-Second Quickstart

```bash
npm install -g @adamblansett/ai-dba-mcp
```

Or run directly with `npx`:

```bash
# Analyze a PostgreSQL EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) plan
npx @adamblansett/ai-dba-mcp analyze-plan fixtures/pg-seqscan-plan.json

# Triage a full incident snapshot (locks + plan + index health)
npx @adamblansett/ai-dba-mcp triage --snapshot fixtures/incident-snapshot.json

# Start the stdio MCP server
npx @adamblansett/ai-dba-mcp mcp
```

---

## Architecture Overview

```text
  CLI (`ai-dba`)  /  MCP `stdio` Transport (`@modelcontextprotocol/sdk`)
         │
         ▼
  Read-Only Query Guard (`assertReadOnlyQuery`, `createReadOnlyAdapter`)
  └─ Allows SELECT / EXPLAIN / SHOW / WITH only; blocks all DDL/DML/locking/admin calls
         │
         ├──► `analyzeLockTree`               ──► Blocking trees, cycles, idle-in-tx blockers
         ├──► `analyzeQueryPlan`              ──► PG & MySQL EXPLAIN JSON bottleneck scoring
         ├──► `auditIndexHealth`              ──► Duplicate/prefix, unused, missing FK indexes
         ├──► `getReadOnlyCollectionQueries`  ──► Safe PG & MySQL catalog inspection SQL
         └──► `generateIncidentReport`        ──► Unified JSON & Markdown report (`DBA-001`..`DBA-012`)
```

---

## MCP Client Configuration

Add `ai-dba-mcp` to Claude Desktop, Cursor, or Antigravity:

```json
{
  "mcpServers": {
    "ai-dba": {
      "command": "npx",
      "args": ["-y", "@adamblansett/ai-dba-mcp", "mcp"]
    }
  }
}
```

### Available MCP Tools

| Tool Name | Purpose |
| :--- | :--- |
| `triage_incident_snapshot` | Unified JSON or Markdown triage report across locks, plans, and index health |
| `analyze_query_plan` | Parses PostgreSQL `EXPLAIN (FORMAT JSON)` and MySQL `EXPLAIN FORMAT=JSON` |
| `inspect_lock_tree` | Builds blocking/blocked PID trees, flags cycles & idle-in-tx root blockers |
| `audit_index_health` | Flags redundant/duplicate, unused (`idx_scan = 0`), and missing FK indexes |
| `get_readonly_collection_queries` | Returns strictly read-only SQL collection templates for PostgreSQL & MySQL |

---

## CLI Usage

```bash
# Query plan analysis (Markdown by default, or --format json)
ai-dba analyze-plan ./fixtures/pg-seqscan-plan.json
ai-dba analyze-plan ./fixtures/pg-seqscan-plan.json --format json

# Full incident triage
ai-dba triage --snapshot ./fixtures/incident-snapshot.json
ai-dba triage --snapshot ./fixtures/incident-snapshot.json --format json

# Index health audit
ai-dba audit-indexes ./fixtures/index-bloat.json

# Print strictly read-only live collection SQL queries (PostgreSQL or MySQL)
ai-dba queries --engine postgresql
ai-dba queries --engine mysql --format json

# Start MCP stdio server
ai-dba mcp
```

---

## Live Read-Only Adapter Usage

See [`examples/live-adapter-usage.ts`](./examples/live-adapter-usage.ts) for a complete runnable example combining `createReadOnlyAdapter`, `getReadOnlyCollectionQueries`, and `generateIncidentReport`:

```ts
import {
  createReadOnlyAdapter,
  generateIncidentReport,
  getReadOnlyCollectionQueries,
} from '@adamblansett/ai-dba-mcp';

const adapter = createReadOnlyAdapter({
  query: async (sql, params) => (await pool.query(sql, params as unknown[])).rows,
});

const queries = getReadOnlyCollectionQueries('postgresql');
const lockSql = queries.find((q) => q.id === 'lock_blocking_tree')!.sql;
const sessions = await adapter.query(lockSql);

const report = generateIncidentReport({
  engine: 'postgresql',
  locks: { engine: 'postgresql', sessions },
});
```

---

## Diagnostic Rule Reference (`DBA-001`..`DBA-012`)

| Code | Severity | Category | Title | Description |
| :--- | :--- | :--- | :--- | :--- |
| `DBA-001` | `critical` | `locks` | Lock Chain Root Blocker | Active or waiting transaction at the head of a blocking tree holding locks required by downstream sessions. |
| `DBA-002` | `critical` | `locks` | Idle-in-Transaction Blocker | Session in `idle in transaction` state retaining locks while waiting on client activity. |
| `DBA-003` | `critical` | `locks` | Lock Wait Cycle / Potential Deadlock | Circular wait dependency detected between two or more database sessions. |
| `DBA-004` | `warning` | `locks` | Deep Lock Wait Chain | Blocking cascade with depth >= 3 amplifying lock contention across queries. |
| `DBA-005` | `warning` | `plan` | Large Sequential / Full Table Scan | Full table scan over a high row count or heavily filtered table indicating a missing or unused index. |
| `DBA-006` | `critical` | `plan` | Nested Loop Row Explosion | Nested Loop join multiplying outer loops by inner rows into high total row throughput. |
| `DBA-007` | `warning` | `plan` | Disk Sort or Hash Spill | Sort or Hash operation spilling to temporary disk storage (`External Merge`, `Hash Batches > 1`, filesort/temp table). |
| `DBA-008` | `warning` | `plan` | Stale Planner Statistics Drift | Estimated plan rows diverge by >= 10x from actual executed rows. |
| `DBA-009` | `info` | `plan` | Low Buffer Cache Hit Ratio | Query plan reading significant blocks from disk rather than shared buffers. |
| `DBA-010` | `warning` | `indexes` | Duplicate or Redundant Index | Identical leading columns or strict left-prefix subset of another index adding write amplification. |
| `DBA-011` | `info` | `indexes` | Unused Index | Non-unique, non-primary index with zero recorded index scans (`idx_scan = 0`). |
| `DBA-012` | `warning` | `indexes` | Missing Foreign-Key Index | Foreign-key columns not covered by the leading columns of any index on the child table. |

---

## Development

```bash
npm install
npm run lint
npm run typecheck
npm run build
npm test
```

## License

MIT © 2026 [Adam Blansett](https://github.com/adamblansett)
