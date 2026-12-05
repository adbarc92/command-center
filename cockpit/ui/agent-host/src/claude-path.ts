import { readFile, access } from 'node:fs/promises';
import path from 'node:path';

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Follow an npm `.cmd` shim to the `cli.js` or native exe it launches. */
export async function followCmdShim(cmdPath: string): Promise<string | null> {
  const text = await readFile(cmdPath, 'utf8');
  const dp0 = path.dirname(cmdPath);
  // The shim's last launch line looks like: "%_prog%"  "%dp0%\node_modules\...\cli.js" %*
  // or: "%dp0%\node_modules\...\claude.exe" %*
  const re = /"%dp0%\\([^"]+\.(?:js|mjs|exe))"/gi;
  let last: string | null = null;
  for (const m of text.matchAll(re)) last = m[1];
  if (!last) return null;
  const target = path.join(dp0, last.replace(/\\/g, path.sep));
  return (await exists(target)) ? target : null;
}

/**
 * Find the installed `claude` and return the file the SDK should run
 * (`pathToClaudeCodeExecutable`): a native exe, or a `cli.js` (the SDK runs `.js` with node).
 * Rejects when none is found; never falls back to the SDK's bundled binary.
 */
export async function resolveClaude(): Promise<string> {
  const dirs = (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
  let unfollowable: string | null = null;
  for (const dir of dirs) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (!(await exists(p))) continue;
      if (p.toLowerCase().endsWith('.cmd')) {
        const real = await followCmdShim(p);
        if (real) return real;
        unfollowable ??= p;
        continue;
      }
      return p;
    }
  }
  if (unfollowable) throw new Error(`found the claude shim ${unfollowable} but could not follow it to a cli.js or exe`);
  throw new Error('claude not found on PATH');
}
