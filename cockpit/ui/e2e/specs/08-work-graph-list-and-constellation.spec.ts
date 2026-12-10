// Locks in WG-1..WG-3: Work Graph List view, linked vs unlinked nodes, 2D Constellation
// SVG DAG view toggle, node selection + inspector strip, zoom controls, and empty/error states.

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
});
