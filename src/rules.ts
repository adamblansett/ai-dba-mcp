import type { RuleCode, RuleDefinition } from './types.js';

export const RULE_DEFINITIONS: Record<RuleCode, RuleDefinition> = {
  'DBA-001': {
    code: 'DBA-001',
    title: 'Lock Chain Root Blocker',
    defaultSeverity: 'critical',
    category: 'locks',
    description:
      'Active or waiting transaction at the head of a blocking tree holding locks required by downstream sessions.',
  },
  'DBA-002': {
    code: 'DBA-002',
    title: 'Idle-in-Transaction Blocker',
    defaultSeverity: 'critical',
    category: 'locks',
    description:
      'Session in idle-in-transaction state retaining locks while waiting on application client activity.',
  },
  'DBA-003': {
    code: 'DBA-003',
    title: 'Lock Wait Cycle / Potential Deadlock',
    defaultSeverity: 'critical',
    category: 'locks',
    description:
      'Circular wait dependency detected between two or more database sessions.',
  },
  'DBA-004': {
    code: 'DBA-004',
    title: 'Deep Lock Wait Chain',
    defaultSeverity: 'warning',
    category: 'locks',
    description:
      'Blocking cascade with depth >= 3 amplifying lock contention across queries.',
  },
  'DBA-005': {
    code: 'DBA-005',
    title: 'Large Sequential / Full Table Scan',
    defaultSeverity: 'warning',
    category: 'plan',
    description:
      'Full table scan over a high row count or heavily filtered table indicating a missing or unused index.',
  },
  'DBA-006': {
    code: 'DBA-006',
    title: 'Nested Loop Row Explosion',
    defaultSeverity: 'critical',
    category: 'plan',
    description:
      'Nested Loop join multiplying outer loops by inner rows into high total row throughput.',
  },
  'DBA-007': {
    code: 'DBA-007',
    title: 'Disk Sort or Hash Spill',
    defaultSeverity: 'warning',
    category: 'plan',
    description:
      'Sort or Hash operation spilling to temporary disk storage (External Merge, Hash Batches > 1, or filesort/temp table).',
  },
  'DBA-008': {
    code: 'DBA-008',
    title: 'Stale Planner Statistics Drift',
    defaultSeverity: 'warning',
    category: 'plan',
    description:
      'Estimated plan rows diverge by >= 10x from actual executed rows, risking suboptimal join/scan choices.',
  },
  'DBA-009': {
    code: 'DBA-009',
    title: 'Low Buffer Cache Hit Ratio',
    defaultSeverity: 'info',
    category: 'plan',
    description:
      'Query plan reading significant blocks from disk rather than shared buffers.',
  },
  'DBA-010': {
    code: 'DBA-010',
    title: 'Duplicate or Redundant Index',
    defaultSeverity: 'warning',
    category: 'indexes',
    description:
      'Index has identical leading columns or is a strict left-prefix subset of another index, adding write amplification.',
  },
  'DBA-011': {
    code: 'DBA-011',
    title: 'Unused Index',
    defaultSeverity: 'info',
    category: 'indexes',
    description:
      'Non-unique, non-primary index with zero recorded index scans consuming storage and DML overhead.',
  },
  'DBA-012': {
    code: 'DBA-012',
    title: 'Missing Foreign-Key Index',
    defaultSeverity: 'warning',
    category: 'indexes',
    description:
      'Foreign-key constraint columns are not covered by the leading columns of any index on the child table.',
  },
};

export const ALL_RULES: RuleDefinition[] = Object.values(RULE_DEFINITIONS);
