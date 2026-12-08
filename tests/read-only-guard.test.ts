import { describe, expect, it, vi } from 'vitest';
import {
  ReadOnlyViolationError,
  assertReadOnlyQuery,
  createReadOnlyAdapter,
  isReadOnlyQuery,
} from '../src/guard/read-only-guard.js';

describe('read-only query guard', () => {
  it('allows plain SELECT, EXPLAIN, SHOW, and WITH CTE queries', () => {
    expect(() =>
      assertReadOnlyQuery('SELECT pid, state FROM pg_stat_activity;'),
    ).not.toThrow();
    expect(() =>
      assertReadOnlyQuery('EXPLAIN (FORMAT JSON) SELECT * FROM orders'),
    ).not.toThrow();
    expect(() =>
      assertReadOnlyQuery('SHOW max_connections'),
    ).not.toThrow();
    expect(() =>
      assertReadOnlyQuery(
        'WITH active AS (SELECT pid FROM pg_stat_activity) SELECT * FROM active',
      ),
    ).not.toThrow();
  });

  it('ignores mutation keywords inside string literals and quoted identifiers', () => {
    expect(
      isReadOnlyQuery(
        `SELECT 'DROP TABLE users; DELETE FROM orders' AS note, "update_count" FROM audit_logs`,
      ),
    ).toBe(true);
    expect(
      isReadOnlyQuery(`SELECT $$INSERT INTO foo VALUES (1)$$ AS sample`),
    ).toBe(true);
  });

  it('rejects empty or comment-only queries', () => {
    expect(() => assertReadOnlyQuery('')).toThrow(ReadOnlyViolationError);
    expect(() => assertReadOnlyQuery('   -- just a comment\n/* block */')).toThrow(
      ReadOnlyViolationError,
    );
  });

  it('rejects DML and DDL statements', () => {
    const mutations = [
      'INSERT INTO orders (id) VALUES (1)',
      'UPDATE orders SET status = \'paid\' WHERE id = 1',
      'DELETE FROM orders WHERE id = 1',
      'DROP TABLE orders',
      'ALTER TABLE orders ADD COLUMN foo text',
      'TRUNCATE TABLE orders',
      'CREATE INDEX idx_foo ON orders(id)',
      'GRANT ALL ON orders TO public',
      'VACUUM FULL orders',
    ];

    for (const sql of mutations) {
      expect(() => assertReadOnlyQuery(sql)).toThrow(ReadOnlyViolationError);
    }
  });

  it('rejects comment-obfuscated mutations and multi-statement SQL injection', () => {
    expect(() =>
      assertReadOnlyQuery('/* safe? */ DELETE FROM sessions'),
    ).toThrow(ReadOnlyViolationError);
    expect(() =>
      assertReadOnlyQuery('SELECT 1; DROP TABLE users;'),
    ).toThrow(ReadOnlyViolationError);
    expect(() =>
      assertReadOnlyQuery('WITH c AS (DELETE FROM orders RETURNING *) SELECT * FROM c'),
    ).toThrow(ReadOnlyViolationError);
  });

  it('rejects SELECT ... FOR UPDATE and SELECT ... INTO', () => {
    expect(() =>
      assertReadOnlyQuery('SELECT * FROM orders WHERE id = 1 FOR UPDATE'),
    ).toThrow(ReadOnlyViolationError);
    expect(() =>
      assertReadOnlyQuery('SELECT * FROM orders WHERE id = 1 FOR SHARE'),
    ).toThrow(ReadOnlyViolationError);
    expect(() =>
      assertReadOnlyQuery('SELECT * INTO backup_orders FROM orders'),
    ).toThrow(ReadOnlyViolationError);
  });

  it('rejects administrative/termination functions like pg_terminate_backend', () => {
    expect(() =>
      assertReadOnlyQuery('SELECT pg_terminate_backend(4101)'),
    ).toThrow(ReadOnlyViolationError);
    expect(() =>
      assertReadOnlyQuery('SELECT pg_cancel_backend(4101)'),
    ).toThrow(ReadOnlyViolationError);
    expect(() =>
      assertReadOnlyQuery("SELECT set_config('work_mem', '256MB', false)"),
    ).toThrow(ReadOnlyViolationError);
  });

  it('enforces the guard at the adapter boundary before invoking inner query', async () => {
    const innerQuery = vi.fn(
      async (): Promise<Record<string, unknown>[]> => [{ ok: 1 }],
    );
    const adapter = createReadOnlyAdapter({
      query: async <T = Record<string, unknown>>(
        _sql: string,
        _params?: readonly unknown[],
      ): Promise<T[]> => {
        void _sql;
        void _params;
        return (await innerQuery()) as unknown as T[];
      },
    });

    const rows = await adapter.query('SELECT 1 AS ok');
    expect(rows).toEqual([{ ok: 1 }]);
    expect(innerQuery).toHaveBeenCalledTimes(1);

    await expect(
      adapter.query('DELETE FROM orders WHERE id = 1'),
    ).rejects.toThrow(ReadOnlyViolationError);
    expect(innerQuery).toHaveBeenCalledTimes(1);
  });

  it('rejects SHOW/EXPLAIN followed by stacked statements or LOCK clauses', () => {
    expect(() =>
      assertReadOnlyQuery('SHOW all; SET work_mem = "1GB"'),
    ).toThrow(ReadOnlyViolationError);
    expect(() =>
      assertReadOnlyQuery('SELECT * FROM orders FOR KEY SHARE'),
    ).toThrow(ReadOnlyViolationError);
    expect(() =>
      assertReadOnlyQuery('SELECT * FROM orders WHERE note = $$unterminated'),
    ).toThrow(ReadOnlyViolationError);
  });

  it('allows single trailing semicolon and hash comments in MySQL SHOW queries', () => {
    expect(
      isReadOnlyQuery('# diagnostic check\nSHOW ENGINE INNODB STATUS;  '),
    ).toBe(true);
  });
});
