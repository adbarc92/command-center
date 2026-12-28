import { invoke } from '@tauri-apps/api/core';
import { cleanup, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiveTurn } from '../chat.svelte';
import { contextWarning, HEALTH_EVERY_MS, servedModel, type EndpointHealth } from './local-health';
import StatusLine from './StatusLine.svelte';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const LM = 'http://localhost:1234';
const T0 = 1_800_000_000_000;
const up = (over: Partial<EndpointHealth> = {}): EndpointHealth => ({
  online: true,
  reportsLoaded: true,
  models: [{ id: 'qwen/qwen3-coder', nCtx: 32_768 }],
  detail: null,
  ...over,
});
const turn = (over: Partial<LiveTurn> = {}): LiveTurn => ({ phase: 'starting', tool: null, startedMs: T0, ...over });
const used = (contextUsed: number) => ({ model: 'qwen/qwen3-coder', contextUsed, contextMax: null });
const textOf = (id: string) => screen.getByTestId(id).textContent!.replace(/\s+/g, ' ').trim();

async function pass(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await tick();
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.mocked(invoke).mockReset();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

describe('the latency strip', () => {
  it('names each phase, and the tool that runs', async () => {
    const view = render(StatusLine, { usage: null, turn: turn() });
    const shown: string[] = [];
    for (const next of [turn(), turn({ phase: 'reading' }), turn({ phase: 'thinking' }), turn({ phase: 'tool', tool: 'Bash' })]) {
      await view.rerender({ turn: next });
      shown.push(textOf('turn-phase'));
    }
    expect(shown).toEqual(['Starting 0 s', 'Reading prompt 0 s', 'Thinking 0 s', 'Running Bash 0 s']);
    await view.rerender({ turn: null });
    expect(screen.queryByTestId('turn-phase')).toBeNull();
  });

  it('counts the seconds of the turn through its phases', async () => {
    const view = render(StatusLine, { usage: null, turn: turn() });
    await pass(3000);
    expect(textOf('turn-elapsed')).toBe('3 s');
    await view.rerender({ turn: turn({ phase: 'thinking' }) });
    await pass(62_000);
    expect(textOf('turn-elapsed')).toBe('1 min 5 s');
  });

  it('gives no time for a turn whose beginning is not known', () => {
    render(StatusLine, { usage: null, turn: turn({ phase: 'thinking', startedMs: null }) });
    expect(textOf('turn-phase')).toBe('Thinking');
  });

  it('shows the time to the first token, and none before there is one', async () => {
    const view = render(StatusLine, { usage: null, ttftMs: null });
    expect(screen.queryByTestId('ttft')).toBeNull();
    await view.rerender({ ttftMs: 907 });
    expect(textOf('ttft')).toBe('First token 907 ms');
    await view.rerender({ ttftMs: 12_340 });
    expect(textOf('ttft')).toBe('First token 12.3 s');
  });

  it('keeps the time to the first token while the turn waits on the operator', async () => {
    const view = render(StatusLine, { usage: null, turn: turn({ phase: 'tool', tool: 'Bash' }), ttftMs: 907 });
    expect(textOf('status-line')).toBe('Running Bash 0 s First token 907 ms');
    await view.rerender({ turn: null });
    expect(textOf('status-line')).toBe('First token 907 ms');
  });
});

describe('the local server badge', () => {
  it('checks only the model list and reports no context size in a models-only build', async () => {
    vi.stubEnv('VITE_VANTAGE_MODELS_ONLY', '1');
    try {
      const model = 'qwen4-35b-a3b-uncensored-heretic-v3';
      vi.mocked(invoke).mockResolvedValue([{ value: model, displayName: model }]);
      render(StatusLine, { usage: { ...used(1_000_000), model }, localBaseUrl: LM, model });
      await pass(0);
      await pass(HEALTH_EVERY_MS);
      expect(vi.mocked(invoke).mock.calls).toEqual([
        ['local_endpoint_models', { baseUrl: LM }],
        ['local_endpoint_models', { baseUrl: LM }],
      ]);
      expect(textOf('local-health')).toBe(`Server online ${model}`);
      expect(screen.queryByTestId('context-fit')).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('shows the loaded model and its context, and nothing for a chat that is not local', async () => {
    vi.mocked(invoke).mockResolvedValue(up());
    const view = render(StatusLine, { usage: null });
    await pass(0);
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.queryByTestId('local-health')).toBeNull();
    await view.rerender({ localBaseUrl: LM });
    await pass(0);
    expect(invoke).toHaveBeenCalledWith('local_endpoint_health', { baseUrl: LM });
    expect(textOf('local-health')).toBe('Server online qwen/qwen3-coder 32.8k context');
  });

  it('follows the server down and up again, and stops asking once it is gone', async () => {
    vi.mocked(invoke).mockResolvedValue(up({ online: false, models: [], detail: 'The local server could not be reached.' }));
    const view = render(StatusLine, { usage: null, localBaseUrl: LM });
    await pass(0);
    const badge = screen.getByTestId('local-health');
    expect(textOf('local-health')).toBe('Server offline');
    expect(badge.title).toContain('could not be reached');
    vi.mocked(invoke).mockResolvedValue(up({ models: [] }));
    await pass(HEALTH_EVERY_MS);
    expect(textOf('local-health')).toBe('Server online no model loaded');
    view.unmount();
    vi.mocked(invoke).mockClear();
    await pass(HEALTH_EVERY_MS * 3);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('an address that is refused reads as offline, with the reason', async () => {
    vi.mocked(invoke).mockRejectedValue("The local server's address is not an http or https address.");
    render(StatusLine, { usage: null, localBaseUrl: 'localhost:1234' });
    await pass(0);
    expect(textOf('local-health')).toBe('Server offline');
    expect(screen.getByTestId('local-health').title).toContain('not an http');
  });

  it('warns when what the chat holds, with the draft, comes near the context and goes past it', async () => {
    vi.mocked(invoke).mockResolvedValue(up());
    const view = render(StatusLine, { usage: used(20_000), localBaseUrl: LM });
    await pass(0);
    expect(screen.queryByTestId('context-fit')).toBeNull();
    await view.rerender({ draft: 'x'.repeat(28_000) });
    expect(textOf('context-fit')).toBe('Context nearly full: ~27k of 32.8k');
    await view.rerender({ usage: used(40_000), draft: '' });
    expect(textOf('context-fit')).toBe("Does not fit the server's context: ~40k of 32.8k");
  });

  it('takes the model the chat asks for, else the only one, and guesses at none among several', () => {
    const [a, b] = [
      { id: 'a', nCtx: 1 },
      { id: 'b', nCtx: 2 },
    ];
    expect(servedModel(up({ models: [a, b] }), 'b')).toBe(b);
    expect(servedModel(up({ models: [a] }), 'other')).toBe(a);
    expect(servedModel(up({ models: [a, b] }), 'other')).toBeNull();
    expect(contextWarning(1_000_000, null)).toBeNull();
  });
});
