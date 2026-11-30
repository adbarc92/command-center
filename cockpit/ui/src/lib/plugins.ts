import { invoke } from '@tauri-apps/api/core';

export type PluginState =
  | 'stopped' | 'building' | 'starting'
  | 'health-probing' | 'ready-probing' | 'healthy' | 'error';

export interface PluginMeta { id: string; name: string; icon: string; url: string; }

export interface Chip { cls: PluginState; label: string; tone: 'ok' | 'bad' | 'busy'; }

// Plain words, lower case: the shell puts them in a tooltip after the app's name
// ("Announce (starting)") and in the sentence shown while the app is not up yet.
const LABELS: Record<Exclude<PluginState, 'stopped'>, string> = {
  building: 'building', starting: 'starting',
  'health-probing': 'checking health', 'ready-probing': 'waiting until ready',
  healthy: 'running', error: 'failed to start',
};

export function chipFor(state: PluginState): Chip | null {
  if (state === 'stopped') return null;
  const tone: Chip['tone'] = state === 'error' ? 'bad' : state === 'healthy' ? 'ok' : 'busy';
  return { cls: state, label: LABELS[state], tone };
}

export const listPlugins = (): Promise<PluginMeta[]> => invoke('plugins_list');
export const launchPlugin = (id: string): Promise<void> => invoke('plugin_launch', { id });
