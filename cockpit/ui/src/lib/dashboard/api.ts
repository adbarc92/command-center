// Tauri bindings for the dashboard's pull adapters (§7/§6.2 read seams).
//
// The Halyard CLI-spawn read and the announcements-app HTTP poll both cross a process / origin
// boundary the browser can't (CLI spawn; devAuth + CORS), so they run in Rust
// (`src-tauri/src/dashboard.rs`) and are invoked here. These wrappers implement the
// `HalyardReader` / `AnnounceReader` seams so the adapters stay environment-agnostic
// and unit-testable with fakes.

import { invoke } from '@tauri-apps/api/core';
import type { HalyardReader, HalyardReleaseStatus, HalyardProposal } from './adapters/halyard';
import type { AnnounceReader, AnnouncePost } from './adapters/announce';
import type { FeedbackReader, FeedbackIssuesResponse } from './adapters/feedback';

/** Reads Halyard by spawning the `halyard` CLI (Rust side parses stdout JSON). */
export const tauriHalyardReader: HalyardReader = {
  status: () => invoke<HalyardReleaseStatus[]>('halyard_status'),
  queue: () => invoke<HalyardProposal[]>('halyard_queue'),
};

/** Reads the announcements app over HTTP from the Rust side (devAuth/CORS-free). */
export const tauriAnnounceReader: AnnounceReader = {
  health: () => invoke<boolean>('announce_health'),
  posts: () => invoke<AnnouncePost[]>('announce_posts'),
};

/** §6.3 — the whole `{ issues, errors }` envelope, not just the array. A repo that
 *  failed to answer must reach the adapter; dropping `errors` would let one bad
 *  repo silently blank the lane instead of flagging it. */
export const tauriFeedbackReader: FeedbackReader = {
  issues: () => invoke<FeedbackIssuesResponse>('feedback_issues'),
};
