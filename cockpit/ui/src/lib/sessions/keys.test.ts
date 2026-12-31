import { describe, expect, it } from 'vitest';
import { chordAria, chordLabel, chordText, clashes, commandFor, COMMANDS, controlCode, keyMap, matchesChord, parseChord, platformOf, readKeyPrefs, type Platform } from './keys';

const PLATFORMS: Platform[] = ['mac', 'other'];
type Init = { key: string; code?: string; mods?: string; altGraph?: boolean };
const press = ({ key, code = '', mods = '', altGraph = false }: Init) => ({
  key,
  code,
  ctrlKey: mods.includes('c'),
  shiftKey: mods.includes('s'),
  altKey: mods.includes('a'),
  metaKey: mods.includes('m'),
  getModifierState: (name: string) => name === 'AltGraph' && altGraph,
});

describe('the default keys', () => {
  it.each(PLATFORMS)('are chords, no two alike, and none reserved, on %s', (platform) => {
    const map = keyMap({}, platform);
    expect(map.map((b) => b.command.id)).toEqual(COMMANDS.map((c) => c.id));
    // Off macOS, Ctrl+Shift+T is the chat / terminal switch, which shows the conversation where there is no chat.
    const none = (id: string) =>
      id === 'recent' ||
      id === 'recentBack' ||
      id === 'newNeonSession' ||
      id === 'toggleGraph' ||
      id === 'launchRadar' ||
      id === 'intelView' ||
      id === 'dailyBrief' ||
      (id === 'toggleView' && platform === 'other');
    for (const b of map) expect(b.parsed === null, b.command.id).toBe(none(b.command.id));
    expect(clashes(map, platform)).toEqual([]);
  });

  // What shells and agents use: see the note at the top of keys.ts.
  it.each(PLATFORMS)('take nothing a program in a terminal could be sent, but for the two exceptions, on %s', (platform) => {
    for (const { command, parsed } of keyMap({}, platform)) {
      if (!parsed || command.id === 'switcher' || command.id === 'nextTab' || command.id === 'previousTab') continue;
      const { ctrl, shift, alt, meta, key } = parsed;
      expect(alt, command.id).toBe(false);
      expect(key, command.id).not.toMatch(/^F\d/);
      const safe = (platform === 'mac' && meta) || (ctrl && shift && key.length > 0) || (ctrl && key === 'Comma');
      expect(safe, command.id).toBe(true);
      if (ctrl && shift) expect(['C', 'V', 'U', 'Digit2', 'Minus'], command.id).not.toContain(key);
    }
  });

  it.each(PLATFORMS)('step through the tabs in their order with Ctrl+Tab, and have none for the recent sessions, on %s', (platform) => {
    const chords = Object.fromEntries(keyMap({}, platform).map((b) => [b.command.id, b.chord]));
    expect([chords.nextTab, chords.previousTab]).toEqual(['Ctrl+Tab', 'Ctrl+Shift+Tab']);
    expect([chords.recent, chords.recentBack]).toEqual(['', '']);
    expect(commandFor(keyMap({}, platform), press({ key: 'Tab', code: 'Tab', mods: 'c' }), true)).toBe('nextTab');
    expect(commandFor(keyMap({}, platform), press({ key: 'Tab', code: 'Tab', mods: 'cs' }), true)).toBe('previousTab');
  });

  it('leave the system its own on macOS', () => {
    const taken = keyMap({}, 'mac').map((b) => b.chord);
    for (const chord of ['Meta+Q', 'Meta+W', 'Meta+H', 'Meta+M', 'Meta+C', 'Meta+V']) expect(taken).not.toContain(chord);
  });
});

describe('a second press of the switcher’s key', () => {
  it('is said to go to the terminal only where it does', () => {
    const note = (platform: Platform, chord?: string) =>
      keyMap(chord === undefined ? {} : { switcher: { chord } }, platform).find((b) => b.command.id === 'switcher')!.note;
    expect(controlCode(parseChord('Ctrl+K'))).toBe('\x0b');
    expect([controlCode(parseChord('Meta+K')), controlCode(parseChord('Ctrl+Shift+K')), controlCode(null)]).toEqual([null, null, null]);
    expect(note('other')).toContain('twice');
    expect(note('mac')).toBeUndefined();
    expect(note('other', 'Ctrl+Shift+K')).toBeUndefined();
    expect(note('mac', 'Ctrl+K')).toContain('twice');
  });
});

describe('chords', () => {
  it('are read and written one way', () => {
    expect(chordText(parseChord('Shift+Ctrl+J')!)).toBe('Ctrl+Shift+J');
    for (const bad of ['', 'J', 'Shift+J', 'Ctrl+', 'Hyper+J', 'Ctrl+j', 'Ctrl++', 'Ctrl+1']) expect(parseChord(bad), bad).toBeNull();
    expect(parseChord('F8')).not.toBeNull();
  });

  it('are shown as the platform calls them', () => {
    expect(chordLabel('Ctrl+Shift+BracketLeft', 'other')).toBe('Ctrl+Shift+[');
    expect(chordLabel('Meta+Shift+H', 'mac')).toBe('Shift+Cmd+H');
    expect(chordLabel('Ctrl+Comma', 'other')).toBe('Ctrl+,');
    expect(chordAria('Ctrl+Shift+J')).toBe('Control+Shift+J');
    expect([chordLabel('', 'mac'), chordAria('')]).toEqual(['', '']);
  });

  it('match a letter by what it types, or by its place where it types no Latin one', () => {
    const j = parseChord('Ctrl+Shift+J')!;
    expect(matchesChord(press({ key: 'J', code: 'KeyJ', mods: 'cs' }), j)).toBe(true);
    expect(matchesChord(press({ key: 'j', code: 'KeyC', mods: 'cs' }), j)).toBe(true); // another layout
    expect(matchesChord(press({ key: 'о', code: 'KeyJ', mods: 'cs' }), j)).toBe(true); // Cyrillic
    expect(matchesChord(press({ key: 'h', code: 'KeyJ', mods: 'cs' }), j)).toBe(false);
  });

  it('match a punctuation mark by what is typed, and by its place only where that types nothing a program could want', () => {
    const settings = parseChord('Ctrl+Comma')!;
    const at = (key: string, code: string, mods = 'c') => matchesChord(press({ key, code, mods }), settings);
    expect(at(',', 'Comma')).toBe(true);
    expect(at(',', 'KeyM')).toBe(true); // AZERTY
    expect(at(',', 'KeyW')).toBe(true); // Dvorak
    expect(at('w', 'Comma')).toBe(false); // Dvorak: Ctrl+W
    expect(at('g', 'Comma')).toBe(false); // BEPO
    expect(at(';', 'Comma')).toBe(false); // AZERTY
    expect(at('\u0431', 'Comma')).toBe(true); // Cyrillic
    const back = parseChord('Ctrl+Shift+BracketLeft')!;
    const forward = parseChord('Ctrl+Shift+BracketRight')!;
    const shifted = (key: string, code: string, chord = back) => matchesChord(press({ key, code, mods: 'cs' }), chord);
    expect(shifted('{', 'BracketLeft')).toBe(true);
    expect(shifted('\u00dc', 'BracketLeft')).toBe(true); // QWERTZ has no bracket to hand
    expect(shifted('Dead', 'BracketLeft')).toBe(true); // AZERTY
    expect(shifted('{', 'BracketRight')).toBe(true); // JIS
    expect(shifted('{', 'BracketRight', forward)).toBe(false);
    expect(shifted('*', 'BracketRight', forward)).toBe(true); // QWERTZ
    expect(shifted('_', 'BracketLeft')).toBe(false); // Ctrl+_ is undo
    expect(shifted('@', 'BracketLeft')).toBe(false);
    expect(shifted('L', 'BracketLeft')).toBe(false);
    expect(shifted('|', 'Backslash', parseChord('Ctrl+Shift+Backslash')!)).toBe(true);
  });

  it('need exactly their modifiers, and are never AltGr', () => {
    const j = parseChord('Ctrl+Shift+J')!;
    for (const mods of ['c', 's', 'csa', 'csm', '']) expect(matchesChord(press({ key: 'J', code: 'KeyJ', mods }), j)).toBe(false);
    const alt = parseChord('Ctrl+Alt+J')!;
    expect(matchesChord(press({ key: 'j', code: 'KeyJ', mods: 'ca' }), alt)).toBe(true);
    expect(matchesChord(press({ key: 'j', code: 'KeyJ', mods: 'ca', altGraph: true }), alt)).toBe(false);
  });

  it('match punctuation by its place', () => {
    const split = parseChord('Ctrl+Shift+Backslash')!;
    expect(matchesChord(press({ key: '|', code: 'Backslash', mods: 'cs' }), split)).toBe(true);
  });
});

describe('the keys in effect', () => {
  const event = press({ key: 'k', code: 'KeyK', mods: 'c' });

  it('are the app’s everywhere, unless given back to the terminal', () => {
    expect(commandFor(keyMap({}, 'other'), event, true)).toBe('switcher');
    const back = keyMap({ switcher: { terminal: true } }, 'other');
    expect(commandFor(back, event, true)).toBeNull();
    expect(commandFor(back, event, false)).toBe('switcher');
  });

  it('can be changed, or taken away', () => {
    const map = keyMap({ switcher: { chord: 'Ctrl+Shift+K' }, next: { chord: '' } }, 'other');
    expect(commandFor(map, event, false)).toBeNull();
    expect(commandFor(map, press({ key: 'K', code: 'KeyK', mods: 'cs' }), false)).toBe('switcher');
    expect(commandFor(map, press({ key: 'J', code: 'KeyJ', mods: 'cs' }), false)).toBeNull();
    expect(keyMap({ next: { chord: 'nonsense' } }, 'other').find((b) => b.command.id === 'next')!.chord).toBe('Ctrl+Shift+J');
  });

  it('the way out of a terminal cannot be given away', () => {
    const leave = keyMap({ leave: { chord: '', terminal: true } }, 'other').find((b) => b.command.id === 'leave')!;
    expect(leave).toMatchObject({ chord: 'Ctrl+Shift+L', terminal: false });
  });

  it('say where two are alike, and where one is not the app’s to take', () => {
    const map = keyMap({ next: { chord: 'Shift+Ctrl+H' }, back: { chord: 'Ctrl+Shift+C' } }, 'other');
    expect(clashes(map, 'other')).toEqual([
      { chord: 'Ctrl+Shift+H', ids: ['next', 'return'], reserved: false },
      { chord: 'Ctrl+Shift+C', ids: ['back'], reserved: true },
    ]);
  });
});

describe('saved preferences', () => {
  it('are read with whatever is not one left out', () => {
    expect(
      readKeyPrefs({ next: { terminal: true, chord: 5 }, back: { chord: 'Ctrl+Shift+Z' }, leave: { terminal: true }, nope: { terminal: true }, split: 'x', resume: {} }),
    ).toEqual({ next: { terminal: true }, back: { chord: 'Ctrl+Shift+Z' } });
    for (const bad of [null, 3, 'x', []]) expect(readKeyPrefs(bad)).toEqual({});
  });

  it('know the platform by its user agent', () => {
    expect(platformOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15')).toBe('mac');
    expect(platformOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('other');
    expect(platformOf('Mozilla/5.0 (X11; Linux x86_64)')).toBe('other');
  });
});
