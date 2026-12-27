import { invoke } from '@tauri-apps/api/core';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatChannel } from '../chat.svelte';
import { fakeApi, settle } from '../testkit';
import ModelPicker from './ModelPicker.svelte';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(invoke).mockReset();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

async function flush() {
  await settle();
  await tick();
}

describe('ModelPicker', () => {
  it('lets the operator pick a Neon model before any channel is opened', async () => {
    const onselect = vi.fn();
    render(ModelPicker, {
      props: {
        channel: null,
        providerSource: 'antigravity',
        model: 'gemini-4-neon-high',
        onselect,
      },
    });
    const trigger = screen.getByTestId('model-picker');
    expect(trigger.textContent).toContain('Gemini 4 Neon (High)');

    await fireEvent.click(trigger);
    await flush();
    const menu = screen.getByTestId('model-picker-menu');
    expect(menu.textContent).toContain('Gemini 4 Neon (XHigh)');

    const filter = screen.getByRole('textbox', { name: 'Filter models' });
    await fireEvent.input(filter, { target: { value: 'xhigh' } });
    await flush();
    await fireEvent.click(screen.getByRole('option', { name: /Gemini 4 Neon \(XHigh\)/ }));
    await flush();

    expect(onselect).toHaveBeenCalledWith('gemini-4-neon-xhigh');
    expect(screen.queryByTestId('model-picker-menu')).toBeNull();
  });

  it('queries live supportedModels on an open channel and calls setModel', async () => {
    const api = fakeApi();
    api.attachImpl = async () => ({
      seq: 0,
      sessionId: 'ag-1',
      status: 'idle',
      mode: 'auto',
      pending: [],
      adapter: 'acp',
      model: 'gemini-4-neon-high',
    });
    api.queryImpl = async () => [
      { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', description: '' },
      { value: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (XHigh)', description: '' },
    ];
    const channel = new ChatChannel(api, 'ag-1', 'ch-ag', { adapter: 'acp', model: 'gemini-4-neon-high' });
    await channel.attach();
    const onselect = vi.fn();

    render(ModelPicker, {
      props: { channel, providerSource: 'antigravity', model: channel.activeModel, onselect },
    });

    await fireEvent.click(screen.getByTestId('model-picker'));
    await flush();
    expect(api.callsTo('chatQuery')).toEqual([['ch-ag', 'supportedModels', []]]);

    await fireEvent.click(screen.getByRole('option', { name: /Gemini 4 Neon \(XHigh\)/ }));
    await flush();

    expect(api.callsTo('chatSetModel')).toEqual([['ch-ag', 'gemini-4-neon-xhigh']]);
    expect(channel.activeModel).toBe('gemini-4-neon-xhigh');
    expect(onselect).toHaveBeenCalledWith('gemini-4-neon-xhigh');
  });

  it('fetches models from local_endpoint_models for local endpoints and allows custom typed model IDs', async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    vi.mocked(invoke).mockResolvedValue([
      { value: 'qwen/qwen3-coder', displayName: 'qwen/qwen3-coder' },
      { value: 'gpt-oss-20b', displayName: 'gpt-oss-20b' },
    ]);
    const onselect = vi.fn();

    render(ModelPicker, {
      props: {
        channel: null,
        providerSource: 'claude-code',
        localBaseUrl: 'http://localhost:1234',
        model: null,
        onselect,
      },
    });

    await fireEvent.click(screen.getByTestId('model-picker'));
    await flush();

    expect(invoke).toHaveBeenCalledWith('local_endpoint_models', { baseUrl: 'http://localhost:1234' });
    const menu = screen.getByTestId('model-picker-menu');
    expect(menu.textContent).toContain('qwen/qwen3-coder');
    expect(menu.textContent).not.toContain('Claude Opus 4.6');

    const input = screen.getByRole('textbox', { name: 'Filter models' });
    await fireEvent.input(input, { target: { value: 'custom/my-local-model' } });
    await flush();
    await fireEvent.click(screen.getByRole('option', { name: /custom\/my-local-model/ }));
    await flush();

    expect(onselect).toHaveBeenCalledWith('custom/my-local-model');
    expect(screen.queryByTestId('model-picker-menu')).toBeNull();
  });

  it('shows an error message when the local model server cannot be reached', async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    vi.mocked(invoke).mockRejectedValue('The local server could not be reached.');
    render(ModelPicker, {
      props: {
        channel: null,
        providerSource: 'claude-code',
        localBaseUrl: 'http://localhost:1234',
        model: null,
        onselect: vi.fn(),
      },
    });

    await fireEvent.click(screen.getByTestId('model-picker'));
    await flush();

    expect(screen.getByRole('alert').textContent).toContain('The local server could not be reached.');
  });
});
