// The approval guard: what keeps a keystroke meant for somewhere else from answering an agent.
//
// After a keyboard jump into a session that waits for an answer, its keys are held: counted and
// dropped, never replayed. They are let through again once the operator has paused and then
// pressed Enter (which is not sent either), or clicked the terminal. Pure; the clock is a number.

export const GUARD_PAUSE_MS = 600;

/** Which keyboard jumps are held: into a session waiting for an answer, every one, or none. */
export type GuardMode = 'approval' | 'every' | 'never';
export const GUARD_MODES: readonly GuardMode[] = ['approval', 'every', 'never'];

export interface GuardState {
  /** When the operator last pressed a key, or jumped here. The pause is measured from it. */
  readonly quietSinceMs: number;
  /** Keys dropped so far. */
  readonly dropped: number;
}

export interface Arrival {
  mode: GuardMode;
  /** Came by mouse. */
  pointer: boolean;
  /** The agent itself reports that it waits for an answer. */
  awaitsAnswer: boolean;
}

export function shouldHold({ mode, pointer, awaitsAnswer }: Arrival): boolean {
  if (pointer || mode === 'never') return false;
  return mode === 'every' || awaitsAnswer;
}

export function hold(nowMs: number): GuardState {
  return { quietSinceMs: nowMs, dropped: 0 };
}

/** The operator has paused, so Enter would let keys through now. */
export function isArmed(state: GuardState, nowMs: number): boolean {
  return nowMs - state.quietSinceMs >= GUARD_PAUSE_MS;
}

export interface GuardKey {
  key: string;
  /** Repeated by being held down. */
  repeat?: boolean;
  /** An input method's, which is composing something with it. */
  composing?: boolean;
}

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'OS', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'FnLock']);

export const isModifier = (key: string): boolean => MODIFIERS.has(key);

/** What a key does while held. Null: it released the guard. No outcome sends the key on. */
export function pressKey(state: GuardState, { key, repeat = false, composing = false }: GuardKey, nowMs: number): GuardState | null {
  if (isModifier(key)) return state;
  // It may be the Enter that commits what is composed. That counts itself, once it is.
  if (composing) return { quietSinceMs: nowMs, dropped: state.dropped };
  if (key === 'Enter' && !repeat && isArmed(state, nowMs)) return null;
  // Held down, a key is one key; but it is not a pause.
  return { quietSinceMs: nowMs, dropped: state.dropped + (repeat ? 0 : 1) };
}

/** Text that came some other way (pasted, dropped, composed) is one more thing dropped. */
export function dropInput(state: GuardState, nowMs: number): GuardState {
  return { quietSinceMs: nowMs, dropped: state.dropped + 1 };
}

// What a terminal sends by itself: answers to queries (device attributes, cursor position, modes,
// window size, colours, settings) and focus reports. No key that answers a prompt looks like these.
const REPLY =
  /^(?:\x1b\[[?>=]?[\d;]*(?:\$y|[cnRt])|\x1b\[[IO]|\x1bP[^\x1b]*\x1b\\|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))+$/;

/** True for input that the terminal itself produced: the process is waiting for it. */
export function isTerminalReply(data: string): boolean {
  return REPLY.test(data);
}

/** Mouse reports: dropped while held, but not counted as keys. */
export function isMouseReport(data: string): boolean {
  return /^(?:\x1b\[<[\d;]+[Mm]|\x1b\[M[\s\S]{3})+$/.test(data);
}

/** A click that a pointer made. Pressing Enter or Space on a button clicks it too, with no count. */
export function byPointer(event: Pick<MouseEvent, 'detail'>): boolean {
  return event.detail > 0;
}
