import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Conversation from './Conversation.svelte';
import { renderMarkdown } from './markdown';
import { setMarkdownRenderer } from './markdown-renderer';
import { SessionsStore } from './store.svelte';
import { agent, agentSays, calls, entry, operator, results } from './talk-testkit';
import { deferred, FakeClock, fakeApi, memoryConfig, settle, summary, T0, type Deferred } from './testkit';
import type { TranscriptBlock, TranscriptEntry } from './types';

// The text in the conversation, which is untrusted: that it is always shown, as text or as safe
// Markdown, where its links go, and what is said when something could not be read or shown.

let skipped = 0;
beforeEach(() => {
  skipped = 0;
  const real = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => real() + skipped);
});
afterEach(() => {
  cleanup();
  setMarkdownRenderer(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'clipboard');
});

function mount(entries: unknown) {
  const api = fakeApi({ sessions: [summary({ id: 'past' })] });
  api.transcripts.past = entries as TranscriptEntry[];
  const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
  const view = render(Conversation, { props: { store, summary: summary({ id: 'past' }), pty: null } });
  return { ...view, api, store };
}
type View = ReturnType<typeof mount>;
let mtime = T0;
/** The file changes and is read again. */
async function reread(view: View, list?: unknown) {
  if (list !== undefined) view.api.transcripts.past = list as TranscriptEntry[];
  skipped += 2000;
  await view.rerender({ summary: summary({ id: 'past', fileMtimeMs: ++mtime }) });
  await settle(5);
}
const prose = () => screen.queryAllByTestId('prose').map((el) => el.textContent);

describe('links', () => {
  let opened: unknown[][];
  beforeEach(() => {
    opened = [];
    vi.spyOn(window, 'open').mockImplementation(((...args: unknown[]) => (opened.push(args), null)) as typeof window.open);
  });

  // The link is put in the container by hand: what is tested is the handler, not the rendering.
  async function link() {
    const { container } = mount([entry()]);
    await screen.findByText('hello');
    const a = document.createElement('a');
    a.href = 'https://example.com';
    container.querySelector('.body')!.append(a);
    return a;
  }
  const aux = (button: number) => new MouseEvent('auxclick', { bubbles: true, cancelable: true, button });

  it.each([2, 3, 4])('does not open a link on auxclick of button %i, and leaves the event alone', async (button) => {
    const event = aux(button);
    (await link()).dispatchEvent(event);
    await settle();
    expect(opened).toEqual([]);
    expect(event.defaultPrevented).toBe(false);
  });

  it('opens a link on a middle click, outside the app window', async () => {
    const event = aux(1);
    (await link()).dispatchEvent(event);
    await settle();
    expect(opened).toEqual([['https://example.com', '_blank', 'noopener,noreferrer']]);
    expect(event.defaultPrevented).toBe(true);
  });
});

describe('Markdown that is slow to parse', () => {
  it.each([
    ['', '*a '], ['', 'a_'], ['', '[a]('], ['', '_a'], ['www.', '?!'],
  ])('shows %j then %j repeated without holding up the page', async (head, unit) => {
    const text = head + unit.repeat(63_000 / unit.length);
    const started = performance.now();
    const { container } = mount([agentSays(text)]);
    await waitFor(() => expect(prose()).toHaveLength(1), { timeout: 60_000 });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(container.querySelector('.md')?.textContent).toBe(text);
    cleanup();
    mount([operator('Go'), agentSays(text, { stopReason: 'end_turn' })]);
    await waitFor(() => expect(screen.getByTestId('summary').textContent).toContain(text.trim()), { timeout: 60_000 });
    expect(performance.now() - started).toBeLessThan(4000);
  }, 300_000);
});

describe('Markdown arrives after the text', () => {
  let asked: string[];
  let answers: Record<string, Deferred<string | null>>;
  beforeEach(() => {
    asked = [];
    answers = {};
    setMarkdownRenderer({
      cached: () => undefined,
      render: (text) => (asked.push(text), (answers[text] ??= deferred()).promise),
    });
  });
  const texts = (...list: string[]) => list.map((text, i) => agentSays(text, { uuid: `u${i}` }));

  it('shows the text as text at once, then the rendered form', async () => {
    const { container } = mount(texts('**a** <b>x</b>\nsecond line'));
    await waitFor(() => expect(asked).toHaveLength(1));
    const md = container.querySelector('.md')!;
    expect(md.textContent).toBe('**a** <b>x</b>\nsecond line');
    expect(md.querySelector('b')).toBeNull();
    answers[asked[0]].resolve('<p><strong>a</strong></p>');
    await waitFor(() => expect(md.querySelector('strong')?.textContent).toBe('a'));
    expect(md.textContent).toBe('a');
  });

  it('keeps the text when it could not be rendered', async () => {
    const { container } = mount(texts('**a**'));
    await waitFor(() => expect(asked).toHaveLength(1));
    answers['**a**'].resolve(null);
    await settle();
    expect(container.querySelector('.md')?.textContent).toBe('**a**');
  });

  it('does not put an answer for old text over new text', async () => {
    const view = mount(texts('old'));
    const { container } = view;
    await waitFor(() => expect(asked).toEqual(['old']));
    await reread(view, texts('new'));
    await waitFor(() => expect(asked).toEqual(['old', 'new']));
    answers.old.resolve('<p>OLD</p>');
    await settle();
    expect(container.querySelector('.md')?.textContent).toBe('new');
  });

  it('renders only what comes near the visible part', async () => {
    let seen!: (entries: { target: Element; isIntersecting: boolean }[]) => void;
    const observed = new Set<Element>();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof seen) {
        seen = callback;
      }
      observe = (el: Element) => void observed.add(el);
      unobserve = (el: Element) => void observed.delete(el);
      disconnect = () => observed.clear();
    });
    const { unmount } = mount(texts('a', 'b', 'c'));
    await waitFor(() => expect(observed.size).toBe(3));
    expect(asked).toEqual([]);
    const [, b] = observed;
    seen([{ target: b, isIntersecting: true }, { target: [...observed][0], isIntersecting: false }]);
    expect(asked).toEqual(['b']);
    expect(observed.size).toBe(2);
    unmount();
    expect(observed.size).toBe(0);
  });

  // jsdom has no layout, so the heights are given: each block is 100 tall as text, 300 rendered.
  function fakeLayout(container: Element, scrollTop: number) {
    const scroller = container.querySelector<HTMLElement>('.body')!;
    const blocks = Array.from(container.querySelectorAll<HTMLElement>('.md > div'));
    const height = (el: Element) => (el.querySelector('p') ? 300 : 100);
    const total = () => blocks.reduce((sum, el) => sum + height(el), 0);
    let top = scrollTop;
    Object.defineProperties(scroller, {
      clientHeight: { get: () => 150 },
      scrollHeight: { get: total },
      scrollTop: { get: () => top, set: (v: number) => void (top = Math.max(0, Math.min(v, total() - 150))) },
    });
    scroller.getBoundingClientRect = () => ({ top: 0, height: 150 }) as DOMRect;
    container.querySelector('.talk')!.getBoundingClientRect = () => ({ top: -top, bottom: total() - top }) as DOMRect;
    blocks.forEach((el, i) => {
      el.getBoundingClientRect = () =>
        ({ top: blocks.slice(0, i).reduce((sum, b) => sum + height(b), 0) - top, height: height(el) }) as DOMRect;
    });
    return { scroller, blocks };
  }

  it('keeps what is being read in place when something above it grows, and when something below does', async () => {
    const { container } = mount(texts('a', 'b', 'c', 'd', 'e'));
    await waitFor(() => expect(asked).toHaveLength(5));
    const { scroller, blocks } = fakeLayout(container, 200); // block c is at the top
    answers.a.resolve('<p>A</p>');
    await waitFor(() => expect(blocks[0].querySelector('p')).not.toBeNull());
    expect(scroller.scrollTop).toBe(400);
    expect(blocks[2].getBoundingClientRect().top).toBe(0);
    answers.e.resolve('<p>E</p>');
    await waitFor(() => expect(blocks[4].querySelector('p')).not.toBeNull());
    expect(scroller.scrollTop).toBe(400);
  });

  it('stays at the end when it is at the end', async () => {
    const { container } = mount(texts('a', 'b', 'c'));
    await waitFor(() => expect(asked).toHaveLength(3));
    const { scroller, blocks } = fakeLayout(container, 150);
    answers.c.resolve('<p>C</p>');
    await waitFor(() => expect(blocks[2].querySelector('p')).not.toBeNull());
    expect(scroller.scrollTop).toBe(350);
  });
});

describe('a read that fails', () => {
  async function failing() {
    const view = mount([operator('kept', { uuid: 'a' })]);
    await waitFor(() => expect(screen.getByText('kept')).toBeTruthy());
    const read = view.api.sessionTranscript;
    let calls = 0;
    view.api.sessionTranscript = () => (calls++, Promise.reject('the file is locked'));
    await reread(view);
    return { ...view, calls: () => calls, works: () => (view.api.sessionTranscript = read) };
  }

  it('can be tried again when nothing could be read, and says each time why not', async () => {
    const api = fakeApi();
    const read = api.sessionTranscript;
    let calls = 0;
    api.sessionTranscript = () => (calls++, Promise.reject('the file is locked'));
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    render(Conversation, { props: { store, summary: summary({ id: 'past' }), pty: null } });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('the file is locked');
    await fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await settle();
    expect(calls).toBe(2);
    expect(screen.getByRole('alert').textContent).toContain('the file is locked');
    api.sessionTranscript = read;
    api.transcripts.past = [entry()];
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByText('hello')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps showing what was read before, says it is not the latest, and can be tried again', async () => {
    const { api, works } = await failing();
    expect(screen.getByText('kept')).toBeTruthy();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('the file is locked');
    api.transcripts.past = [operator('newer', { uuid: 'a' })];
    works();
    await fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByText('newer')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps showing it when the answer is not a list, too', async () => {
    const view = await failing();
    view.api.sessionTranscript = async () => null as never;
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    expect(screen.getByText('kept')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('not a list');
  });

  it('asks once however often it is clicked while it is being read', async () => {
    const view = await failing();
    const answer = deferred<TranscriptEntry[]>();
    let calls = 0;
    view.api.sessionTranscript = () => (calls++, answer.promise);
    const button = screen.getByRole('button', { name: 'Try again' });
    button.click();
    button.click();
    await settle();
    button.click();
    expect(calls).toBe(1);
    expect(screen.getByText('kept')).toBeTruthy();
    answer.resolve([entry()]);
    await waitFor(() => expect(screen.getByText('hello')).toBeTruthy());
  });
});

describe('where a link goes', () => {
  beforeEach(() => setMarkdownRenderer({ cached: renderMarkdown, render: async (text) => renderMarkdown(text) }));
  const target = () => screen.queryByTestId('link-target');

  async function links() {
    const view = mount([agentSays('[the docs](https://evil.example/x "https://github.com") and [**mail**](mailto:a@b.example)')]);
    await waitFor(() => expect(view.container.querySelectorAll('.md a')).toHaveLength(2));
    const [web, mail] = Array.from(view.container.querySelectorAll<HTMLAnchorElement>('.md a'));
    return { ...view, web, mail };
  }

  it('to a file opens it in the editor with a plain click, found in the session folder', async () => {
    const view = mount([agentSays('Changed [store.ts:42](src/lib/store.ts#L42) and [the notes](docs/notes.md).')]);
    await waitFor(() => expect(view.container.querySelectorAll('.md a')).toHaveLength(2));
    const [code, notes] = Array.from(view.container.querySelectorAll<HTMLAnchorElement>('.md a'));
    const windows = vi.spyOn(window, 'open').mockReturnValue(null);
    await fireEvent.mouseOver(code);
    expect(target()!.textContent).toMatch(/^\s*Opens\s+src\/lib\/store\.ts:42\s*$/); // not "in your editor": it may be the folder
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    code.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true); // the app window goes nowhere
    await settle();
    expect(view.api.callsTo('openInEditor')).toEqual([['src/lib/store.ts', 42, undefined, 'C:/work/alpha']]);
    expect(windows).not.toHaveBeenCalled();

    view.api.openImpl = async () => {
      throw 'Could not find docs/notes.md.';
    };
    await fireEvent.click(notes);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Could not find docs/notes.md.'));
  });

  it('is shown while the pointer is on it, and only then', async () => {
    const { web, mail, container } = await links();
    expect(target()).toBeNull();
    await fireEvent.mouseOver(web);
    expect(target()!.textContent).toContain('evil.example');
    expect(target()!.textContent).toContain('https://evil.example/x');
    expect(target()!.textContent).not.toContain('github');
    await fireEvent.mouseOver(mail.querySelector('strong')!);
    expect(target()!.textContent).toContain('mailto:a@b.example');
    await fireEvent.mouseOver(container.querySelector('.md')!);
    expect(target()).toBeNull();
    await fireEvent.mouseOver(web);
    await fireEvent.mouseLeave(container.querySelector('.body')!);
    expect(target()).toBeNull();
  });

  it('is that of the link the pointer or the focus came to last', async () => {
    const { web, mail, container } = await links();
    await fireEvent.mouseOver(web);
    mail.focus(); // the pointer rests where it is
    await settle();
    expect(target()!.textContent).toContain('mailto:a@b.example');
    expect(target()!.textContent).not.toContain('evil.example');
    mail.blur();
    await settle();
    expect(target()!.textContent).toContain('https://evil.example/x');
    mail.focus();
    await fireEvent.mouseOver(web);
    expect(target()!.textContent).toContain('https://evil.example/x');
    await fireEvent.mouseLeave(container.querySelector('.body')!);
    expect(target()!.textContent).toContain('mailto:a@b.example');
  });

  it('stays that of the focused link when the list scrolls another one under a resting pointer', async () => {
    const { web, mail, container } = await links();
    const list = container.querySelector('.body')!;
    await fireEvent.mouseOver(list, { screenX: 50, screenY: 60 });
    mail.focus();
    await fireEvent.scroll(list);
    await fireEvent.mouseOver(web, { screenX: 50, screenY: 60 });
    expect(target()!.textContent).toContain('mailto:a@b.example');
    await fireEvent.mouseMove(web, { screenX: 50, screenY: 60 });
    expect(target()!.textContent).toContain('mailto:a@b.example');
    await fireEvent.mouseMove(web, { screenX: 51, screenY: 60 });
    expect(target()!.textContent).toContain('https://evil.example/x');
  });

  it('knows where the pointer came to rest, though it was not over anything new there', async () => {
    const { web, mail, container } = await links();
    const list = container.querySelector('.body')!;
    await fireEvent.mouseOver(list, { screenX: 10, screenY: 10 });
    await fireEvent.mouseMove(list, { screenX: 50, screenY: 60 });
    mail.focus();
    await fireEvent.scroll(list);
    await fireEvent.mouseOver(web, { screenX: 50, screenY: 60 });
    expect(target()!.textContent).toContain('mailto:a@b.example');
  });

  it('is that of the link under the pointer again when the pointer moves on it', async () => {
    const { web, mail } = await links();
    await fireEvent.mouseOver(web, { screenX: 10, screenY: 10 });
    mail.focus();
    await fireEvent.mouseMove(web, { screenX: 11, screenY: 10 });
    expect(target()!.textContent).toContain('https://evil.example/x');
  });

  it('is shown while it has the focus, and the pointer comes first', async () => {
    const { web, mail, container } = await links();
    web.focus();
    await settle();
    expect(target()!.textContent).toContain('https://evil.example/x');
    await fireEvent.mouseOver(mail);
    expect(target()!.textContent).toContain('mailto:a@b.example');
    await fireEvent.mouseOver(container.querySelector('.md')!);
    expect(target()!.textContent).toContain('https://evil.example/x');
    web.blur();
    await settle();
    expect(target()).toBeNull();
  });

  it('is not shown any more when the link is gone', async () => {
    const view = await links();
    await fireEvent.mouseOver(view.web);
    view.web.focus();
    await reread(view, [operator('hello')]);
    await waitFor(() => expect(screen.getByText('hello')).toBeTruthy());
    await settle();
    expect(target()).toBeNull();
  });

  it('is not put on the clipboard when it holds a line break or a control character', async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => void written.push(t) } });
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: () => Promise.reject('no') });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: () => Promise.reject('no') };
    try {
      const { web, container } = await links();
      for (const href of ['https://a.example/\ncalc\n', 'https://a.example/\u2028x', 'https://a.example/\u001b[201~']) {
        web.setAttribute('href', href); // past the renderer, which lets none of these through
        web.click();
        await settle();
        expect(container.querySelector('.notice')?.textContent).not.toMatch(/[\p{Cc}\u2028\u2029]/u);
      }
      expect(written).toEqual([]);
      web.setAttribute('href', 'https://a.example/plain');
      web.click();
      await settle();
      expect(written).toEqual(['https://a.example/plain']);
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    }
  });
});

describe('entries it did not expect', () => {
  it.each([
    ['empty', ['', '', '']],
    ['repeated', ['x', 'x', 'y', 'x']],
    ['like a key', ['x', '0:x', '1:x', 'x', '0:0:x']],
    ['missing', [undefined, 'undefined', null, 'null', undefined]],
  ])('shows every one when ids are %s, before and after the list moves on', async (_, ids) => {
    const list = (from: number) => [...ids.slice(from), ...ids].map((uuid, i) => agentSays(`t${from}-${i}`, { uuid: uuid as string }));
    const view = mount(list(0));
    await waitFor(() => expect(prose()).toHaveLength(ids.length * 2));
    await reread(view, list(1));
    // What was read before them may stay.
    expect(prose().slice(-list(1).length)).toEqual(list(1).map((e) => (e.blocks[0] as { text: string }).text));
    expect(prose().length).toBeLessThanOrEqual(ids.length * 2);
  });

  it.each([1e300, -8.64e15 - 1, Infinity, 'soon'])('shows a message whose time is %s', async (timestampMs) => {
    const { container } = mount([operator('hello', { timestampMs: timestampMs as number })]);
    expect(await screen.findByText('hello')).toBeTruthy();
    expect(container.querySelector('time')).toBeNull();
  });

  it('shows the others when some are not entries at all', async () => {
    mount([null, 5, {}, { blocks: null }, entry({ blocks: null as never }), operator('hello'), agentSays('fine'), 'x']);
    expect(await screen.findByText('hello')).toBeTruthy();
    expect(prose()).toEqual(['fine']);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says so in place when one part cannot be shown, shows the others, and tries again when it is read again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let broken = true;
    setMarkdownRenderer({
      cached: (text) => {
        if (broken && text === 'bad') throw new Error('odd \u202e');
        return null;
      },
      render: async () => null,
    });
    const view = mount([operator('hello'), agentSays('bad'), agentSays('fine')]);
    expect(await screen.findByText('fine')).toBeTruthy();
    expect(screen.getByTestId('entry-error').textContent).toContain('could not be shown');
    expect(screen.getByTestId('entry-error').textContent).toContain('odd \\u{202e}');
    broken = false;
    await reread(view);
    await waitFor(() => expect(screen.queryByTestId('entry-error')).toBeNull());
    expect(prose()).toEqual(['bad', 'fine']);
  });

  it('says so when they cannot be put together, and tries again when they are read again', async () => {
    const odd = { get kind(): never { throw new Error('odd'); } } as unknown as TranscriptBlock;
    const view = mount([entry({ blocks: [odd] })]);
    expect((await screen.findByRole('alert')).textContent).toContain('could not be shown');
    await reread(view, [operator('better')]);
    expect(await screen.findByText('better')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([[null], [undefined], [{}], ['x']])('shows an error when the answer is %j instead of a list', async (value) => {
    const api = fakeApi();
    api.sessionTranscript = async () => value as never;
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    render(Conversation, { props: { store, summary: summary({ id: 'past' }), pty: null } });
    expect((await screen.findByRole('alert')).textContent).toContain('could not be read');
    expect(screen.queryByText(/Reading the conversation/)).toBeNull();
  });

  it.each([[''], [undefined], [null], [new Error('')], [{ message: '' }], [() => {}], [{ message: Object.create(null) }]])(
    'shows an error when the read fails with %o',
    async (reason) => {
      const api = fakeApi();
      api.sessionTranscript = () => Promise.reject(reason);
      const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
      render(Conversation, { props: { store, summary: summary({ id: 'past' }), pty: null } });
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain('could not be read');
      expect(screen.queryByText(/Reading the conversation/)).toBeNull();
      for (const p of alert.querySelectorAll('p')) expect(p.textContent).not.toMatch(/^\s*(null|undefined)?\s*$/);
    },
  );
});

describe('short texts from the transcript', () => {
  const x = 'a\u202eb\u001b';
  const written = 'a\\u{202e}b\\u{1b}';

  it('are shown with nothing in them that reorders or hides the rest', async () => {
    const api = fakeApi();
    api.transcripts.past = [
      operator('Go'),
      calls({ id: 'a', tool: 'other', name: x, target: null }, { id: 'b', target: x }),
      results({ id: 'a', preview: `\t1 ${x}\nsecond` }),
      operator(`<task-notification><summary>note ${x}</summary></task-notification>`, { userKind: 'notification' }),
      operator(`<command-name>/go</command-name><command-args>${x}</command-args>`, { userKind: 'command' }),
    ];
    api.agents.past = [agent({ toolUseId: 'a', type: x, description: `desc ${x}`, finished: true, report: `rep ${x}` })];
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    const s = summary({ id: 'past', projectDir: `C:/${x}` });
    render(Conversation, { props: { store, summary: s, pty: null, error: `no ${x}` } });
    const fold = await screen.findByTestId('fold');
    await fireEvent.click(within(fold).getByRole('button'));
    expect(screen.getByTestId('resume-error').textContent).toContain(`no ${written}`);
    expect(screen.getByTestId('resume-error').textContent).toContain(`C:/${written}`);
    const [a, b] = screen.getAllByTestId('call');
    expect(a.querySelector('.verb')?.textContent).toBe(written);
    expect(a.querySelector('.preview')?.textContent?.trim()).toBe(`1 ${written}`);
    expect(b.querySelector('.target')?.textContent).toBe(written);
    expect(screen.getByTestId('note').textContent).toContain(`note ${written}`);
    expect(screen.getAllByTestId('said')[1].textContent).toContain(`/go ${written}`);
    await waitFor(() => expect(screen.getByTestId('agent').textContent).toContain(`desc ${written}`));
    expect(screen.getByTestId('agent').querySelector('.say')!.textContent).toContain(`rep ${written}`);
  });

  it.each(['line one\r\nline two\r\n', 'line one\r\n', 'line one\nline two', 'line one\rline two', '\r\n\r\n  line one\r\n'])(
    'are the first line of %j',
    async (preview) => {
      const { container } = mount([operator('Go'), calls({ id: 'a' }, { id: 'b' }), results({ id: 'a', preview })]);
      await fireEvent.click(within(await screen.findByTestId('fold')).getByRole('button'));
      expect(container.querySelector('.preview')?.textContent).toBe('line one');
    },
  );
});

describe('errors', () => {
  it('are shown with nothing in them that reorders or hides the rest', async () => {
    const api = fakeApi();
    api.sessionTranscript = () => Promise.reject('cannot read C:/a\u202eb/x');
    const store = new SessionsStore({ api, clock: new FakeClock(), config: memoryConfig().store });
    render(Conversation, { props: { store, summary: summary({ id: 'past' }), pty: null } });
    expect((await screen.findByRole('alert')).textContent).toContain('cannot read C:/a\\u{202e}b/x');
    cleanup();

    const view = mount([operator('hello')]);
    await screen.findByText('hello');
    view.api.sessionTranscript = () => Promise.reject('cannot read C:/a\u202eb/x');
    await reread(view);
    expect((await screen.findByRole('alert')).textContent).toContain('cannot read C:/a\\u{202e}b/x');
  });

  it('are readable when they have several lines', async () => {
    const { store } = mount([]);
    cleanup();
    render(Conversation, { props: { store, summary: summary({ id: 'past' }), pty: null, error: 'no\r\nsuch\nfolder' } });
    expect((await screen.findByTestId('resume-error')).textContent).toContain('no\nsuch\nfolder');
  });
});

describe('untrusted content', () => {
  beforeEach(() => setMarkdownRenderer({ cached: renderMarkdown, render: async (text) => renderMarkdown(text) }));

  const hostile: TranscriptEntry[] = [
    operator('Hello <script>window.__pwned = 1</script> <img src=x onerror="window.__pwned = 1">'),
    agentSays('[a link](javascript:alert(1)) and [a real one](https://example.com) <iframe src="//x"></iframe>'),
    calls(
      { id: 'a', tool: 'other', name: '<img src=x onerror=alert(1)>', target: '<script>alert(1)</script>' },
      { id: 'b', tool: 'question', questions: [{ text: '<img src=x>', choices: ['<b>y</b>'] }] },
    ),
    results({ id: 'a', preview: '<img src=x onerror=alert(2)>\n<a href="javascript:alert(3)">x</a>' }, { id: 'b', preview: '<b>answer</b>' }),
    agentSays('<b>lead</b>\n\n<img src=x onerror=alert(4)> [s](javascript:alert(5))\n\n<iframe src="//y"></iframe> ok?', { stopReason: 'end_turn' }),
  ];
  const reporting = (report: string) => [agent({ toolUseId: 'a', description: '<img src=x>', finished: true, report })];

  async function mountHostile() {
    const view = mount(hostile);
    view.api.agents.past = reporting('<img src=x onerror=alert(6)> [r](javascript:alert(7))');
    await fireEvent.click(within(await screen.findByTestId('fold')).getAllByRole('button')[0]);
    await fireEvent.click(screen.getAllByTestId('call')[0].querySelector('button[aria-expanded]')!);
    await reread(view);
    await fireEvent.click((await screen.findByTestId('agent')).querySelector('button[aria-expanded]')!);
    return view.container;
  }

  it('lets no script, image, frame, event handler or javascript: link through as live markup', async () => {
    const container = await mountHostile();
    expect(container.querySelector('script, img, iframe, object, embed')).toBeNull();
    for (const el of Array.from(container.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name.startsWith('on'), `${el.tagName} ${attr.name}`).toBe(false);
        expect(attr.value.toLowerCase().includes('javascript:') && attr.name === 'href').toBe(false);
      }
    }
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
    // The hostile source is still there to read, as text.
    for (const text of [
      '<script>window.__pwned = 1</script>', '<img src=x onerror=alert(2)>', '<script>alert(1)</script>', '<b>answer</b>',
      '<img src=x onerror=alert(4)>', '<img src=x onerror=alert(6)>',
    ]) {
      expect(container.textContent).toContain(text);
    }
  });

  it('keeps real links but makes them unable to reach or navigate the app window', async () => {
    const container = await mountHostile();
    const links = Array.from(container.querySelectorAll('a'));
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://example.com']);
    expect(links[0].getAttribute('rel')).toBe('noopener noreferrer');
    const opened: unknown[][] = [];
    vi.spyOn(window, 'open').mockImplementation(((...args: unknown[]) => (opened.push(args), null)) as typeof window.open);
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    links[0].dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    await settle();
    expect(opened).toEqual([['https://example.com', '_blank', 'noopener,noreferrer']]);
  });

  it('opens the links of a report outside the app too', async () => {
    const view = mount([operator('Go'), calls({ id: 'a', tool: 'agent' }), results('a'), agentSays('Done.', { stopReason: 'end_turn' })]);
    view.api.agents.past = reporting('[r](https://example.com/r)');
    const opened: unknown[][] = [];
    vi.spyOn(window, 'open').mockImplementation(((...args: unknown[]) => (opened.push(args), null)) as typeof window.open);
    await fireEvent.click((await screen.findByTestId('agent')).querySelector('button[aria-expanded]')!);
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    view.container.querySelector('a')!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    await settle();
    expect(opened).toEqual([['https://example.com/r', '_blank', 'noopener,noreferrer']]);
  });

  it('keeps thinking out of sight', async () => {
    const thinking = entry({ role: 'assistant', userKind: null, blocks: [{ kind: 'thinking', text: 'secret' }] });
    const { container } = mount([operator('Go'), thinking, agentSays('Done.', { stopReason: 'end_turn' })]);
    await screen.findByText('Done.');
    expect(container.textContent).not.toContain('secret');
  });
});
