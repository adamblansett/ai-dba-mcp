# Contributing to `@adamblansett/ai-dba-mcp`

Thank you for contributing! `@adamblansett/ai-dba-mcp` is built to make database incident triage safe, deterministic, and strictly read-only.

## Local Development Setup

Requires Node.js >= 20:

```bash
npm install
npm run lint
npm run typecheck
npm run build
npm test
```

## Core Design Principles

1. **Strict Read-Only Guarantee**: Any SQL template or live adapter query must pass `assertReadOnlyQuery()` with zero DDL, DML, row-locking (`FOR UPDATE`/`FOR SHARE`), or administrative termination functions (`pg_terminate_backend`, `pg_cancel_backend`, `KILL`, etc.).
2. **Offline-First Diagnostics**: Analyzers (`analyzeLockTree`, `analyzeQueryPlan`, `auditIndexHealth`, `generateIncidentReport`) must remain pure functions over JSON snapshots so they work cleanly in CI, postmortems, and air-gapped environments.
3. **Strict TypeScript & Zero `any`**: ESLint enforces `@typescript-eslint/no-explicit-any` and `consistent-type-imports`. Keep `npm run lint` and `npm run typecheck` passing without suppressions.

## Adding a Diagnostic Rule or Collection Query

- Register new diagnostic rule metadata in `src/rules.ts` and `RuleCode` in `src/types.ts`.
- Add new collection query templates in `src/queries/collection-queries.ts` for both `postgresql` and `mysql`, and ensure every template is covered by `assertReadOnlyQuery()` tests in `tests/collection-queries.test.ts`.
- Add unit tests under `tests/` and update `README.md` / `CHANGELOG.md` for user-facing changes.

## Pull Request Checklist

- [ ] `npm run lint` passes with zero warnings/errors
- [ ] `npm run typecheck` passes cleanly
- [ ] `npm run build` succeeds
- [ ] `npm test` passes with tests covering new functionality
- [ ] Documentation updated (`README.md` / `CHANGELOG.md`) if CLI, MCP tools, or exports changed
