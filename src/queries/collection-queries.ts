import type { DatabaseEngine } from '../types.js';

export type CollectionQueryId =
  | 'lock_blocking_tree'
  | 'index_health'
  | 'missing_fk_indexes'
  | 'table_bloat_autovacuum';

export interface CollectionQueryTemplate {
  id: CollectionQueryId;
  engine: DatabaseEngine;
  title: string;
  description: string;
  targetCatalogs: string[];
  mapsTo: 'locks' | 'indexHealth' | 'advisory';
  sql: string;
}

const POSTGRESQL_QUERIES: readonly CollectionQueryTemplate[] = [
  {
    id: 'lock_blocking_tree',
    engine: 'postgresql',
    title: 'Lock & Blocking-Tree Inspection',
    description:
      'Captures active or blocked sessions, blocking PID arrays via pg_blocking_pids, lock modes, and target relations from pg_stat_activity and pg_locks.',
    targetCatalogs: ['pg_stat_activity', 'pg_locks'],
    mapsTo: 'locks',
    sql: `SELECT
  a.pid,
  a.usename,
  a.application_name AS "applicationName",
  a.state,
  a.wait_event_type AS "waitEventType",
  a.wait_event AS "waitEvent",
  pg_blocking_pids(a.pid) AS "blockedByPids",
  l.mode AS "lockMode",
  COALESCE(l.relation::regclass::text, l.locktype) AS relation,
  a.query,
  a.xact_start AS "xactStart",
  a.query_start AS "queryStart",
  a.state_change AS "stateChange",
  ROUND(EXTRACT(EPOCH FROM (now() - COALESCE(a.xact_start, a.query_start, a.state_change))) * 1000)::bigint AS "durationMs"
FROM pg_stat_activity a
LEFT JOIN pg_locks l
  ON l.pid = a.pid
  AND (NOT l.granted OR l.mode IN ('AccessExclusiveLock', 'ShareUpdateExclusiveLock', 'RowExclusiveLock'))
WHERE a.pid <> pg_backend_pid()
  AND (
    a.wait_event_type = 'Lock'
    OR cardinality(pg_blocking_pids(a.pid)) > 0
    OR a.state LIKE 'idle in transaction%'
  )
ORDER BY "durationMs" DESC NULLS LAST, a.pid ASC`,
  },
  {
    id: 'index_health',
    engine: 'postgresql',
    title: 'Index Health, Usage & Redundancy Inspection',
    description:
      'Collects user index definitions, ordered key columns, scan counts, and byte sizes from pg_stat_user_indexes and pg_index.',
    targetCatalogs: ['pg_stat_user_indexes', 'pg_index', 'pg_class', 'pg_attribute'],
    mapsTo: 'indexHealth',
    sql: `SELECT
  s.schemaname AS schema,
  s.relname AS "table",
  s.indexrelname AS name,
  ARRAY_AGG(a.attname ORDER BY k.ord) AS columns,
  i.indisunique AS "isUnique",
  i.indisprimary AS "isPrimary",
  am.amname AS method,
  s.idx_scan AS scans,
  pg_relation_size(s.indexrelid)::bigint AS "sizeBytes",
  pg_get_expr(i.indpred, i.indrelid) AS "wherePredicate",
  pg_get_indexdef(s.indexrelid) AS definition
FROM pg_stat_user_indexes s
JOIN pg_index i
  ON i.indexrelid = s.indexrelid
JOIN pg_class ic
  ON ic.oid = s.indexrelid
JOIN pg_am am
  ON am.oid = ic.relam
CROSS JOIN LATERAL UNNEST(i.indkey) WITH ORDINALITY AS k(attnum, ord)
JOIN pg_attribute a
  ON a.attrelid = i.indrelid
  AND a.attnum = k.attnum
WHERE k.ord <= i.indnkeyatts
GROUP BY
  s.schemaname,
  s.relname,
  s.indexrelname,
  i.indisunique,
  i.indisprimary,
  am.amname,
  s.idx_scan,
  s.indexrelid,
  i.indpred,
  i.indrelid
ORDER BY pg_relation_size(s.indexrelid) DESC, s.relname ASC, s.indexrelname ASC`,
  },
  {
    id: 'missing_fk_indexes',
    engine: 'postgresql',
    title: 'Missing Foreign-Key Index Detection',
    description:
      'Lists foreign-key constraints without a matching leading-column index on the child table using pg_constraint and pg_index.',
    targetCatalogs: ['pg_constraint', 'pg_index', 'pg_class', 'pg_namespace'],
    mapsTo: 'indexHealth',
    sql: `WITH fk_cols AS (
  SELECT
    n.nspname AS schema,
    c.relname AS "table",
    con.conname AS "constraintName",
    con.conrelid,
    con.conkey,
    rn.nspname || '.' || rc.relname AS "referencedTable",
    c.reltuples::bigint AS "estimatedRows",
    ARRAY(
      SELECT a.attname
      FROM UNNEST(con.conkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a
        ON a.attrelid = con.conrelid
        AND a.attnum = k.attnum
      ORDER BY k.ord
    ) AS columns
  FROM pg_constraint con
  JOIN pg_class c
    ON c.oid = con.conrelid
  JOIN pg_namespace n
    ON n.oid = c.relnamespace
  JOIN pg_class rc
    ON rc.oid = con.confrelid
  JOIN pg_namespace rn
    ON rn.oid = rc.relnamespace
  WHERE con.contype = 'f'
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
)
SELECT
  fk.schema,
  fk."table",
  fk."constraintName",
  fk.columns,
  fk."referencedTable",
  fk."estimatedRows"
FROM fk_cols fk
WHERE NOT EXISTS (
  SELECT 1
  FROM pg_index i
  WHERE i.indrelid = fk.conrelid
    AND i.indisvalid
    AND i.indpred IS NULL
    AND (i.indkey::smallint[])[1:array_length(fk.conkey, 1)] = fk.conkey
)
ORDER BY fk."estimatedRows" DESC, fk."table" ASC`,
  },
  {
    id: 'table_bloat_autovacuum',
    engine: 'postgresql',
    title: 'Autovacuum & Dead-Tuple Bloat Overview',
    description:
      'Summarizes live vs. dead tuple ratios, total relation size, and vacuum/analyze timestamps from pg_stat_user_tables.',
    targetCatalogs: ['pg_stat_user_tables'],
    mapsTo: 'advisory',
    sql: `SELECT
  schemaname AS schema,
  relname AS "table",
  n_live_tup AS "liveTuples",
  n_dead_tup AS "deadTuples",
  ROUND(
    (n_dead_tup::numeric / NULLIF(n_live_tup + n_dead_tup, 0)) * 100,
    2
  ) AS "deadTuplePct",
  n_mod_since_analyze AS "modsSinceAnalyze",
  last_vacuum AS "lastVacuum",
  last_autovacuum AS "lastAutovacuum",
  last_analyze AS "lastAnalyze",
  last_autoanalyze AS "lastAutoanalyze",
  vacuum_count AS "vacuumCount",
  autovacuum_count AS "autovacuumCount",
  pg_total_relation_size(relid)::bigint AS "totalBytes"
FROM pg_stat_user_tables
ORDER BY n_dead_tup DESC, pg_total_relation_size(relid) DESC
LIMIT 100`,
  },
];

const MYSQL_QUERIES: readonly CollectionQueryTemplate[] = [
  {
    id: 'lock_blocking_tree',
    engine: 'mysql',
    title: 'InnoDB Lock & Blocking-Tree Inspection',
    description:
      'Inspects InnoDB row/metadata lock wait chains using performance_schema.data_lock_waits, data_locks, and threads.',
    targetCatalogs: [
      'performance_schema.data_lock_waits',
      'performance_schema.data_locks',
      'performance_schema.threads',
    ],
    mapsTo: 'locks',
    sql: `SELECT
  w.REQUESTING_THREAD_ID AS requestingThreadId,
  w.BLOCKING_THREAD_ID AS blockingThreadId,
  rl.LOCK_MODE AS lockMode,
  rl.LOCK_TYPE AS lockType,
  rl.OBJECT_SCHEMA AS objectSchema,
  rl.OBJECT_NAME AS objectName,
  rt.PROCESSLIST_STATE AS requestingState,
  bt.PROCESSLIST_STATE AS blockingState,
  rt.PROCESSLIST_INFO AS requestingQuery,
  bt.PROCESSLIST_INFO AS blockingQuery,
  COALESCE(rt.PROCESSLIST_TIME, 0) * 1000 AS waitTimeMs
FROM performance_schema.data_lock_waits w
JOIN performance_schema.data_locks rl
  ON rl.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
LEFT JOIN performance_schema.threads rt
  ON rt.THREAD_ID = w.REQUESTING_THREAD_ID
LEFT JOIN performance_schema.threads bt
  ON bt.THREAD_ID = w.BLOCKING_THREAD_ID
ORDER BY waitTimeMs DESC, w.BLOCKING_THREAD_ID ASC`,
  },
  {
    id: 'index_health',
    engine: 'mysql',
    title: 'Index Health & Duplicate/Unused Inspection',
    description:
      'Aggregates index columns, uniqueness, type, cardinality, and performance_schema usage counts from information_schema.STATISTICS.',
    targetCatalogs: [
      'information_schema.STATISTICS',
      'performance_schema.table_io_waits_summary_by_index_usage',
    ],
    mapsTo: 'indexHealth',
    sql: `SELECT
  s.TABLE_SCHEMA AS tableSchema,
  s.TABLE_NAME AS tableName,
  s.INDEX_NAME AS indexName,
  GROUP_CONCAT(s.COLUMN_NAME ORDER BY s.SEQ_IN_INDEX SEPARATOR ',') AS columnList,
  CASE WHEN MIN(s.NON_UNIQUE) = 0 THEN 1 ELSE 0 END AS isUnique,
  CASE WHEN s.INDEX_NAME = 'PRIMARY' THEN 1 ELSE 0 END AS isPrimary,
  MIN(s.INDEX_TYPE) AS method,
  MAX(s.CARDINALITY) AS cardinality,
  COALESCE(MAX(u.COUNT_STAR), 0) AS scans
FROM information_schema.STATISTICS s
LEFT JOIN performance_schema.table_io_waits_summary_by_index_usage u
  ON u.OBJECT_SCHEMA = s.TABLE_SCHEMA
  AND u.OBJECT_NAME = s.TABLE_NAME
  AND u.INDEX_NAME = s.INDEX_NAME
WHERE s.TABLE_SCHEMA NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys')
GROUP BY s.TABLE_SCHEMA, s.TABLE_NAME, s.INDEX_NAME
ORDER BY s.TABLE_SCHEMA ASC, s.TABLE_NAME ASC, s.INDEX_NAME ASC`,
  },
  {
    id: 'missing_fk_indexes',
    engine: 'mysql',
    title: 'Missing Foreign-Key Index Detection',
    description:
      'Detects foreign keys in information_schema.KEY_COLUMN_USAGE lacking a matching leading-column index in information_schema.STATISTICS.',
    targetCatalogs: [
      'information_schema.KEY_COLUMN_USAGE',
      'information_schema.STATISTICS',
    ],
    mapsTo: 'indexHealth',
    sql: `WITH fk_defs AS (
  SELECT
    k.TABLE_SCHEMA AS tableSchema,
    k.TABLE_NAME AS tableName,
    k.CONSTRAINT_NAME AS constraintName,
    GROUP_CONCAT(k.COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR ',') AS fkColumns,
    MIN(k.REFERENCED_TABLE_NAME) AS referencedTable
  FROM information_schema.KEY_COLUMN_USAGE k
  WHERE k.REFERENCED_TABLE_NAME IS NOT NULL
    AND k.TABLE_SCHEMA NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys')
  GROUP BY k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME
),
idx_defs AS (
  SELECT
    s.TABLE_SCHEMA AS tableSchema,
    s.TABLE_NAME AS tableName,
    s.INDEX_NAME AS indexName,
    GROUP_CONCAT(s.COLUMN_NAME ORDER BY s.SEQ_IN_INDEX SEPARATOR ',') AS idxColumns
  FROM information_schema.STATISTICS s
  WHERE s.TABLE_SCHEMA NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys')
  GROUP BY s.TABLE_SCHEMA, s.TABLE_NAME, s.INDEX_NAME
)
SELECT
  fk.tableSchema,
  fk.tableName,
  fk.constraintName,
  fk.fkColumns,
  fk.referencedTable
FROM fk_defs fk
WHERE NOT EXISTS (
  SELECT 1
  FROM idx_defs idx
  WHERE idx.tableSchema = fk.tableSchema
    AND idx.tableName = fk.tableName
    AND (
      idx.idxColumns = fk.fkColumns
      OR idx.idxColumns LIKE CONCAT(fk.fkColumns, ',%')
    )
)
ORDER BY fk.tableSchema ASC, fk.tableName ASC, fk.constraintName ASC`,
  },
  {
    id: 'table_bloat_autovacuum',
    engine: 'mysql',
    title: 'InnoDB Table Fragmentation & Free-Space Overview',
    description:
      'Surfaces table row estimates, data/index sizes, and DATA_FREE fragmentation ratios from information_schema.TABLES.',
    targetCatalogs: ['information_schema.TABLES'],
    mapsTo: 'advisory',
    sql: `SELECT
  t.TABLE_SCHEMA AS tableSchema,
  t.TABLE_NAME AS tableName,
  t.ENGINE AS storageEngine,
  t.TABLE_ROWS AS estimatedRows,
  t.DATA_LENGTH AS dataBytes,
  t.INDEX_LENGTH AS indexBytes,
  t.DATA_FREE AS freeBytes,
  ROUND(
    (t.DATA_FREE / NULLIF(t.DATA_LENGTH + t.INDEX_LENGTH + t.DATA_FREE, 0)) * 100,
    2
  ) AS freePct,
  t.UPDATE_TIME AS lastUpdatedAt,
  t.CREATE_TIME AS createdAt
FROM information_schema.TABLES t
WHERE t.TABLE_TYPE = 'BASE TABLE'
  AND t.TABLE_SCHEMA NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys')
ORDER BY t.DATA_FREE DESC, (t.DATA_LENGTH + t.INDEX_LENGTH) DESC
LIMIT 100`,
  },
];

/**
 * Returns strictly read-only SQL collection query templates for live inspection
 * of PostgreSQL or MySQL lock trees, index health, missing FK indexes, and bloat.
 */
export function getReadOnlyCollectionQueries(
  engine: DatabaseEngine,
): CollectionQueryTemplate[] {
  if (engine === 'postgresql') {
    return POSTGRESQL_QUERIES.map((q) => ({
      ...q,
      targetCatalogs: [...q.targetCatalogs],
    }));
  }
  if (engine === 'mysql') {
    return MYSQL_QUERIES.map((q) => ({
      ...q,
      targetCatalogs: [...q.targetCatalogs],
    }));
  }
  throw new Error(
    `Unsupported database engine "${String(engine)}". Expected "postgresql" or "mysql".`,
  );
}

/**
 * Formats read-only collection queries as a human-readable Markdown playbook.
 */
export function formatCollectionQueriesMarkdown(
  queries: readonly CollectionQueryTemplate[],
  engine: DatabaseEngine,
): string {
  const lines: string[] = [
    `# AI DBA Read-Only Collection Queries (${engine})`,
    '',
    'All queries below are strictly read-only (`SELECT` / `WITH`) and safe to run through `createReadOnlyAdapter`.',
    '',
  ];

  for (const query of queries) {
    lines.push(`## ${query.title} (\`${query.id}\`)`);
    lines.push('');
    lines.push(query.description);
    lines.push('');
    lines.push(`- **Target catalogs**: ${query.targetCatalogs.map((c) => `\`${c}\``).join(', ')}`);
    lines.push(`- **Maps to**: \`${query.mapsTo}\``);
    lines.push('');
    lines.push('```sql');
    lines.push(query.sql);
    lines.push('```');
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}
