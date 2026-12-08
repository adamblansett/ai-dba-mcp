import type {
  DatabaseEngine,
  DiagnosticFinding,
  DuplicateIndexGroup,
  ForeignKeyMetadata,
  IndexHealthAnalysis,
  IndexHealthInput,
  IndexMetadata,
} from '../types.js';

function normalizeColumns(columns: string[]): string[] {
  return columns.map((c) => c.trim().toLowerCase());
}

function tableKey(schema: string | undefined, table: string): string {
  return `${(schema ?? 'public').toLowerCase()}.${table.toLowerCase()}`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

function isPrefixOf(shorter: string[], longer: string[]): boolean {
  if (shorter.length > longer.length) return false;
  return shorter.every((col, idx) => col === longer[idx]);
}

function sameMethodAndPredicate(a: IndexMetadata, b: IndexMetadata): boolean {
  const methodA = (a.method ?? 'btree').toLowerCase();
  const methodB = (b.method ?? 'btree').toLowerCase();
  const predA = (a.wherePredicate ?? '').trim();
  const predB = (b.wherePredicate ?? '').trim();
  return methodA === methodB && predA === predB;
}

/**
 * Audits catalog index metadata for duplicate/redundant indexes (`DBA-010`),
 * unused indexes (`DBA-011`), and missing foreign-key indexes (`DBA-012`).
 */
export function auditIndexHealth(input: IndexHealthInput): IndexHealthAnalysis {
  const engine: DatabaseEngine = input.engine ?? 'postgresql';
  const unusedMinSizeBytes = input.unusedMinSizeBytes ?? 0;
  const indexes = input.indexes ?? [];
  const foreignKeys = input.foreignKeys ?? [];

  const byTable = new Map<string, IndexMetadata[]>();
  for (const idx of indexes) {
    const key = tableKey(idx.schema, idx.table);
    const list = byTable.get(key) ?? [];
    list.push(idx);
    byTable.set(key, list);
  }

  const duplicatePairs: DuplicateIndexGroup[] = [];
  const redundantNames = new Set<string>();
  const findings: DiagnosticFinding[] = [];

  for (const tableIndexes of byTable.values()) {
    // Prefer keeping primary/unique/wider/more-scanned indexes
    const sorted = [...tableIndexes].sort((a, b) => {
      if (Boolean(a.isPrimary) !== Boolean(b.isPrimary)) {
        return a.isPrimary ? -1 : 1;
      }
      if (Boolean(a.isUnique) !== Boolean(b.isUnique)) {
        return a.isUnique ? -1 : 1;
      }
      if (b.columns.length !== a.columns.length) {
        return b.columns.length - a.columns.length;
      }
      if (b.scans !== a.scans) {
        return b.scans - a.scans;
      }
      return a.name.localeCompare(b.name);
    });

    // Iterate candidates from lowest priority to highest so primary/unique/heavily-scanned indexes are kept.
    for (let i = sorted.length - 1; i >= 0; i -= 1) {
      const candidate = sorted[i]!;
      if (redundantNames.has(candidate.name)) continue;
      if (candidate.isPrimary || candidate.isUnique) continue;

      const candCols = normalizeColumns(candidate.columns);
      if (candCols.length === 0) continue;

      for (let j = 0; j < sorted.length; j += 1) {
        if (i === j) continue;
        const keeper = sorted[j]!;
        if (redundantNames.has(keeper.name)) continue;
        if (!sameMethodAndPredicate(candidate, keeper)) continue;

        const keeperCols = normalizeColumns(keeper.columns);
        if (isPrefixOf(candCols, keeperCols)) {
          const reason =
            candCols.length === keeperCols.length
              ? 'exact-duplicate'
              : 'left-prefix-redundant';

          redundantNames.add(candidate.name);
          duplicatePairs.push({
            table: candidate.table,
            keptIndex: keeper.name,
            redundantIndex: candidate.name,
            reason,
            reclaimableBytes: candidate.sizeBytes,
          });

          findings.push({
            code: 'DBA-010',
            severity: 'warning',
            category: 'indexes',
            title: `Redundant index ${candidate.name} covered by ${keeper.name}`,
            summary: `Index "${candidate.name}" (${candidate.columns.join(', ')}) on "${candidate.table}" is ${reason} with "${keeper.name}" (${keeper.columns.join(', ')}), wasting ${formatBytes(candidate.sizeBytes)}.`,
            details: {
              table: candidate.table,
              redundantIndex: candidate.name,
              keptIndex: keeper.name,
              reason,
              reclaimableBytes: candidate.sizeBytes,
            },
            remediation: `Verify no explicit query hints reference "${candidate.name}", then drop it online to eliminate write amplification.`,
            advisorySql:
              engine === 'postgresql'
                ? `-- Advisory only: verify index usage before dropping\nDROP INDEX CONCURRENTLY IF EXISTS ${candidate.schema ? `${candidate.schema}.` : ''}${candidate.name};`
                : `-- Advisory only: verify index usage before dropping\nALTER TABLE \`${candidate.table}\` DROP INDEX \`${candidate.name}\`;`,
          });
          break;
        }
      }
    }
  }

  const unusedIndexes: IndexMetadata[] = [];
  for (const idx of indexes) {
    if (idx.isPrimary || idx.isUnique) continue;
    if (redundantNames.has(idx.name)) continue;
    if (idx.scans === 0 && idx.sizeBytes >= unusedMinSizeBytes) {
      unusedIndexes.push(idx);
      findings.push({
        code: 'DBA-011',
        severity: 'info',
        category: 'indexes',
        title: `Unused index ${idx.name} (${formatBytes(idx.sizeBytes)})`,
        summary: `Index "${idx.name}" on "${idx.table}" has 0 recorded scans and occupies ${formatBytes(idx.sizeBytes)}.`,
        details: {
          table: idx.table,
          indexName: idx.name,
          columns: idx.columns,
          scans: idx.scans,
          sizeBytes: idx.sizeBytes,
        },
        remediation:
          'Confirm across a full business/reporting cycle (including read replicas) before dropping.',
        advisorySql:
          engine === 'postgresql'
            ? `SELECT schemaname, relname, indexrelname, idx_scan, pg_size_pretty(pg_relation_size(indexrelid)) FROM pg_stat_user_indexes WHERE indexrelname = '${idx.name}';`
            : `SHOW INDEX FROM \`${idx.table}\`;`,
      });
    }
  }

  const missingForeignKeyIndexes: ForeignKeyMetadata[] = [];
  for (const fk of foreignKeys) {
    const fkCols = normalizeColumns(fk.columns);
    if (fkCols.length === 0) continue;

    const tableIndexes = byTable.get(tableKey(fk.schema, fk.table)) ?? [];
    const hasCoveringIndex = tableIndexes.some((idx) => {
      if (idx.wherePredicate) return false;
      const idxCols = normalizeColumns(idx.columns);
      return isPrefixOf(fkCols, idxCols);
    });

    if (!hasCoveringIndex) {
      missingForeignKeyIndexes.push(fk);
      findings.push({
        code: 'DBA-012',
        severity: (fk.estimatedRows ?? 0) >= 50_000 ? 'critical' : 'warning',
        category: 'indexes',
        title: `Missing index for FK ${fk.constraintName} on ${fk.table}(${fk.columns.join(', ')})`,
        summary: `Foreign key "${fk.constraintName}" referencing "${fk.referencedTable}" has no leading index on (${fk.columns.join(', ')}), risking parent delete/update lock amplification.`,
        details: {
          table: fk.table,
          constraintName: fk.constraintName,
          columns: fk.columns,
          referencedTable: fk.referencedTable,
          estimatedRows: fk.estimatedRows,
        },
        remediation: `Create a non-blocking index on ${fk.table}(${fk.columns.join(', ')}).`,
        advisorySql:
          engine === 'postgresql'
            ? `CREATE INDEX CONCURRENTLY idx_${fk.table}_${fk.columns.join('_')} ON ${fk.schema ? `${fk.schema}.` : ''}${fk.table} (${fk.columns.join(', ')});`
            : `CREATE INDEX idx_${fk.table}_${fk.columns.join('_')} ON \`${fk.table}\` (${fk.columns.map((c) => `\`${c}\``).join(', ')}) ALGORITHM=INPLACE, LOCK=NONE;`,
      });
    }
  }

  const reclaimableBytesSet = new Map<string, number>();
  for (const dup of duplicatePairs) {
    reclaimableBytesSet.set(dup.redundantIndex, dup.reclaimableBytes);
  }
  for (const unused of unusedIndexes) {
    reclaimableBytesSet.set(unused.name, unused.sizeBytes);
  }
  const totalReclaimableBytes = [...reclaimableBytesSet.values()].reduce(
    (sum, v) => sum + v,
    0,
  );

  return {
    engine,
    totalIndexes: indexes.length,
    duplicatePairs,
    unusedIndexes,
    missingForeignKeyIndexes,
    totalReclaimableBytes,
    findings,
  };
}
