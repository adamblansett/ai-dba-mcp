import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeLockTree } from '../src/analyzers/lock-tree.js';
import type { LockSnapshotInput } from '../src/types.js';

describe('lock-tree analyzer', () => {
  it('builds a multi-level PostgreSQL blocking tree from pg-lock-storm fixture', () => {
    const raw = readFileSync(
      resolve(process.cwd(), 'fixtures/pg-lock-storm.json'),
      'utf8',
    );
    const snapshot = JSON.parse(raw) as LockSnapshotInput;
    const analysis = analyzeLockTree(snapshot);

    expect(analysis.engine).toBe('postgresql');
    expect(analysis.rootBlockerPids).toEqual([4101]);
    expect(analysis.idleInTransactionBlockerPids).toEqual([4101]);
    expect(analysis.blockedSessions).toBe(3);
    expect(analysis.maxDepth).toBe(3);
    expect(analysis.cycles).toHaveLength(0);

    const codes = analysis.findings.map((f) => f.code);
    expect(codes).toContain('DBA-001');
    expect(codes).toContain('DBA-002');
    expect(codes).toContain('DBA-004');
    expect(analysis.advisoryMitigations.length).toBeGreaterThan(0);
  });

  it('detects circular lock wait cycles without infinite recursion', () => {
    const analysis = analyzeLockTree({
      engine: 'postgresql',
      sessions: [
        { pid: 101, state: 'active', blockedByPids: [102], relation: 'accounts' },
        { pid: 102, state: 'active', blockedByPids: [103], relation: 'ledger' },
        { pid: 103, state: 'active', blockedByPids: [101], relation: 'accounts' },
      ],
    });

    expect(analysis.cycles).toHaveLength(1);
    // Blocking edges: 101 -> 103 -> 102 -> 101
    expect(analysis.cycles[0]?.pids).toEqual([101, 103, 102]);
    expect(analysis.findings.some((f) => f.code === 'DBA-003')).toBe(true);
  });

  it('supports MySQL performance_schema.data_locks snapshots', () => {
    const analysis = analyzeLockTree({
      engine: 'mysql',
      dataLocks: [
        {
          requestingThreadId: 502,
          blockingThreadId: 501,
          lockMode: 'X',
          objectSchema: 'billing',
          objectName: 'invoices',
          requestingQuery: 'UPDATE invoices SET status = "paid" WHERE id = 10',
          blockingQuery: 'UPDATE invoices SET amount = 99 WHERE id = 10',
          waitTimeMs: 14000,
        },
        {
          requestingThreadId: 503,
          blockingThreadId: 501,
          lockMode: 'X',
          objectSchema: 'billing',
          objectName: 'invoices',
          waitTimeMs: 9000,
        },
      ],
    });

    expect(analysis.engine).toBe('mysql');
    expect(analysis.rootBlockerPids).toEqual([501]);
    expect(analysis.blockedSessions).toBe(2);
    expect(analysis.trees[0]?.children.map((c) => c.pid)).toEqual([502, 503]);
  });

  it('handles reverse blockingPids edges and empty lock snapshots cleanly', () => {
    const empty = analyzeLockTree({ engine: 'postgresql', sessions: [] });
    expect(empty.totalSessions).toBe(0);
    expect(empty.findings).toHaveLength(0);

    const reverse = analyzeLockTree({
      sessions: [
        { pid: 10, state: 'active', blockingPids: [20, 30] },
        { pid: 20, state: 'active' },
      ],
    });
    expect(reverse.rootBlockerPids).toEqual([10]);
    expect(reverse.blockedSessions).toBe(2);
  });

  it('never suggests destructive pg_terminate_backend in advisory SQL', () => {
    const analysis = analyzeLockTree({
      sessions: [
        { pid: 900, state: 'idle in transaction', blockedByPids: [] },
        { pid: 901, state: 'active', blockedByPids: [900] },
      ],
    });

    for (const finding of analysis.findings) {
      expect(finding.advisorySql ?? '').not.toMatch(/pg_terminate_backend/i);
      expect(finding.advisorySql ?? '').not.toMatch(/\bKILL\b/i);
    }
  });

  it('synthesizes missing root blocker records when only blockedByPids references them', () => {
    const analysis = analyzeLockTree({
      engine: 'postgresql',
      sessions: [
        { pid: 702, state: 'active', blockedByPids: [701], durationMs: 5000 },
        { pid: 703, state: 'active', blockedByPids: [701], durationMs: 4200 },
      ],
    });

    expect(analysis.rootBlockerPids).toEqual([701]);
    expect(analysis.totalSessions).toBe(3);
    expect(analysis.trees[0]?.children.map((c) => c.pid)).toEqual([702, 703]);
  });

  it('flags DBA-001 as warning when only 1 session is blocked', () => {
    const analysis = analyzeLockTree({
      engine: 'postgresql',
      sessions: [
        { pid: 801, state: 'active', blockedByPids: [] },
        { pid: 802, state: 'active', blockedByPids: [801] },
      ],
    });

    const dba001 = analysis.findings.find((f) => f.code === 'DBA-001');
    expect(dba001?.severity).toBe('warning');
  });
});
