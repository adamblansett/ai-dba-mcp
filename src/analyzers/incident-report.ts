import { auditIndexHealth } from './index-health.js';
import { analyzeLockTree } from './lock-tree.js';
import { analyzeQueryPlan } from './plan-analyzer.js';
import type {
  DiagnosticFinding,
  IncidentReport,
  IncidentSnapshot,
  LockTreeNode,
  Severity,
} from '../types.js';

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

function renderLockTreeAscii(nodes: LockTreeNode[], prefix = ''): string[] {
  const lines: string[] = [];
  nodes.forEach((node, index) => {
    const isLast = index === nodes.length - 1;
    const connector = node.depth === 0 ? '' : isLast ? '└── ' : '├── ';
    const tags: string[] = [node.state];
    if (node.isRootBlocker) tags.push('ROOT');
    if (node.isIdleInTransaction) tags.push('IDLE_IN_TX');
    if (node.lockMode) tags.push(node.lockMode);
    if (node.relation) tags.push(node.relation);

    lines.push(
      `${prefix}${connector}PID ${node.pid} [${tags.join(' | ')}]${node.queryPreview ? ` :: ${node.queryPreview}` : ''}`,
    );

    const childPrefix =
      node.depth === 0 ? '  ' : `${prefix}${isLast ? '    ' : '│   '}`;
    if (node.children.length > 0) {
      lines.push(...renderLockTreeAscii(node.children, childPrefix));
    }
  });
  return lines;
}

/**
 * Generates a unified JSON incident triage report across lock contention,
 * query execution plans, and index health metadata.
 */
export function generateIncidentReport(snapshot: IncidentSnapshot): IncidentReport {
  const engine =
    snapshot.engine ??
    snapshot.locks?.engine ??
    snapshot.indexHealth?.engine ??
    'postgresql';

  const locks = snapshot.locks
    ? analyzeLockTree({ ...snapshot.locks, engine: snapshot.locks.engine ?? engine })
    : undefined;

  const plan = snapshot.plan ? analyzeQueryPlan(snapshot.plan) : undefined;

  const indexHealth = snapshot.indexHealth
    ? auditIndexHealth({
        ...snapshot.indexHealth,
        engine: snapshot.indexHealth.engine ?? engine,
      })
    : undefined;

  const findings: DiagnosticFinding[] = [
    ...(locks?.findings ?? []),
    ...(plan?.findings ?? []),
    ...(indexHealth?.findings ?? []),
  ].sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    return a.code.localeCompare(b.code);
  });

  const critical = findings.filter((f) => f.severity === 'critical').length;
  const warning = findings.filter((f) => f.severity === 'warning').length;
  const info = findings.filter((f) => f.severity === 'info').length;

  const penalty = critical * 25 + warning * 10 + info * 3;
  const healthScore = Math.max(0, 100 - penalty);

  const status: IncidentReport['status'] =
    critical > 0 || healthScore < 50
      ? 'critical'
      : warning > 0 || healthScore < 85
        ? 'degraded'
        : 'healthy';

  const summaryParts: string[] = [];
  if (locks && locks.rootBlockerPids.length > 0) {
    summaryParts.push(
      `${locks.blockedSessions} session(s) blocked by root PID(s) [${locks.rootBlockerPids.join(', ')}]`,
    );
  }
  if (locks && locks.cycles.length > 0) {
    summaryParts.push(`${locks.cycles.length} lock wait cycle(s) detected`);
  }
  if (plan && plan.bottlenecks.length > 0) {
    const top = plan.bottlenecks[0]!;
    summaryParts.push(
      `top plan bottleneck ${top.ruleCode} (${top.nodeType}, score ${top.score}/100)`,
    );
  }
  if (indexHealth && indexHealth.findings.length > 0) {
    summaryParts.push(
      `${indexHealth.duplicatePairs.length} redundant, ${indexHealth.unusedIndexes.length} unused, and ${indexHealth.missingForeignKeyIndexes.length} missing FK index(es)`,
    );
  }

  const rootCauseSummary =
    summaryParts.length > 0
      ? `Detected ${findings.length} finding(s): ${summaryParts.join('; ')}.`
      : 'No critical lock contention, query plan bottlenecks, or index anomalies detected.';

  const remediationSet = new Set<string>();
  for (const step of locks?.advisoryMitigations ?? []) {
    remediationSet.add(step);
  }
  for (const finding of findings) {
    remediationSet.add(finding.remediation);
  }

  return {
    incidentId: snapshot.incidentId ?? 'incident-snapshot',
    capturedAt:
      snapshot.capturedAt ??
      snapshot.locks?.capturedAt ??
      'snapshot-offline',
    engine: plan?.engine ?? engine,
    status,
    healthScore,
    rootCauseSummary,
    counts: {
      critical,
      warning,
      info,
      total: findings.length,
    },
    findings,
    advisoryRemediations: [...remediationSet],
    locks,
    plan,
    indexHealth,
  };
}

/**
 * Formats an IncidentReport as crisp, review-ready Markdown.
 */
export function formatIncidentReportMarkdown(report: IncidentReport): string {
  const lines: string[] = [
    `# AI DBA Incident Triage Report (${report.incidentId})`,
    '',
    `- **Engine:** ${report.engine}`,
    `- **Status:** ${report.status.toUpperCase()} (Health Score: ${report.healthScore}/100)`,
    `- **Captured At:** ${report.capturedAt}`,
    `- **Findings:** ${report.counts.critical} critical, ${report.counts.warning} warning, ${report.counts.info} info`,
    '',
    '## Root-Cause Summary',
    '',
    report.rootCauseSummary,
    '',
  ];

  if (report.locks && report.locks.trees.length > 0) {
    lines.push('## Lock Blocking Tree', '', '```text');
    lines.push(...renderLockTreeAscii(report.locks.trees));
    lines.push('```', '');
  }

  if (report.findings.length > 0) {
    lines.push('## Findings', '');
    lines.push('| Code | Severity | Category | Title | Summary |');
    lines.push('| :--- | :--- | :--- | :--- | :--- |');
    for (const f of report.findings) {
      lines.push(
        `| ${f.code} | ${f.severity} | ${f.category} | ${f.title.replace(/\|/g, '\\|')} | ${f.summary.replace(/\|/g, '\\|')} |`,
      );
    }
    lines.push('');
  }

  if (report.advisoryRemediations.length > 0) {
    lines.push('## Non-Destructive Advisory Remediations', '');
    report.advisoryRemediations.forEach((step, idx) => {
      lines.push(`${idx + 1}. ${step}`);
    });
    lines.push('');
  }

  const sqlSuggestions = report.findings
    .map((f) => f.advisorySql)
    .filter((sql): sql is string => Boolean(sql));

  if (sqlSuggestions.length > 0) {
    lines.push('## Advisory SQL Reference', '', '```sql');
    lines.push(...sqlSuggestions);
    lines.push('```', '');
  }

  return lines.join('\n');
}
