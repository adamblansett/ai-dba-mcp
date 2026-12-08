import { describe, expect, it, vi } from 'vitest';
import { runLiveAdapterExample } from '../examples/live-adapter-usage.js';
import {
  assertReadOnlyQuery,
  createReadOnlyAdapter,
  isReadOnlyQuery,
} from '../src/guard/read-only-guard.js';
import {
  formatCollectionQueriesMarkdown,
  getReadOnlyCollectionQueries,
} from '../src/queries/collection-queries.js';
import type { DatabaseEngine } from '../src/types.js';

describe('read-only collection queries', () => {
  it('returns all 4 PostgreSQL diagnostic query templates covering required catalogs', () => {
    const queries = getReadOnlyCollectionQueries('postgresql');
    expect(queries.map((q) => q.id)).toEqual([
      'lock_blocking_tree',
      'index_health',
      'missing_fk_indexes',
      'table_bloat_autovacuum',
    ]);

    const byId = new Map(queries.map((q) => [q.id, q]));
    expect(byId.get('lock_blocking_tree')?.sql).toContain('pg_locks');
    expect(byId.get('lock_blocking_tree')?.sql).toContain('pg_stat_activity');
    expect(byId.get('index_health')?.sql).toContain('pg_stat_user_indexes');
    expect(byId.get('index_health')?.sql).toContain('pg_index');
    expect(byId.get('missing_fk_indexes')?.sql).toContain('pg_constraint');
    expect(byId.get('table_bloat_autovacuum')?.sql).toContain('pg_stat_user_tables');
  });

  it('returns all 4 MySQL diagnostic query templates covering required catalogs', () => {
    const queries = getReadOnlyCollectionQueries('mysql');
    expect(queries.map((q) => q.id)).toEqual([
      'lock_blocking_tree',
      'index_health',
      'missing_fk_indexes',
      'table_bloat_autovacuum',
    ]);

    const byId = new Map(queries.map((q) => [q.id, q]));
    expect(byId.get('lock_blocking_tree')?.sql).toContain(
      'performance_schema.data_lock_waits',
    );
    expect(byId.get('lock_blocking_tree')?.sql).toContain('data_locks');
    expect(byId.get('index_health')?.sql).toContain('information_schema.STATISTICS');
    expect(byId.get('missing_fk_indexes')?.sql).toContain(
      'information_schema.KEY_COLUMN_USAGE',
    );
    expect(byId.get('table_bloat_autovacuum')?.sql).toContain(
      'information_schema.TABLES',
    );
  });

  it('ensures every PostgreSQL and MySQL query passes assertReadOnlyQuery()', () => {
    for (const engine of ['postgresql', 'mysql'] as const) {
      const queries = getReadOnlyCollectionQueries(engine);
      expect(queries.length).toBe(4);
      for (const query of queries) {
        expect(() => assertReadOnlyQuery(query.sql)).not.toThrow();
        expect(isReadOnlyQuery(query.sql)).toBe(true);
        expect(query.engine).toBe(engine);
        expect(query.targetCatalogs.length).toBeGreaterThan(0);
      }
    }
  });

  it('executes every template cleanly through createReadOnlyAdapter', async () => {
    const innerQuery = vi.fn(
      async (): Promise<Record<string, unknown>[]> => [],
    );
    const adapter = createReadOnlyAdapter({
      query: async <T = Record<string, unknown>>(): Promise<T[]> =>
        (await innerQuery()) as unknown as T[],
    });

    const allQueries = [
      ...getReadOnlyCollectionQueries('postgresql'),
      ...getReadOnlyCollectionQueries('mysql'),
    ];
    for (const template of allQueries) {
      await expect(adapter.query(template.sql)).resolves.toEqual([]);
    }
    expect(innerQuery).toHaveBeenCalledTimes(allQueries.length);
  });

  it('formats Markdown playbooks for both PostgreSQL and MySQL', () => {
    for (const engine of ['postgresql', 'mysql'] as const) {
      const queries = getReadOnlyCollectionQueries(engine);
      const md = formatCollectionQueriesMarkdown(queries, engine);
      expect(md).toContain(`# AI DBA Read-Only Collection Queries (${engine})`);
      expect(md).toContain('```sql');
      expect(md).toContain('`lock_blocking_tree`');
      expect(md).toContain('`table_bloat_autovacuum`');
    }
  });

  it('throws a descriptive error on unsupported database engine', () => {
    expect(() =>
      getReadOnlyCollectionQueries('sqlite' as unknown as DatabaseEngine),
    ).toThrow(/Unsupported database engine/i);
  });

  it('runs the live-adapter-usage example end-to-end', async () => {
    const markdown = await runLiveAdapterExample();
    expect(markdown).toContain('# AI DBA Incident Triage Report (LIVE-PG-DEMO-01)');
    expect(markdown).toContain('PID 5201');
    expect(markdown).toContain('DBA-002');
  });
});
