import path from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { fileURLToPath } from 'node:url';
import { LEAN_OPTIONS } from '../../lean.js';
import { openSession, scratchFolder, isResult, sleep, Recorder, type CaseFn } from '../lib.js';

const READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS']);

const STRIPPED_VARS = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_BEDROCK_MANTLE_BASE_URL',
  'ANTHROPIC_AWS_BASE_URL',
  'ANTHROPIC_GOOGLE_CLOUD_BASE_URL',
  'CLAUDE_CODE_API_BASE_URL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
]);

function buildIsolatedEnv(baseUrl: string, model: string, inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(inherited)) {
    const upper = k.toUpperCase();
    if (STRIPPED_VARS.has(upper) || upper.startsWith('CLAUDE_CODE_USE_')) continue;
    env[k] = v;
  }
  return {
    ...env,
    NoDefaultCurrentDirectoryInExePath: '1',
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: inherited.LMSTUDIO_AUTH_TOKEN || 'lmstudio',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_FABLE_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
  };
}

/** Match the SDK context used by local chats. */
export function localProbeOptions(
  baseUrl: string,
  model: string,
  inherited: NodeJS.ProcessEnv = process.env,
): Partial<Options> {
  return { ...LEAN_OPTIONS, model, env: buildIsolatedEnv(baseUrl, model, inherited) };
}

const allowReadOnly = async (name: string, input: Record<string, unknown>) => {
  if (READ_ONLY_TOOLS.has(name)) {
    return { behavior: 'allow' as const, updatedInput: input };
  }
  return { behavior: 'deny' as const, message: `Probe p15 only allows read-only tools (got ${name}).` };
};

/** True when the last thing the main agent's turn did was stream content: its message has not ended, nor has the turn. */
export function isGenerating(turn: any[]): boolean {
  let generating = false;
  for (const m of turn) {
    if (isResult(m)) return false;
    if (m.type !== 'stream_event' || m.parent_tool_use_id) continue;
    if (m.event?.type === 'content_block_delta') generating = true;
    else if (m.event?.type === 'message_delta' || m.event?.type === 'message_stop') generating = false;
  }
  return generating;
}

/**
 * Whether `interrupt()` is what ended the turn: it was called while the model was generating, did
 * not fail, and the turn's result says it was cut off mid-stream. A turn that completed by itself
 * (`completed`), or failed for another reason (`api_error`, …), is no evidence.
 */
export function interruptStoppedGeneration(
  generatingAtInterrupt: boolean,
  interruptError: string | null,
  result: any,
): boolean {
  return generatingAtInterrupt && !interruptError && result?.terminal_reason === 'aborted_streaming';
}

export const run: CaseFn = async ({ rec }) => {
  const baseUrl = process.env.LMSTUDIO_BASE_URL?.trim() || 'http://localhost:1234';
  const model = (process.env.LMSTUDIO_MODEL || '').trim();
  if (!model) {
    return {
      answer: 'SKIP: set LMSTUDIO_MODEL (and optionally LMSTUDIO_BASE_URL, default http://localhost:1234) to run p15',
      details: { baseUrl, model: null },
    };
  }

  const cwd = await scratchFolder('p15');
  const s = await openSession({
    cwd,
    rec,
    permissionMode: 'default',
    canUseTool: allowReadOnly,
    extra: localProbeOptions(baseUrl, model),
  });

  try {
    // 1. Streaming response check (a CPU-offloaded cold prefill can take several minutes)
    const before1 = s.messages.length;
    s.send('Reply with the single word PONG.');
    const res1 = await s.waitFor((m) => s.messages.indexOf(m) >= before1 && isResult(m), 600_000);
    const sawStream1 = s.messages.slice(before1).some((m: any) => m.type === 'stream_event');

    // 2. Read-only tool call check
    const before2 = s.messages.length;
    s.send('Use the Read tool to read README.md in this directory, then reply with its first line.');
    const readToolMsg = await s.waitFor(
      (m) =>
        s.messages.indexOf(m) >= before2 &&
        m.type === 'assistant' &&
        Array.isArray(m.message?.content) &&
        m.message.content.some((b: any) => b.type === 'tool_use' && b.name === 'Read'),
      120_000,
    );
    const readBlock = readToolMsg?.message?.content?.find((b: any) => b.type === 'tool_use' && b.name === 'Read');
    const readToolId = readBlock?.id ?? null;
    const res2 = await s.waitFor((m) => s.messages.indexOf(m) >= before2 && isResult(m), 120_000);
    const sawToolResult = s.messages
      .slice(before2)
      .some(
        (m: any) =>
          m.type === 'user' &&
          Array.isArray(m.message?.content) &&
          m.message.content.some(
            (b: any) =>
              b.type === 'tool_result' &&
              b.is_error !== true &&
              (!readToolId || b.tool_use_id === readToolId),
          ),
      );

    // 3. Interrupt check
    const before3 = s.messages.length;
    s.send('Write a detailed 400-word essay about prime numbers, starting from 2.');
    // Content, not just the message's start; or the turn's end, when none came.
    await s.waitFor(
      (m) => s.messages.indexOf(m) >= before3 && (isResult(m) || isGenerating([m])),
      60_000,
    );
    await sleep(300);
    const generatingAtInterrupt = isGenerating(s.messages.slice(before3));
    let interruptError: string | null = null;
    try {
      rec.rec('in', { __interrupt: true });
      await s.q.interrupt();
      rec.rec('out', { __interruptAck: true });
    } catch (e) {
      interruptError = String(e);
    }
    const res3 = await s.waitFor((m) => s.messages.indexOf(m) >= before3 && isResult(m), 30_000).catch(() => null);
    const interruptStopped = interruptStoppedGeneration(generatingAtInterrupt, interruptError, res3);

    const passed =
      sawStream1 &&
      sawToolResult &&
      interruptStopped &&
      res1?.subtype === 'success' &&
      res2?.subtype === 'success';
    return {
      answer: `${passed ? 'PASS' : 'CHECK'} local LM Studio (${model} @ ${baseUrl}): stream=${sawStream1}, readTool=${sawToolResult}, interruptStopped=${interruptStopped} (generating=${generatingAtInterrupt}, ended=${res3?.terminal_reason ?? res3?.subtype ?? 'no result'}), interruptErr=${interruptError ?? 'none'}`,
      details: {
        baseUrl,
        model,
        sawStream1,
        result1: res1?.subtype ?? null,
        readToolId,
        sawToolResult,
        result2: res2?.subtype ?? null,
        generatingAtInterrupt,
        interruptError,
        result3: res3?.subtype ?? null,
        terminalReason3: res3?.terminal_reason ?? null,
        stderrTail: s.stderr.slice(-10).join(''),
      },
    };
  } catch (err) {
    const tail = s.stderr.slice(-15).join('').trim();
    const seen = s.messages.slice(-5).map((m: any) => m.type).join(',');
    throw new Error(`${err instanceof Error ? err.message : String(err)} (seen=[${seen}] stderr=${tail.slice(-400)})`);
  } finally {
    s.close();
    await s.pump;
  }
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rec = new Recorder('p15-local-lmstudio');
  run({ rec })
    .then(async (r) => {
      rec.rec('out', { __probe_answer: r.answer, details: r.details ?? null });
      await rec.save();
      console.log(`p15-local-lmstudio: ${r.answer}`);
      process.exit(r.answer.startsWith('PASS') || r.answer.startsWith('SKIP') ? 0 : 1);
    })
    .catch(async (e) => {
      rec.rec('out', { __probe_error: String(e) });
      await rec.save().catch(() => {});
      console.error(e);
      process.exit(1);
    });
}
