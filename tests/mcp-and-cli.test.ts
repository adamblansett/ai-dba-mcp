import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import {
  MCP_TOOL_NAMES,
  createAiDbaMcpServer,
  runMcpTool,
} from '../src/mcp/server.js';

describe('MCP tools and CLI commands', () => {
  it('registers all four required MCP tools', () => {
    expect(MCP_TOOL_NAMES).toEqual([
      'triage_incident_snapshot',
      'analyze_query_plan',
      'inspect_lock_tree',
      'audit_index_health',
    ]);
    const server = createAiDbaMcpServer();
    expect(server).toBeDefined();
  });

  it('executes triage_incident_snapshot in json and markdown formats', async () => {
    const snapshot = JSON.parse(
      readFileSync(
        resolve(process.cwd(), 'fixtures/incident-snapshot.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;

    const jsonRes = await runMcpTool('triage_incident_snapshot', {
      snapshot,
      format: 'json',
    });
    expect(jsonRes.isError).toBeUndefined();
    const parsed = JSON.parse(jsonRes.content[0]!.text) as { status: string };
    expect(parsed.status).toBe('critical');

    const mdRes = await runMcpTool('triage_incident_snapshot', {
      snapshot,
      format: 'markdown',
    });
    expect(mdRes.content[0]!.text).toContain('# AI DBA Incident Triage Report');
  });

  it('executes analyze_query_plan, inspect_lock_tree, and audit_index_health tools', async () => {
    const plan = JSON.parse(
      readFileSync(
        resolve(process.cwd(), 'fixtures/pg-seqscan-plan.json'),
        'utf8',
      ),
    ) as unknown;
    const locks = JSON.parse(
      readFileSync(
        resolve(process.cwd(), 'fixtures/pg-lock-storm.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
    const catalog = JSON.parse(
      readFileSync(resolve(process.cwd(), 'fixtures/index-bloat.json'), 'utf8'),
    ) as Record<string, unknown>;

    const planRes = await runMcpTool('analyze_query_plan', { plan });
    expect(planRes.isError).toBeUndefined();
    expect(JSON.parse(planRes.content[0]!.text).overallBottleneckScore).toBeGreaterThan(50);

    const lockRes = await runMcpTool('inspect_lock_tree', { snapshot: locks });
    expect(lockRes.isError).toBeUndefined();
    expect(JSON.parse(lockRes.content[0]!.text).rootBlockerPids).toEqual([4101]);

    const idxRes = await runMcpTool('audit_index_health', { catalog });
    expect(idxRes.isError).toBeUndefined();
    expect(JSON.parse(idxRes.content[0]!.text).duplicatePairs).toHaveLength(2);
  });

  it('returns structured MCP error response on invalid tool input', async () => {
    const res = await runMcpTool('analyze_query_plan', { plan: { bad: true } });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('Unrecognized query plan JSON');
  });

  it('runs CLI analyze-plan, triage, audit-indexes, and mcp commands cleanly', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const startMcp = vi.fn(async () => {});

    const io = {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
      startMcp,
    };

    expect(
      await runCli(['analyze-plan', 'fixtures/pg-seqscan-plan.json', '--format', 'json'], io),
    ).toBe(0);
    expect(JSON.parse(out.pop()!).engine).toBe('postgresql');

    expect(
      await runCli(['triage', '--snapshot', 'fixtures/incident-snapshot.json'], io),
    ).toBe(0);
    expect(out.pop()!).toContain('AI DBA Incident Triage Report');

    expect(
      await runCli(['audit-indexes', 'fixtures/index-bloat.json', '--format=json'], io),
    ).toBe(0);
    expect(JSON.parse(out.pop()!).unusedIndexes).toHaveLength(1);

    expect(await runCli(['mcp'], io)).toBe(0);
    expect(startMcp).toHaveBeenCalledTimes(1);
    expect(err).toHaveLength(0);
  });

  it('returns exit code 1 on missing args or unknown CLI command', async () => {
    const err: string[] = [];
    const io = {
      stdout: () => {},
      stderr: (text: string) => err.push(text),
    };

    expect(await runCli(['analyze-plan'], io)).toBe(1);
    expect(await runCli(['triage'], io)).toBe(1);
    expect(await runCli(['unknown-cmd'], io)).toBe(1);
    expect(err).toHaveLength(3);
  });
});
