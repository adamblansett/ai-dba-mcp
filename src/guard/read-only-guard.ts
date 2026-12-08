export class ReadOnlyViolationError extends Error {
  public readonly code = 'READ_ONLY_VIOLATION';
  public readonly reason: string;

  constructor(reason: string) {
    super(`Read-only guard rejected query: ${reason}`);
    this.name = 'ReadOnlyViolationError';
    this.reason = reason;
  }
}

export interface ReadOnlyQueryAdapter {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<T[]>;
}

const ALLOWED_LEADING_KEYWORDS = new Set(['SELECT', 'EXPLAIN', 'SHOW', 'WITH']);

const FORBIDDEN_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'UPSERT',
  'REPLACE',
  'DROP',
  'ALTER',
  'CREATE',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'VACUUM',
  'REINDEX',
  'CLUSTER',
  'LOCK',
  'SET',
  'RESET',
  'CALL',
  'DO',
  'EXECUTE',
  'EXEC',
  'PREPARE',
  'DEALLOCATE',
  'COPY',
  'BEGIN',
  'START',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'KILL',
  'FLUSH',
  'PURGE',
  'RENAME',
  'LOAD',
  'IMPORT',
  'EXPORT',
  'COMMENT',
  'DISCARD',
  'REASSIGN',
  'SECURITY',
  'REFRESH',
  'ANALYZE',
]);

const FORBIDDEN_FUNCTIONS = new Set([
  'pg_terminate_backend',
  'pg_cancel_backend',
  'pg_reload_conf',
  'pg_rotate_logfile',
  'set_config',
  'lo_import',
  'lo_export',
  'lo_unlink',
  'dblink_exec',
]);

/**
 * Replaces SQL comments and quoted literals with whitespace/safe tokens so
 * lexical checks cannot be tricked by comments or fail on harmless string literals.
 */
export function stripCommentsAndLiterals(sql: string): string {
  let out = '';
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i] ?? '';
    const next = sql[i + 1] ?? '';

    // Single-line comment --
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') {
        i += 1;
      }
      out += ' ';
      continue;
    }

    // Hash comment # (MySQL)
    if (ch === '#') {
      i += 1;
      while (i < len && sql[i] !== '\n') {
        i += 1;
      }
      out += ' ';
      continue;
    }

    // Block comment /* ... */ (supports nesting)
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += ' ';
      continue;
    }

    // Single-quoted string literal '...'
    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (sql[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += ' __STR__ ';
      continue;
    }

    // Double-quoted identifier "..."
    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      out += ' __IDENT__ ';
      continue;
    }

    // Backtick-quoted identifier `...`
    if (ch === '`') {
      i += 1;
      while (i < len) {
        if (sql[i] === '`' && sql[i + 1] === '`') {
          i += 2;
          continue;
        }
        if (sql[i] === '`') {
          i += 1;
          break;
        }
        i += 1;
      }
      out += ' __IDENT__ ';
      continue;
    }

    // PostgreSQL dollar-quoted literal $tag$...$tag$
    if (ch === '$') {
      const rest = sql.slice(i);
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest);
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIndex = sql.indexOf(tag, i + tag.length);
        if (closeIndex !== -1) {
          i = closeIndex + tag.length;
          out += ' __STR__ ';
          continue;
        }
        throw new ReadOnlyViolationError('Unterminated dollar-quoted string literal.');
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Validates that a SQL string is strictly read-only (`SELECT`, `EXPLAIN`, `SHOW`, `WITH`)
 * and contains no mutations, multi-statement chaining, locking clauses, or admin calls.
 */
export function assertReadOnlyQuery(sql: string): string {
  if (typeof sql !== 'string' || sql.trim().length === 0) {
    throw new ReadOnlyViolationError('SQL query must be a non-empty string.');
  }

  const sanitized = stripCommentsAndLiterals(sql).trim();
  if (sanitized.length === 0) {
    throw new ReadOnlyViolationError('SQL query contains only comments or whitespace.');
  }

  // Strip a single optional trailing semicolon, then reject any remaining semicolon.
  const withoutTrailingSemi = sanitized.replace(/;\s*$/, '');
  if (withoutTrailingSemi.includes(';')) {
    throw new ReadOnlyViolationError(
      'Multi-statement SQL is prohibited in read-only mode.',
    );
  }

  const tokens = withoutTrailingSemi
    .split(/[^A-Za-z0-9_$]+/)
    .filter((token) => token.length > 0);

  if (tokens.length === 0) {
    throw new ReadOnlyViolationError('No executable SQL tokens found.');
  }

  const firstKeyword = (tokens[0] ?? '').toUpperCase();
  if (!ALLOWED_LEADING_KEYWORDS.has(firstKeyword)) {
    throw new ReadOnlyViolationError(
      `Leading statement "${firstKeyword}" is not allowed; only SELECT, EXPLAIN, SHOW, or WITH are permitted.`,
    );
  }

  for (const rawToken of tokens) {
    const upper = rawToken.toUpperCase();
    if (FORBIDDEN_KEYWORDS.has(upper)) {
      // Allow EXPLAIN ANALYZE? Wait: EXPLAIN ANALYZE actually executes the underlying query!
      // For safety, disallow ANALYZE inside live adapter queries unless parsed offline.
      throw new ReadOnlyViolationError(
        `Forbidden SQL keyword "${upper}" detected.`,
      );
    }

    const lower = rawToken.toLowerCase();
    if (FORBIDDEN_FUNCTIONS.has(lower)) {
      throw new ReadOnlyViolationError(
        `Forbidden administrative function "${lower}" detected.`,
      );
    }
  }

  // Reject row-locking SELECT clauses or SELECT ... INTO
  if (
    /\bFOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)\b/i.test(
      withoutTrailingSemi,
    )
  ) {
    throw new ReadOnlyViolationError(
      'Locking clause (FOR UPDATE / FOR SHARE) is prohibited in read-only mode.',
    );
  }

  if (/\bSELECT\b[\s\S]*\bINTO\b/i.test(withoutTrailingSemi)) {
    throw new ReadOnlyViolationError(
      'SELECT ... INTO is prohibited in read-only mode.',
    );
  }

  return sql;
}

export function isReadOnlyQuery(sql: string): boolean {
  try {
    assertReadOnlyQuery(sql);
    return true;
  } catch {
    return false;
  }
}

/**
 * Wraps any database query adapter so every query passes assertReadOnlyQuery
 * before touching the underlying driver.
 */
export function createReadOnlyAdapter(
  inner: ReadOnlyQueryAdapter,
): ReadOnlyQueryAdapter {
  return {
    async query<T = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<T[]> {
      assertReadOnlyQuery(sql);
      return inner.query<T>(sql, params);
    },
  };
}
