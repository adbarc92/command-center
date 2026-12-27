// Daily Brief (O24) client store: local-first load, async remote PR enrichment,
// inline decision editing, disk-ready-only batch launch, and passive/exact attention count.

import { isLocalProfile, modelFromProfile } from '../model-catalog';
import { currentUserAgent, isKeyed, plainValues, usesCloudProvider } from '../providers';
import { errorText, projectKey } from '../sessions/format';
import { isClaudeProgram } from '../sessions/handoffs';
import type { SessionsStore } from '../sessions/store.svelte';
import type { LaunchProfile } from '../sessions/types';
import type { UsageRow } from '../usage/logic';
import { planUsage, type PlanUsageStore } from '../usage/store.svelte';
import { defaultDailyBriefApi } from './api';
import type {
  DailyBriefApi,
  DailyBriefLocal,
  DailyBriefRemote,
  DecisionQuestion,
  OvernightLane,
  ProjectStatusSummary,
  ProvisionalDecision,
  RemoteRepoStatus,
  SpinoffDecisionCard,
  WindowPreset,
} from './types';

export const LAUNCH_ALL_CAP = 4;

const HOUR_MS = 60 * 60 * 1000;

/**
 * How long a window is kept: over a morning's refreshes and visits, but not over the night. The app
 * stays open for days, and the next morning's window starts at the last visit, not at the first.
 * It has to be under a day, which is what the backend adds to 7 days for it (`MAX_WINDOW_MS`).
 */
export const WINDOW_KEEP_MS = 8 * HOUR_MS;

export function presetWindowStart(preset: WindowPreset, nowMs: number): number | null {
  switch (preset) {
    case '24h':
      return nowMs - 24 * HOUR_MS;
    case '48h':
      return nowMs - 48 * HOUR_MS;
    case '7d':
      return nowMs - 7 * 24 * HOUR_MS;
    case 'since_last':
      return null;
  }
}

export function normalizeDecisionLabel(label: string): string {
  return label
    .trim()
    .replace(/^\*+|\*+$/g, '')
    .replace(/[:.?]+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** Whether two names can be of one repo. Either may lack its owner, and then only the folder can tell. */
function canBeSameRepo(a: string, b: string): boolean {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

/** Whether two names are of one repo in any folder. Without the owner they never are: many can be "alpha". */
function isSameRepo(a: string, b: string): boolean {
  return a.includes('/') && a.toLowerCase() === b.toLowerCase();
}

/**
 * The brief that a parked or failed lane left, if it is still open. It is the one in the lane's own
 * folder, or else in the same repo: only the newest copy of a brief is listed, and that may be in
 * another worktree. The folder alone is not enough: it can have gone to another repo since the run.
 */
export function briefOfLane(
  lane: Pick<OvernightLane, 'repo' | 'folder' | 'briefFile'>,
  cards: readonly SpinoffDecisionCard[],
): SpinoffDecisionCard | null {
  const { folder } = lane;
  const file = lane.briefFile?.replace(/\\/g, '/');
  const named = cards.filter((c) => c.file === file && canBeSameRepo(c.repo, lane.repo));
  return (
    (folder && named.find((c) => projectKey(c.folder) === projectKey(folder))) ||
    named.find((c) => isSameRepo(c.repo, lane.repo)) ||
    null
  );
}

/**
 * Where to go on with what a lane left to do: in its own folder, or else in the workspace of its repo.
 * Null when neither is known. Then only the operator can say: any other folder is another repo's.
 * Its own folder can be too, by now: it is passed over when the scan found another repo in it.
 */
export function folderOfLane(
  lane: Pick<OvernightLane, 'repo' | 'folder'>,
  projects: readonly ProjectStatusSummary[],
): string | null {
  const { folder } = lane;
  const inFolder = folder ? projects.find((p) => projectKey(p.folder) === projectKey(folder)) : undefined;
  if (folder && (!inFolder || canBeSameRepo(inFolder.repoKey, lane.repo))) return folder;
  return projects.find((p) => isSameRepo(p.repoKey, lane.repo))?.folder || null;
}

export type BriefSessionHost = Pick<
  SessionsStore,
  'workspaces' | 'resumable' | 'profiles' | 'selectedTab' | 'pickUp'
> & {
  handoffFolders?: readonly string[];
  refreshHandoffs?: () => void;
  config?: { defaultProfileId?: string };
};

/** What Launch all ready has to know of the plan usage. */
export type LaunchBudget = Pick<PlanUsageStore, 'running' | 'rows'>;

/**
 * Whether a start of `profile` counts against the Claude plan: not on its own key, nor on another
 * server, nor on a cloud provider.
 */
function usesClaudePlan(profile: LaunchProfile): boolean {
  const claude = profile.source === 'claude-code' || isClaudeProgram(profile.program);
  return claude && !isLocalProfile(profile) && !usesCloudProvider(profile) && !isKeyed(profile);
}

const CLAUDE_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'];

/**
 * Claude Code's model aliases, each with the families it runs on: `opusplan` plans with Opus, and
 * `haiku` with Sonnet. `default` and `best` are left out, as not known: the one depends on the
 * account, the other on the version of Claude Code.
 */
const CLAUDE_ALIASES: ReadonlyMap<string, readonly string[]> = new Map([
  ['opus', ['opus']],
  ['sonnet', ['sonnet']],
  ['haiku', ['haiku', 'sonnet']],
  ['fable', ['fable']],
  ['opusplan', ['opus', 'sonnet']],
]);

/**
 * The models that the alias of `family` can stand for in `profile`: what its variable names, or else
 * the family's own. Copies of the variable can differ on Windows, and any may be the one the agent
 * gets.
 */
function modelsOfAlias(profile: LaunchProfile, family: string): readonly string[] {
  const named = plainValues(profile.env, `ANTHROPIC_DEFAULT_${family.toUpperCase()}_MODEL`, currentUserAgent());
  return named.length > 0 ? named.map((model) => model || family) : [family];
}

/**
 * The model families a start of `profile` uses, by the model pinned on it: for an alias, those of
 * the models it stands for. Null when that cannot be told: no model is pinned, or one is not of a
 * family known here.
 */
function familiesOf(profile: LaunchProfile): readonly string[] | null {
  const pinned = (modelFromProfile(profile) ?? '').toLowerCase().replace(/\[1m\]\s*$/, '').trim();
  const models = CLAUDE_ALIASES.get(pinned)?.flatMap((family) => modelsOfAlias(profile, family)) ?? [pinned];
  const families = models.map((model) => CLAUDE_FAMILIES.filter((family) => model.toLowerCase().includes(family)));
  return families.every((known) => known.length > 0) ? families.flat() : null;
}

/**
 * Whether a start with a model of `families` counts against the window of `row`. A window of one
 * model is passed over only when it is certain that another model is used.
 */
function countsAgainst(row: UsageRow, families: readonly string[] | null): boolean {
  if (!row.model || !families) return true;
  const model = row.model.toLowerCase();
  return families.some((family) => model.includes(family));
}

/**
 * Why a batch may not be started with `profile`, or null when it may. The plan usage is Claude's, so
 * it holds back no other provider, and the window of one model holds back no profile pinned to
 * another. Usage that is off, or that could not be read, holds back nothing.
 */
function budgetHold(profile: LaunchProfile | undefined, usage: LaunchBudget): string | null {
  if (!profile || !usage.running || !usesClaudePlan(profile)) return null;
  const families = familiesOf(profile);
  const spent = usage.rows.filter((row) => row.level === 'limit' && countsAgainst(row, families));
  if (spent.length === 0) return null;
  return `Claude plan ${spent.map((row) => `${row.label}: ${row.note}`).join('; ')}`;
}

export class DailyBriefStore {
  local = $state.raw<DailyBriefLocal | null>(null);
  remote = $state.raw<DailyBriefRemote | null>(null);
  windowPreset = $state<WindowPreset>('since_last');
  /** Active morning window; preserved across Refresh so same-morning refreshes don't wipe the digest. */
  activeWindowStartMs = $state<number | null>(null);
  loadingLocal = $state(false);
  loadingRemote = $state(false);
  error = $state<string | null>(null);
  /** Optional AI narrative hook slot (inactive by default; reserved for opt-in narrative pass). */
  narrative = $state<string | null>(null);

  /** Unsaved/edited draft answers: `handoffId -> normalizedLabel -> answer`. Never pre-seeded with blanks or Rec. */
  draftAnswers = $state.raw<Record<string, Record<string, string>>>({});
  savingCard = $state.raw<Record<string, boolean>>({});
  launchingCard = $state.raw<Record<string, boolean>>({});
  cardErrors = $state.raw<Record<string, string>>({});
  cardNotices = $state.raw<Record<string, string>>({});
  launchingAll = $state(false);

  #api: DailyBriefApi | null;
  #clock: () => number;
  #gen = 0;
  /** When the active window was counted. See `WINDOW_KEEP_MS`. */
  #windowCountedMs = 0;

  constructor(api?: DailyBriefApi, clock: () => number = () => Date.now()) {
    this.#api = api ?? null;
    this.#clock = clock;
  }

  #getApi(): DailyBriefApi {
    return (this.#api ??= defaultDailyBriefApi());
  }

  readonly remoteByRepo: ReadonlyMap<string, RemoteRepoStatus> = $derived.by(() => {
    const map = new Map<string, RemoteRepoStatus>();
    for (const r of this.remote?.repos ?? []) {
      map.set(r.repoKey.toLowerCase(), r);
    }
    return map;
  });

  readonly allProvisionals: ProvisionalDecision[] = $derived.by(() => {
    const out: ProvisionalDecision[] = [];
    for (const run of this.local?.overnightRuns ?? []) {
      for (const lane of run.lanes) {
        for (const p of lane.provisionalDecisions) {
          out.push(p);
        }
      }
    }
    return out;
  });

  readonly unackedProvisionals: ProvisionalDecision[] = $derived.by(() =>
    this.allProvisionals.filter((p) => !p.acknowledged),
  );

  readonly activeProjects: ProjectStatusSummary[] = $derived.by(() =>
    (this.local?.projects ?? []).filter((p) => {
      if (p.active) return true;
      const remote = this.remoteByRepo.get(p.repoKey.toLowerCase());
      return (remote?.prs.length ?? 0) > 0;
    }),
  );

  readonly quietProjects: ProjectStatusSummary[] = $derived.by(() =>
    (this.local?.projects ?? []).filter((p) => {
      if (p.active) return false;
      const remote = this.remoteByRepo.get(p.repoKey.toLowerCase());
      return (remote?.prs.length ?? 0) === 0;
    }),
  );

  /** Open, unclaimed cards with zero unanswered questions ON DISK — eligible for Launch all ready. */
  readonly diskReadyCards: SpinoffDecisionCard[] = $derived.by(() =>
    (this.local?.spinoffs ?? []).filter(
      (c) => c.status === 'open' && !c.claimedBy && c.unansweredCount === 0,
    ),
  );

  /** Reconciles loaded spinoff cards against live `host.resumable` pickup/claim state. */
  cardsFor(host: BriefSessionHost | null): SpinoffDecisionCard[] {
    const cards = this.local?.spinoffs ?? [];
    const list = host?.resumable;
    if (!list || list.length === 0) return cards;
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return cards.map((card) => {
      const live =
        list.find((h) => h.id === card.handoffId) ??
        list.find((h) => norm(h.folder) === norm(card.folder) && h.file === card.file);
      if (!live) return card;
      if (live.status === 'active' || live.claimedBy) {
        return {
          ...card,
          status: 'active',
          claimedBy: live.claimedBy ?? card.claimedBy,
        };
      }
      return card;
    });
  }

  /** Reconciled open, unclaimed, disk-ready cards eligible for Launch all ready. */
  diskReadyCardsFor(host: BriefSessionHost | null): SpinoffDecisionCard[] {
    return this.cardsFor(host).filter(
      (c) => c.status === 'open' && !c.claimedBy && c.unansweredCount === 0,
    );
  }

  /** Pinned non-hidden workspaces; falls back to all non-hidden workspaces when 0 are pinned. */
  projectFoldersOf(host: BriefSessionHost | null): string[] {
    if (!host) return [];
    const visible = host.workspaces.filter((w) => w.path && !w.hidden);
    const pinned = visible.filter((w) => w.pinned);
    return (pinned.length > 0 ? pinned : visible).map((w) => w.path);
  }

  /** Full worktree/session folder set so handoffId deduplication matches `store.pickUp`. */
  handoffFoldersOf(host: BriefSessionHost | null): string[] {
    if (!host) return [];
    if (host.handoffFolders && host.handoffFolders.length > 0) {
      return [...host.handoffFolders];
    }
    return host.workspaces.filter((w) => w.path).map((w) => w.path);
  }

  /**
   * Attention dot count for TopBar:
   * - Before Daily Brief has loaded (cold start): passive count of open unclaimed briefs in
   *   `store.resumable` (zero `git`/`gh` subprocesses spawned).
   * - After Daily Brief has loaded: exact count of open unclaimed briefs with `unansweredCount > 0`
   *   plus overnight runs with parked/failed lanes newer than `lastViewedMs`.
   */
  attentionCount(host: BriefSessionHost | null): number {
    if (!this.local) {
      if (!host?.resumable) return 0;
      return host.resumable.filter((h) => h.status === 'open' && !h.claimedBy).length;
    }
    const unansweredCards = this.cardsFor(host).filter(
      (c) => c.status === 'open' && !c.claimedBy && c.unansweredCount > 0,
    ).length;
    const viewed = this.local.lastViewedMs ?? 0;
    let unseenBlockers = 0;
    for (const run of this.local.overnightRuns) {
      const ts = run.finishedAtMs ?? run.startedAtMs;
      if (ts <= viewed) continue;
      if (run.lanes.some((l) => l.outcome === 'parked' || l.outcome === 'failed')) {
        unseenBlockers += 1;
      }
    }
    return unansweredCards + unseenBlockers;
  }

  /** Local-first load: resolves as soon as local data paints; remote `gh` enriches asynchronously. */
  async load(host: BriefSessionHost | null, opts: { preserveWindow?: boolean } = {}): Promise<void> {
    const gen = ++this.#gen;
    const api = this.#getApi();
    const projectFolders = this.projectFoldersOf(host);
    const handoffFolders = this.handoffFoldersOf(host);
    const now = this.#clock();
    const kept = opts.preserveWindow && now - this.#windowCountedMs < WINDOW_KEEP_MS ? this.activeWindowStartMs : null;
    const sinceMs = kept ?? presetWindowStart(this.windowPreset, now);

    this.loadingLocal = true;
    this.loadingRemote = false;
    this.error = null;
    try {
      const local = await api.local(projectFolders, handoffFolders, sinceMs);
      if (gen !== this.#gen) return;
      this.local = local;
      this.activeWindowStartMs = local.windowStartMs;
      if (kept === null) this.#windowCountedMs = now;
      this.#pruneDrafts(local);
      this.#ensureResumableIndexed(local.spinoffs, host);
    } catch (err) {
      if (gen !== this.#gen) return;
      this.loadingRemote = false;
      this.error = errorText(err);
      return;
    } finally {
      if (gen === this.#gen) this.loadingLocal = false;
    }

    // Non-blocking async remote PR/CI enrichment.
    if (projectFolders.length === 0) {
      this.remote = { status: 'ok', repos: [] };
      this.loadingRemote = false;
      return;
    }
    this.loadingRemote = true;
    void api
      .remote(projectFolders)
      .then((remote) => {
        if (gen !== this.#gen) return;
        this.remote = remote;
      })
      .catch(() => {
        if (gen !== this.#gen) return;
        this.remote = { status: 'partial', repos: [] };
      })
      .finally(() => {
        if (gen === this.#gen) this.loadingRemote = false;
      });
  }

  async refresh(host: BriefSessionHost | null): Promise<void> {
    await this.load(host, { preserveWindow: true });
  }

  async setWindowPreset(preset: WindowPreset, host: BriefSessionHost | null): Promise<void> {
    this.windowPreset = preset;
    this.activeWindowStartMs = null;
    await this.load(host, { preserveWindow: false });
  }

  #pruneDrafts(local: DailyBriefLocal): void {
    const liveIds = new Set(local.spinoffs.map((c) => c.handoffId));
    let changed = false;
    const next: Record<string, Record<string, string>> = {};
    for (const [id, map] of Object.entries(this.draftAnswers)) {
      if (liveIds.has(id)) {
        next[id] = map;
      } else {
        changed = true;
      }
    }
    if (changed) this.draftAnswers = next;
  }

  #ensureResumableIndexed(cards: readonly SpinoffDecisionCard[], host: BriefSessionHost | null): void {
    if (!host?.refreshHandoffs || cards.length === 0) return;
    const missing = cards.some((c) => !this.#findResumableMatch(c, host));
    if (missing) host.refreshHandoffs();
  }

  answerOf(card: SpinoffDecisionCard, q: DecisionQuestion): string {
    const key = normalizeDecisionLabel(q.label);
    const cardDrafts = this.draftAnswers[card.handoffId];
    if (cardDrafts && key in cardDrafts) return cardDrafts[key];
    return q.recordedAnswer ?? '';
  }

  setAnswer(handoffId: string, label: string, value: string): void {
    const key = normalizeDecisionLabel(label);
    const prev = this.draftAnswers[handoffId] ?? {};
    this.draftAnswers = {
      ...this.draftAnswers,
      [handoffId]: { ...prev, [key]: value },
    };
  }

  /** Populates blank/current draft answers from each question's `recommended` default (does NOT save). */
  fillRecommended(card: SpinoffDecisionCard): void {
    const prev = { ...(this.draftAnswers[card.handoffId] ?? {}) };
    for (const q of card.questions) {
      if (q.recommended && !this.answerOf(card, q).trim()) {
        prev[normalizeDecisionLabel(q.label)] = q.recommended;
      }
    }
    this.draftAnswers = { ...this.draftAnswers, [card.handoffId]: prev };
  }

  allAnsweredInDraft(card: SpinoffDecisionCard): boolean {
    return card.questions.every((q) => this.answerOf(card, q).trim().length > 0);
  }

  hasAnyDraftAnswer(card: SpinoffDecisionCard): boolean {
    return card.questions.some((q) => this.answerOf(card, q).trim().length > 0);
  }

  /** Persists any non-empty draft answers for `card` to disk (partial saves allowed). */
  async saveDecisions(card: SpinoffDecisionCard): Promise<boolean> {
    const answers = card.questions
      .map((q) => ({
        label: q.label,
        prompt: q.prompt,
        answer: this.answerOf(card, q).trim(),
      }))
      .filter((a) => a.answer.length > 0);
    if (answers.length === 0) return false;

    this.savingCard = { ...this.savingCard, [card.handoffId]: true };
    this.#clearCardFeedback(card.handoffId);
    try {
      const res = await this.#getApi().recordDecisions({
        folder: card.folder,
        file: card.file,
        answers,
        expectedMtimeMs: card.mtimeMs,
      });
      this.#applyRecordedToLocal(
        card.handoffId,
        answers,
        res.updated,
        res.unansweredCount,
        res.mtimeMs,
      );
      this.#clearSavedDrafts(card.handoffId, answers);
      this.cardNotices = {
        ...this.cardNotices,
        [card.handoffId]:
          res.unansweredCount === 0
            ? 'Decisions saved — ready to launch.'
            : `Saved ${res.recordedCount} decision${res.recordedCount === 1 ? '' : 's'}.`,
      };
      return true;
    } catch (err) {
      this.cardErrors = { ...this.cardErrors, [card.handoffId]: errorText(err) };
      return false;
    } finally {
      this.savingCard = { ...this.savingCard, [card.handoffId]: false };
    }
  }

  /** Saves decisions (if the card has questions) and launches the spinoff in a background tab. */
  async applyAndLaunch(
    card: SpinoffDecisionCard,
    host: BriefSessionHost,
    profileId?: string,
  ): Promise<boolean> {
    if (card.questions.length > 0 && !this.allAnsweredInDraft(card)) {
      this.cardErrors = {
        ...this.cardErrors,
        [card.handoffId]: 'Answer all open questions before launching.',
      };
      return false;
    }
    this.launchingCard = { ...this.launchingCard, [card.handoffId]: true };
    this.#clearCardFeedback(card.handoffId);
    try {
      if (card.questions.length > 0) {
        const saved = await this.saveDecisions(card);
        if (!saved) return false;
      }
      if (!this.#findResumableMatch(card, host)) {
        host.refreshHandoffs?.();
      }
      await host.pickUp(this.#resolvePickupId(card, host), {
        ...(profileId ? { profileId } : {}),
        afterTab: host.selectedTab,
      });
      this.#markCardLaunched(card.handoffId);
      this.cardNotices = { ...this.cardNotices, [card.handoffId]: 'Launched in background tab.' };
      return true;
    } catch (err) {
      this.cardErrors = { ...this.cardErrors, [card.handoffId]: errorText(err) };
      return false;
    } finally {
      this.launchingCard = { ...this.launchingCard, [card.handoffId]: false };
    }
  }

  /** Why Launch all ready is held back by the usage budget of the profile it would start, or null. */
  launchAllHold(
    host: BriefSessionHost | null,
    profileId?: string,
    usage: LaunchBudget = planUsage,
  ): string | null {
    const profiles = host?.profiles ?? [];
    const byId = (id: string | undefined) => (id ? profiles.find((p) => p.id === id) : undefined);
    // As `pickUp` chooses it.
    return budgetHold(byId(profileId) ?? byId(host?.config?.defaultProfileId) ?? profiles[0], usage);
  }

  /**
   * Launches open, unclaimed cards that already have `unansweredCount === 0` ON DISK (never
   * auto-committing unsaved edits or `*(Rec: ...)*` defaults), capped at `LAUNCH_ALL_CAP` and held
   * back by the usage budget, also when that runs out between two cards: `held` then says why.
   */
  async launchAllReady(
    host: BriefSessionHost,
    profileId?: string,
    usage: LaunchBudget = planUsage,
  ): Promise<{ launched: number; failed: number; held?: string }> {
    const eligible = this.diskReadyCardsFor(host).slice(0, LAUNCH_ALL_CAP);
    if (eligible.length === 0) return { launched: 0, failed: 0 };
    this.launchingAll = true;
    let launched = 0;
    let failed = 0;
    try {
      for (const card of eligible) {
        const held = this.launchAllHold(host, profileId, usage);
        if (held) return { launched, failed, held };
        this.launchingCard = { ...this.launchingCard, [card.handoffId]: true };
        this.#clearCardFeedback(card.handoffId);
        try {
          if (!this.#findResumableMatch(card, host)) {
            host.refreshHandoffs?.();
          }
          await host.pickUp(this.#resolvePickupId(card, host), {
            ...(profileId ? { profileId } : {}),
            afterTab: host.selectedTab,
          });
          this.#markCardLaunched(card.handoffId);
          this.cardNotices = { ...this.cardNotices, [card.handoffId]: 'Launched in background tab.' };
          launched += 1;
        } catch (err) {
          this.cardErrors = { ...this.cardErrors, [card.handoffId]: errorText(err) };
          failed += 1;
        } finally {
          this.launchingCard = { ...this.launchingCard, [card.handoffId]: false };
        }
      }
    } finally {
      this.launchingAll = false;
    }
    return { launched, failed };
  }

  async ackProvisional(runId: string, decisionId: string): Promise<void> {
    await this.#getApi().ackProvisional(runId, decisionId);
    if (!this.local) return;
    this.local = {
      ...this.local,
      overnightRuns: this.local.overnightRuns.map((run) =>
        run.runId !== runId
          ? run
          : {
              ...run,
              lanes: run.lanes.map((lane) => ({
                ...lane,
                provisionalDecisions: lane.provisionalDecisions.map((p) =>
                  p.id === decisionId ? { ...p, acknowledged: true } : p,
                ),
              })),
            },
      ),
    };
  }

  /**
   * Advances `lastViewedMs` on disk without altering the current morning `activeWindowStartMs`: to
   * when the digest was read, not to now. What has happened since then has not been shown yet.
   */
  async markViewed(): Promise<void> {
    const seen = this.local?.generatedAtMs ?? this.#clock();
    try {
      await this.#getApi().markViewed(seen);
      if (this.local) {
        this.local = { ...this.local, lastViewedMs: seen };
      }
    } catch {
      // Best-effort state persistence.
    }
  }

  reset(): void {
    this.#gen += 1;
    this.local = null;
    this.remote = null;
    this.windowPreset = 'since_last';
    this.activeWindowStartMs = null;
    this.loadingLocal = false;
    this.loadingRemote = false;
    this.error = null;
    this.narrative = null;
    this.draftAnswers = {};
    this.savingCard = {};
    this.launchingCard = {};
    this.cardErrors = {};
    this.cardNotices = {};
    this.launchingAll = false;
  }

  #findResumableMatch(card: SpinoffDecisionCard, host: BriefSessionHost) {
    const list = host.resumable ?? [];
    const byId = list.find((h) => h.id === card.handoffId);
    if (byId) return byId;
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return list.find((h) => norm(h.folder) === norm(card.folder) && h.file === card.file);
  }

  #resolvePickupId(card: SpinoffDecisionCard, host: BriefSessionHost): string {
    return this.#findResumableMatch(card, host)?.id ?? card.handoffId;
  }

  #clearSavedDrafts(handoffId: string, answers: Array<{ label: string }>): void {
    const prev = this.draftAnswers[handoffId];
    if (!prev) return;
    const nextCard = { ...prev };
    for (const a of answers) {
      delete nextCard[normalizeDecisionLabel(a.label)];
    }
    const next = { ...this.draftAnswers };
    if (Object.keys(nextCard).length === 0) {
      delete next[handoffId];
    } else {
      next[handoffId] = nextCard;
    }
    this.draftAnswers = next;
  }

  #clearCardFeedback(handoffId: string): void {
    if (this.cardErrors[handoffId]) {
      const next = { ...this.cardErrors };
      delete next[handoffId];
      this.cardErrors = next;
    }
    if (this.cardNotices[handoffId]) {
      const next = { ...this.cardNotices };
      delete next[handoffId];
      this.cardNotices = next;
    }
  }

  #applyRecordedToLocal(
    handoffId: string,
    answers: Array<{ label: string; answer: string }>,
    updated: string,
    unansweredCount: number,
    mtimeMs?: number,
  ): void {
    if (!this.local) return;
    const byNorm = new Map(answers.map((a) => [normalizeDecisionLabel(a.label), a.answer]));
    this.local = {
      ...this.local,
      spinoffs: this.local.spinoffs.map((card) => {
        if (card.handoffId !== handoffId) return card;
        return {
          ...card,
          updated,
          unansweredCount,
          ...(mtimeMs !== undefined ? { mtimeMs } : {}),
          questions: card.questions.map((q) => {
            const matched = byNorm.get(normalizeDecisionLabel(q.label));
            return matched !== undefined ? { ...q, recordedAnswer: matched } : q;
          }),
        };
      }),
    };
  }

  #markCardLaunched(handoffId: string): void {
    if (!this.local) return;
    this.local = {
      ...this.local,
      spinoffs: this.local.spinoffs.map((card) =>
        card.handoffId === handoffId ? { ...card, status: 'active' } : card,
      ),
    };
  }
}

export const dailyBrief = new DailyBriefStore();
