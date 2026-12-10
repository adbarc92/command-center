import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkGraphFile } from '../sessions/types';
import { WorkerLaneStore } from '../workers/store.svelte';
import type { QuotaStatus, WorkerReport } from '../workers/types';
import GraphPane from './GraphPane.svelte';
import { WorkGraphView } from './pane.svelte';
import type { GraphNode } from './parse';
import { buildNodeDispatch } from './workerDispatch';

afterEach(cleanup);

const SAMPLE_NODE: GraphNode = {
  id: 'O15a',
  title: 'Fenced untrusted worker lanes and quota pacing in Vantage',
  kind: 'task',
  status: 'todo',
  source: 'ROADMAP.md#O15',
  doneWhen: 'Dispatches fenced workers and enforces exit codes 0/1/2/3/75/124',
  verify: 'cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml',
  open: [],
  writes: ['cockpit/ui/src/lib/workers/', 'cockpit/ui/src-tauri/src/workers/'],
  layer: 1,
};

describe('buildNodeDispatch', () => {
  it('pre-populates mode, Opus 5.5 model, allowlist from writes, and checks from verify', () => {
    const req = buildNodeDispatch(SAMPLE_NODE, '/work/vantage-wt/o15a');
    expect(req.nodeId).toBe('O15a');
    expect(req.cwd).toBe('/work/vantage-wt/o15a');
    expect(req.mode).toBe('restricted');
    expect(req.model).toBe('claude-opus-5-5');
    expect(req.effort).toBe('high');
    expect(req.allow).toEqual(['cockpit/ui/src/lib/workers', 'cockpit/ui/src-tauri/src/workers']);
    expect(req.prompt).toContain('O15a');
    expect(req.prompt).toContain(SAMPLE_NODE.doneWhen);
  });
});

describe('GraphPane with WorkerLaneStore integration', () => {
  it('renders the quota pacing strip and allows dispatching a fenced worker on a task node', async () => {
    const quota: QuotaStatus = {
      ok: true,
      fiveHour: { utilization: 0.2, resetsAt: 1797000000, status: 'allowed' },
      sevenDay: { utilization: 0.68, resetsAt: 1797044400, status: 'allowed' },
      maxUtilization: 0.68,
      rejected: false,
      pacing: 'burn',
      exitCode: 0,
      wallS: 0.4,
      stderrTail: '',
    };
    const report: WorkerReport = {
      schema: 'claude-worker.report.v1',
      verdict: 'SCOPE_VIOLATION',
      exitCode: 3,
      mode: 'restricted',
      cwd: 'C:/work/alpha',
      model: 'claude-opus-5-5',
      effort: 'high',
      wallS: 4.1,
      timedOut: false,
      changedFiles: ['README.md'],
      headMoved: false,
      freeze: { ok: true, frozenFileCount: 2, violations: [] },
      scope: { ok: false, disallowed: ['README.md'] },
      checks: [],
      usage: null,
      untrustedWorkerOutput: 'done',
      stderrTail: '',
    };

    const workers = new WorkerLaneStore({
      workerQuota: vi.fn(async () => quota),
      workerDispatch: vi.fn(async () => report),
    });
    await workers.refreshQuota();

    const graphText = JSON.stringify({
      repo: 'alpha',
      nodes: [
        {
          id: 'T1',
          title: 'Build worker bridge',
          kind: 'task',
          status: 'todo',
          writes: ['src/workers/'],
          done_when: 'Worker bridge passes tests',
          verify: 'npm test',
        },
      ],
    });
    const view = new WorkGraphView(async (): Promise<WorkGraphFile> => ({ path: 'C:/work/alpha/docs/work-graph.json', text: graphText }));
    await view.load('C:/work/alpha');

    render(GraphPane, {
      props: { view, open: true, ontoggle: () => {}, workers },
    });

    // Quota pacing strip shows 68% and Burn band
    const quotaStrip = screen.getByTestId('worker-quota-strip');
    expect(quotaStrip.textContent).toMatch(/68%/);
    expect(quotaStrip.textContent).toMatch(/burn/i);

    // Open the fenced worker drawer for node T1 and dispatch
    const openBtn = screen.getByTestId('worker-open-T1');
    await fireEvent.click(openBtn);
    const dispatchBtn = screen.getByTestId('worker-dispatch-submit');
    await fireEvent.click(dispatchBtn);

    // AC-2: SCOPE_VIOLATION verdict and exact disallowed path surface in the panel
    const panel = await screen.findByTestId('worker-dispatch-panel');
    expect(panel.textContent).toMatch(/SCOPE_VIOLATION/i);
    expect(panel.textContent).toContain('README.md');
  });

  it('escapes bidi and control characters in untrusted worker output and stderr', async () => {
    const quota: QuotaStatus = {
      ok: true,
      fiveHour: { utilization: 0.1, resetsAt: 1797000000, status: 'allowed' },
      sevenDay: { utilization: 0.2, resetsAt: 1797044400, status: 'allowed' },
      maxUtilization: 0.2,
      rejected: false,
      pacing: 'burn',
      exitCode: 0,
      wallS: 0.1,
      stderrTail: '',
    };
    const report: WorkerReport = {
      schema: 'claude-worker.report.v1',
      verdict: 'PASS',
      exitCode: 0,
      mode: 'restricted',
      cwd: 'C:/work/alpha',
      model: 'claude-opus-5-5',
      effort: 'high',
      wallS: 1.0,
      timedOut: false,
      changedFiles: [],
      headMoved: false,
      freeze: { ok: true, frozenFileCount: 1, violations: [] },
      scope: { ok: true, disallowed: [] },
      checks: [],
      usage: null,
      untrustedWorkerOutput: 'safe\u202espoofed',
      stderrTail: 'warn\u001b[31mred',
    };
    const workers = new WorkerLaneStore({
      workerQuota: vi.fn(async () => quota),
      workerDispatch: vi.fn(async () => report),
    });
    await workers.refreshQuota();
    const graphText = JSON.stringify({
      repo: 'alpha',
      nodes: [{ id: 'T1', title: 'Sanitize check', kind: 'task', status: 'todo', writes: ['src/'] }],
    });
    const view = new WorkGraphView(async (): Promise<WorkGraphFile> => ({ path: 'C:/work/alpha/docs/work-graph.json', text: graphText }));
    await view.load('C:/work/alpha');

    render(GraphPane, { props: { view, open: true, ontoggle: () => {}, workers } });
    await fireEvent.click(screen.getByTestId('worker-open-T1'));
    await fireEvent.click(screen.getByTestId('worker-dispatch-submit'));

    const panel = await screen.findByTestId('worker-dispatch-panel');
    expect(panel.textContent).toContain('\\u{202e}');
    expect(panel.textContent).toContain('\\u{1b}');
    expect(panel.textContent).not.toContain('\u202e');
  });
});
