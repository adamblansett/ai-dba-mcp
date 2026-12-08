import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatIncidentReportMarkdown,
  generateIncidentReport,
} from '../src/analyzers/incident-report.js';
import type { IncidentSnapshot } from '../src/types.js';

describe('incident-report generator', () => {
  it('combines lock, plan, and index diagnostics into a prioritized report', () => {
    const raw = readFileSync(
      resolve(process.cwd(), 'fixtures/incident-snapshot.json'),
      'utf8',
    );
    const snapshot = JSON.parse(raw) as IncidentSnapshot;
    const report = generateIncidentReport(snapshot);

    expect(report.incidentId).toBe('INC-2026-1208-01');
    expect(report.status).toBe('critical');
    expect(report.healthScore).toBeLessThan(50);
    expect(report.counts.critical).toBeGreaterThan(0);
    expect(report.findings[0]?.severity).toBe('critical');
    expect(report.advisoryRemediations.length).toBeGreaterThan(0);
  });

  it('formats Markdown output with ASCII lock tree and findings table', () => {
    const raw = readFileSync(
      resolve(process.cwd(), 'fixtures/incident-snapshot.json'),
      'utf8',
    );
    const report = generateIncidentReport(JSON.parse(raw) as IncidentSnapshot);
    const md = formatIncidentReportMarkdown(report);

    expect(md).toContain('# AI DBA Incident Triage Report (INC-2026-1208-01)');
    expect(md).toContain('## Lock Blocking Tree');
    expect(md).toContain('PID 4101');
    expect(md).toContain('| Code | Severity | Category | Title | Summary |');
  });

  it('reports healthy status and score 100 when no findings exist', () => {
    const report = generateIncidentReport({
      incidentId: 'INC-OK',
      locks: { sessions: [] },
      indexHealth: { indexes: [], foreignKeys: [] },
    });

    expect(report.status).toBe('healthy');
    expect(report.healthScore).toBe(100);
    expect(report.counts.total).toBe(0);
  });
});
