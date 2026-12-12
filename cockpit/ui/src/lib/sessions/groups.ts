// How open tabs are arranged: one to three groups, each with its tabs and one of them in front.
// Pure. A tab key is in one group only, because a terminal has one size. There is always at least
// one group, which may be empty; any other group goes with its last tab.

export interface TabGroup {
  readonly id: string;
  readonly tabs: readonly string[];
  readonly selected: string | null;
  /** Its share of the space, relative to the others'. */
  readonly size: number;
}

/** `auto`: side by side while that leaves enough room, else stacked. */
export type SplitChoice = 'auto' | 'row' | 'column';
export type Direction = 'row' | 'column';

export interface Layout {
  readonly groups: readonly TabGroup[];
  /** The index of the group that has the operator's attention. */
  readonly focus: number;
  /** The one tab that the next past session replaces. */
  readonly preview: string | null;
  readonly split: SplitChoice;
}

export interface Stage {
  widthPx: number;
  heightPx: number;
  /** The width of one terminal column. */
  columnPx: number;
}

/** Columns each of two groups keeps side by side; with fewer they are stacked. */
export const MIN_COLUMNS_PAIR = 64;
/** Columns each of three groups keeps; with fewer there are only two. */
export const MIN_COLUMNS_TRIPLE = 80;
/** A terminal's padding and scrollbar. */
export const PANE_CHROME_PX = 38;
/** The smallest share a divider leaves either side. */
export const MIN_SHARE = 0.2;
export const MAX_GROUPS = 3;

export const emptyLayout: Layout = {
  groups: [{ id: 'g1', tabs: [], selected: null, size: 1 }],
  focus: 0,
  preview: null,
  split: 'auto',
};

// ── reading ──────────────────────────────────────────────────────────────────

export function allTabs(layout: Layout): string[] {
  return layout.groups.flatMap((g) => g.tabs);
}

export function groupOf(layout: Layout, key: string): number {
  return layout.groups.findIndex((g) => g.tabs.includes(key));
}

export function selectedTab(layout: Layout): string | null {
  return layout.groups[layout.focus]?.selected ?? null;
}

/** The tabs in front, one per group at most. */
export function shownTabs(layout: Layout): string[] {
  return layout.groups.map((g) => g.selected).filter((k): k is string => k !== null);
}

// ── room ─────────────────────────────────────────────────────────────────────

const groupPx = (columns: number, stage: Stage) => columns * stage.columnPx + PANE_CHROME_PX;

/** Side by side needs room for this many columns in each of two, whatever the operator chose. */
const MIN_COLUMNS_ROW = 40;

/** Whether two groups can be side by side at all. A stage not measured yet has room. */
export function fitsRow(stage: Stage): boolean {
  return stage.widthPx === 0 || stage.widthPx >= 2 * groupPx(MIN_COLUMNS_ROW, stage);
}

/** Two always fit; three only when each keeps 80 columns. A stage not measured yet has room for two. */
export function maxGroups(stage: Stage): number {
  return stage.widthPx >= 3 * groupPx(MIN_COLUMNS_TRIPLE, stage) ? MAX_GROUPS : 2;
}

export function directionOf(layout: Layout, stage: Stage): Direction {
  if (layout.groups.length > 2) return 'row';
  if (!fitsRow(stage)) return 'column';
  if (layout.split !== 'auto') return layout.split;
  return stage.widthPx >= 2 * groupPx(MIN_COLUMNS_PAIR, stage) ? 'row' : 'column';
}

/** In percent of the stage. */
export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function rects(layout: Layout, direction: Direction): Rect[] {
  const total = layout.groups.reduce((n, g) => n + g.size, 0) || 1;
  let at = 0;
  return layout.groups.map((g) => {
    const share = (g.size / total) * 100;
    const rect: Rect =
      direction === 'row'
        ? { left: at, top: 0, width: share, height: 100 }
        : { left: 0, top: at, width: 100, height: share };
    at += share;
    return rect;
  });
}

// ── changing ─────────────────────────────────────────────────────────────────

function patch(layout: Layout, index: number, change: Partial<TabGroup>): Layout {
  return { ...layout, groups: layout.groups.map((g, i) => (i === index ? { ...g, ...change } : g)) };
}

function freeId(layout: Layout): string {
  let n = 1;
  while (layout.groups.some((g) => g.id === `g${n}`)) n++;
  return `g${n}`;
}

/** Drops groups without tabs, except the last one left. Their space goes to a neighbour. */
function withoutEmpty(layout: Layout): Layout {
  let { groups, focus } = layout;
  for (let i; groups.length > 1 && (i = groups.findIndex((g) => g.tabs.length === 0)) >= 0; ) {
    const heir = i > 0 ? i - 1 : 1;
    const size = groups[heir].size + groups[i].size;
    groups = groups.map((g, n) => (n === heir ? { ...g, size } : g)).filter((_, n) => n !== i);
    if (focus > i || focus >= groups.length) focus = Math.max(0, focus - 1);
  }
  const { preview } = layout;
  const kept = preview !== null && groups.some((g) => g.tabs.includes(preview));
  return { ...layout, groups, focus, preview: kept ? preview : null };
}

function takeOut(layout: Layout, key: string): Layout {
  const i = groupOf(layout, key);
  if (i < 0) return layout;
  const g = layout.groups[i];
  const at = g.tabs.indexOf(key);
  const tabs = g.tabs.filter((k) => k !== key);
  const selected = g.selected === key ? (tabs[at] ?? tabs[at - 1] ?? null) : g.selected;
  return patch(layout, i, { tabs, selected });
}

export function closeTab(layout: Layout, key: string): Layout {
  return withoutEmpty(takeOut(layout, key));
}

/** Adds a tab without bringing it to the front, unless nothing else is. */
export function addTab(layout: Layout, key: string, group = layout.focus): Layout {
  if (groupOf(layout, key) >= 0) return layout;
  const g = layout.groups[group];
  return patch(layout, group, { tabs: [...g.tabs, key], selected: g.selected ?? key });
}

/**
 * Adds a tab right after `afterKey` in its group without bringing it to the front (or at the end
 * of the focused group when `afterKey` is not open), keeping focus where the operator is.
 */
export function addTabAfter(layout: Layout, key: string, afterKey: string | null): Layout {
  if (groupOf(layout, key) >= 0) return layout;
  const group = afterKey ? groupOf(layout, afterKey) : -1;
  if (group < 0) return addTab(layout, key, layout.focus);
  const g = layout.groups[group];
  const at = g.tabs.indexOf(afterKey!);
  const tabs = [...g.tabs.slice(0, at + 1), key, ...g.tabs.slice(at + 1)];
  return patch(layout, group, { tabs, selected: g.selected ?? key });
}

/** Adds tabs before those of the first group, without bringing any to the front. */
export function addFirst(layout: Layout, keys: readonly string[]): Layout {
  const fresh = [...new Set(keys)].filter((key) => groupOf(layout, key) < 0);
  const g = layout.groups[0];
  return fresh.length === 0 ? layout : patch(layout, 0, { tabs: [...fresh, ...g.tabs], selected: g.selected ?? fresh[0] });
}

/** Brings a tab to the front in its group, and that group into focus. */
export function selectTab(layout: Layout, key: string): Layout {
  const i = groupOf(layout, key);
  if (i < 0) return layout;
  return { ...patch(layout, i, { selected: key }), focus: i };
}

/** A preview becomes an ordinary tab. */
export function keepTab(layout: Layout, key: string): Layout {
  return layout.preview === key ? { ...layout, preview: null } : layout;
}

/**
 * Opens a tab, or the one there is. A preview takes the place of the preview before it; opened
 * any other way, a tab stays.
 */
export function openTab(layout: Layout, key: string, opts: { preview?: boolean; group?: number } = {}): Layout {
  const preview = opts.preview ?? false;
  if (groupOf(layout, key) >= 0) return selectTab(preview ? layout : keepTab(layout, key), key);
  const group = Math.min(opts.group ?? layout.focus, layout.groups.length - 1);
  if (!preview) return selectTab(addTab(layout, key, group), key);
  const old = layout.preview;
  if (old !== null && groupOf(layout, old) === group) {
    const tabs = layout.groups[group].tabs.map((k) => (k === old ? key : k));
    return { ...patch(layout, group, { tabs, selected: key }), focus: group, preview: key };
  }
  const opened = selectTab(addTab(layout, key, group), key);
  return withoutEmpty({ ...(old === null ? opened : takeOut(opened, old)), preview: key });
}

export function focusGroup(layout: Layout, index: number): Layout {
  return index === layout.focus || !layout.groups[index] ? layout : { ...layout, focus: index };
}

/**
 * Shows `key` in a group of its own after group `beside`, and focuses it. Unchanged when there is
 * no room, or when the group it comes from or the one beside it would be left without a tab.
 */
export function splitWith(layout: Layout, key: string, max: number, beside = layout.focus): Layout {
  if (layout.groups.length >= max || !layout.groups[beside]) return layout;
  const from = groupOf(layout, key);
  if (from >= 0 ? layout.groups[from].tabs.length === 1 : layout.groups[beside].tabs.length === 0) return layout;
  const rest = keepTab(takeOut(layout, key), key);
  // In equal parts, so that each keeps the columns there was said to be room for.
  const groups: TabGroup[] = rest.groups.map((g) => ({ ...g, size: 1 }));
  groups.splice(beside + 1, 0, { id: freeId(rest), tabs: [key], selected: key, size: 1 });
  return { ...rest, groups, focus: beside + 1 };
}

/** Moves a group's tabs into its neighbour. What has the operator's attention stays in front. */
export function joinGroup(layout: Layout, index: number): Layout {
  if (layout.groups.length < 2 || !layout.groups[index]) return layout;
  const active = selectedTab(layout);
  const into = index > 0 ? index - 1 : 1;
  const a = layout.groups[index];
  const b = layout.groups[into];
  const tabs = index > 0 ? [...b.tabs, ...a.tabs] : [...a.tabs, ...b.tabs];
  const selected = active !== null && tabs.includes(active) ? active : (b.selected ?? a.selected);
  const groups = patch(layout, into, { tabs, selected, size: a.size + b.size }).groups.filter((_, i) => i !== index);
  const focus = active === null ? 0 : Math.max(0, groups.findIndex((g) => g.tabs.includes(active)));
  return { ...layout, groups, focus };
}

/** Moves a tab to another group, or to another place in its own, and in front there. */
export function moveTab(layout: Layout, key: string, group: number, at?: number): Layout {
  const from = groupOf(layout, key);
  if (from < 0 || !layout.groups[group]) return layout;
  const rest = from === group ? layout : keepTab(takeOut(layout, key), key);
  const tabs = rest.groups[group].tabs.filter((k) => k !== key);
  tabs.splice(at ?? tabs.length, 0, key);
  return withoutEmpty({ ...patch(rest, group, { tabs, selected: key }), focus: group });
}

/** Sets how the space of groups `index - 1` and `index` is divided: the first one's share of it. */
export function resizeGroups(layout: Layout, index: number, share: number): Layout {
  const a = layout.groups[index - 1];
  const b = layout.groups[index];
  if (!a || !b || !Number.isFinite(share)) return layout;
  const sum = a.size + b.size;
  const size = sum * Math.min(1 - MIN_SHARE, Math.max(MIN_SHARE, share));
  return patch(patch(layout, index - 1, { size }), index, { size: sum - size });
}

/** Joins groups from the end until no more are left than there is room for, in equal parts. */
export function fitLayout(layout: Layout, max: number): Layout {
  let fitted = layout;
  while (fitted.groups.length > max) fitted = joinGroup(fitted, fitted.groups.length - 1);
  return fitted === layout ? layout : { ...fitted, groups: fitted.groups.map((g) => ({ ...g, size: 1 })) };
}

/** What these tabs show has become another session: each stays where it is, under its new key. */
export function renameTabs(layout: Layout, moves: ReadonlyMap<string, string>): Layout {
  const taken = new Set(moves.values());
  const rename = (k: string) => moves.get(k) ?? k;
  const groups = layout.groups.map((g) => {
    const tabs = g.tabs.filter((k) => moves.has(k) || !taken.has(k)).map(rename);
    const selected = g.selected === null ? null : rename(g.selected);
    return { ...g, tabs, selected: selected !== null && tabs.includes(selected) ? selected : (tabs[0] ?? null) };
  });
  const renamed = { ...layout, groups, preview: layout.preview === null ? null : rename(layout.preview) };
  // What is in front stays so, also when it was shown in a group that another terminal has joined.
  const front = selectedTab(layout);
  return withoutEmpty(front === null ? renamed : selectTab(renamed, rename(front)));
}

/** Keeps only the tabs that can be shown. A group whose front tab is gone shows its first. */
export function pruneTabs(layout: Layout, usable: (key: string) => boolean): Layout {
  if (allTabs(layout).every(usable)) return layout;
  const groups = layout.groups.map((g) => {
    const tabs = g.tabs.filter(usable);
    return { ...g, tabs, selected: g.selected !== null && usable(g.selected) ? g.selected : (tabs[0] ?? null) };
  });
  return withoutEmpty({ ...layout, groups });
}

// ── saving ───────────────────────────────────────────────────────────────────

/** A saved layout, or null when it is not one. Nothing in it is trusted. */
export function readLayout(saved: unknown, isTab: (key: string) => boolean): Layout | null {
  if (typeof saved !== 'object' || saved === null) return null;
  const { groups, focus, preview, split } = saved as Record<string, unknown>;
  if (!Array.isArray(groups)) return null;
  const known = new Set<string>();
  const read: TabGroup[] = [];
  for (const g of groups.slice(0, MAX_GROUPS) as unknown[]) {
    if (typeof g !== 'object' || g === null) continue;
    const { tabs, selected, size } = g as Record<string, unknown>;
    if (!Array.isArray(tabs)) continue;
    const own: string[] = [];
    for (const key of tabs) {
      if (typeof key !== 'string' || !isTab(key) || known.has(key)) continue;
      known.add(key);
      own.push(key);
    }
    read.push({
      id: `g${read.length + 1}`,
      tabs: own,
      selected: typeof selected === 'string' && own.includes(selected) ? selected : (own[0] ?? null),
      size: typeof size === 'number' && size > 0 && size < 100 ? size : 1,
    });
  }
  if (read.length === 0) return null;
  return withoutEmpty({
    groups: read,
    focus: typeof focus === 'number' && read[focus] ? focus : 0,
    preview: typeof preview === 'string' && known.has(preview) ? preview : null,
    split: split === 'row' || split === 'column' ? split : 'auto',
  });
}

/** Tabs in one group, as they were saved before there were groups. */
export function layoutOf(tabs: readonly string[], selected: string | null): Layout {
  const own = [...new Set(tabs)];
  const front = selected !== null && own.includes(selected) ? selected : (own[0] ?? null);
  return { ...emptyLayout, groups: [{ id: 'g1', tabs: own, selected: front, size: 1 }] };
}
