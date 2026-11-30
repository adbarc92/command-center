// Launch profiles: filling in their arguments and choosing one for a session.

import type { LaunchProfile, SourceId } from './types';

export interface ArgVars {
  sessionId: string;
  cwd: string;
}

/** Replaces every `{sessionId}` and `{cwd}` in each argument. Other braces are left alone. */
export function substituteArgs(args: readonly string[], vars: ArgVars): string[] {
  return args.map((arg) =>
    arg.replace(/\{(sessionId|cwd)\}/g, (_match, name: keyof ArgVars) => vars[name]),
  );
}

/**
 * The profile that can resume a session from `source`: the preferred one if it fits, else the
 * default if it fits, else the first that fits. Null when no profile can.
 */
export function resumeProfileFor(
  profiles: readonly LaunchProfile[],
  source: SourceId,
  preferredIds: readonly (string | null | undefined)[] = [],
): LaunchProfile | null {
  const able = profiles.filter((p) => p.source === source && p.resumeArgs !== null);
  for (const id of preferredIds) {
    const hit = able.find((p) => p.id === id);
    if (hit) return hit;
  }
  return able[0] ?? null;
}

/** The shells a copied command can be written for. */
export type ShellKind = 'posix' | 'powershell';

export function platformShell(userAgent: string = navigator.userAgent): ShellKind {
  return /\bWindows\b/.test(userAgent) ? 'powershell' : 'posix';
}

const CONTROL = /[\p{Cc}\u2028\u2029]/u;
// They change the order in which text is shown, so that what is read is not what is there. The marks
// U+061C, U+200E and U+200F are not among them: names hold them, and a Hebrew letter does as much.
const BIDI = /[\u202a-\u202e\u2066-\u2069]/;
const SAFE_ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;
// What PowerShell 5.1 re-splits, or a .cmd shim's cmd.exe acts on, even inside quotes.
const UNSAFE_NATIVE_ARG = /["%&|<>^!]|\\$/;

/** True for text that must not reach the clipboard: a terminal may take part of it as keys pressed. */
export function hasControl(text: string): boolean {
  return CONTROL.test(text);
}

function quote(text: string, shell: ShellKind): string {
  return shell === 'posix'
    ? // The backslash is taken out of the quotes too, for fish, where \' inside quotes is a quote.
      `'${text.replace(/['\\]/g, (c) => `'\\${c}'`)}'`
    : // PowerShell ends a single-quoted string at any of these.
      `'${text.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;
}

/** Makes a relative path start with `./`, so a folder called `-x` or `~` is only ever a folder. */
function plainPath(path: string): string {
  return !path || /^([A-Za-z]:|[\\/])/.test(path) ? path : `./${path}`;
}

/**
 * A command line the operator can paste into `shell` to resume the session by hand. The folder
 * and the id come from a transcript, which is untrusted: both are literal to the shell, and
 * null is returned when that cannot be promised.
 */
export function resumeCommand(profile: LaunchProfile, vars: ArgVars, shell: ShellKind): string | null {
  if (!profile.resumeArgs || !profile.program) return null;
  if (!SAFE_ID.test(vars.sessionId)) return null;
  const cwd = plainPath(vars.cwd);
  // PowerShell takes what is before :: as a provider, and reads \FileSystem::\\host\share as the share.
  if (shell === 'powershell' && cwd.includes('::')) return null;
  if (
    shell === 'powershell' &&
    UNSAFE_NATIVE_ARG.test(cwd) &&
    profile.resumeArgs.some((arg) => arg.includes('{cwd}'))
  ) {
    return null;
  }
  const cmd = [profile.program, ...substituteArgs(profile.resumeArgs, { ...vars, cwd })]
    .map((word) => quote(word, shell))
    .join(' ');
  const dir = quote(cwd, shell);
  const line =
    shell === 'posix'
      ? cwd ? `cd -- ${dir} && ${cmd}` : cmd
      : cwd ? `Set-Location -LiteralPath ${dir}; if ($?) { & ${cmd} }` : `& ${cmd}`;
  return CONTROL.test(line) || BIDI.test(line) ? null : line;
}
