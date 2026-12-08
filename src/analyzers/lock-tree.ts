import type {
  DatabaseEngine,
  DiagnosticFinding,
  LockCycle,
  LockSnapshotInput,
  LockTreeAnalysis,
  LockTreeNode,
  MysqlLockWait,
  PgLockSession,
} from '../types.js';

interface NormalizedSession {
  pid: number;
  state: string;
  blockedByPids: number[];
  waitDurationMs: number;
  lockMode?: string;
  relation?: string;
  queryPreview?: string;
  applicationName?: string;
  user?: string;
}

function truncateQuery(query?: string): string | undefined {
  if (!query) return undefined;
  const compact = query.replace(/\s+/g, ' ').trim();
  return compact.length > 140 ? `${compact.slice(0, 137)}...` : compact;
}

function isIdleInTx(state: string): boolean {
  const normalized = state.toLowerCase();
  return (
    normalized.includes('idle in transaction') ||
    normalized === 'idle_in_transaction'
  );
}

function normalizePgSessions(sessions: PgLockSession[]): Map<number, NormalizedSession> {
  const map = new Map<number, NormalizedSession>();

  for (const s of sessions) {
    const existing = map.get(s.pid);
    const blockedBy = new Set<number>(existing?.blockedByPids ?? []);
    for (const b of s.blockedByPids ?? []) {
      if (b !== s.pid) blockedBy.add(b);
    }

    map.set(s.pid, {
      pid: s.pid,
      state: s.state || existing?.state || 'unknown',
      blockedByPids: [...blockedBy],
      waitDurationMs: Math.max(s.durationMs ?? 0, existing?.waitDurationMs ?? 0),
      lockMode: s.lockMode ?? existing?.lockMode,
      relation: s.relation ?? existing?.relation,
      queryPreview: truncateQuery(s.query) ?? existing?.queryPreview,
      applicationName: s.applicationName ?? existing?.applicationName,
      user: s.usename ?? existing?.user,
    });
  }

  // Also honor reverse `blockingPids` if provided
  for (const s of sessions) {
    for (const targetPid of s.blockingPids ?? []) {
      if (targetPid === s.pid) continue;
      const target = map.get(targetPid);
      if (target) {
        if (!target.blockedByPids.includes(s.pid)) {
          target.blockedByPids.push(s.pid);
        }
      } else {
        map.set(targetPid, {
          pid: targetPid,
          state: 'active',
          blockedByPids: [s.pid],
          waitDurationMs: 0,
        });
      }
    }
  }

  // Ensure every referenced blocker exists in the map
  for (const session of [...map.values()]) {
    for (const blockerPid of session.blockedByPids) {
      if (!map.has(blockerPid)) {
        map.set(blockerPid, {
          pid: blockerPid,
          state: 'unknown',
          blockedByPids: [],
          waitDurationMs: 0,
        });
      }
    }
  }

  return map;
}

function normalizeMysqlDataLocks(
  dataLocks: MysqlLockWait[],
): Map<number, NormalizedSession> {
  const map = new Map<number, NormalizedSession>();

  for (const lock of dataLocks) {
    const relation =
      lock.objectSchema && lock.objectName
        ? `${lock.objectSchema}.${lock.objectName}`
        : lock.objectName;

    const existingBlocker = map.get(lock.blockingThreadId);
    map.set(lock.blockingThreadId, {
      pid: lock.blockingThreadId,
      state: lock.blockingState ?? existingBlocker?.state ?? 'active',
      blockedByPids: existingBlocker?.blockedByPids ?? [],
      waitDurationMs: existingBlocker?.waitDurationMs ?? 0,
      lockMode: existingBlocker?.lockMode ?? lock.lockMode,
      relation: existingBlocker?.relation ?? relation,
      queryPreview:
        truncateQuery(lock.blockingQuery) ?? existingBlocker?.queryPreview,
    });

    const existingReq = map.get(lock.requestingThreadId);
    const blockedBy = new Set<number>(existingReq?.blockedByPids ?? []);
    if (lock.blockingThreadId !== lock.requestingThreadId) {
      blockedBy.add(lock.blockingThreadId);
    }

    map.set(lock.requestingThreadId, {
      pid: lock.requestingThreadId,
      state: lock.requestingState ?? existingReq?.state ?? 'waiting',
      blockedByPids: [...blockedBy],
      waitDurationMs: Math.max(
        lock.waitTimeMs ?? 0,
        existingReq?.waitDurationMs ?? 0,
      ),
      lockMode: lock.lockMode ?? existingReq?.lockMode,
      relation: relation ?? existingReq?.relation,
      queryPreview:
        truncateQuery(lock.requestingQuery) ?? existingReq?.queryPreview,
    });
  }

  return map;
}

function detectCycles(
  sessions: Map<number, NormalizedSession>,
  childrenMap: Map<number, number[]>,
): LockCycle[] {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;

  const color = new Map<number, number>();
  for (const pid of sessions.keys()) {
    color.set(pid, WHITE);
  }

  const stack: number[] = [];
  const cycles: LockCycle[] = [];
  const seenSignatures = new Set<string>();

  function dfs(pid: number): void {
    color.set(pid, GRAY);
    stack.push(pid);

    const children = childrenMap.get(pid) ?? [];
    for (const childPid of children) {
      const childColor = color.get(childPid) ?? WHITE;
      if (childColor === GRAY) {
        const startIdx = stack.indexOf(childPid);
        if (startIdx !== -1) {
          const cyclePids = stack.slice(startIdx);
          const minPid = Math.min(...cyclePids);
          const minIdx = cyclePids.indexOf(minPid);
          const canonical = [
            ...cyclePids.slice(minIdx),
            ...cyclePids.slice(0, minIdx),
          ];
          const signature = canonical.join('->');
          if (!seenSignatures.has(signature)) {
            seenSignatures.add(signature);
            cycles.push({ pids: canonical });
          }
        }
      } else if (childColor === WHITE) {
        dfs(childPid);
      }
    }

    stack.pop();
    color.set(pid, BLACK);
  }

  for (const pid of [...sessions.keys()].sort((a, b) => a - b)) {
    if (color.get(pid) === WHITE) {
      dfs(pid);
    }
  }

  return cycles;
}

function countDescendants(node: LockTreeNode): number {
  let count = 0;
  for (const child of node.children) {
    count += 1 + countDescendants(child);
  }
  return count;
}

function computeTreeMaxDepth(node: LockTreeNode): number {
  if (node.children.length === 0) return node.depth;
  return Math.max(...node.children.map((c) => computeTreeMaxDepth(c)));
}

/**
 * Analyzes PostgreSQL (`pg_locks`/`pg_stat_activity`) or MySQL (`performance_schema.data_locks`)
 * snapshots to build blocking trees, detect cycles, flag idle-in-transaction blockers,
 * and produce strictly non-destructive advisory mitigations.
 */
export function analyzeLockTree(input: LockSnapshotInput): LockTreeAnalysis {
  const engine: DatabaseEngine =
    input.engine ?? (input.dataLocks && !input.sessions ? 'mysql' : 'postgresql');

  const sessions =
    engine === 'mysql' && input.dataLocks
      ? normalizeMysqlDataLocks(input.dataLocks)
      : normalizePgSessions(input.sessions ?? []);

  const childrenMap = new Map<number, number[]>();
  for (const pid of sessions.keys()) {
    childrenMap.set(pid, []);
  }

  for (const session of sessions.values()) {
    for (const blockerPid of session.blockedByPids) {
      const list = childrenMap.get(blockerPid);
      if (list && !list.includes(session.pid)) {
        list.push(session.pid);
      }
    }
  }

  for (const list of childrenMap.values()) {
    list.sort((a, b) => a - b);
  }

  const cycles = detectCycles(sessions, childrenMap);

  const rootBlockerPids = [...sessions.values()]
    .filter(
      (s) =>
        s.blockedByPids.length === 0 &&
        (childrenMap.get(s.pid)?.length ?? 0) > 0,
    )
    .map((s) => s.pid)
    .sort((a, b) => a - b);

  const buildNode = (
    pid: number,
    depth: number,
    ancestors: Set<number>,
    isRoot: boolean,
  ): LockTreeNode => {
    const s = sessions.get(pid)!;
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(pid);

    const childPids = (childrenMap.get(pid) ?? []).filter(
      (childPid) => !nextAncestors.has(childPid),
    );

    return {
      pid,
      state: s.state,
      isRootBlocker: isRoot,
      isIdleInTransaction: isIdleInTx(s.state),
      blockedByPids: [...s.blockedByPids],
      depth,
      waitDurationMs: s.waitDurationMs,
      lockMode: s.lockMode,
      relation: s.relation,
      queryPreview: s.queryPreview,
      applicationName: s.applicationName,
      user: s.user,
      children: childPids.map((childPid) =>
        buildNode(childPid, depth + 1, nextAncestors, false),
      ),
    };
  };

  const trees: LockTreeNode[] = rootBlockerPids.map((rootPid) =>
    buildNode(rootPid, 0, new Set(), true),
  );

  const blockedSessions = [...sessions.values()].filter(
    (s) => s.blockedByPids.length > 0,
  ).length;

  const idleInTransactionBlockerPids = [...sessions.values()]
    .filter(
      (s) =>
        isIdleInTx(s.state) && (childrenMap.get(s.pid)?.length ?? 0) > 0,
    )
    .map((s) => s.pid)
    .sort((a, b) => a - b);

  const maxDepth =
    trees.length > 0
      ? Math.max(...trees.map((tree) => computeTreeMaxDepth(tree)))
      : 0;

  const findings: DiagnosticFinding[] = [];
  const advisoryMitigations: string[] = [];

  for (const tree of trees) {
    const impacted = countDescendants(tree);
    findings.push({
      code: 'DBA-001',
      severity: impacted >= 2 ? 'critical' : 'warning',
      category: 'locks',
      title: `Root blocker PID ${tree.pid} blocking ${impacted} session(s)`,
      summary: `Session ${tree.pid} (${tree.state}) is holding lock${
        tree.relation ? ` on ${tree.relation}` : ''
      } and blocking ${impacted} downstream session(s).`,
      details: {
        pid: tree.pid,
        state: tree.state,
        impactedSessions: impacted,
        relation: tree.relation,
        lockMode: tree.lockMode,
        queryPreview: tree.queryPreview,
      },
      remediation:
        engine === 'postgresql'
          ? `Inspect PID ${tree.pid} transaction duration and locks before any manual intervention; set lock_timeout on callers to fail fast.`
          : `Inspect MySQL thread ${tree.pid} in performance_schema.threads and innodb_trx before taking manual action.`,
      advisorySql:
        engine === 'postgresql'
          ? `SELECT pid, usename, state, now() - xact_start AS xact_age, query FROM pg_stat_activity WHERE pid = ${tree.pid};`
          : `SELECT trx_id, trx_mysql_thread_id, trx_started, trx_query FROM information_schema.innodb_trx WHERE trx_mysql_thread_id = ${tree.pid};`,
    });
  }

  for (const pid of idleInTransactionBlockerPids) {
    const s = sessions.get(pid)!;
    const impacted = childrenMap.get(pid)?.length ?? 0;
    findings.push({
      code: 'DBA-002',
      severity: 'critical',
      category: 'locks',
      title: `Idle-in-transaction blocker PID ${pid}`,
      summary: `Session ${pid} is "${s.state}" while directly blocking ${impacted} session(s); application code likely forgot to COMMIT or ROLLBACK.`,
      details: {
        pid,
        state: s.state,
        directlyBlocked: impacted,
        applicationName: s.applicationName,
        relation: s.relation,
      },
      remediation:
        'Audit transaction boundaries in application code so connections never sit idle mid-transaction, and configure idle_in_transaction_session_timeout.',
      advisorySql:
        engine === 'postgresql'
          ? "SHOW idle_in_transaction_session_timeout; -- Advisory: consider setting e.g. '30s' in postgresql.conf"
          : 'SHOW VARIABLES LIKE "innodb_lock_wait_timeout";',
    });
  }

  for (const cycle of cycles) {
    findings.push({
      code: 'DBA-003',
      severity: 'critical',
      category: 'locks',
      title: `Circular lock wait cycle detected (${cycle.pids.join(' -> ')})`,
      summary: `Sessions [${cycle.pids.join(', ')}] form a circular wait dependency that triggers deadlock detection.`,
      details: {
        cyclePids: cycle.pids,
      },
      remediation:
        'Enforce consistent lock acquisition ordering across transactions touching the same tables/rows.',
    });
  }

  if (maxDepth >= 3) {
    findings.push({
      code: 'DBA-004',
      severity: 'warning',
      category: 'locks',
      title: `Deep lock cascade detected (depth ${maxDepth})`,
      summary: `Blocking chain reaches depth ${maxDepth}, increasing queue latency and connection pool exhaustion risk.`,
      details: {
        maxDepth,
        rootBlockerPids,
      },
      remediation:
        'Use shorter transactions, non-blocking index creation (CONCURRENTLY), and bounded lock_timeout settings.',
    });
  }

  if (rootBlockerPids.length > 0) {
    advisoryMitigations.push(
      `Inspect root blocker session(s) [${rootBlockerPids.join(', ')}] with read-only pg_stat_activity / innodb_trx queries before considering manual cancellation.`,
    );
  }
  if (idleInTransactionBlockerPids.length > 0) {
    advisoryMitigations.push(
      `Fix open client transactions on PID(s) [${idleInTransactionBlockerPids.join(', ')}] and enable idle_in_transaction_session_timeout.`,
    );
  }
  if (cycles.length > 0) {
    advisoryMitigations.push(
      'Standardize row/table lock acquisition order in concurrent write paths to eliminate circular lock waits.',
    );
  }
  if (maxDepth >= 3) {
    advisoryMitigations.push(
      'Configure statement_timeout and lock_timeout on OLTP workloads to prevent cascading lock queues.',
    );
  }

  return {
    engine,
    totalSessions: sessions.size,
    blockedSessions,
    rootBlockerPids,
    idleInTransactionBlockerPids,
    cycles,
    maxDepth,
    trees,
    findings,
    advisoryMitigations,
  };
}
