// Plan usage (C7b): the wire types of `plan_usage_read` and the `plan-usage://rate-limit` event,
// camelCase as the backend (src-tauri/src/agent_host/usage.rs) sends them.
//
// The figures come from the `claude` CLI's own usage call, asked by the agent helper
// (agent-host/src/usage.ts). Vantage reads no token and no credential file.

/** Which window a row is for. `model` is a per-model weekly window the server names itself. */
export type PlanWindowKind = 'fiveHour' | 'sevenDay' | 'sevenDayOpus' | 'sevenDaySonnet' | 'model';

/** One plan window that is in use. A window that is not has no entry. */
export interface PlanWindow {
  kind: PlanWindowKind;
  /** The server's name for a `model` window; null for the others. */
  label: string | null;
  /** Percent used, 0 to 100 (over 100 when past the limit). Thresholds use this. */
  utilization: number;
  /** The same to one decimal, for the label, when the CLI gives it. */
  utilizationPrecise: number | null;
  /** When the window resets, in Unix milliseconds. */
  resetsAtMs: number | null;
}

/** `plan_usage_read {}`. */
export type PlanUsageReading =
  /** The saved setting is off: nothing was started. */
  | { state: 'off' }
  /** The login has no plan limits (an API key, Bedrock, Vertex). */
  | { state: 'noPlanLimits'; readAtMs: number }
  | { state: 'windows'; windows: PlanWindow[]; readAtMs: number }
  /** It could not be read, or its shape was not one this version knows. Never a guessed number. */
  | { state: 'unavailable'; reason: string };

/** `plan-usage://rate-limit`: an open chat was told a window changed state. No figures. */
export interface RateLimitNudge {
  /** `five_hour`, `seven_day` and so on, as the Agent SDK names it. */
  window: string | null;
  /** The window now refuses requests. */
  rejected: boolean;
  resetsAtMs: number | null;
}
