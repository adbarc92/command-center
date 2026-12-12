import { describe, expect, it } from 'vitest';
import { externalWaiterOf, graphMarks, isWorkspace, itemKey, linkWaiting, OLDER_MS, sectionKeys, sourceSections, trayExtra, waitingRows, WAITING_CAP } from './logic';
import { feedItem, NOW, shown } from './testkit';

const none = new Set<string>();

describe('the source sections', () => {
  it('group items by folder, newest first, with No folder last', () => {
    const [s] = sourceSections(
      [
        shown([
          feedItem({ id: 'a', updatedMs: NOW - 5000, project: 'C:/work/alpha' }),
          feedItem({ id: 'b', updatedMs: NOW - 1000 }),
          feedItem({ id: 'c', updatedMs: NOW - 2000, project: 'c:\\work\\Alpha' }),
          feedItem({ id: 'd', updatedMs: NOW - 9000, project: 'C:/work/beta' }),
        ]),
      ],
      { nowMs: NOW, collapsed: none },
    );
    expect(s.label).toBe('Runs');
    expect(s.count).toBe(4);
    expect(s.groups.map((g) => g.rows.map((r) => r.item.id))).toEqual([['c', 'a'], ['d'], ['b']]);
    expect(s.groups.at(-1)!.folder).toBeNull();
  });

  it('fold done items older than a day under Older, and sort a time ahead as now', () => {
    const [s] = sourceSections(
      [shown([feedItem({ id: 'old', status: 'done', updatedMs: NOW - OLDER_MS - 1 }), feedItem({ id: 'ahead', updatedMs: NOW + 99_000 })])],
      { nowMs: NOW, collapsed: none },
    );
    expect(s.older!.rows.map((r) => r.item.id)).toEqual(['old']);
    expect(s.older!.open).toBe(false);
    expect(s.groups[0].rows[0]).toMatchObject({ ahead: true, sortMs: NOW });
    expect(sectionKeys([s])).toEqual(['xs:k1', itemKey('k1', 'ahead'), 'xo:k1']);
  });

  it('leave out a source with nothing to show, and filter by words', () => {
    const feeds = [shown([feedItem({ title: 'Spec the importer' })]), shown([], { key: 'k2' }), shown([], { key: 'k3', feed: null, problem: 'missing' })];
    expect(sourceSections(feeds, { nowMs: NOW, collapsed: none }).map((s) => s.key)).toEqual(['k1']);
    expect(sourceSections(feeds, { nowMs: NOW, collapsed: none, words: ['importer'] })).toHaveLength(1);
    expect(sourceSections(feeds, { nowMs: NOW, collapsed: none, words: ['nothing'] })).toHaveLength(0);
  });
});

describe('Waiting on you and the tray', () => {
  const waiting = (n: number, over = {}) => Array.from({ length: n }, (_, i) => feedItem({ id: `w${i}`, status: 'waiting', updatedMs: NOW - i, ...over }));
  const never = () => false;

  it('take waiting items only from sources whose attention switch is on, capped per source', () => {
    const rows = waitingRows([shown(waiting(7)), shown(waiting(2), { key: 'k2', attention: false })], never, NOW);
    expect(rows).toHaveLength(WAITING_CAP);
    expect(rows.every((r) => r.sourceKey === 'k1')).toBe(true);
    expect(trayExtra(rows)).toBe(1);
    // Its own key under Waiting on you, apart from its row in the source's section.
    expect(rows[0].key).toBe('xw:k1/w0');
    expect(trayExtra(waitingRows([shown(waiting(2)), shown(waiting(1), { key: 'k2' })], never, NOW))).toBe(2);
  });

  it('leave out an item whose linked session is already waiting', () => {
    const byId = new Map([['s1', { source: 'claude-code' }]]);
    const isWaiting = linkWaiting(byId, [{ id: 's1' }]);
    const items = [feedItem({ id: 'a', status: 'waiting', session: { source: 'claude-code', id: 's1' } }), feedItem({ id: 'b', status: 'waiting', session: { source: 'other', id: 's1' } })];
    expect(waitingRows([shown(items)], isWaiting, NOW).map((r) => r.item.id)).toEqual(['b']);
  });

  it('never take an unknown status', () => {
    expect(waitingRows([shown([feedItem({ status: 'Waiting' }), feedItem({ id: 'x', status: 'paused' })])], never, NOW)).toEqual([]);
  });

  it('turn a waiting item row into a Waiter with sanitized displayText, stable episode, and per-source cooldownKey', () => {
    const [aheadNoDetail, withDetail] = waitingRows(
      [
        shown(
          [
            feedItem({
              id: 'a',
              status: 'waiting',
              title: 'Gate\u202e A',
              detail: 'Needs\u200b review',
              updatedMs: NOW - 1000,
            }),
            feedItem({ id: 'b', status: 'waiting', title: 'Gate B', updatedMs: NOW + 60_000 }),
          ],
          { label: 'Runs\u202e' },
        ),
      ],
      never,
      NOW,
    );
    expect(externalWaiterOf(aheadNoDetail)).toEqual({
      id: itemKey('k1', 'b'),
      episode: 'ext:waiting',
      sinceMs: NOW,
      project: 'Runs\\u{202e}',
      why: 'Gate B',
      sure: true,
      cooldownKey: 'k1',
    });
    expect(externalWaiterOf(withDetail)).toEqual({
      id: itemKey('k1', 'a'),
      episode: 'ext:waiting',
      sinceMs: NOW - 1000,
      project: 'Runs\\u{202e}',
      why: 'Gate\\u{202e} A — Needs\\u{200b} review',
      sure: true,
      cooldownKey: 'k1',
    });
  });
});

describe('the graph marks', () => {
  it('match by repo and node, one per source, the newest, with every item in the tooltip', () => {
    const marks = graphMarks(
      [
        shown([
          feedItem({ id: 'a', status: 'working', updatedMs: NOW - 5000, graph: { repo: 'vantage', node: 'O5b' } }),
          feedItem({ id: 'b', status: 'waiting', updatedMs: NOW - 1000, graph: { repo: 'vantage', node: 'O5b' }, session: { source: 'claude-code', id: 's9' } }),
          feedItem({ id: 'c', graph: { repo: 'other', node: 'O5b' } }),
        ]),
        shown([feedItem({ id: 'd', status: 'done', graph: { repo: 'vantage', node: 'O5b' } })], { key: 'k2', label: 'Fleet' }),
      ],
      'vantage',
    );
    const m = marks.get('O5b')!;
    expect(m.marks.map((x) => [x.sourceKey, x.status])).toEqual([
      ['k1', 'waiting'],
      ['k2', 'done'],
    ]);
    expect(m.tip.split('\n')).toHaveLength(3);
    expect(m.session).toEqual({ source: 'claude-code', id: 's9' });
    expect(graphMarks([shown([feedItem({ graph: { repo: 'vantage', node: 'X' } })])], null).size).toBe(0);
  });

  it('keep each item on one line of the tooltip, even when its text holds a line break', () => {
    const node = { repo: 'vantage', node: 'O5b' };
    const m = graphMarks([shown([feedItem({ id: 'a', title: 'one\nOpens session s1', graph: node }), feedItem({ id: 'b', graph: node })])], 'vantage').get('O5b')!;
    const lines = m.tip.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines.some((l) => l.startsWith('Opens session'))).toBe(false);
  });
});

describe('New session here', () => {
  it('is only for a folder the operator added', () => {
    const ws = [{ path: 'C:\\work\\alpha' }];
    expect(isWorkspace('c:/work/alpha', ws)).toBe(true);
    expect(isWorkspace('C:/work/alpha/sub', ws)).toBe(false);
    expect(isWorkspace(undefined, ws)).toBe(false);
    // Hiding a folder only seen in the scan writes a hidden entry: that is not adding it.
    expect(isWorkspace('C:/work/beta', [{ path: 'C:/work/beta', hidden: true }])).toBe(false);
  });
});
