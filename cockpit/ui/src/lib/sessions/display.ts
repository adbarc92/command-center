// Untrusted text made fit to be read on screen. Display only: what is copied, compared or
// passed on is always the text itself.
// The same two functions are in lane u1's format.ts: on merging, import them from there and
// delete this file.

/** Control, bidirectional, zero-width and other characters that leave no mark of their own. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu;

const written = (ch: string): string => `\\u{${ch.codePointAt(0)!.toString(16)}}`;

/** The joiners and variation selectors inside an emoji, which are part of what is seen. */
function insideEmoji(ch: string, at: number, text: string): boolean {
  const before = text.slice(Math.max(0, at - 4), at);
  const after = text.slice(at + 1, at + 3);
  if (ch === '\ufe0f') return /\p{Extended_Pictographic}$/u.test(before) || (/[0-9#*]$/.test(before) && after.startsWith('\u20e3'));
  if (ch !== '\u200d') return false;
  return /\p{Extended_Pictographic}[\ufe0f\u{1f3fb}-\u{1f3ff}]?$/u.test(before) && /^\p{Extended_Pictographic}/u.test(after);
}

/**
 * Untrusted text as one line for the screen: whatever could hide in it or reorder it (control,
 * bidirectional and invisible characters, line breaks) is written out as `\u{202e}`. Every
 * title, folder and tooltip goes through here; applying it twice changes nothing more.
 */
export function displayText(text: string): string {
  return text.replace(UNSEEN, (ch, at: number, whole: string) => (insideEmoji(ch, at, whole) ? ch : written(ch)));
}

/** RFC 3492, of exactly these characters: mapping them first would hide which ones they are. */
function punycode(label: string): string {
  const digit = (d: number) => String.fromCharCode(d < 26 ? 97 + d : 22 + d);
  const points = Array.from(label, (ch) => ch.codePointAt(0)!);
  let out = points.filter((c) => c < 128).map((c) => String.fromCharCode(c)).join('');
  const basic = out.length;
  let handled = basic;
  if (basic > 0) out += '-';
  let n = 128;
  let delta = 0;
  let bias = 72;
  while (handled < points.length) {
    const next = Math.min(...points.filter((c) => c >= n));
    delta += (next - n) * (handled + 1);
    n = next;
    for (const c of points) {
      if (c < n) delta++;
      if (c !== n) continue;
      let q = delta;
      for (let k = 36; ; k += 36) {
        const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
        if (q < t) break;
        out += digit(t + ((q - t) % (36 - t)));
        q = Math.floor((q - t) / (36 - t));
      }
      out += digit(q);
      let d = Math.floor(delta / (handled === basic ? 700 : 2));
      d += Math.floor(d / (handled + 1));
      let k = 0;
      for (; d > 455; k += 36) d = Math.floor(d / 35);
      bias = k + Math.floor((36 * d) / (d + 38));
      delta = 0;
      handled++;
    }
    delta++;
    n++;
  }
  return `xn--${out}`;
}

/**
 * A host from `networkHost` for a decision, always in printable ASCII, so that it cannot look
 * like another one: a name with other characters is in punycode, a path or an endless name has
 * them written out.
 */
export function displayHost(host: string): string {
  const ascii = /[\\/]/.test(host)
    ? host
    : host.split('.').map((label) => (/[^\x00-\x7f]/.test(label) && label.length <= 63 ? punycode(label) : label)).join('.');
  return ascii.replace(/[^\x20-\x7e]/gu, written);
}
