// Starting the optional fleet engine, and launching units on it.
//
// The fleet daemon (`fleetd`) is off by default. Nothing here runs at app mount: the shell
// calls `start()` when `fleetAutostart` is set or the operator presses "Start fleet daemon",
// and `probe()` once when the Fleet view is first opened (someone may run the daemon by
// hand). Both end in `fleet.start()`, after which the fleet store stays connected across
// view switches.
//
// The launch state lives here rather than in the Fleet view because a real launch is
// confirmed in the host approval overlay, which can be answered while another view is in
// front: its failure still has to reach the form.

import { invoke } from '@tauri-apps/api/core';
import { FLEET_BASE, health, type CreateReq } from '../api';
import { inTauri } from '../config.svelte';
import { fleet, type FleetStore } from '../store.svelte';

/** The daemon's address without the scheme, for messages. */
export const FLEET_ADDRESS = FLEET_BASE.replace(/^https?:\/\//, '');

export interface FleetControlOptions {
  /** How many times to ask the daemon for its health after starting it. */
  attempts?: number;
  /** The wait between those attempts. */
  delayMs?: number;
}

/**
 * An error as a fragment to finish a sentence with ("…could not be started: <reason>."):
 * no `Error:` prefix and no full stop of its own.
 */
export function reason(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/^Error:\s*/, '').replace(/[.\s]+$/, '').trim() || 'no reason was given';
}

export class FleetControl {
  /** True while `start()` is running. */
  starting = $state(false);
  /** Why the last `start()` failed, in words; null when it succeeded or has not run. */
  startError = $state<string | null>(null);
  /**
   * Who asked for the last `start()`: the app itself (the autostart setting) or the
   * operator (the Fleet view's button). A failed autostart has nowhere to show unless the
   * shell reports it; a failed button press is already shown next to the button.
   */
  startOrigin = $state<'app' | 'operator'>('operator');
  /** True while a unit is being created on the daemon. */
  launching = $state(false);
  /** Why the last launch failed, in words; null when it succeeded. */
  launchError = $state<string | null>(null);

  #store: FleetStore;
  #attempts: number;
  #delayMs: number;

  constructor(store: FleetStore = fleet, options: FleetControlOptions = {}) {
    this.#store = store;
    this.#attempts = options.attempts ?? 20;
    this.#delayMs = options.delayMs ?? 400;
  }

  async #reachable(): Promise<boolean> {
    try {
      await health();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Asks the daemon for its health once and connects if it answers. This is how a daemon
   * the operator runs by hand is picked up without pressing the button. One request, never
   * a poll: the Fleet view calls it when it is first opened and not again.
   */
  async probe(): Promise<boolean> {
    if (this.#store.started) return true;
    const up = await this.#reachable();
    if (up) this.#store.start();
    return up;
  }

  /**
   * Starts the daemon (in the desktop shell), waits for it to answer, then connects the
   * fleet store. Resolves to whether the fleet is now running; on failure `startError`
   * says what happened and what to do.
   */
  async start(origin: 'app' | 'operator' = 'operator'): Promise<boolean> {
    if (this.#store.started) return true;
    if (this.starting) return false;
    this.starting = true;
    this.startError = null;
    this.startOrigin = origin;
    try {
      const shell = inTauri();
      if (shell) {
        try {
          await invoke('fleetd_start');
        } catch (err) {
          this.startError = `The fleet daemon could not be started: ${reason(err)}.`;
          return false;
        }
      }
      // The daemon needs a moment to bind its port after it is spawned. Outside the shell
      // nothing was spawned, so one look is enough.
      const tries = shell ? this.#attempts : 1;
      for (let i = 0; i < tries; i++) {
        if (await this.#reachable()) {
          this.#store.start();
          return true;
        }
        if (i < tries - 1) await new Promise((r) => setTimeout(r, this.#delayMs));
      }
      this.startError = shell
        ? `The fleet daemon was started but did not answer at ${FLEET_ADDRESS}. Check that nothing else is using that port, then try again.`
        : `No fleet daemon is answering at ${FLEET_ADDRESS}. This page is running outside the desktop app, so it cannot start one: run fleetd yourself, then try again.`;
      return false;
    } finally {
      this.starting = false;
    }
  }

  /**
   * Launches a unit. A demo unit is created at once. A real one is only staged: the host
   * approval overlay asks the operator to confirm it, and `confirmLaunch()` creates it.
   */
  async launch(req: CreateReq): Promise<void> {
    this.launchError = null;
    if (req.mode === 'real') {
      this.#store.requestRealLaunch(req);
      return;
    }
    await this.#run(() => this.#store.launch(req));
  }

  /** Creates the staged real unit, after the operator confirmed it in the overlay. */
  async confirmLaunch(): Promise<void> {
    this.launchError = null;
    await this.#run(() => this.#store.confirmLaunch());
  }

  async #run(create: () => Promise<unknown>): Promise<void> {
    this.launching = true;
    try {
      await create();
    } catch (err) {
      this.launchError =
        err instanceof TypeError
          ? `The fleet daemon at ${FLEET_ADDRESS} did not answer, so the unit was not started. Check that the daemon is running, then try again.`
          : `The unit was not started: ${reason(err)}.`;
    } finally {
      this.launching = false;
    }
  }
}

export const fleetControl = new FleetControl();
