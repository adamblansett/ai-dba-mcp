import type {
  DatabaseEngine,
  DiagnosticFinding,
  MysqlExplainDocument,
  MysqlExplainTable,
  PgExplainDocument,
  PgExplainNode,
  PlanAnalysis,
  PlanAnalysisOptions,
  PlanBottleneck,
} from '../types.js';

const DEFAULT_OPTIONS: Required<PlanAnalysisOptions> = {
  seqScanRowThreshold: 5_000,
  nestedLoopRowsThreshold: 10_000,
  statsDriftMultiplier: 10,
  minCacheHitRatio: 0.9,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function unwrapPgExplain(input: unknown): PgExplainDocument | null {
  if (Array.isArray(input) && input.length > 0 && isRecord(input[0])) {
    if (isRecord(input[0]['Plan'])) {
      return input[0] as unknown as PgExplainDocument;
    }
  }
  if (isRecord(input) && isRecord(input['Plan'])) {
    return input as unknown as PgExplainDocument;
  }
  return null;
}

function unwrapMysqlExplain(input: unknown): MysqlExplainDocument | null {
  if (isRecord(input) && isRecord(input['query_block'])) {
    return input as unknown as MysqlExplainDocument;
  }
  return null;
}

function analyzePgPlan(
  doc: PgExplainDocument,
  opts: Required<PlanAnalysisOptions>,
): PlanAnalysis {
  const bottlenecks: PlanBottleneck[] = [];
  const findings: DiagnosticFinding[] = [];
  let nodeCount = 0;
  let totalHitBlocks = 0;
  let totalReadBlocks = 0;

  const walk = (node: PgExplainNode): void => {
    nodeCount += 1;
    const nodeType = node['Node Type'] || 'Unknown';
    const relation = node['Relation Name'];
    const planRows = node['Plan Rows'] ?? 0;
    const actualRows = node['Actual Rows'];
    const loops = node['Actual Loops'] ?? 1;
    const effectiveRows =
      actualRows !== undefined ? actualRows * loops : planRows;

    totalHitBlocks += node['Shared Hit Blocks'] ?? 0;
    totalReadBlocks += node['Shared Read Blocks'] ?? 0;

    // DBA-005: Large Sequential Scan
    if (nodeType === 'Seq Scan') {
      const removed = node['Rows Removed by Filter'] ?? 0;
      const scannedRows = Math.max(effectiveRows, planRows, effectiveRows + removed);
      if (scannedRows >= opts.seqScanRowThreshold) {
        const score = Math.min(95, Math.round(45 + Math.log10(scannedRows) * 10));
        bottlenecks.push({
          nodeType,
          relation,
          ruleCode: 'DBA-005',
          severity: scannedRows >= 50_000 ? 'critical' : 'warning',
          score,
          description: `Sequential scan on "${relation ?? 'unknown'}" scanned ~${Math.round(scannedRows).toLocaleString()} rows${node.Filter ? ` with filter ${node.Filter}` : ''}.`,
          metrics: {
            planRows,
            actualRows,
            rowsRemovedByFilter: removed,
            filter: node.Filter,
          },
        });
        findings.push({
          code: 'DBA-005',
          severity: scannedRows >= 50_000 ? 'critical' : 'warning',
          category: 'plan',
          title: `Large Seq Scan on ${relation ?? 'table'}`,
          summary: `Sequential scan read ~${Math.round(scannedRows)} rows${node.Filter ? ` discarding ${removed} via filter` : ''}.`,
          details: {
            relation,
            planRows,
            actualRows,
            rowsRemovedByFilter: removed,
            filter: node.Filter,
          },
          remediation:
            'Evaluate adding a selective B-tree or partial index matching the filter predicate.',
          advisorySql: relation
            ? `-- Advisory: inspect existing indexes before creating a new CONCURRENTLY index\nSELECT indexname, indexdef FROM pg_indexes WHERE tablename = '${relation}';`
            : undefined,
        });
      }
    }

    // DBA-006: Nested Loop Row Explosion
    if (nodeType === 'Nested Loop') {
      const totalProduced =
        actualRows !== undefined ? actualRows * loops : planRows;
      if (
        (loops >= 100 && totalProduced >= opts.nestedLoopRowsThreshold) ||
        totalProduced >= opts.nestedLoopRowsThreshold * 2
      ) {
        const score = Math.min(98, Math.round(55 + Math.log10(Math.max(1, totalProduced)) * 8));
        bottlenecks.push({
          nodeType,
          relation,
          ruleCode: 'DBA-006',
          severity: 'critical',
          score,
          description: `Nested Loop executed ${loops} loops producing ${totalProduced.toLocaleString()} rows.`,
          metrics: { loops, actualRows, planRows, totalProduced },
        });
        findings.push({
          code: 'DBA-006',
          severity: 'critical',
          category: 'plan',
          title: `Nested Loop row explosion (${totalProduced} rows)`,
          summary: `Nested Loop iterated ${loops} times with total row throughput ${totalProduced}.`,
          details: { loops, actualRows, planRows, totalProduced },
          remediation:
            'Ensure join keys on the inner relation are indexed, or refresh table statistics so the planner can pick a Hash Join or Merge Join.',
        });
      }
    }

    // DBA-007: Disk Sort or Hash Spill
    const isDiskSort =
      node['Sort Space Type'] === 'Disk' ||
      (node['Sort Method']?.toLowerCase().includes('external') ?? false);
    const isHashSpill = (node['Hash Batches'] ?? 1) > 1;
    if (isDiskSort || isHashSpill) {
      const score = isDiskSort ? 72 : 68;
      const reason = isDiskSort
        ? `Sort spilled to disk (${node['Sort Method'] ?? 'Disk'}, ${node['Sort Space Used'] ?? 0} kB)`
        : `Hash table spilled across ${node['Hash Batches']} batches`;
      bottlenecks.push({
        nodeType,
        relation,
        ruleCode: 'DBA-007',
        severity: 'warning',
        score,
        description: reason,
        metrics: {
          sortMethod: node['Sort Method'],
          sortSpaceType: node['Sort Space Type'],
          sortSpaceUsedKb: node['Sort Space Used'],
          hashBatches: node['Hash Batches'],
          tempWrittenBlocks: node['Temp Written Blocks'],
        },
      });
      findings.push({
        code: 'DBA-007',
        severity: 'warning',
        category: 'plan',
        title: isDiskSort ? 'Disk Sort spill detected' : 'Hash Join batch spill detected',
        summary: reason,
        details: {
          nodeType,
          sortMethod: node['Sort Method'],
          sortSpaceUsedKb: node['Sort Space Used'],
          hashBatches: node['Hash Batches'],
        },
        remediation:
          'Reduce sort/hash input rows with tighter predicates or indexes covering ORDER BY, or cautiously raise session work_mem.',
      });
    }

    // DBA-008: Stale Planner Statistics Drift
    if (actualRows !== undefined && planRows > 0 && Math.max(actualRows, planRows) >= 100) {
      const ratio = Math.max(actualRows / planRows, planRows / Math.max(actualRows, 1));
      if (ratio >= opts.statsDriftMultiplier) {
        const roundedRatio = Math.round(ratio * 10) / 10;
        const score = Math.min(88, Math.round(40 + Math.log10(ratio) * 18));
        bottlenecks.push({
          nodeType,
          relation,
          ruleCode: 'DBA-008',
          severity: 'warning',
          score,
          description: `Estimated ${planRows} rows vs actual ${actualRows} rows (${roundedRatio}x drift) on ${nodeType}${relation ? ` (${relation})` : ''}.`,
          metrics: { planRows, actualRows, driftRatio: roundedRatio },
        });
        findings.push({
          code: 'DBA-008',
          severity: 'warning',
          category: 'plan',
          title: `Statistics drift (${roundedRatio}x) on ${relation ?? nodeType}`,
          summary: `Planner estimated ${planRows} rows but runtime produced ${actualRows} rows.`,
          details: { nodeType, relation, planRows, actualRows, driftRatio: roundedRatio },
          remediation:
            'Inspect pg_stat_user_tables last_analyze timestamp and consider running a scheduled ANALYZE or tuning autovacuum_analyze_scale_factor.',
          advisorySql: relation
            ? `SELECT relname, n_live_tup, n_mod_since_analyze, last_analyze, last_autoanalyze FROM pg_stat_user_tables WHERE relname = '${relation}';`
            : undefined,
        });
      }
    }

    for (const child of node.Plans ?? []) {
      walk(child);
    }
  };

  walk(doc.Plan);

  const totalBlocks = totalHitBlocks + totalReadBlocks;
  const cacheHitRatio =
    totalBlocks > 0 ? Math.round((totalHitBlocks / totalBlocks) * 10000) / 10000 : undefined;

  if (
    cacheHitRatio !== undefined &&
    totalReadBlocks >= 100 &&
    cacheHitRatio < opts.minCacheHitRatio
  ) {
    bottlenecks.push({
      nodeType: 'Buffers',
      ruleCode: 'DBA-009',
      severity: 'info',
      score: 42,
      description: `Shared buffer hit ratio is ${(cacheHitRatio * 100).toFixed(1)}% (${totalReadBlocks} disk reads).`,
      metrics: { totalHitBlocks, totalReadBlocks, cacheHitRatio },
    });
    findings.push({
      code: 'DBA-009',
      severity: 'info',
      category: 'plan',
      title: `Low buffer cache hit ratio (${(cacheHitRatio * 100).toFixed(1)}%)`,
      summary: `Query read ${totalReadBlocks} blocks from disk vs ${totalHitBlocks} from shared buffers.`,
      details: { totalHitBlocks, totalReadBlocks, cacheHitRatio },
      remediation:
        'Reduce scanned rows via narrower indexes/predicates or review shared_buffers sizing.',
    });
  }

  bottlenecks.sort((a, b) => b.score - a.score);
  const overallBottleneckScore =
    bottlenecks.length > 0 ? Math.max(...bottlenecks.map((b) => b.score)) : 0;

  return {
    engine: 'postgresql',
    executionTimeMs: doc['Execution Time'],
    planningTimeMs: doc['Planning Time'],
    totalEstimatedCost: doc.Plan['Total Cost'],
    nodeCount,
    cacheHitRatio,
    overallBottleneckScore,
    bottlenecks,
    findings,
  };
}

function analyzeMysqlPlan(
  doc: MysqlExplainDocument,
  opts: Required<PlanAnalysisOptions>,
): PlanAnalysis {
  const bottlenecks: PlanBottleneck[] = [];
  const findings: DiagnosticFinding[] = [];
  let nodeCount = 0;

  const inspectTable = (
    table: MysqlExplainTable,
    flags: { filesort?: boolean; tempTable?: boolean },
  ): void => {
    nodeCount += 1;
    const tableName = table.table_name ?? 'unknown';
    const accessType = table.access_type ?? 'unknown';
    const rowsExamined = table.rows_examined_per_scan ?? 0;

    if (accessType === 'ALL' && rowsExamined >= opts.seqScanRowThreshold) {
      const score = Math.min(95, Math.round(45 + Math.log10(rowsExamined) * 10));
      bottlenecks.push({
        nodeType: 'Full Table Scan (ALL)',
        relation: tableName,
        ruleCode: 'DBA-005',
        severity: rowsExamined >= 50_000 ? 'critical' : 'warning',
        score,
        description: `MySQL full table scan (access_type=ALL) on "${tableName}" examining ~${rowsExamined} rows.`,
        metrics: {
          accessType,
          rowsExamined,
          possibleKeys: table.possible_keys ?? [],
          attachedCondition: table.attached_condition,
        },
      });
      findings.push({
        code: 'DBA-005',
        severity: rowsExamined >= 50_000 ? 'critical' : 'warning',
        category: 'plan',
        title: `MySQL Full Table Scan on ${tableName}`,
        summary: `Query examines ~${rowsExamined} rows with access_type=ALL.`,
        details: {
          tableName,
          rowsExamined,
          possibleKeys: table.possible_keys ?? [],
          attachedCondition: table.attached_condition,
        },
        remediation:
          'Add an index covering the WHERE / JOIN columns and verify with SHOW INDEX.',
        advisorySql: `SHOW INDEX FROM \`${tableName}\`;`,
      });
    }

    if (
      flags.filesort ||
      flags.tempTable ||
      table.using_filesort ||
      table.using_temporary_table
    ) {
      bottlenecks.push({
        nodeType: 'Filesort / Temp Table',
        relation: tableName,
        ruleCode: 'DBA-007',
        severity: 'warning',
        score: 65,
        description: `MySQL plan uses ${flags.tempTable || table.using_temporary_table ? 'temporary table' : 'filesort'} on "${tableName}".`,
        metrics: {
          usingFilesort: Boolean(flags.filesort || table.using_filesort),
          usingTemporaryTable: Boolean(
            flags.tempTable || table.using_temporary_table,
          ),
        },
      });
      findings.push({
        code: 'DBA-007',
        severity: 'warning',
        category: 'plan',
        title: `MySQL Filesort / Temp Table on ${tableName}`,
        summary: `Query triggers extra sort/temporary table pass for "${tableName}".`,
        details: {
          tableName,
          usingFilesort: Boolean(flags.filesort || table.using_filesort),
          usingTemporaryTable: Boolean(
            flags.tempTable || table.using_temporary_table,
          ),
        },
        remediation:
          'Align index column order with GROUP BY / ORDER BY clauses to avoid filesort and temp tables.',
      });
    }
  };

  const qb = doc.query_block;
  if (qb.table) {
    inspectTable(qb.table, {});
  }
  for (const entry of qb.nested_loop ?? []) {
    if (entry.table) inspectTable(entry.table, {});
  }
  for (const op of [qb.ordering_operation, qb.grouping_operation]) {
    if (!op) continue;
    const flags = {
      filesort: op.using_filesort,
      tempTable: op.using_temporary_table,
    };
    if (op.table) inspectTable(op.table, flags);
    for (const entry of op.nested_loop ?? []) {
      if (entry.table) inspectTable(entry.table, flags);
    }
  }

  bottlenecks.sort((a, b) => b.score - a.score);
  const overallBottleneckScore =
    bottlenecks.length > 0 ? Math.max(...bottlenecks.map((b) => b.score)) : 0;

  return {
    engine: 'mysql' satisfies DatabaseEngine,
    totalEstimatedCost: toNumber(qb.cost_info?.query_cost),
    nodeCount,
    overallBottleneckScore,
    bottlenecks,
    findings,
  };
}

/**
 * Parses PostgreSQL `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` or MySQL `EXPLAIN FORMAT=JSON`
 * documents and scores execution bottlenecks.
 */
export function analyzeQueryPlan(
  input: unknown,
  options: PlanAnalysisOptions = {},
): PlanAnalysis {
  const opts: Required<PlanAnalysisOptions> = {
    ...DEFAULT_OPTIONS,
    ...options,
  };

  const pgDoc = unwrapPgExplain(input);
  if (pgDoc) {
    return analyzePgPlan(pgDoc, opts);
  }

  const mysqlDoc = unwrapMysqlExplain(input);
  if (mysqlDoc) {
    return analyzeMysqlPlan(mysqlDoc, opts);
  }

  throw new Error(
    'Unrecognized query plan JSON. Expected PostgreSQL EXPLAIN (FORMAT JSON) or MySQL EXPLAIN FORMAT=JSON.',
  );
}
