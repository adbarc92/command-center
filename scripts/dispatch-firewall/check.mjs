#!/usr/bin/env node
// check.mjs: decide whether a brief and its exported code paths may leave for a blind worker.
//
//   node scripts/dispatch-firewall/check.mjs --brief <file|-> [--paths a.ts,b.ts] [--json]
//
// Without --brief, or with --brief -, the brief is read from stdin. Exit 0 is ALLOW. Everything
// else, including bad arguments and an unreadable brief, is DENY with exit 2.
//
// The text is folded (NFKC, lowercase, backslash to slash) and then matched. Rules are substring
// rules on purpose: "career" also denies "careers", and "q1" also denies "seq 1". A false DENY costs
// a rewording; a false ALLOW cannot be taken back. Reasons name the rule and line, never the text.
//
// The check is lexical. It does not open exported paths, so it cannot see what a file contains or
// where a symlink points.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SAFE_PATH = /^[a-z0-9_-][a-z0-9_.-]*(\/[a-z0-9_-][a-z0-9_.-]*)*$/;

// Code points that look like a slash or backslash but survive NFKC.
const SLASH_LOOKALIKES = String.fromCodePoint(
  0x2044, 0x2215, 0x2216, 0x2571, 0x2572, 0x27cb, 0x27cd, 0x29f5, 0x29f6, 0x29f8, 0x29f9,
);
const MINUS_SIGN = String.fromCodePoint(0x2212);
const REPLACEMENT_CHARACTER = String.fromCodePoint(0xfffd);

// Matched after NFKC but before lowercasing and slash folding, which would hide the evidence.
const ENCODING_RULES = [
  // Unicode category C (control, format, private use, unassigned, lone surrogate) except tab, LF and
  // CRLF, plus the Unicode line and paragraph separators.
  ['control_character', 'control', /(?![\t\n]|\r\n)[\p{C}\p{Zl}\p{Zp}]/u],
  // Letters, digits and marks outside ASCII can imitate ASCII ones, so briefs are ASCII-lettered.
  ['ambiguous_encoding', 'non_ascii_letter', /(?![\x00-\x7f])[\p{L}\p{M}\p{N}\p{Alphabetic}\p{RI}]/u],
  ['ambiguous_encoding', 'replacement_character', new RegExp(REPLACEMENT_CHARACTER)],
  ['ambiguous_encoding', 'slash_lookalike', new RegExp(`[${SLASH_LOOKALIKES}]`)],
  ['ambiguous_encoding', 'percent_escape', /%[0-9a-f]{2}/i],
  ['ambiguous_encoding', 'backslash_escape', /\\(?:u[0-9a-f]{4}|u\{|x[0-9a-f]{2}|[0-7]{3})/i],
  [
    'ambiguous_encoding',
    'html_entity',
    /&(?:#x?[0-9a-f]+|(?:amp|lt|gt|quot|apos|nbsp|shy|zwj|zwnj|sol|bsol|period|colon|lowbar|hyphen|dash|num|percnt|dollar|tab|newline);)/i,
  ],
];

// Matched against the folded text.
const CONTENT_RULES = [
  ['private_root', 'yourcontext', /yourcontext/],
  ['private_root', 'docs-hub', /docs-hub/],
  ['private_root', 'career', /career/],
  ['private_root', 'nexus', /nexus/],
  ['private_root', 'k3', /k3/],
  ['private_root', 'qid', /qid/],
  ['private_root', 'q-number', /q[._:# -]*[0-9]/],
  // A lone letter before a colon, so "note: x" is fine; glued to a flag, "-ic:/x" is still a drive.
  ['local_path', 'drive', /(?<![a-z0-9])[a-z]:|[a-z]:\//],
  ['local_path', 'file_url', /(?<![a-z0-9])file:/],
  ['local_path', 'double_slash', /\/\//],
  // A slash that starts a path. "src/a.ts" and "and/or" have a name before it.
  ['local_path', 'absolute', /(?<![a-z0-9_./-])\/|(?<![a-z0-9_/-])-[a-z]?\//],
  ['local_path', 'home', /~[a-z0-9_.-]*\//],
  ['local_path', 'parent', /\.\.\/|(?<![a-z0-9.])\.\.(?![a-z0-9.])/],
  ['local_path', 'percent_variable', /%[a-z_][a-z0-9_()]*%/],
  ['local_path', 'dollar_variable', /\$[a-z_{(]/],
  ['private_config', '.claude', /\.claude/],
  ['private_config', '.codex', /\.codex/],
  ['private_config', '.git', /\.git/],
  ['private_config', '.env', /\.env/],
];

/** Lowercase, with backslashes as slashes and every kind of dash as "-". Expects NFKC text. */
const fold = (text) =>
  text.toLowerCase().replaceAll('\\', '/').replaceAll(MINUS_SIGN, '-').replace(/\p{Pd}/gu, '-');

/** One reason per rule that matches, located by its first match. */
function scan(raw, locate) {
  const text = raw.normalize('NFKC');
  const folded = fold(text);
  const hits = [];
  for (const [rules, subject] of [[ENCODING_RULES, text], [CONTENT_RULES, folded]]) {
    for (const [code, rule, pattern] of rules) {
      const at = subject.search(pattern);
      if (at >= 0) hits.push({ code, rule, ...locate(subject, at) });
    }
  }
  return { folded, hits };
}

/**
 * Decide whether a brief and the code paths exported with it may be dispatched.
 * @param {{ brief: string, paths?: string[] }} request
 * @returns {{ decision: 'ALLOW' | 'DENY', reasons: { code: string, rule: string,
 *   source: 'brief' | 'paths' | 'request', line?: number, index?: number }[] }}
 */
export function authorizeDispatch(request) {
  const { brief, paths = [] } = request ?? {};
  const reasons = [];

  if (typeof brief !== 'string' || !brief.trim()) {
    reasons.push({ code: 'invalid_input', rule: 'brief_missing', source: 'brief' });
  } else {
    const locate = (text, at) => ({ source: 'brief', line: text.slice(0, at).split('\n').length });
    reasons.push(...scan(brief, locate).hits);
  }

  if (!Array.isArray(paths)) {
    reasons.push({ code: 'invalid_input', rule: 'paths_not_a_list', source: 'paths' });
  } else {
    // Array.from visits the holes of a sparse array; forEach would skip them.
    Array.from(paths).forEach((entry, index) => {
      if (typeof entry !== 'string') {
        reasons.push({ code: 'invalid_input', rule: 'path_not_a_string', source: 'paths', index });
        return;
      }
      const { folded, hits } = scan(entry, () => ({ source: 'paths', index }));
      reasons.push(...hits);
      // The caller opens the path it passed, not the folded one, so the two must name one file.
      if (/[^\x00-\x7f]/.test(entry)) {
        reasons.push({ code: 'ambiguous_encoding', rule: 'non_ascii_path', source: 'paths', index });
      }
      if (!SAFE_PATH.test(folded)) reasons.push({ code: 'unsafe_path', rule: 'path_shape', source: 'paths', index });
    });
  }
  return { decision: reasons.length ? 'DENY' : 'ALLOW', reasons };
}

const refuse = (code, rule) => ({ decision: 'DENY', reasons: [{ code, rule, source: 'request' }] });

function decide(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        // Repeats are collected so that no value is dropped without being checked.
        brief: { type: 'string', multiple: true, default: ['-'] },
        paths: { type: 'string', multiple: true, default: [] },
        json: { type: 'boolean', default: false },
      },
    }));
  } catch {
    return refuse('invalid_input', 'bad_arguments');
  }
  if (values.brief.length !== 1) return refuse('invalid_input', 'more_than_one_brief');
  const [source] = values.brief;
  if (source === '-' && process.stdin.isTTY) return refuse('invalid_input', 'brief_missing');

  let raw;
  try {
    raw = fs.readFileSync(source === '-' ? 0 : source);
  } catch {
    return refuse('invalid_input', 'brief_unreadable');
  }
  let brief;
  try {
    brief = new TextDecoder('utf-8', { fatal: true }).decode(raw); // also drops a leading BOM
  } catch {
    return refuse('ambiguous_encoding', 'not_utf8');
  }
  return authorizeDispatch({ brief, paths: values.paths.flatMap((p) => p.split(',')) });
}

function main(argv) {
  const result = decide(argv);
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const where = (r) => (r.line ? ` line ${r.line}` : r.index !== undefined ? ` #${r.index + 1}` : '');
    const lines = result.reasons.map((r) => `  ${r.code} (${r.rule}) in ${r.source}${where(r)}`);
    process.stdout.write(`${[result.decision, ...lines].join('\n')}\n`);
  }
  return result.decision === 'ALLOW' ? 0 : 2;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Node exits 1 on an uncaught error; callers are promised that anything but ALLOW is 2.
  process.exitCode = 2;
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch {
    process.stdout.write('DENY\n  internal_error\n');
  }
}
