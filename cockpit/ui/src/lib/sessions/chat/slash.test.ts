import { beforeEach, describe, expect, it } from 'vitest';
import p04 from '../../../../agent-host/samples/p04-commands-skill.ndjson?raw';
import { APP_COMMANDS, appCommandOf, buildMenu, cacheCommands, cachedCommands, isAppCommand, type SdkCommand } from './slash';

/** What `supportedCommands()` answered in probe 4. */
const COMMANDS: SdkCommand[] = p04
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line).msg.__supportedCommands)
  .find(Boolean);

const kinds = new Map(buildMenu(COMMANDS, '').map((item) => [item.name, item.kind]));

beforeEach(() => localStorage.clear());

describe('buildMenu', () => {
  it('menu lists panels, run, send and unavailable kinds', () => {
    expect(kinds.size).toBe(COMMANDS.length);
    for (const name of ['/model', '/context', '/mcp', '/agents']) expect(kinds.get(name), name).toBe('panel');
    for (const name of ['/clear', '/compact']) expect(kinds.get(name), name).toBe('run');
    // The owner's skills, and the ones Claude Code ships with.
    for (const name of ['/handoff', '/caveman', '/code-review', '/loop']) expect(kinds.get(name), name).toBe('send');
    for (const name of ['/config', '/color', '/usage']) expect(kinds.get(name), name).toBe('unavailable');
    expect(buildMenu(COMMANDS, '').every((item) => item.description && !item.description.includes('\n'))).toBe(true);
  });

  it('filters by name, those that start with it first', () => {
    const names = buildMenu(COMMANDS, '/co').map((item) => item.name);
    expect(names).toContain('/compact');
    expect(names).toContain('/context');
    expect(names).not.toContain('/handoff');
    const firstInside = names.findIndex((name) => !name.startsWith('/co'));
    expect(names.slice(firstInside).some((name) => name.startsWith('/co'))).toBe(false);
    expect(buildMenu(COMMANDS, 'handoff')[0].name).toBe('/handoff');
  });

  it('puts the command typed in full at the top', () => {
    expect(buildMenu(COMMANDS, '/design')[0].name).toBe('/design');
  });

  it('knows only /clear and /compact before any commands have been loaded', () => {
    expect(buildMenu(null, '').map((item) => [item.name, item.kind])).toEqual([
      ['/clear', 'run'],
      ['/compact', 'run'],
    ]);
  });

  it('offers app-level /spinoff (alias /spawn) unless shadowed by a user skill of the same name', () => {
    expect(buildMenu(null, '/spin', APP_COMMANDS).map((i) => [i.name, i.kind])).toEqual([['/spinoff', 'app']]);
    expect(buildMenu(null, '/spawn', APP_COMMANDS).map((i) => [i.name, i.kind])).toEqual([['/spinoff', 'app']]);
    expect(isAppCommand(null, '/spinoff')).toBe(true);
    expect(isAppCommand(null, '/spawn')).toBe(true);
    const shadowed: SdkCommand[] = [{ name: 'spinoff', description: 'User skill' }];
    expect(buildMenu(shadowed, '/spin', APP_COMMANDS).map((i) => [i.name, i.kind])).toEqual([['/spinoff', 'send']]);
    expect(isAppCommand(shadowed, '/spinoff')).toBe(false);
    expect(isAppCommand(shadowed, '/spawn')).toBe(false);
    const spawnSkill: SdkCommand[] = [{ name: 'spawn', description: 'User spawn skill' }];
    expect(buildMenu(spawnSkill, '/spawn', APP_COMMANDS).map((i) => [i.name, i.kind])).toEqual([['/spawn', 'send']]);
    expect(isAppCommand(spawnSkill, '/spawn')).toBe(false);
    expect(isAppCommand(spawnSkill, '/spinoff')).toBe(true);
  });

  it('offers app-level /wrap (alias /roll) unless shadowed by a user skill of the same name', () => {
    expect(buildMenu(null, '/wrap', APP_COMMANDS).map((i) => [i.name, i.kind])).toEqual([['/wrap', 'app']]);
    expect(buildMenu(null, '/roll', APP_COMMANDS).map((i) => [i.name, i.kind])).toEqual([['/wrap', 'app']]);
    const shadowed: SdkCommand[] = [{ name: 'wrap', description: 'User skill' }];
    expect(buildMenu(shadowed, '/wrap', APP_COMMANDS).map((i) => [i.name, i.kind])).toEqual([['/wrap', 'send']]);
    expect(isAppCommand(shadowed, '/wrap')).toBe(false);
    expect(isAppCommand(shadowed, '/roll')).toBe(false);
  });

  it('tells which app-level command a name or alias is', () => {
    expect(['/spinoff', '/spawn', '/wrap', '/ROLL', '/clear', ''].map((name) => appCommandOf(null, name))).toEqual([
      'spinoff',
      'spinoff',
      'wrap',
      'wrap',
      null,
      null,
    ]);
    expect(appCommandOf([{ name: 'roll', description: 'User skill' }], '/roll')).toBeNull();
    expect(appCommandOf([{ name: 'roll', description: 'User skill' }], '/wrap')).toBe('wrap');
  });
});

describe('the cache', () => {
  it('keeps commands by folder', () => {
    cacheCommands('C:/work/a', [{ name: 'x', description: 'X' }]);
    expect(cachedCommands('C:/work/a')).toEqual([{ name: 'x', description: 'X' }]);
    expect(cachedCommands('C:/work/b')).toBeNull();
    expect(localStorage.getItem('vantage.slash.C:/work/a')).not.toBeNull();
    localStorage.setItem('vantage.slash.C:/work/b', 'not json');
    expect(cachedCommands('C:/work/b')).toBeNull();
  });
});
