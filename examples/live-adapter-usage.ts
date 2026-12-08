import { pathToFileURL } from 'node:url';
import {
  ReadOnlyViolationError,
  createReadOnlyAdapter,
  formatIncidentReportMarkdown,
  generateIncidentReport,
  getReadOnlyCollectionQueries,
  type ForeignKeyMetadata,
  type IndexMetadata,
  type PgLockSession,
  type ReadOnlyQueryAdapter,
} from '../src/index.js';

/**
 * Minimal mock/driver adapter matching a `pg.Pool` or `mysql2` wrapper:
 *   const pool = new Pool({ connectionString: process.env.DATABASE_URL });
 *   const adapter = createReadOnlyAdapter({
 *     query: async (sql, params) => (await pool.query(sql, params as unknown[])).rows,
 *   });
 */
function createSampleDriverAdapter(): ReadOnlyQueryAdapter {
  return {
    async query<T = Record<string, unknown>>(sql: string): Promise<T[]> {
      if (sql.includes('pg_stat_activity')) {
        const rows: PgLockSession[] = [
          {
            pid: 5201,
            usename: 'checkout_app',
            applicationName: 'api-worker-1',
            state: 'idle in transaction',
            blockedByPids: [],
            lockMode: 'RowExclusiveLock',
            relation: 'public.orders',
            query: 'UPDATE orders SET status = $1 WHERE id = $2',
            durationMs: 42_000,
          },
          {
            pid: 5219,
            usename: 'billing_worker',
            applicationName: 'worker-4',
            state: 'active',
            waitEventType: 'Lock',
            waitEvent: 'transactionid',
            blockedByPids: [5201],
            lockMode: 'ShareLock',
            relation: 'public.orders',
            query: 'UPDATE orders SET settled_at = now() WHERE id = $1',
            durationMs: 18_500,
          },
        ];
        return rows as unknown as T[];
      }

      if (sql.includes('pg_stat_user_indexes')) {
        const rows: IndexMetadata[] = [
          {
            schema: 'public',
            table: 'orders',
            name: 'orders_pkey',
            columns: ['id'],
            isPrimary: true,
            isUnique: true,
            method: 'btree',
            scans: 820_000,
            sizeBytes: 16_777_216,
          },
          {
            schema: 'public',
            table: 'orders',
            name: 'idx_orders_unused_promo',
            columns: ['promo_code'],
            isPrimary: false,
            isUnique: false,
            method: 'btree',
            scans: 0,
            sizeBytes: 8_388_608,
          },
        ];
        return rows as unknown as T[];
      }

      if (sql.includes('pg_constraint')) {
        const rows: ForeignKeyMetadata[] = [
          {
            schema: 'public',
            table: 'orders',
            constraintName: 'fk_orders_customer_id',
            columns: ['customer_id'],
            referencedTable: 'public.customers',
            estimatedRows: 250_000,
          },
        ];
        return rows as unknown as T[];
      }

      return [];
    },
  };
}

export async function runLiveAdapterExample(): Promise<string> {
  // 1. Wrap the underlying database driver in the strict read-only guard.
  const adapter = createReadOnlyAdapter(createSampleDriverAdapter());

  // 2. Load vetted read-only collection queries for PostgreSQL.
  const queries = getReadOnlyCollectionQueries('postgresql');
  const byId = new Map(queries.map((q) => [q.id, q]));

  const lockQuery = byId.get('lock_blocking_tree');
  const indexQuery = byId.get('index_health');
  const fkQuery = byId.get('missing_fk_indexes');
  if (!lockQuery || !indexQuery || !fkQuery) {
    throw new Error('Expected PostgreSQL collection queries were not found.');
  }

  // 3. Execute only guard-approved SELECT/WITH queries.
  const [sessions, indexes, foreignKeys] = await Promise.all([
    adapter.query<PgLockSession>(lockQuery.sql),
    adapter.query<IndexMetadata>(indexQuery.sql),
    adapter.query<ForeignKeyMetadata>(fkQuery.sql),
  ]);

  // 4. Any accidental mutating or admin call is blocked before hitting the DB.
  try {
    await adapter.query('SELECT pg_terminate_backend(5201)');
  } catch (err) {
    if (!(err instanceof ReadOnlyViolationError)) {
      throw err;
    }
  }

  // 5. Generate a unified incident report from the collected snapshots.
  const report = generateIncidentReport({
    incidentId: 'LIVE-PG-DEMO-01',
    engine: 'postgresql',
    locks: { engine: 'postgresql', sessions },
    indexHealth: { engine: 'postgresql', indexes, foreignKeys },
  });

  return formatIncidentReportMarkdown(report);
}

const isMain =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  runLiveAdapterExample().then((markdown) => {
    process.stdout.write(`${markdown}\n`);
  });
}
