// The composer's `/` menu: what each command does when chosen here, and the commands last seen in a
// folder, for a tab that has no channel to ask.

/** One of the SDK's `supportedCommands()`, as far as the menu reads it. Names have no slash. */
export interface SdkCommand {
  name: string;
  description: string;
  argumentHint?: string;
  aliases?: string[];
  builtin?: boolean;
  /** Claude Code gives one to the skills it ships with, which are `builtin` too. */
  menuDescription?: string;
}

/** `panel`: drawn here. `run` and `send`: go to the agent as text. */
export type MenuKind = 'panel' | 'run' | 'send' | 'unavailable';
export interface MenuItem {
  /** With its slash. */
  name: string;
  description: string;
  kind: MenuKind;
}

export type PanelName = 'model' | 'context' | 'mcp' | 'agents';
export const PANELS: Record<string, PanelName> = {
  '/model': 'model',
  '/context': 'context',
  '/mcp': 'mcp',
  '/agents': 'agents',
};
export const RUN = ['/clear', '/compact'];

export const NO_COMMANDS_TEXT = 'Send a message first to load your commands';

const KNOWN: SdkCommand[] = [
  { name: 'clear', description: 'Start a new session with empty context', builtin: true },
  { name: 'compact', description: 'Free up context by summarizing the conversation so far', builtin: true },
];

const ORDER: Record<MenuKind, number> = { panel: 0, run: 1, send: 2, unavailable: 3 };

function itemOf(command: SdkCommand): MenuItem {
  const name = `/${command.name}`;
  const kind: MenuKind = Object.hasOwn(PANELS, name)
    ? 'panel'
    : RUN.includes(name)
      ? 'run'
      : command.builtin && !command.menuDescription
        ? 'unavailable'
        : 'send';
  return { name, description: (command.menuDescription ?? command.description).replace(/\s+/g, ' '), kind };
}

/** The commands matching what was typed, with or without its slash. `null`: none have been loaded. */
export function buildMenu(commands: SdkCommand[] | null, query: string): MenuItem[] {
  const wanted = query.replace(/^\//, '').toLowerCase();
  return (commands ?? KNOWN)
    .flatMap((command) => {
      const names = [command.name, ...(command.aliases ?? [])].map((name) => name.toLowerCase());
      // The whole name first: Enter takes what is at the top.
      const rank = names.includes(wanted)
        ? 0
        : names.some((name) => name.startsWith(wanted))
          ? 1
          : names.some((name) => name.includes(wanted))
            ? 2
            : null;
      return rank === null ? [] : [{ rank, item: itemOf(command) }];
    })
    .sort((a, b) => a.rank - b.rank || ORDER[a.item.kind] - ORDER[b.item.kind])
    .map(({ item }) => item);
}

/** The command of exactly this name or alias, slash included. */
export function findCommand(commands: SdkCommand[] | null, name: string): MenuItem | null {
  const found = (commands ?? KNOWN).find((c) => [c.name, ...(c.aliases ?? [])].some((n) => `/${n}` === name));
  return found ? itemOf(found) : null;
}

const keyOf = (cwd: string) => `vantage.slash.${cwd}`;

export function cachedCommands(cwd: string): SdkCommand[] | null {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(keyOf(cwd)) ?? 'null');
    return Array.isArray(kept) ? (kept as SdkCommand[]) : null;
  } catch {
    return null;
  }
}

export function cacheCommands(cwd: string, commands: SdkCommand[]): void {
  try {
    localStorage.setItem(keyOf(cwd), JSON.stringify(commands));
  } catch {
    // No room, or no storage: the menu asks the channel again next time.
  }
}
