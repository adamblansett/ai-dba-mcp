export type DatabaseEngine = 'postgresql' | 'mysql';

export type Severity = 'critical' | 'warning' | 'info';

export type RuleCategory = 'locks' | 'plan' | 'indexes';

export type RuleCode =
  | 'DBA-001'
  | 'DBA-002'
  | 'DBA-003'
  | 'DBA-004'
  | 'DBA-005'
  | 'DBA-006'
  | 'DBA-007'
  | 'DBA-008'
  | 'DBA-009'
  | 'DBA-010'
  | 'DBA-011'
  | 'DBA-012';

export interface RuleDefinition {
  code: RuleCode;
  title: string;
  defaultSeverity: Severity;
  category: RuleCategory;
  description: string;
}

export interface DiagnosticFinding {
  code: RuleCode;
  severity: Severity;
  category: RuleCategory;
  title: string;
  summary: string;
  details: Record<string, unknown>;
  remediation: string;
  advisorySql?: string;
}

export interface PgLockSession {
  pid: number;
  state: string;
  waitEventType?: string | null;
  waitEvent?: string | null;
  blockedByPids?: number[];
  blockingPids?: number[];
  lockMode?: string;
  relation?: string;
  query?: string;
  applicationName?: string;
  usename?: string;
  xactStart?: string | null;
  queryStart?: string | null;
  stateChange?: string | null;
  durationMs?: number;
}

export interface MysqlLockWait {
  requestingThreadId: number;
  blockingThreadId: number;
  lockMode?: string;
  lockType?: string;
  objectSchema?: string;
  objectName?: string;
  requestingState?: string;
  blockingState?: string;
  requestingQuery?: string;
  blockingQuery?: string;
  waitTimeMs?: number;
}

export interface LockSnapshotInput {
  engine?: DatabaseEngine;
  capturedAt?: string;
  sessions?: PgLockSession[];
  dataLocks?: MysqlLockWait[];
}

export interface LockTreeNode {
  pid: number;
  state: string;
  isRootBlocker: boolean;
  isIdleInTransaction: boolean;
  blockedByPids: number[];
  depth: number;
  waitDurationMs: number;
  lockMode?: string;
  relation?: string;
  queryPreview?: string;
  applicationName?: string;
  user?: string;
  children: LockTreeNode[];
}

export interface LockCycle {
  pids: number[];
}

export interface LockTreeAnalysis {
  engine: DatabaseEngine;
  totalSessions: number;
  blockedSessions: number;
  rootBlockerPids: number[];
  idleInTransactionBlockerPids: number[];
  cycles: LockCycle[];
  maxDepth: number;
  trees: LockTreeNode[];
  findings: DiagnosticFinding[];
  advisoryMitigations: string[];
}

export interface PgExplainNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Schema'?: string;
  'Alias'?: string;
  'Index Name'?: string;
  'Startup Cost'?: number;
  'Total Cost'?: number;
  'Plan Rows'?: number;
  'Plan Width'?: number;
  'Actual Startup Time'?: number;
  'Actual Total Time'?: number;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Filter'?: string;
  'Rows Removed by Filter'?: number;
  'Join Type'?: string;
  'Sort Method'?: string;
  'Sort Space Type'?: string;
  'Sort Space Used'?: number;
  'Hash Batches'?: number;
  'Original Hash Batches'?: number;
  'Peak Memory Usage'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Temp Read Blocks'?: number;
  'Temp Written Blocks'?: number;
  Plans?: PgExplainNode[];
}

export interface PgExplainDocument {
  Plan: PgExplainNode;
  'Planning Time'?: number;
  'Execution Time'?: number;
}

export interface MysqlExplainTable {
  table_name?: string;
  access_type?: string;
  possible_keys?: string[];
  key?: string;
  rows_examined_per_scan?: number;
  rows_produced_per_join?: number;
  filtered?: string | number;
  cost_info?: {
    read_cost?: string | number;
    eval_cost?: string | number;
    prefix_cost?: string | number;
  };
  attached_condition?: string;
  using_filesort?: boolean;
  using_temporary_table?: boolean;
}

export interface MysqlExplainNestedLoopEntry {
  table?: MysqlExplainTable;
}

export interface MysqlExplainGroupingOrSorting {
  using_temporary_table?: boolean;
  using_filesort?: boolean;
  table?: MysqlExplainTable;
  nested_loop?: MysqlExplainNestedLoopEntry[];
}

export interface MysqlExplainQueryBlock {
  select_id?: number;
  cost_info?: {
    query_cost?: string | number;
  };
  table?: MysqlExplainTable;
  nested_loop?: MysqlExplainNestedLoopEntry[];
  ordering_operation?: MysqlExplainGroupingOrSorting;
  grouping_operation?: MysqlExplainGroupingOrSorting;
}

export interface MysqlExplainDocument {
  query_block: MysqlExplainQueryBlock;
}

export interface PlanBottleneck {
  nodeType: string;
  relation?: string;
  ruleCode: RuleCode;
  severity: Severity;
  score: number;
  description: string;
  metrics: Record<string, unknown>;
}

export interface PlanAnalysisOptions {
  seqScanRowThreshold?: number;
  nestedLoopRowsThreshold?: number;
  statsDriftMultiplier?: number;
  minCacheHitRatio?: number;
}

export interface PlanAnalysis {
  engine: DatabaseEngine;
  executionTimeMs?: number;
  planningTimeMs?: number;
  totalEstimatedCost?: number;
  nodeCount: number;
  cacheHitRatio?: number;
  overallBottleneckScore: number;
  bottlenecks: PlanBottleneck[];
  findings: DiagnosticFinding[];
}

export interface IndexMetadata {
  schema?: string;
  table: string;
  name: string;
  columns: string[];
  isUnique?: boolean;
  isPrimary?: boolean;
  method?: string;
  scans: number;
  sizeBytes: number;
  wherePredicate?: string | null;
  definition?: string;
}

export interface ForeignKeyMetadata {
  schema?: string;
  table: string;
  constraintName: string;
  columns: string[];
  referencedTable: string;
  referencedColumns?: string[];
  estimatedRows?: number;
}

export interface IndexHealthInput {
  engine?: DatabaseEngine;
  indexes: IndexMetadata[];
  foreignKeys?: ForeignKeyMetadata[];
  unusedMinSizeBytes?: number;
}

export interface DuplicateIndexGroup {
  table: string;
  keptIndex: string;
  redundantIndex: string;
  reason: 'exact-duplicate' | 'left-prefix-redundant';
  reclaimableBytes: number;
}

export interface IndexHealthAnalysis {
  engine: DatabaseEngine;
  totalIndexes: number;
  duplicatePairs: DuplicateIndexGroup[];
  unusedIndexes: IndexMetadata[];
  missingForeignKeyIndexes: ForeignKeyMetadata[];
  totalReclaimableBytes: number;
  findings: DiagnosticFinding[];
}

export interface IncidentSnapshot {
  incidentId?: string;
  capturedAt?: string;
  engine?: DatabaseEngine;
  locks?: LockSnapshotInput;
  plan?: unknown;
  indexHealth?: IndexHealthInput;
}

export interface IncidentReport {
  incidentId: string;
  capturedAt: string;
  engine: DatabaseEngine;
  status: 'healthy' | 'degraded' | 'critical';
  healthScore: number;
  rootCauseSummary: string;
  counts: {
    critical: number;
    warning: number;
    info: number;
    total: number;
  };
  findings: DiagnosticFinding[];
  advisoryRemediations: string[];
  locks?: LockTreeAnalysis;
  plan?: PlanAnalysis;
  indexHealth?: IndexHealthAnalysis;
}
