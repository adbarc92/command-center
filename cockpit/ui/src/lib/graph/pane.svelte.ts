// The graph pane's state (docs/design/graph-view-brief.md, decision 0001): which repository's work
// graph it shows, as last read from disk, and how the pane is laid out.
//
// Read-only: the file is read through `read`, which never writes it. It is read again when the folder
// changes and when the operator asks (`reload`), so an edit on disk shows after a reload. Nothing is
// cached between reads: the file is the graph's state.
import { errorText } from '../sessions/format';
import type { ConfigPort } from '../sessions/store.svelte';
import type { WorkGraphFile } from '../sessions/types';
import { GraphParseError, parseGraph, type Graph } from './parse';
import { allStates, type DisplayState } from './state';

export const GRAPH_MIN = 220;
export const GRAPH_MAX = 640;
export const GRAPH_DEFAULT = 340;

const clamp = (v: number) => Math.min(GRAPH_MAX, Math.max(GRAPH_MIN, Math.round(v)));

/** How the pane is laid out, kept under `config.ui.graph`. */
export class GraphPaneLayout {
  #config: ConfigPort;

  constructor(config: ConfigPort) {
    this.#config = config;
  }

  get #saved(): { open?: unknown; width?: unknown } {
    const g = this.#config.value.ui?.graph;
    return typeof g === 'object' && g !== null ? (g as { open?: unknown; width?: unknown }) : {};
  }

  /** Open at its width; else folded to a strip of node states. */
  get open(): boolean {
    const open = this.#saved.open;
    return typeof open === 'boolean' ? open : true;
  }

  get width(): number {
    const width = this.#saved.width;
    return typeof width === 'number' && Number.isFinite(width) ? clamp(width) : GRAPH_DEFAULT;
  }

  setOpen(open: boolean): void {
    this.#save({ open, width: this.width });
  }

  setWidth(px: number): void {
    this.#save({ open: this.open, width: clamp(px) });
  }

  #save(graph: { open: boolean; width: number }): void {
    this.#config.update((draft) => {
      draft.ui = { ...draft.ui, graph };
    });
  }
}

/** One repository's work graph, as last read. */
export class WorkGraphView {
  /** The folder whose repository's graph is shown; '' for none. */
  folder = $state('');
  file = $state.raw<WorkGraphFile | null>(null);
  graph = $state.raw<Graph | null>(null);
  states = $state.raw<ReadonlyMap<string, DisplayState>>(new Map());
  /** Why the file could not be read or understood. */
  error = $state<string | null>(null);
  loading = $state(false);

  #read: (folder: string) => Promise<WorkGraphFile | null>;
  #seq = 0;

  constructor(read: (folder: string) => Promise<WorkGraphFile | null>) {
    this.#read = read;
  }

  /** Reads the graph of the repository `folder` is in. A read that a later one overtakes is dropped. */
  async load(folder: string): Promise<void> {
    const seq = ++this.#seq;
    // Another folder's graph is not shown while this one's is read; the same folder's stays.
    if (folder !== this.folder) this.#show(null, null, null);
    this.folder = folder;
    if (!folder) {
      this.loading = false;
      return;
    }
    this.loading = true;
    let file: WorkGraphFile | null;
    try {
      file = await this.#read(folder);
    } catch (e) {
      if (seq === this.#seq) {
        this.#show(null, null, `Could not read the work graph: ${errorText(e)}`);
        this.loading = false;
      }
      return;
    }
    if (seq !== this.#seq) return;
    this.loading = false;
    if (!file) return this.#show(null, null, null);
    try {
      this.#show(file, parseGraph(file.text), null);
    } catch (e) {
      const why = e instanceof GraphParseError ? e.message : errorText(e);
      this.#show(file, null, `The work graph could not be read: ${why}`);
    }
  }

  /** Reads the file again, as it is on disk now. */
  reload(): Promise<void> {
    return this.load(this.folder);
  }

  #show(file: WorkGraphFile | null, graph: Graph | null, error: string | null): void {
    this.file = file;
    this.graph = graph;
    this.states = graph ? allStates(graph) : new Map();
    this.error = error;
  }
}
