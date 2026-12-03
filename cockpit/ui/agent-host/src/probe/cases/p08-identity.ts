import { openSession, scratchFolder, isResult, readTranscript, sleep, type CaseFn } from '../lib.js';
import { randomUUID } from 'node:crypto';

const allow = async (_n: string, input: Record<string, unknown>) => ({ behavior: 'allow' as const, updatedInput: input });

/** Every identifier a message carries that a dedupe key could be built from. */
function ids(m: any): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  if (m.uuid) o.uuid = m.uuid;
  if (m.message?.id) o['message.id'] = m.message.id;
  if (m.parentUuid) o.parentUuid = m.parentUuid;
  if (m.user_message_uuid) o.user_message_uuid = m.user_message_uuid;
  if (m.user_message_uuids) o.user_message_uuids = m.user_message_uuids;
  if (m.promptId) o.promptId = m.promptId;
  const c = m.message?.content;
  if (Array.isArray(c)) {
    o.blocks = c.map((b: any, i: number) => ({ i, type: b.type, id: b.id, tool_use_id: b.tool_use_id, name: b.name, text: b.text?.slice(0, 40) }));
  } else if (typeof c === 'string') o.contentString = c.slice(0, 60);
  if (m.attachment) o.attachment = { type: m.attachment.type, commandMode: m.attachment.commandMode, uuid: m.attachment.uuid, prompt: typeof m.attachment.prompt === 'string' ? m.attachment.prompt.slice(0, 60) : undefined, keys: Object.keys(m.attachment) };
  if (m.operation) o.operation = m.operation;
  if (m.content && m.type === 'queue-operation') o.qcontent = String(m.content).slice(0, 60);
  if (m.isMeta) o.isMeta = true;
  if (m.sourceToolUseID) o.sourceToolUseID = m.sourceToolUseID;
  if (m.toolUseResult !== undefined) o.hasToolUseResult = true;
  if (m.tool_use_result !== undefined) o.hasTool_use_result = true;
  return o;
}

export const run: CaseFn = async ({ rec }) => {
  const cwd = await scratchFolder('p08');
  const s = await openSession({ cwd, rec, permissionMode: 'default', canUseTool: allow });
  const u1 = randomUUID();
  const u2 = randomUUID();
  s.send('Run `ping -n 10 127.0.0.1` with the Bash tool, then reply with the single word done.', u1);
  await s.waitFor((m) => m.type === 'assistant' && m.message?.content?.some((b: any) => b.type === 'tool_use'));
  await sleep(2000);
  s.send('Also include the word BANANA in your final reply.', u2);
  await s.waitFor(isResult, 120_000);
  await sleep(1000);
  const u3 = randomUUID();
  s.send('Reply with the single word idle.', u3);
  await s.waitFor((m) => isResult(m) && s.messages.filter(isResult).length >= 2, 120_000);
  await sleep(1000);
  // merged batch: two messages sent back to back while idle
  const u4 = randomUUID();
  const u5 = randomUUID();
  const nBefore = s.messages.filter(isResult).length;
  s.send('MERGE-ONE: say one', u4);
  s.send('MERGE-TWO: say two', u5);
  await s.waitFor((m) => isResult(m) && s.messages.filter(isResult).length >= nBefore + 1, 120_000);
  await sleep(4000);
  s.close();
  await s.pump;
  const tr = await readTranscript(cwd, s.sessionId);
  const streamUuidSet = new Set(s.messages.map((m: any) => m.uuid).filter(Boolean));
  const interesting = ['user', 'assistant', 'attachment', 'queue-operation', 'system'];
  const stream = s.messages.filter((m: any) => m.type !== 'stream_event' && !(m.type === 'system' && /^hook|status|thinking/.test(m.subtype ?? ''))).map((m: any) => ({ type: m.type, subtype: m.subtype, ...ids(m) }));
  const transcript = tr
    .filter((e: any) => interesting.includes(e.type) && !(e.type === 'attachment' && !['queued_command'].includes(e.attachment?.type)))
    .map((e: any) => ({ type: e.type, ...ids(e) }));
  const queued = tr.filter((e: any) => e.type === 'attachment' && e.attachment?.type === 'queued_command');
  const removes = tr.filter((e: any) => e.type === 'queue-operation' && e.operation === 'remove');
  const userEntries = tr.filter((e: any) => e.type === 'user' && typeof e.message?.content === 'string');
  const dedupe = {
    midTurn: {
      sentUuid: u2,
      attachmentSourceUuids: queued.map((e: any) => e.attachment.source_uuid),
      attachmentOwnUuids: queued.map((e: any) => e.uuid),
      queueOpRemoveCommandUuids: removes.map((e: any) => e.commandUuid),
      equal_source_uuid: queued.some((e: any) => e.attachment.source_uuid === u2),
      equal_commandUuid: removes.some((e: any) => e.commandUuid === u2),
      attachmentOwnUuidInStream: queued.some((e: any) => streamUuidSet.has(e.uuid)),
    },
    typed: { sentUuid: u1, transcriptUserUuids: userEntries.map((e: any) => e.uuid), equal: userEntries.some((e: any) => e.uuid === u1) },
    merged: {
      sentUuids: [u4, u5],
      mergedEntries: userEntries.filter((e: any) => /MERGE-/.test(e.message.content)).map((e: any) => ({ uuid: e.uuid, content: e.message.content })),
      equal_uuid_is_last: userEntries.some((e: any) => /MERGE-/.test(e.message.content) && e.uuid === u5),
      equal_uuid_is_first: userEntries.some((e: any) => /MERGE-/.test(e.message.content) && e.uuid === u4),
      anyEntryForFirst: tr.some((e: any) => e.uuid === u4),
    },
  };
  rec.rec('out', { __dedupe_check: dedupe });
  rec.rec('out', { __stream_ids: stream, __transcript_ids: transcript, u1, u2, u3 });
  // automatic joins
  const streamUuids = new Set(s.messages.map((m: any) => m.uuid).filter(Boolean));
  const streamMsgIds = new Set(s.messages.map((m: any) => m.message?.id).filter(Boolean));
  const streamToolUse = new Set(s.messages.flatMap((m: any) => (m.message?.content ?? []).filter?.((b: any) => b.type === 'tool_use').map((b: any) => b.id) ?? []));
  const joins = tr
    .filter((e: any) => e.type === 'assistant' || e.type === 'user')
    .map((e: any) => ({
      type: e.type,
      uuid: e.uuid,
      uuidInStream: streamUuids.has(e.uuid),
      msgId: e.message?.id,
      msgIdInStream: e.message?.id ? streamMsgIds.has(e.message.id) : null,
    }));
  return {
    answer: `see details; u1=${u1} u2=${u2} u3=${u3}; transcript user/assistant entries whose uuid is in stream: ${joins.filter((j) => j.uuidInStream).length}/${joins.length}`,
    details: { u1, u2, u3, u4, u5, dedupe, joins, stream, transcript },
  };
};
