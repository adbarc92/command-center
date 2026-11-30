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

function quoteArg(arg: string): string {
  return /^[A-Za-z0-9_\-./:=@]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`;
}

/** A command line the operator can paste into any shell to resume the session by hand. */
export function resumeCommand(profile: LaunchProfile, vars: ArgVars): string | null {
  if (!profile.resumeArgs || !profile.program) return null;
  const cmd = [profile.program, ...substituteArgs(profile.resumeArgs, vars)].map(quoteArg).join(' ');
  return vars.cwd ? `cd "${vars.cwd}" && ${cmd}` : cmd;
}
