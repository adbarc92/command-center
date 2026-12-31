// The keys the app takes, as data: what each does, its default chord, and which the operator has
// given back to the terminal. Pure.
//
// Nothing here may take a key that shells or agents use. Ctrl+Shift with a letter, a bracket, a
// backslash or a page key has no code a terminal could send; nor has Ctrl with a comma, nor, on
// macOS, anything with Cmd. Not among them, although they look it: Ctrl+Shift+2 (which is Ctrl+@),
// Ctrl+Shift+- (Ctrl+_, undo), Ctrl+Shift+C and V (copy and paste), and Ctrl+Shift+U (how
// characters are entered by number on Linux). Function keys belong to programs. The exceptions are
// Ctrl+K, which a second press sends on, and Ctrl+Tab, which a terminal cannot tell from Tab.

export type Platform = 'mac' | 'other';

export function platformOf(userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent): Platform {
  return /\b(?:Macintosh|Mac OS X)\b/.test(userAgent) ? 'mac' : 'other';
}

export type CommandId =
  | 'switcher'
  | 'commands'
  | 'next'
  | 'return'
  | 'recent'
  | 'recentBack'
  | 'back'
  | 'forward'
  | 'newSession'
  | 'newNeonSession'
  | 'spinoff'
  | 'resume'
  | 'setAside'
  | 'details'
  | 'changes'
  | 'toggleView'
  | 'toggleHost'
  | 'reply'
  | 'history'
  | 'split'
  | 'otherGroup'
  | 'nextTab'
  | 'previousTab'
  | 'closeTab'
  | 'leave'
  | 'explorer'
  | 'toggleExplorer'
  | 'toggleGraph'
  | 'filter'
  | 'launchRadar'
  | 'intelView'
  | 'dailyBrief'
  | 'settings';

export interface Command {
  id: CommandId;
  label: string;
  /** Said under the label in Settings. */
  note?: string;
  /** Another name the list of commands finds it by. Not shown. */
  alias?: string;
  /** Also while it is held down. */
  repeats?: boolean;
  /** `app`: also while Settings is in front. `sessions`: only in the Sessions view. */
  scope: 'app' | 'sessions';
  /** '' for none: it is in the list of commands. */
  chord: Readonly<Record<Platform, string>>;
  /** Always the app's: without it the keyboard could not get out of a terminal. */
  locked?: boolean;
}

const both = (chord: string) => ({ mac: chord, other: chord });
const shifted = (key: string) => ({ mac: `Meta+Shift+${key}`, other: `Ctrl+Shift+${key}` });

export const COMMANDS: readonly Command[] = [
  {
    id: 'switcher',
    label: 'Go to a session, folder or command',
    note: 'Press it twice to send it to the terminal.',
    scope: 'app',
    chord: { mac: 'Meta+K', other: 'Ctrl+K' },
  },
  { id: 'commands', label: 'Run a command', scope: 'app', chord: shifted('P') },
  { id: 'next', label: 'Next session waiting on you', scope: 'app', chord: { mac: 'Meta+J', other: 'Ctrl+Shift+J' } },
  { id: 'return', label: 'Return to where you were', scope: 'app', chord: shifted('H') },
  {
    id: 'recent',
    label: 'Recent sessions',
    note: 'The arrow keys move through them, and Enter goes there.',
    scope: 'sessions',
    chord: both(''),
  },
  { id: 'recentBack', label: 'Recent sessions, the other way', scope: 'sessions', chord: both('') },
  { id: 'back', label: 'Back', scope: 'app', chord: { mac: 'Meta+BracketLeft', other: 'Ctrl+Shift+BracketLeft' } },
  { id: 'forward', label: 'Forward', scope: 'app', chord: { mac: 'Meta+BracketRight', other: 'Ctrl+Shift+BracketRight' } },
  { id: 'newSession', label: 'New session', scope: 'app', chord: shifted('N') },
  { id: 'newNeonSession', label: 'New Antigravity (Neon) session', scope: 'app', chord: both('') },
  {
    id: 'spinoff',
    label: 'Spinoff task to separate context',
    note: 'Split off a separate task to queue for later or start in a background tab.',
    scope: 'app',
    chord: shifted('O'),
  },
  { id: 'resume', label: 'Resume this session', scope: 'sessions', chord: shifted('R') },
  { id: 'setAside', label: 'Archive, or unarchive', scope: 'sessions', chord: shifted('S') },
  { id: 'details', label: 'Show or hide details', scope: 'sessions', chord: shifted('D') },
  {
    id: 'changes',
    label: 'Show changes since the last commit',
    note: 'What git says has changed in the repository of the session in front.',
    scope: 'sessions',
    chord: shifted('A'),
  },
  {
    id: 'toggleHost',
    label: 'Switch chat / terminal',
    note: 'Where a session cannot be a chat, it shows its terminal or its conversation.',
    scope: 'sessions',
    chord: both('Ctrl+Shift+T'),
  },
  // Elsewhere Ctrl+Shift+T does this: it is the switch above.
  { id: 'toggleView', label: 'Show the terminal, or the conversation', scope: 'sessions', chord: { mac: 'Meta+Shift+T', other: '' } },
  { id: 'reply', label: 'Write a reply', scope: 'sessions', chord: shifted('M') },
  { id: 'history', label: 'Search all history', scope: 'app', chord: shifted('Y') },
  { id: 'split', label: 'Split, or join', scope: 'sessions', chord: { mac: 'Meta+Backslash', other: 'Ctrl+Shift+Backslash' } },
  { id: 'otherGroup', label: 'Go to the next group', scope: 'sessions', chord: shifted('G') },
  { id: 'nextTab', label: 'Next tab', repeats: true, scope: 'sessions', chord: both('Ctrl+Tab') },
  { id: 'previousTab', label: 'Previous tab', repeats: true, scope: 'sessions', chord: both('Ctrl+Shift+Tab') },
  { id: 'closeTab', label: 'Close tab', note: 'The session keeps running.', scope: 'sessions', chord: shifted('W') },
  { id: 'leave', label: 'From a terminal to its tab', scope: 'sessions', chord: both('Ctrl+Shift+L'), locked: true },
  { id: 'explorer', label: 'Go to the explorer', scope: 'sessions', chord: shifted('E') },
  { id: 'toggleExplorer', label: 'Show or hide the explorer', scope: 'sessions', chord: shifted('B') },
  { id: 'toggleGraph', label: 'Show or hide the work graph', scope: 'sessions', chord: both('') },
  {
    id: 'filter',
    label: 'Filter the explorer',
    note: 'In a terminal, it finds text in the terminal instead.',
    scope: 'sessions',
    chord: shifted('F'),
  },
  {
    id: 'launchRadar',
    label: 'Launch Radar',
    alias: 'Portfolio Radar',
    note: 'Zero-token portfolio launch readiness, distance-to-launch, blockers, and ADR 0040 queue.',
    scope: 'app',
    chord: both(''),
  },
  {
    id: 'intelView',
    label: 'Strategy & Intel',
    note: 'Zero-token view of your charter, drift checks, scorecards and digests.',
    scope: 'app',
    chord: both(''),
  },
  {
    id: 'dailyBrief',
    label: 'Daily Brief',
    alias: 'Work-Day Start Summary',
    note: 'Morning orientation digest and decision-consolidated spinoffs across pinned repos.',
    scope: 'app',
    chord: both(''),
  },
  { id: 'settings', label: 'Settings', scope: 'app', chord: { mac: 'Meta+Comma', other: 'Ctrl+Comma' } },
];

// ── chords ───────────────────────────────────────────────────────────────────

export interface Chord {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  /** A capital letter, or a name as in `KeyboardEvent.code` (Comma, Backslash, PageDown, Tab, F8). */
  key: string;
}

/** Null for text that is not a chord, and for a plain key, which belongs to whatever has the focus. */
export function parseChord(text: string): Chord | null {
  const parts = text.split('+');
  const key = parts.pop()!;
  if (!/^[A-Z][A-Za-z]*\d{0,2}$/.test(key)) return null;
  const chord: Chord = { ctrl: false, shift: false, alt: false, meta: false, key };
  for (const part of parts) {
    const name = part.toLowerCase();
    if (name !== 'ctrl' && name !== 'shift' && name !== 'alt' && name !== 'meta') return null;
    chord[name] = true;
  }
  return chord.ctrl || chord.alt || chord.meta || /^F\d{1,2}$/.test(key) ? chord : null;
}

const join = (parts: (string | false)[]) => parts.filter(Boolean).join('+');

/** The one way of writing a chord down, for comparing and saving. */
export function chordText({ ctrl, shift, alt, meta, key }: Chord): string {
  return join([ctrl && 'Ctrl', alt && 'Alt', shift && 'Shift', meta && 'Meta', key]);
}

const KEY_NAMES: Readonly<Record<string, string>> = { Comma: ',', Backslash: '\\', BracketLeft: '[', BracketRight: ']' };

/** For the screen: "Ctrl+Shift+J", or "Cmd+J" on macOS. */
export function chordLabel(text: string, platform: Platform): string {
  const c = parseChord(text);
  if (!c) return '';
  const mac = platform === 'mac';
  return join([c.ctrl && 'Ctrl', c.alt && (mac ? 'Option' : 'Alt'), c.shift && 'Shift', c.meta && (mac ? 'Cmd' : 'Meta'), KEY_NAMES[c.key] ?? c.key]);
}

/** As `aria-keyshortcuts` wants it. */
export function chordAria(text: string): string {
  const c = parseChord(text);
  return c ? join([c.ctrl && 'Control', c.alt && 'Alt', c.shift && 'Shift', c.meta && 'Meta', KEY_NAMES[c.key] ?? c.key]) : '';
}

type KeyEvent = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'> &
  Partial<Pick<KeyboardEvent, 'getModifierState'>>;

/** What the marks type, without and with Shift. */
const MARKS: Readonly<Record<string, string>> = { Comma: ',<', Backslash: '\\|', BracketLeft: '[{', BracketRight: ']}' };

/**
 * A letter counts by what it types, or by its place where it types no Latin letter. So does a mark,
 * which many layouts have elsewhere or not at all: in its place may be a letter, and Ctrl with that is
 * a program's. With Shift as well, no program is sent anything but for what is typed as @ or _.
 */
function isKey(event: KeyEvent, { key, shift, meta }: Chord): boolean {
  if (key.length === 1) {
    const typed = event.key.toLowerCase();
    return /^[a-z]$/.test(typed) ? typed === key.toLowerCase() : event.code === `Key${key}`;
  }
  const marks = MARKS[key];
  if (!marks) return event.code === key || event.key === key;
  const typed = event.key;
  if (typed.length === 1 && marks.slice(0, shift ? 2 : 1).includes(typed)) return true;
  if (event.code !== key) return false;
  if (typed.length !== 1 || typed > '~') return true;
  return (shift || meta) && !/[A-Za-z0-9@_]/.test(typed) && !Object.values(MARKS).some((m) => m.includes(typed));
}

export function matchesChord(event: KeyEvent, chord: Chord): boolean {
  if (event.ctrlKey !== chord.ctrl || event.shiftKey !== chord.shift) return false;
  if (event.altKey !== chord.alt || event.metaKey !== chord.meta) return false;
  // AltGr types a character, and is reported as Ctrl and Alt.
  return !event.getModifierState?.('AltGraph') && isKey(event, chord);
}

/** What a chord sends a terminal; null when it stands for nothing there. */
export function controlCode(chord: Chord | null): string | null {
  if (!chord?.ctrl || chord.shift || chord.alt || chord.meta || !/^[A-Z]$/.test(chord.key)) return null;
  return String.fromCharCode(chord.key.charCodeAt(0) & 0x1f);
}

// ── the map in effect ────────────────────────────────────────────────────────

/** What the operator changed, by command. */
export interface KeyPref {
  /** Instead of the default chord; '' for none. */
  chord?: string;
  /** In a terminal, the key goes to the program in it. */
  terminal?: boolean;
}
export type KeyPrefs = Readonly<Partial<Record<CommandId, KeyPref>>>;

export interface Binding {
  command: Command;
  /** '' when it has none. */
  chord: string;
  parsed: Chord | null;
  label: string;
  aria: string;
  /** Said under the command's name in Settings, where it is so. */
  note: string | undefined;
  /** Given back to the terminal. */
  terminal: boolean;
}

export function keyMap(prefs: KeyPrefs, platform: Platform): Binding[] {
  return COMMANDS.map((command) => {
    const pref = command.locked ? undefined : prefs[command.id];
    const own = pref?.chord;
    const chord = own !== undefined && (own === '' || parseChord(own)) ? own : command.chord[platform];
    const parsed = parseChord(chord);
    return {
      command,
      chord,
      parsed,
      label: chordLabel(chord, platform),
      aria: chordAria(chord),
      // Pressed twice, the switcher's key goes to a terminal only if it stands for something there.
      note: command.id === 'switcher' && controlCode(parsed) === null ? undefined : command.note,
      terminal: pref?.terminal ?? false,
    };
  });
}

/** The command a key press is for. In a terminal, one that was given back is not found. */
export function commandFor(map: readonly Binding[], event: KeyEvent, inTerminal: boolean): CommandId | null {
  for (const b of map) {
    if (b.parsed && matchesChord(event, b.parsed)) return inTerminal && b.terminal ? null : b.command.id;
  }
  return null;
}

/** Chords that are not the app's to take, whatever the operator binds. */
const RESERVED: Readonly<Record<Platform, readonly string[]>> = {
  other: ['Ctrl+C', 'Ctrl+D', 'Ctrl+V', 'Ctrl+Z', 'Ctrl+Shift+C', 'Ctrl+Shift+V', 'Alt+F4'],
  mac: ['Ctrl+C', 'Ctrl+D', 'Ctrl+Z', 'Ctrl+Shift+V', 'Meta+A', 'Meta+C', 'Meta+H', 'Meta+M', 'Meta+Q', 'Meta+V', 'Meta+W', 'Meta+X', 'Meta+Z'],
};

export interface Clash {
  chord: string;
  /** The commands that share it; a single one when the chord is reserved. */
  ids: CommandId[];
  reserved: boolean;
}

export function clashes(map: readonly Binding[], platform: Platform): Clash[] {
  const by = new Map<string, CommandId[]>();
  for (const { parsed, command } of map) {
    if (!parsed) continue;
    const text = chordText(parsed);
    by.set(text, [...(by.get(text) ?? []), command.id]);
  }
  const reserved = new Set(RESERVED[platform]);
  return [...by]
    .filter(([chord, ids]) => ids.length > 1 || reserved.has(chord))
    .map(([chord, ids]) => ({ chord, ids, reserved: reserved.has(chord) }));
}

/** Saved preferences, with whatever is not one left out. */
export function readKeyPrefs(saved: unknown): KeyPrefs {
  if (typeof saved !== 'object' || saved === null) return {};
  const prefs: Partial<Record<CommandId, KeyPref>> = {};
  for (const { id, locked } of COMMANDS) {
    const own: unknown = Object.hasOwn(saved, id) ? (saved as Record<string, unknown>)[id] : null;
    if (locked || typeof own !== 'object' || own === null) continue;
    const { chord, terminal } = own as Record<string, unknown>;
    const pref: KeyPref = {};
    if (typeof chord === 'string' && (chord === '' || parseChord(chord))) pref.chord = chord;
    if (typeof terminal === 'boolean') pref.terminal = terminal;
    if (Object.keys(pref).length) prefs[id] = pref;
  }
  return prefs;
}
