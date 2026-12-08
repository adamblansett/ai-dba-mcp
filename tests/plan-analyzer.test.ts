import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeQueryPlan } from '../src/analyzers/plan-analyzer.js';

describe('plan-analyzer', () => {
  it('diagnoses Seq Scan, Nested Loop explosion, Disk Sort, Stats Drift, and Buffer Reads on fixture', () => {
    const raw = readFileSync(
      resolve(process.cwd(), 'fixtures/pg-seqscan-plan.json'),
      'utf8',
    );
    const plan = JSON.parse(raw) as unknown;
    const result = analyzeQueryPlan(plan);

    expect(result.engine).toBe('postgresql');
    expect(result.executionTimeMs).toBeCloseTo(941.62);
    expect(result.overallBottleneckScore).toBeGreaterThanOrEqual(70);

    const codes = new Set(result.findings.map((f) => f.code));
    expect(codes.has('DBA-005')).toBe(true);
    expect(codes.has('DBA-006')).toBe(true);
    expect(codes.has('DBA-007')).toBe(true);
    expect(codes.has('DBA-008')).toBe(true);
    expect(codes.has('DBA-009')).toBe(true);
  });

  it('detects Hash Join multi-batch spills', () => {
    const result = analyzeQueryPlan({
      Plan: {
        'Node Type': 'Hash Join',
        'Plan Rows': 1000,
        'Actual Rows': 1000,
        'Actual Loops': 1,
        Plans: [
          {
            'Node Type': 'Hash',
            'Hash Batches': 8,
            'Original Hash Batches': 1,
            'Peak Memory Usage': 65536,
          },
        ],
      },
    });

    expect(result.findings.some((f) => f.code === 'DBA-007')).toBe(true);
  });

  it('parses MySQL EXPLAIN FORMAT=JSON plans with full scans and filesort', () => {
    const result = analyzeQueryPlan({
      query_block: {
        select_id: 1,
        cost_info: { query_cost: '4820.50' },
        ordering_operation: {
          using_filesort: true,
          using_temporary_table: true,
          table: {
            table_name: 'audit_events',
            access_type: 'ALL',
            rows_examined_per_scan: 75000,
            attached_condition: "(`audit_events`.`kind` = 'login')",
          },
        },
      },
    });

    expect(result.engine).toBe('mysql');
    expect(result.totalEstimatedCost).toBe(4820.5);
    const codes = result.findings.map((f) => f.code);
    expect(codes).toContain('DBA-005');
    expect(codes).toContain('DBA-007');
  });

  it('returns zero bottlenecks for a healthy indexed plan', () => {
    const result = analyzeQueryPlan([
      {
        Plan: {
          'Node Type': 'Index Scan',
          'Relation Name': 'users',
          'Index Name': 'users_pkey',
          'Plan Rows': 1,
          'Actual Rows': 1,
          'Actual Loops': 1,
          'Shared Hit Blocks': 4,
          'Shared Read Blocks': 0,
        },
        'Execution Time': 0.14,
      },
    ]);

    expect(result.overallBottleneckScore).toBe(0);
    expect(result.findings).toHaveLength(0);
  });

  it('respects custom threshold options', () => {
    const result = analyzeQueryPlan(
      {
        Plan: {
          'Node Type': 'Seq Scan',
          'Relation Name': 'small_lookup',
          'Plan Rows': 600,
          'Actual Rows': 600,
        },
      },
      { seqScanRowThreshold: 500 },
    );

    expect(result.findings.some((f) => f.code === 'DBA-005')).toBe(true);
  });

  it('throws a clear error on unrecognized plan JSON', () => {
    expect(() => analyzeQueryPlan({ hello: 'world' })).toThrow(
      /Unrecognized query plan JSON/,
    );
  });

  it('detects overestimated planner statistics when actual rows are much smaller than plan rows', () => {
    const result = analyzeQueryPlan({
      Plan: {
        'Node Type': 'Index Scan',
        'Relation Name': 'invoices',
        'Plan Rows': 50000,
        'Actual Rows': 20,
        'Actual Loops': 1,
      },
    });

    expect(result.findings.some((f) => f.code === 'DBA-008')).toBe(true);
  });

  it('detects DBA-007 on MySQL grouping_operation temporary table without full scan', () => {
    const result = analyzeQueryPlan({
      query_block: {
        select_id: 1,
        grouping_operation: {
          using_temporary_table: true,
          nested_loop: [
            {
              table: {
                table_name: 'line_items',
                access_type: 'ref',
                rows_examined_per_scan: 120,
              },
            },
          ],
        },
      },
    });

    expect(result.engine).toBe('mysql');
    expect(result.findings.some((f) => f.code === 'DBA-007')).toBe(true);
  });
});
