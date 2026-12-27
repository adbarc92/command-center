import { parseDiff, type DiffRow } from '../changes';

const MAX_ROWS = 500;
const MAX_CHARS = 64 * 1024;

// Edit inputs have no file offsets. Number each fragment independently.
function side(text: string, sign: string) {
  const lines = text ? text.replace(/\n$/, '').split('\n') : [];
  const body = lines.map((line) => sign + line + '\n').join('');
  const note = text && !text.endsWith('\n') ? '\\ No newline at end of fragment\n' : '';
  return { count: lines.length, body: body + note };
}

export function approvalDiff(tool: string | undefined, input: unknown): DiffRow[] {
  if (!input || typeof input !== 'object') return [];
  const data = input as Record<string, unknown>;
  const patch = data.patch ?? data.diff;
  const rows: DiffRow[] = [];
  let left = MAX_CHARS;
  if (typeof patch === 'string') {
    // parseDiff skips headers. Keep file boundaries visible in multi-file approvals.
    for (const part of patch.slice(0, left).split(/(?=^diff --git )/m)) {
      if (part.startsWith('diff --git ')) rows.push({ kind: 'note', text: part.split('\n', 1)[0] });
      rows.push(...parseDiff(part).slice(0, MAX_ROWS + 1));
      if (rows.length > MAX_ROWS) break;
    }
    left -= patch.length;
  } else {
    const write = tool === 'Write' && typeof data.content === 'string';
    const edits = write ? [{ old_string: '', new_string: data.content }] : Array.isArray(data.edits) ? data.edits : [data];
    for (const edit of edits) {
      if (typeof edit?.old_string !== 'string' || typeof edit.new_string !== 'string') {
        if (!Array.isArray(data.edits)) return [];
        rows.push({ kind: 'note', text: 'Cannot preview this edit.' });
      } else {
        const before = edit.old_string.slice(0, left);
        const old = side(before, '-');
        const next = side(edit.new_string.slice(0, left - before.length), '+');
        left -= edit.old_string.length + edit.new_string.length;
        const hunk = `@@ -1,${old.count} +1,${next.count} @@\n${old.body}${next.body}`;
        rows.push(...parseDiff(hunk).slice(0, MAX_ROWS + 1));
      }
      if (left < 0 || rows.length > MAX_ROWS) break;
    }
    if (rows.length) rows.unshift({ kind: 'note', text: write ? 'Proposed file contents' : 'Line numbers within each edit' });
  }
  if (left < 0 || rows.length > MAX_ROWS) {
    rows.splice(MAX_ROWS, rows.length, { kind: 'note', text: 'Preview truncated. More changes follow.' });
  }
  return rows;
}
