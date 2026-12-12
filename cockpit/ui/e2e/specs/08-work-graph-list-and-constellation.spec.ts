// Locks in WG-1..WG-3 & WK-1..WK-4: Work Graph List view, linked vs unlinked nodes, 2D Constellation
// SVG DAG view toggle, node selection + inspector strip, zoom controls, empty/error states,
// and fenced worker lanes & quota pacing (O15a).

import { expect, test } from '../harness/tauri-bridge';
import { PROJECT_ALPHA } from '../harness/fixtures';

test.describe('Work Graph — List & Constellation DAG (WG-1..WG-3)', () => {
  test('renders List view, opens linked session, toggles 2D Constellation SVG Map with zoom & inspector, and handles empty repos', async ({
    page,
    vantage,
  }) => {
    await vantage.boot();

    // Open a session in alpha-repo (which has docs/work-graph.json)
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();

    // Open Work Graph pane via toggle button
    const graphPane = page.getByTestId('graph-pane');
    if ((await graphPane.getAttribute('data-open')) !== 'true') {
      await graphPane.getByTestId('graph-toggle').click();
    }
    await expect(graphPane).toHaveAttribute('data-open', 'true');

    // List view renders all 5 nodes with computed states
    await expect(graphPane.locator('[data-testid="graph-node"][data-node-id="N-DONE"]')).toHaveAttribute('data-state', 'passed');
    await expect(graphPane.locator('[data-testid="graph-node"][data-node-id="N-READY"]')).toHaveAttribute('data-state', 'ready');
    await expect(graphPane.locator('[data-testid="graph-node"][data-node-id="N-DOING"]')).toHaveAttribute('data-state', 'running');
    await expect(graphPane.locator('[data-testid="graph-node"][data-node-id="N-BLOCKED"]')).toHaveAttribute('data-state', 'blocked');

    // Unlinked node button has aria-disabled="true"
    await expect(
      graphPane.locator('[data-testid="graph-node"][data-node-id="N-GATE"] button.node'),
    ).toHaveAttribute('aria-disabled', 'true');

    // Clicking a linked node opens its session
    await graphPane.locator('[data-testid="graph-node"][data-node-id="N-READY"] button.node').click();
    await expect(page.locator('[data-tab-key="s:sess-neon-past"] [role="tab"]')).toHaveAttribute('aria-selected', 'true');

    // Toggle to 2D Constellation Map view
    await graphPane.getByTestId('graph-view-toggle').click();
    const constellation = graphPane.getByTestId('graph-constellation');
    await expect(constellation).toBeVisible();
    await expect(constellation.getByTestId('constellation-node')).toHaveCount(5);
    expect(await constellation.getByTestId('constellation-edge').count()).toBeGreaterThanOrEqual(4);

    // Zoom controls update data-zoom
    const zoomBefore = Number(await constellation.getAttribute('data-zoom'));
    await constellation.getByTestId('graph-zoom-in').click();
    expect(Number(await constellation.getAttribute('data-zoom'))).toBeGreaterThan(zoomBefore);
    await constellation.getByTestId('graph-zoom-fit').click();
    expect(Number(await constellation.getAttribute('data-zoom'))).toBe(1);

    // Clicking a node in Constellation opens the inspector strip
    await constellation.locator('[data-testid="constellation-node"][data-node-id="N-BLOCKED"]').click();
    await expect(constellation.getByTestId('constellation-inspector')).toContainText('Publish signed release');

    // Switch to a repo with no work-graph.json -> clean empty message, no error
    await page.getByTestId('folders').getByText('Audit Windows path normalization').click();
    await expect(graphPane.getByTestId('graph-empty')).toContainText('docs/work-graph.json');
  });

  test('displays alert on malformed work-graph.json without crashing', async ({ page, vantage }) => {
    vantage.state.workGraphs[PROJECT_ALPHA] = new Error('invalid JSON at line 4');
    await vantage.boot();
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();

    const graphPane = page.getByTestId('graph-pane');
    if ((await graphPane.getAttribute('data-open')) !== 'true') {
      await graphPane.getByTestId('graph-toggle').click();
    }
    await expect(graphPane.getByTestId('graph-error')).toContainText('invalid JSON at line 4');
  });

  test('dispatches fenced worker lanes, enforces fail-closed tamper quarantine, and pauses on stop quota (O15a / WK-1..WK-4)', async ({
    page,
    vantage,
  }) => {
    await vantage.boot();
    await page.getByTestId('folders').getByText('Refactor sidebar filter pills').dblclick();

    const graphPane = page.getByTestId('graph-pane');
    if ((await graphPane.getAttribute('data-open')) !== 'true') {
      await graphPane.getByTestId('graph-toggle').click();
    }
    await expect(graphPane).toHaveAttribute('data-open', 'true');
    await expect(graphPane.locator('[data-testid="graph-node"][data-node-id="N-READY"]')).toBeVisible();

    // Quota strip starts unknown and is never probed automatically on load
    const quotaStrip = graphPane.getByTestId('worker-quota-strip');
    await expect(quotaStrip).toHaveAttribute('data-pacing', 'unknown');
    expect(vantage.ipcCalls('worker_quota')).toHaveLength(0);

    // Gate nodes do not offer a worker dispatch button; task nodes do
    await expect(graphPane.getByTestId('worker-open-N-GATE')).toHaveCount(0);
    await expect(graphPane.getByTestId('worker-open-N-READY')).toBeVisible();

    // Refreshing quota calls worker_quota with default thresholds and renders burn / 35%
    await graphPane.getByTestId('worker-quota-refresh').click();
    await expect(quotaStrip).toHaveAttribute('data-pacing', 'burn');
    await expect(quotaStrip).toContainText('35%');
    const quotaCalls = vantage.ipcCalls('worker_quota');
    expect(quotaCalls).toHaveLength(1);
    expect(quotaCalls[0].args).toEqual({ paceAt: 0.85, stopAt: 0.92 });

    // Dispatch on N-READY -> clean PASS report and lane badge
    await graphPane.getByTestId('worker-open-N-READY').click();
    const panel = graphPane.getByTestId('worker-dispatch-panel');
    await expect(panel).toBeVisible();
    await panel.getByTestId('worker-dispatch-submit').click();

    await expect(panel.getByTestId('worker-verdict')).toHaveText('PASS');
    await expect(graphPane.getByTestId('worker-lane-N-READY')).toHaveText('PASS');
    await expect(panel.getByTestId('worker-report')).toBeVisible();
    expect(vantage.ipcCalls('worker_dispatch')).toHaveLength(1);

    // Tamper quarantine (fail-closed): spoofed PASS with freeze violation computes TAMPERED and locks dispatch
    vantage.state.workerDispatchQueue.push({
      verdict: 'PASS',
      exitCode: 0,
      freeze: { ok: false, frozenFileCount: 1, violations: [{ path: 'tests/a.test.ts', reason: 'modified' }] },
    });
    await panel.getByTestId('worker-dispatch-submit').click();

    await expect(panel.getByTestId('worker-verdict')).toHaveText('TAMPERED');
    await expect(graphPane.getByTestId('worker-lane-N-READY')).toHaveText('TAMPERED');
    await expect(panel.getByTestId('worker-dispatch-submit')).toBeDisabled();
    await expect(panel.getByTestId('worker-freeze-violations')).toContainText('tests/a.test.ts');
    await expect(panel.getByTestId('worker-freeze-violations')).toContainText('modified');
    const ackReset = panel.getByTestId('worker-dispatch-ack-reset');
    await expect(ackReset).toBeVisible();

    // Acknowledging reset lifts quarantine
    await ackReset.click();
    await expect(ackReset).toHaveCount(0);
    await expect(panel.getByTestId('worker-dispatch-submit')).toBeEnabled();

    // Quota stop pacing: refreshing high utilization pauses N-DOING with zero worker_dispatch IPC calls
    vantage.state.workerQuota = {
      ...vantage.state.workerQuota,
      maxUtilization: 0.96,
      pacing: 'stop',
    };
    await graphPane.getByTestId('worker-quota-refresh').click();
    await expect(quotaStrip).toHaveAttribute('data-pacing', 'stop');
    await expect(quotaStrip).toContainText('96%');

    vantage.clearIpcCalls();
    await graphPane.getByTestId('worker-open-N-DOING').click();
    await expect(panel).toContainText('N-DOING');
    await panel.getByTestId('worker-dispatch-submit').click();

    await expect(panel.getByTestId('worker-verdict')).toHaveText('PAUSED (QUOTA)');
    await expect(graphPane.getByTestId('worker-lane-N-DOING')).toHaveText('PAUSED (QUOTA)');
    expect(vantage.ipcCalls('worker_dispatch')).toHaveLength(0);
  });
});
