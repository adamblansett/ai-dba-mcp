# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `0.1.x` | Yes |

## Read-Only Security Model

`@adamblansett/ai-dba-mcp` is designed strictly for non-destructive database observability:

- **Application-layer SQL guard (`assertReadOnlyQuery` / `createReadOnlyAdapter`)**: strips comments and string/dollar-quoted literals, rejects multi-statement SQL (`;`), rejects any leading statement other than `SELECT`, `EXPLAIN`, `SHOW`, or `WITH`, blocks mutating/admin keywords (`INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `CREATE`, `TRUNCATE`, `VACUUM`, `LOCK`, `SET`, `CALL`, etc.), blocks `FOR UPDATE`/`FOR SHARE` locking clauses, blocks `SELECT ... INTO`, and blocks administrative functions (`pg_terminate_backend`, `pg_cancel_backend`, `set_config`, `lo_import`, `lo_export`, etc.).
- **Defense in depth**: when wiring `createReadOnlyAdapter` to a live PostgreSQL or MySQL database, always connect using a dedicated **read-only database role** (e.g., `pg_read_all_stats` / `SELECT`-only privileges) with short `statement_timeout` / `max_execution_time` limits.
- **Advisory output only**: mitigation SQL snippets emitted in diagnostic findings (e.g., `CREATE INDEX CONCURRENTLY ...` or `pg_terminate_backend(...)`) are returned purely as human-reviewed recommendations and are never executed by this package.

## Reporting a Vulnerability

If you discover a read-only guard bypass or security issue:

1. **Do not** open a public issue containing exploit payloads against production systems or credentials.
2. Report privately via [GitHub Security Advisories](https://github.com/adamblansett/ai-dba-mcp/security/advisories/new).
3. Include a minimal reproduction SQL string or snapshot payload and expected vs. actual behavior.
