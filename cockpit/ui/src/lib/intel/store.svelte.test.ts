// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntelViewApi, IntelViewSnapshot } from './types';

const mocks = vi.hoisted(() => ({
  config: {
    ui: {
      intelView: {
        charterPath: '/local/charter.md',
        scorecardsDir: '/local/cards',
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

vi.mock('../config.svelte', () => ({
  inTauri: () => false,
  appConfig: {
    get value() {
      return mocks.config;
    },
    update: async (mutate: (draft: unknown) => void) => mutate(mocks.config),
  },
}));
vi.mock('../shell/workbench.svelte', () => ({ workbench: mocks.workbench }));

import IntelView from '../../views/IntelView.svelte';
import { IntelViewStore } from './store.svelte';

function snapshotFixture(): IntelViewSnapshot {
  return {
    configured: true,
    generatedAtMs: 1_800_000_000_000,
    elapsedMs: 5,
    cacheStats: { hits: 1, misses: 1 },
    charter: null,
    drift: {
      status: 'CLEAN',
      totalRules: 1,
      cleanCount: 1,
      driftCount: 0,
      indeterminateCount: 0,
      results: [],
    },
    cards: [
      {
        schema: 'vantage.intel-card.v1',
        id: 'padded-go',
        title: 'Whitespace Padded Verdict',
        updated: '2027-01-04',
        stage: 'stage-0',
        verdict: ' GO ',
        grade: 'P1',
        domain: 'ops',
        scores: {},
        metrics: {},
        summary: 'Test summary',
        dissent: null,
        nextGate: null,
        sourcePath: null,
        cardPath: '/local/cards/padded-go.json',
        mtimeMs: 1_800_000_000_000,
        stale: false,
      },
    ],
    digests: [],
    warnings: [],
  };
}

beforeEach(() => {
  mocks.workbench.spinoff = null;
  mocks.workbench.show.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('IntelViewStore and normalized Spinoff action', () => {
  it('clears stale snapshot when preferences change so failed rescans cannot show old clean state', async () => {
    const scan = vi
      .fn<IntelViewApi['scan']>()
      .mockResolvedValueOnce(snapshotFixture())
      .mockRejectedValueOnce(new Error('disk unavailable'));
    const store = new IntelViewStore({ scan });

    await store.load();
    expect(store.snapshot?.drift?.status).toBe('CLEAN');

    await store.savePrefs({ charterPath: '/local/other.md' });
    expect(store.snapshot).toBeNull();

    await store.load();
    expect(store.snapshot).toBeNull();
    expect(store.error).toContain('disk unavailable');
  });

  it('offers Spinoff on whitespace-padded GO verdicts', async () => {
    const store = new IntelViewStore({
      scan: vi.fn<IntelViewApi['scan']>().mockResolvedValue(snapshotFixture()),
    });
    const { getByTestId, getByRole } = render(IntelView, { props: { intel: store } });

    await waitFor(() => expect(getByTestId('intel-card-row')).toBeTruthy());
    await fireEvent.click(getByTestId('intel-card-row'));
    const spinoffBtn = getByRole('button', { name: /spinoff/i });
    await fireEvent.click(spinoffBtn);
    expect(mocks.workbench.spinoff).toBeTruthy();
  });

  it('forwards weeklyFocusBudgetMinutes (including 0) and focusReserveMinutes to scan', async () => {
    mocks.config.ui.intelView = {
      charterPath: '/local/charter.md',
      scorecardsDir: '/local/cards',
      weeklyFocusBudgetMinutes: 0,
      focusReserveMinutes: 150,
    };
    const scan = vi.fn<IntelViewApi['scan']>().mockResolvedValue(snapshotFixture());
    const store = new IntelViewStore({ scan });

    await store.load();
    expect(scan).toHaveBeenCalledWith(
      expect.objectContaining({
        weeklyFocusBudgetMinutes: 0,
        focusReserveMinutes: 150,
      }),
    );
  });
});
