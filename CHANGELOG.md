# Changelog

All notable changes to `@adamblansett/ai-dba-mcp` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-26

### Added

- Added `mcpName` (`io.github.adamblansett/ai-dba-mcp`) to `package.json`, `server.json` manifest, and GitHub Actions workflows for automated npm Trusted Publishing (`publish-npm.yml`) and Official MCP Registry publishing (`publish-mcp-registry.yml`).

## [0.1.0] - 2026-12-08

### Added

- **Read-only SQL query guard (`src/guard/read-only-guard.ts`)**: `assertReadOnlyQuery`, `isReadOnlyQuery`, `stripCommentsAndLiterals`, and `createReadOnlyAdapter` enforcing strictly `SELECT`, `EXPLAIN`, `SHOW`, and `WITH` statements while blocking DDL/DML, stacked statements, locking clauses (`FOR UPDATE`/`FOR SHARE`), `SELECT ... INTO`, and admin/termination functions.
- **Lock & blocking-tree analyzer (`src/analyzers/lock-tree.ts`)**: builds PostgreSQL (`pg_stat_activity`/`pg_locks`) and MySQL (`performance_schema.data_lock_waits`) blocking cascades, flags root blockers (`DBA-001`), idle-in-transaction blockers (`DBA-002`), lock wait cycles (`DBA-003`), and deep cascades (`DBA-004`).
- **Query plan analyzer (`src/analyzers/plan-analyzer.ts`)**: diagnoses PostgreSQL `EXPLAIN (FORMAT JSON)` and MySQL `EXPLAIN FORMAT=JSON` plans for large sequential/full scans (`DBA-005`), nested loop row explosions (`DBA-006`), disk sorts/hash spills (`DBA-007`), stale planner statistics drift (`DBA-008`), and low buffer cache hit ratios (`DBA-009`).
- **Index health auditor (`src/analyzers/index-health.ts`)**: detects duplicate/left-prefix redundant indexes (`DBA-010`), unused indexes (`DBA-011`), and missing foreign-key indexes (`DBA-012`).
- **Unified incident triage report (`src/analyzers/incident-report.ts`)**: combines lock, plan, and index findings into scored JSON and Markdown reports with ASCII blocking trees.
- **Read-only SQL collection query templates (`src/queries/collection-queries.ts`)**: `getReadOnlyCollectionQueries(engine)` and `formatCollectionQueriesMarkdown` for PostgreSQL and MySQL covering lock trees, index health, missing FK indexes, and autovacuum/table bloat.
- **MCP `stdio` server (`src/mcp/server.ts`)**: 5 tools — `triage_incident_snapshot`, `analyze_query_plan`, `inspect_lock_tree`, `audit_index_health`, and `get_readonly_collection_queries`.
- **CLI (`src/cli.ts`)**: `ai-dba` commands `analyze-plan`, `triage`, `audit-indexes`, `queries`, and `mcp`.
- **Sample fixtures & live adapter example**: JSON fixtures under `fixtures/` and `examples/live-adapter-usage.ts`.
