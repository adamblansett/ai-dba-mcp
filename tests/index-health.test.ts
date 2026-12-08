import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditIndexHealth } from '../src/analyzers/index-health.js';
import type { IndexHealthInput } from '../src/types.js';

describe('index-health auditor', () => {
  it('flags exact duplicates, left-prefix redundancies, unused indexes, and missing FK indexes in fixture', () => {
    const raw = readFileSync(
      resolve(process.cwd(), 'fixtures/index-bloat.json'),
      'utf8',
    );
    const input = JSON.parse(raw) as IndexHealthInput;
    const analysis = auditIndexHealth(input);

    expect(analysis.duplicatePairs).toHaveLength(2);
    const redundantNames = analysis.duplicatePairs.map((d) => d.redundantIndex);
    expect(redundantNames).toContain('idx_orders_tenant_created_dup');
    expect(redundantNames).toContain('idx_orders_tenant_only');

    expect(analysis.unusedIndexes.map((u) => u.name)).toEqual([
      'idx_orders_legacy_promo',
    ]);
    expect(analysis.missingForeignKeyIndexes.map((fk) => fk.constraintName)).toEqual([
      'fk_orders_customer_id',
    ]);
    expect(analysis.totalReclaimableBytes).toBe(
      33554432 + 12582912 + 8388608,
    );
  });

  it('does not treat partial or unique indexes as redundant with plain btree indexes', () => {
    const analysis = auditIndexHealth({
      indexes: [
        {
          table: 'users',
          name: 'idx_users_email_full',
          columns: ['email', 'tenant_id'],
          scans: 500,
          sizeBytes: 1024,
        },
        {
          table: 'users',
          name: 'uidx_users_email',
          columns: ['email'],
          isUnique: true,
          scans: 900,
          sizeBytes: 1024,
        },
        {
          table: 'users',
          name: 'idx_users_email_active',
          columns: ['email'],
          wherePredicate: 'deleted_at IS NULL',
          scans: 200,
          sizeBytes: 512,
        },
      ],
    });

    expect(analysis.duplicatePairs).toHaveLength(0);
    expect(analysis.findings).toHaveLength(0);
  });

  it('does not count partial indexes as covering a foreign key constraint', () => {
    const analysis = auditIndexHealth({
      indexes: [
        {
          table: 'invoices',
          name: 'idx_invoices_account_open',
          columns: ['account_id'],
          wherePredicate: "status = 'open'",
          scans: 100,
          sizeBytes: 4096,
        },
      ],
      foreignKeys: [
        {
          table: 'invoices',
          constraintName: 'fk_invoices_account',
          columns: ['account_id'],
          referencedTable: 'accounts',
          estimatedRows: 100000,
        },
      ],
    });

    expect(analysis.missingForeignKeyIndexes).toHaveLength(1);
    expect(analysis.findings[0]?.code).toBe('DBA-012');
    expect(analysis.findings[0]?.severity).toBe('critical');
  });

  it('generates MySQL-compatible advisory DDL when engine is mysql', () => {
    const analysis = auditIndexHealth({
      engine: 'mysql',
      indexes: [
        {
          table: 'payments',
          name: 'idx_a',
          columns: ['order_id'],
          scans: 10,
          sizeBytes: 1024,
        },
        {
          table: 'payments',
          name: 'idx_b',
          columns: ['order_id', 'created_at'],
          scans: 200,
          sizeBytes: 2048,
        },
      ],
      foreignKeys: [
        {
          table: 'payments',
          constraintName: 'fk_payments_user',
          columns: ['user_id'],
          referencedTable: 'users',
        },
      ],
    });

    const sqls = analysis.findings.map((f) => f.advisorySql ?? '').join('\n');
    expect(sqls).toContain('ALGORITHM=INPLACE, LOCK=NONE');
    expect(sqls).toContain('DROP INDEX `idx_a`');
  });

  it('treats a composite index leading with the FK column as covering the FK', () => {
    const analysis = auditIndexHealth({
      indexes: [
        {
          table: 'order_items',
          name: 'idx_order_items_order_created',
          columns: ['order_id', 'created_at'],
          scans: 1200,
          sizeBytes: 4096,
        },
      ],
      foreignKeys: [
        {
          table: 'order_items',
          constraintName: 'fk_order_items_order',
          columns: ['order_id'],
          referencedTable: 'orders',
        },
      ],
    });

    expect(analysis.missingForeignKeyIndexes).toHaveLength(0);
    expect(analysis.findings).toHaveLength(0);
  });
});
