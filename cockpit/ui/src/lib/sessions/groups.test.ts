import { describe, expect, it } from 'vitest';
import {
  addTab,
  addTabAfter,
  allTabs,
  closeTab,
  directionOf,
  emptyLayout,
  fitsRow,
  fitLayout,
  focusGroup,
  joinGroup,
  keepTab,
  layoutOf,
  maxGroups,
  moveTab,
  openTab,
  pruneTabs,
  readLayout,
  rects,
  renameTabs,
  resizeGroups,
  selectedTab,
  selectTab,
  shownTabs,
  splitWith,
  type Layout,
} from './groups';

const stage = (widthPx: number) => ({ widthPx, heightPx: 800, columnPx: 7.8 });
/** "a b* | c*" : groups with their tabs, the front one starred. Parentheses: in focus. */
const show = (l: Layout) =>
  l.groups
    .map((g, i) => {
      const tabs = g.tabs.map((k) => (k === g.selected ? `${k}*` : k) + (k === l.preview ? '?' : '')).join(' ');
      return i === l.focus ? `(${tabs})` : tabs;
    })
    .join(' | ');
const one = (...tabs: string[]) => layoutOf(tabs, tabs[0] ?? null);
const two = () => splitWith(one('a', 'b', 'c'), 'c', 2);

describe('tabs in one group', () => {
  it('open at the end, once, and come to the front', () => {
    let l = openTab(openTab(emptyLayout, 'a'), 'b');
    expect(show(l)).toBe('(a b*)');
    l = openTab(l, 'a');
    expect(show(l)).toBe('(a* b)');
  });

  it('close to their neighbour, and the last leaves an empty group', () => {
    let l = selectTab(one('a', 'b', 'c'), 'b');
    l = closeTab(l, 'b');
    expect(show(l)).toBe('(a c*)');
    l = closeTab(closeTab(l, 'c'), 'a');
    expect(show(l)).toBe('()');
    expect(closeTab(l, 'nope')).toEqual(l);
  });

  it('can be added without coming to the front', () => {
    expect(show(addTab(one('a'), 'b'))).toBe('(a* b)');
    expect(show(addTab(emptyLayout, 'b'))).toBe('(b*)');
  });
});

describe('the preview tab', () => {
  it('is replaced in place by the next preview, and is only one', () => {
    let l = openTab(one('a'), 'p', { preview: true });
    l = openTab(l, 'b');
    expect(show(l)).toBe('(a p? b*)');
    l = openTab(l, 'q', { preview: true });
    expect(show(l)).toBe('(a q*? b)');
  });

  it('stays when it is opened for good, or kept', () => {
    const l = openTab(one('a'), 'p', { preview: true });
    expect(show(openTab(l, 'p'))).toBe('(a p*)');
    expect(show(openTab(keepTab(l, 'p'), 'q', { preview: true }))).toBe('(a p q*?)');
    expect(show(openTab(l, 'p', { preview: true }))).toBe('(a p*?)');
  });

  it('never replaces a tab that was there', () => {
    const l = openTab(openTab(one('a', 'b'), 'p', { preview: true }), 'b', { preview: true });
    expect(show(l)).toBe('(a b* p?)');
  });

  it('moves to the group it is opened in', () => {
    let l = openTab(two(), 'p', { preview: true });
    expect(show(l)).toBe('a* b | (c p*?)');
    l = openTab(focusGroup(l, 0), 'q', { preview: true });
    expect(show(l)).toBe('(a b q*?) | c*');
  });

  it('is no longer one once it is moved or split off', () => {
    const l = openTab(one('a'), 'p', { preview: true });
    expect(splitWith(l, 'p', 2).preview).toBeNull();
    expect(closeTab(l, 'p').preview).toBeNull();
  });

  it('addTabAfter places a background tab right after the parent without stealing focus', () => {
    const base = openTab(one('a', 'b', 'c'), 'a');
    expect(show(addTabAfter(base, 'child', 'a'))).toBe('(a* child b c)');
    expect(show(addTabAfter(two(), 'child', 'a'))).toBe('a* child b | (c*)');
    expect(show(addTabAfter(two(), 'child', null))).toBe('a* b | (c* child)');
    expect(show(addTabAfter(emptyLayout, 'child', null))).toBe('(child*)');
  });
});

describe('splitting', () => {
  it('puts a tab in a group of its own, beside the one in focus', () => {
    expect(show(two())).toBe('a* b | (c*)');
    expect(two().groups.map((g) => g.size)).toEqual([1, 1]);
    expect(splitWith(resizeGroups(two(), 1, 0.7), 'new', 3).groups.map((g) => g.size)).toEqual([1, 1, 1]);
    expect(show(splitWith(one('a'), 'new', 2))).toBe('a* | (new*)');
    expect(show(splitWith(focusGroup(two(), 0), 'new', 3))).toBe('a* b | (new*) | c*');
  });

  it('does nothing without room, or when a group would be left empty', () => {
    for (const l of [one('a'), two(), emptyLayout]) {
      expect(splitWith(l, 'a', l.groups.length)).toBe(l);
    }
    expect(splitWith(one('a'), 'a', 2)).toEqual(one('a'));
    expect(splitWith(emptyLayout, 'x', 2)).toBe(emptyLayout);
  });

  it('a tab is in one group only: opening it again goes there', () => {
    const l = openTab(focusGroup(two(), 0), 'c');
    expect(show(l)).toBe('a* b | (c*)');
    expect(shownTabs(l)).toEqual(['a', 'c']);
  });
});

describe('joining and moving', () => {
  it('joins into the neighbour, and what is in front stays there', () => {
    expect(show(joinGroup(two(), 1))).toBe('(a b c*)');
    expect(show(joinGroup(focusGroup(two(), 0), 1))).toBe('(a* b c)');
    expect(show(joinGroup(two(), 0))).toBe('(a b c*)');
    expect(joinGroup(one('a'), 0)).toEqual(one('a'));
  });

  it('a group goes with its last tab, and its space to a neighbour', () => {
    const l = closeTab(two(), 'c');
    expect(show(l)).toBe('(a* b)');
    expect(l.groups[0].size).toBe(2);
    expect(show(closeTab(splitWith(focusGroup(two(), 0), 'new', 3), 'a'))).toBe('b* | (new*) | c*');
  });

  it('moves tabs between groups and along one', () => {
    expect(show(moveTab(two(), 'b', 1))).toBe('a* | (c b*)');
    expect(show(moveTab(two(), 'b', 1, 0))).toBe('a* | (b* c)');
    expect(show(moveTab(two(), 'c', 0))).toBe('(a b c*)');
    expect(show(moveTab(one('a', 'b', 'c'), 'c', 0, 0))).toBe('(c* a b)');
    const l = two();
    expect(moveTab(l, 'nope', 0)).toBe(l);
    expect(moveTab(l, 'a', 9)).toBe(l);
  });
});

describe('room', () => {
  it('is there for two always, and for three when each keeps 80 columns', () => {
    expect([0, 1500, 1985, 1986, 3000].map((w) => maxGroups(stage(w)))).toEqual([2, 2, 2, 3, 3]);
  });

  it('two are side by side while each keeps its columns, else stacked, or as chosen', () => {
    const l = two();
    expect([directionOf(l, stage(1200)), directionOf(l, stage(900))]).toEqual(['row', 'column']);
    expect(directionOf({ ...l, split: 'column' }, stage(3000))).toBe('column');
    expect(directionOf({ ...l, split: 'row' }, stage(900))).toBe('row');
    // Not where half of it is no terminal any more.
    expect([fitsRow(stage(700)), fitsRow(stage(600)), fitsRow(stage(0))]).toEqual([true, false, true]);
    expect(directionOf({ ...l, split: 'row' }, stage(600))).toBe('column');
    expect(directionOf({ ...splitWith(l, 'new', 3), split: 'column' }, stage(3000))).toBe('row');
  });

  it('with less of it, groups are joined from the end', () => {
    const l = splitWith(two(), 'd', 3);
    expect(show(l)).toBe('a* b | c* | (d*)');
    expect(show(fitLayout(l, 2))).toBe('a* b | (c d*)');
    expect(fitLayout(l, 2).groups.map((g) => g.size)).toEqual([1, 1]);
    expect(fitLayout(l, 3)).toBe(l);
  });

  it('is divided as the divider says, within limits', () => {
    const l = resizeGroups(two(), 1, 0.7);
    expect(l.groups.map((g) => g.size)).toEqual([1.4, expect.closeTo(0.6)]);
    expect(resizeGroups(two(), 1, 0.01).groups[0].size).toBeCloseTo(0.4);
    expect(resizeGroups(two(), 1, 5).groups[0].size).toBeCloseTo(1.6);
    const same = two();
    expect(resizeGroups(same, 1, NaN)).toBe(same);
    expect(resizeGroups(same, 0, 0.5)).toBe(same);
    expect(rects(l, 'row').map((r) => [Math.round(r.left), Math.round(r.width), r.height])).toEqual([[0, 70, 100], [70, 30, 100]]);
    expect(rects(l, 'column').map((r) => [Math.round(r.top), Math.round(r.height), r.width])).toEqual([[0, 70, 100], [70, 30, 100]]);
  });
});

describe('tabs whose session changes', () => {
  it('stay where they are, under their new key, and take the place of one that was there', () => {
    expect(show(renameTabs(one('a', 'b'), new Map([['a', 'x']])))).toBe('(x* b)');
    expect(show(renameTabs(selectTab(one('a', 'b', 'c'), 'b'), new Map([['a', 'b']])))).toBe('(b* c)');
    expect(show(renameTabs(one('a', 'b'), new Map([['a', 'b'], ['b', 'a']])))).toBe('(b* a)');
  });

  it('also across groups, where what was in front stays in front', () => {
    expect(show(renameTabs(two(), new Map([['a', 'c']])))).toBe('(c* b)');
    expect(show(renameTabs(openTab(one('a'), 'p', { preview: true }), new Map([['p', 'q']])))).toBe('(a q*?)');
  });

  it('are dropped when they cannot be shown', () => {
    expect(show(pruneTabs(two(), (k) => k !== 'c'))).toBe('(a* b)');
    expect(show(pruneTabs(selectTab(one('a', 'b', 'c'), 'b'), (k) => k !== 'b'))).toBe('(a* c)');
    const l = two();
    expect(pruneTabs(l, () => true)).toBe(l);
  });
});

describe('a saved layout', () => {
  const isTab = (k: string) => /^[st]:./.test(k);

  it('comes back as it was', () => {
    let l = layoutOf(['s:a', 's:b'], 's:b');
    l = { ...resizeGroups(splitWith(l, 't:c', 2), 1, 0.6), preview: 's:a', split: 'column' };
    expect(readLayout(JSON.parse(JSON.stringify(l)), isTab)).toEqual(l);
  });

  it.each([null, 7, 'x', [], {}, { groups: 'x' }, { groups: [] }, { groups: [null, 7, { tabs: 'x' }] }])('is nothing for %j', (saved) => {
    expect(readLayout(saved, isTab)).toBeNull();
  });

  it('is put right where it is not one', () => {
    const l = readLayout(
      {
        groups: [
          { id: 'x', tabs: ['s:a', 5, 'q:z', 's:a'], selected: 's:gone', size: -3 },
          { tabs: ['s:a', 't:b'], selected: 't:b', size: 'wide' },
          { tabs: [] },
          { tabs: ['s:fourth'] },
        ],
        focus: 9,
        preview: 's:gone',
        split: 'diagonal',
      },
      isTab,
    )!;
    expect(show(l)).toBe('(s:a*) | t:b*');
    expect(l).toMatchObject({ preview: null, split: 'auto' });
    expect(l.groups.every((g) => g.size > 0)).toBe(true);
    expect(new Set(allTabs(l)).size).toBe(allTabs(l).length);
  });

  it('from before there were groups is one group', () => {
    expect(show(layoutOf(['s:a', 's:b', 's:a'], 's:b'))).toBe('(s:a s:b*)');
    expect(selectedTab(layoutOf(['s:a'], 's:gone'))).toBe('s:a');
    expect(layoutOf([], null)).toEqual(emptyLayout);
  });
});
