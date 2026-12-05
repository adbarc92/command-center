import { openSession, scratchFolder, isResult, transcriptPath, type CaseFn } from '../lib.js';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const run: CaseFn = async ({ rec }) => {
  const cwd = await scratchFolder('p09');
  const sid = randomUUID();
  const s = await openSession({ cwd, rec, sessionId: sid, permissionMode: 'auto' });
  s.send('Reply with the single word ok.');
  const init = (await s.waitFor((m) => m.type === 'system' && m.subtype === 'init')) as any;
  const res = (await s.waitFor(isResult)) as any;
  let setModeOut: unknown;
  try {
    setModeOut = await s.q.setPermissionMode('auto');
  } catch (e) {
    setModeOut = `ERR ${e}`;
  }
  s.close();
  await s.pump;
  const details = {
    initSessionId: init.session_id,
    requestedSessionId: sid,
    initPermissionMode: init.permissionMode,
    initModel: init.model,
    initCapabilities: init.capabilities,
    resultSubtype: res.subtype,
    resultIsError: res.is_error,
    transcriptNamedBySessionId: existsSync(transcriptPath(cwd, sid)),
    setPermissionModeAutoReturned: setModeOut ?? null,
    stderr: s.stderr.join('').slice(0, 500),
  };
  return {
    answer: `auto ${details.resultSubtype === 'success' ? 'ACCEPTED' : 'REJECTED?'} (init.permissionMode=${init.permissionMode}); sessionId honored=${init.session_id === sid}; transcript named by id=${details.transcriptNamedBySessionId}`,
    details,
  };
};
