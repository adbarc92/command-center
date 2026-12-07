// soak-drive.mjs: drives a test copy of Vantage over its DevTools port for the soak run (soak.ps1).
//
//   node tools/perf/soak-drive.mjs <port> <sessions.json> <minutes> <outDir>
//
// sessions.json: { project, configDir, ids: [sessionId...] } (the long session first).
// 1. Checks the app reads the scratch config and scratch transcripts only: the workspaces are the
//    scratch project, and every session the app lists lives there (else exit 2: owner data).
// 2. Opens a chat on every session (`chat_open`, resume), reloads so the store adopts them, counts
//    `chat://event`s page-side, and selects each tab once so its view mounts; the long session's tab
//    is left in front.
// 3. Idle window: [idleSec] (default 60 s). Streaming window: every 20 s one message to the next chat, round-robin,
//    for <minutes>. Writes <outDir>/windows.json with both windows and the event counts.
// Exit 2 when no `message` or `partial` chat event reached the page: the run measured nothing real.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { connect } from './monitor-lib.mjs';

const [port, sessionsFile, minutesArg, outDir, idleArg] = process.argv.slice(2);
if (!port || !sessionsFile || !minutesArg || !outDir) {
  console.error('usage: node tools/perf/soak-drive.mjs <port> <sessions.json> <minutes> <outDir> [idleSec]');
  process.exit(2);
}
const minutes = Number(minutesArg);
const { project, ids } = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (line) => console.log(`${new Date().toISOString()} ${line}`);
const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const INVALID = 2;

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const pageTarget = targets.find((t) => t.type === 'page');
if (!pageTarget) { say('no page on the DevTools port'); process.exit(INVALID); }
const page = await connect(pageTarget.webSocketDebuggerUrl);

/** Runs `body` (an async function body) in the page; returns its value or throws its error. */
async function run(body) {
  const r = await page.send('Runtime.evaluate', { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true });
  if (r.error) throw new Error(r.error.message);
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
}
const invoke = (cmd, args = {}) => run(`return await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)});`);

async function waitForApp() {
  for (let i = 0; i < 120; i++) {
    try { if (await run('return !!window.__TAURI_INTERNALS__ && document.readyState === "complete";')) return; } catch { /* reloading */ }
    await sleep(500);
  }
  throw new Error('the app page did not load');
}

try {
  await waitForApp();

  // 1. Scratch only.
  const config = await invoke('config_get');
  const spaces = (config.workspaces ?? []).map((w) => norm(w.path));
  if (spaces.length !== 1 || spaces[0] !== norm(project)) {
    say(`INVALID the app's config is not the soak's: workspaces ${JSON.stringify(spaces)}`);
    process.exit(INVALID);
  }
  const listed = await invoke('sessions_scan');
  const foreign = listed.filter((s) => norm(s.projectDir) !== norm(project));
  const missing = ids.filter((id) => !listed.some((s) => s.id === id));
  if (foreign.length || missing.length) {
    say(`INVALID the app's projects dir is not the scratch one: ${foreign.length} sessions elsewhere (${foreign.slice(0, 2).map((s) => s.projectDir).join(', ')}), ${missing.length} of ours missing`);
    process.exit(INVALID);
  }
  say(`scratch only: ${listed.length} sessions, all in ${project}`);

  // 2. Chats on every session, adopted by the store after a reload.
  const channels = ids.map((sessionId, i) => ({ channelId: `soak-${i}-${sessionId.slice(0, 8)}`, sessionId }));
  for (const { channelId, sessionId } of channels) {
    await invoke('chat_open', { channelId, sessionId, resume: true, cwd: project, profileId: 'claude', permissionMode: 'auto' });
  }
  say(`opened ${channels.length} chats`);
  await page.send('Page.enable');
  await page.send('Page.reload');
  await sleep(2000);
  await waitForApp();
  await sleep(5000);
  await run(`
    window.__soak = { message: 0, partial: 0, other: 0 };
    const T = window.__TAURI_INTERNALS__;
    await T.invoke('plugin:event|listen', { event: 'chat://event', target: { kind: 'Any' },
      handler: T.transformCallback((e) => { const t = e.payload?.event?.type; window.__soak[t === 'message' || t === 'partial' ? t : 'other']++; }) });
    return true;`);
  const order = [...ids.slice(1), ids[0]];
  let shown = 0;
  for (const id of order) {
    const clicked = await run(`
      const b = document.querySelector('[data-tab-key="s:${id}"] [role="tab"]');
      if (!b) return false;
      b.click();
      return true;`);
    if (clicked) shown++;
    else say(`no tab for ${id}`);
    await sleep(3000);
  }
  const front = await run(`return document.querySelector('[role="tab"][aria-selected="true"]')?.closest('[data-tab-key]')?.dataset.tabKey ?? null;`);
  const mounted = await run(`return { conversations: document.querySelectorAll('[data-testid="conversation"]').length, nodes: document.getElementsByTagName('*').length };`);
  say(`selected ${shown} of ${ids.length} tabs once; in front: ${front}; mounted ${JSON.stringify(mounted)}`);

  // 3. Idle, then streaming.
  const idle = { start: new Date().toISOString() };
  await sleep((Number(idleArg) || 60) * 1000);
  idle.end = new Date().toISOString();
  say('idle window done');
  const streaming = { start: new Date().toISOString() };
  const until = Date.now() + minutes * 60_000;
  let sends = 0;
  let failures = 0;
  for (let i = 0; Date.now() < until; i++) {
    const { channelId } = channels[i % channels.length];
    try {
      await invoke('chat_send', { channelId, uuid: randomUUID(), text: `Soak message ${i}: carry on with the next step.` });
      sends++;
    } catch (e) {
      failures++;
      say(`send to ${channelId} failed: ${e.message}`);
    }
    if (i % 30 === 0) say(`sent ${sends}, failed ${failures}, events ${JSON.stringify(await run('return window.__soak;'))}`);
    // Profiles are taken while the chats stream, a minute before the end, not of an idle page after.
    if (process.env.SOAK_DUMP_FILE && until - Date.now() <= 65_000 && !fs.existsSync(`${process.env.SOAK_DUMP_FILE}.asked`)) {
      fs.writeFileSync(process.env.SOAK_DUMP_FILE, '');
      fs.writeFileSync(`${process.env.SOAK_DUMP_FILE}.asked`, new Date().toISOString());
      say('dump asked');
    }
    await sleep(Math.max(0, Math.min(20_000, until - Date.now())));
  }
  // The last turn's stream is allowed to finish inside the window.
  streaming.end = new Date().toISOString();
  const events = await run('return window.__soak;');
  fs.writeFileSync(path.join(outDir, 'windows.json'), JSON.stringify({ idle, streaming, events, sends, failures, tabsShown: shown, mounted }, null, 2));
  say(`done: ${sends} sends, ${failures} failed, events ${JSON.stringify(events)}`);
  if (!events || events.message + events.partial === 0) {
    say('INVALID no message or partial chat event reached the page');
    process.exit(INVALID);
  }
  process.exit(0);
} catch (e) {
  say(`INVALID drive failed: ${e.stack ?? e.message}`);
  process.exit(INVALID);
}
