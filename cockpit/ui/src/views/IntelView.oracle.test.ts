// @vitest-environment jsdom
// Frozen Red Acceptance Oracle — Zero-Token Strategy & Intel View (`IntelView.svelte`).

import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntelViewSnapshot } from '../lib/intel/types';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  tauri: { value: true },
  config: {
    ui: {
      intelView: {
        charterPath: '/local/charter.md',
        scorecardsDir: '/local/cards',
        digestsDir: '/local/digests',
        driftRulesPath: '/local/drift-rules.json',
        driftWatchPaths: ['/local/status.md'],
      },
      launchRadar: {
        pillarsPath: '/local/pillars.json',
        docsHubDir: '/local/hub',
      },
    } as Record<string, unknown>,
  },
  workbench: {
    view: 'intel',
    blocked: false,
    spinoff: null as unknown,
    show: vi.fn(),
    store: null,
  },
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('../lib/config.svelte', () => ({
  inTauri: () => mocks.tauri.value,
  appConfig: {
    get value() {
      return mocks.config;
    },
    update: async (mutate: (draft: unknown) => void) => mutate(mocks.config),
  },
}));
vi.mock('../lib/shell/workbench.svelte', () => ({ workbench: mocks.workbench }));

import { IntelViewStore } from '../lib/intel/store.svelte';
import IntelView from './IntelView.svelte';

function makeSnapshot(overrides: Partial<IntelViewSnapshot> = {}): IntelViewSnapshot {
  return {
    configured: true,
    generatedAtMs: 1_800_000_000_000,
    elapsedMs: 12,
    cacheStats: { hits: 10, misses: 2 },
    charter: {
      path: '/local/charter.md',
      title: 'Operating Charter',
      updated: '2027-01-02',
      freezeUntil: '2027-03-30',
      freezeDaysRemaining: 45,
      triggersHeading: '4. Falsification Triggers (Early Course Change)',
      triggersMarkdown: '- **Runway shock:** revisit thresholds.\n- **Gate failure:** audit funnel.',
      rawMarkdown: '# Operating Charter',
    },
    drift: {
      status: 'CLEAN',
      totalRules: 2,
      cleanCount: 2,
      driftCount: 0,
      indeterminateCount: 0,
      results: [
        { id: 'r1', description: 'Freeze date matches', status: 'CLEAN', targetPath: '/local/charter.md', message: 'Matched' },
      ],
    },
    cards: [
      {
        schema: 'vantage.intel-card.v1',
        id: 'probe-go-1',
        title: 'Carrier Invoice Reconciliation',
        updated: '2027-01-04',
        stage: 'stage-0',
        verdict: 'GO',
        grade: 'P2',
        domain: 'commerce-ops',
        scores: { distribution_defensibility: 4, deflation_immunity: 4 },
        metrics: { paid_comparables: 4, estimated_cap_usd: 10 },
        summary: 'Read-only exception report.',
        dissent: 'Two existing entrants.',
        nextGate: '5 paying buyers from 200 visitors.',
        sourcePath: '/local/probes/carrier.md',
        cardPath: '/local/cards/probe-go-1.json',
        mtimeMs: 1_800_000_000_000,
        stale: false,
      },
      {
        schema: 'vantage.intel-card.v1',
        id: 'probe-kill-1',
        title: 'Generic Note Template Mill',
        updated: '2026-11-01',
        stage: 'stage-0',
        verdict: 'KILL',
        grade: 'U3',
        domain: 'templates',
        scores: { distribution_defensibility: 1 },
        metrics: {},
        summary: 'Saturated zero-price marketplace.',
        dissent: 'Median revenue $0.',
        nextGate: 'Archived.',
        sourcePath: null,
        cardPath: '/local/cards/probe-kill-1.json',
        mtimeMs: 1_790_000_000_000,
        stale: true,
      },
    ],
    digests: [
      {
        filename: '2027-01-05-trends.md',
        path: '/local/digests/2027-01-05-trends.md',
        dateLabel: '2027-01-05',
        mtimeMs: 1_799_990_000_000,
        ageHours: 3,
        stale: false,
        markdown: '## Daily Digest\n- Valid prose item\n<script>window.__xss = true;</script>\n<img src="https://evil.example/track.png" onerror="window.__xss=true" />',
      },
      {
        filename: '2027-01-01-trends.md',
        path: '/local/digests/2027-01-01-trends.md',
        dateLabel: '2027-01-01',
        mtimeMs: 1_799_600_000_000,
        ageHours: 111,
        stale: true,
        markdown: '## Older Digest\n- Earlier note',
      },
    ],
    warnings: [],
    ...overrides,
  };
}

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.workbench.spinoff = null;
  mocks.workbench.show.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('IntelView zero-token oracle', () => {
  it('performs zero HTTP/LLM calls and renders all four bands', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    mocks.invoke.mockResolvedValueOnce(makeSnapshot());
    const store = new IntelViewStore();
    const { getByTestId, container } = render(IntelView, { props: { intel: store } });

    await waitFor(() => expect(getByTestId('intel-charter-strip')).toBeTruthy());
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke.mock.calls[0][0]).toBe('intel_view_scan');
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(getByTestId('intel-drift-badge').textContent).toContain('0 drift');
    expect(getByTestId('intel-scorecards')).toBeTruthy();
    expect(getByTestId('intel-digests')).toBeTruthy();
    expect(getByTestId('intel-triggers')).toBeTruthy();
    expect(getByTestId('intel-triggers').textContent).toContain('Runway shock');

    // Sanitization check: no script tags or external images in digest DOM
    const digestHtml = getByTestId('intel-digest-body').innerHTML;
    expect(digestHtml.toLowerCase()).not.toContain('<script');
    expect(digestHtml.toLowerCase()).not.toContain('<img');
    expect(container.querySelector('script')).toBeNull();
    fetchSpy.mockRestore();
  });

  it('shows INDETERMINATE drift badge rather than false-green 0 drift', async () => {
    mocks.invoke.mockResolvedValueOnce(
      makeSnapshot({
        drift: {
          status: 'INDETERMINATE',
          totalRules: 1,
          cleanCount: 0,
          driftCount: 0,
          indeterminateCount: 1,
          results: [
            { id: 'r1', description: null, status: 'INDETERMINATE', targetPath: '/unlisted.md', message: 'Unauthorized path' },
          ],
        },
      }),
    );
    const store = new IntelViewStore();
    const { getByTestId } = render(IntelView, { props: { intel: store } });

    await waitFor(() => expect(getByTestId('intel-drift-badge').textContent).toContain('INDETERMINATE'));
    expect(getByTestId('intel-drift-badge').textContent).not.toContain('0 drift');
  });

  it('filters scorecards and only offers Spinoff on GO cards', async () => {
    mocks.invoke.mockResolvedValueOnce(makeSnapshot());
    const store = new IntelViewStore();
    const { getByTestId, queryAllByTestId, getByRole } = render(IntelView, { props: { intel: store } });

    await waitFor(() => expect(queryAllByTestId('intel-card-row').length).toBe(2));

    // Filter to GO only
    await fireEvent.click(getByTestId('intel-filter-GO'));
    expect(queryAllByTestId('intel-card-row').length).toBe(1);
    expect(getByTestId('intel-card-row').textContent).toContain('Carrier Invoice Reconciliation');

    // Expand card drawer and trigger Spinoff on GO card
    await fireEvent.click(getByTestId('intel-card-row'));
    const spinoffBtn = getByRole('button', { name: /spinoff/i });
    await fireEvent.click(spinoffBtn);
    expect(mocks.workbench.show).toHaveBeenCalledWith('sessions');
    expect(mocks.workbench.spinoff).toBeTruthy();
  });
});
