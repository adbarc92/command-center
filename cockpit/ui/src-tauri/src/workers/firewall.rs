//! The blind-brief dispatch firewall: decides whether a prompt, and the paths named with it, may
//! leave for a cloud worker.
//!
//! The Rust counterpart of `scripts/dispatch-firewall/check.mjs`, and deliberately blunt in the same
//! way: "career" also denies "careers", and the question-number rule also denies "seq 1". A false
//! denial costs a rewording; a false approval cannot be taken back.
//!
//! The script normalizes with NFKC, which the standard library does not have. Here every character
//! outside ASCII is denied unless [`is_plain_symbol`] lists it, so nothing that normalization would
//! have unmasked (fullwidth letters, ligatures, no-break spaces) gets through to be matched.
//!
//! The check is lexical. It opens nothing, so it cannot see what a file contains or where a link
//! points.

use std::fmt;

/// Why a dispatch was denied. Holds only fixed names and positions, never any of the text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirewallReason {
    /// The kind of rule, such as `private_root`.
    pub code: &'static str,
    /// The rule itself, such as `drive`.
    pub rule: &'static str,
    /// What was denied: `prompt`, `allow` or `freeze`.
    pub source: &'static str,
    /// The 1-based line of the prompt.
    pub line: Option<usize>,
    /// The 0-based entry of `allow` or `freeze`.
    pub index: Option<usize>,
}

impl fmt::Display for FirewallReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} ({}) in {}", self.code, self.rule, self.source)?;
        if let Some(line) = self.line {
            write!(f, " line {line}")?;
        }
        if let Some(index) = self.index {
            write!(f, " #{}", index + 1)?;
        }
        Ok(())
    }
}

/// A denied dispatch, with at least one reason.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirewallDenied {
    pub reasons: Vec<FirewallReason>,
}

impl fmt::Display for FirewallDenied {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("the dispatch firewall denied this request: ")?;
        for (i, reason) in self.reasons.iter().enumerate() {
            if i > 0 {
                f.write_str("; ")?;
            }
            write!(f, "{reason}")?;
        }
        Ok(())
    }
}

impl std::error::Error for FirewallDenied {}

/// Whether a rule matches the text at a position.
type Matcher = fn(&[u8], usize) -> bool;

/// Matched against the lowercased text, before backslashes become slashes and hide the evidence.
const ESCAPE_RULES: &[(&str, Matcher)] = &[
    ("percent_escape", percent_escape),
    ("backslash_escape", backslash_escape),
    ("html_entity", html_entity),
];

/// Matched against the folded text, wherever they appear in it.
const NAME_RULES: &[(&str, &str)] = &[
    ("private_root", "yourcontext"),
    ("private_root", "docs-hub"),
    ("private_root", "career"),
    ("private_root", "nexus"),
    ("private_root", "k3"),
    ("private_root", "qid"),
    ("private_config", ".claude"),
    ("private_config", ".codex"),
    ("private_config", ".git"),
    ("private_config", ".env"),
];

/// Matched against the folded text.
const SHAPE_RULES: &[(&str, &str, Matcher)] = &[
    ("private_root", "q-number", q_number),
    ("local_path", "drive", drive),
    ("local_path", "file_url", file_url),
    ("local_path", "double_slash", double_slash),
    ("local_path", "absolute", absolute),
    ("local_path", "home", home),
    ("local_path", "parent", parent),
    ("local_path", "percent_variable", percent_variable),
    ("local_path", "dollar_variable", dollar_variable),
];

/// Approves a prompt and its paths for a cloud worker, or says which rules deny them.
pub fn authorize_dispatch(
    prompt: &str,
    allow_paths: &[String],
    freeze_paths: &[String],
) -> Result<(), FirewallDenied> {
    let mut reasons = Vec::new();
    if prompt.trim().is_empty() {
        reasons.push(FirewallReason {
            code: "invalid_input",
            rule: "prompt_missing",
            source: "prompt",
            line: None,
            index: None,
        });
    }
    scan(prompt, |code, rule, line| {
        reasons.push(FirewallReason {
            code,
            rule,
            source: "prompt",
            line: Some(line),
            index: None,
        });
    });
    for (source, paths) in [("allow", allow_paths), ("freeze", freeze_paths)] {
        for (index, path) in paths.iter().enumerate() {
            let mut deny = |code, rule| {
                reasons.push(FirewallReason {
                    code,
                    rule,
                    source,
                    line: None,
                    index: Some(index),
                });
            };
            scan(path, |code, rule, _| deny(code, rule));
            if !path.is_ascii() {
                deny("ambiguous_encoding", "non_ascii_path");
            }
            if !is_relative_code_path(path) {
                deny("unsafe_path", "path_shape");
            }
        }
    }
    if reasons.is_empty() {
        Ok(())
    } else {
        Err(FirewallDenied { reasons })
    }
}

/// Reports each rule that matches `text` once, with the line of its first match.
fn scan(text: &str, mut deny: impl FnMut(&'static str, &'static str, usize)) {
    let mut seen: Vec<&str> = Vec::new();
    let mut line = 1;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if let Some((code, rule)) = denied_character(c, chars.peek().copied()) {
            if !seen.contains(&rule) {
                seen.push(rule);
                deny(code, rule, line);
            }
        }
        if c == '\n' {
            line += 1;
        }
    }

    let lowered = lower(text);
    let folded: Vec<u8> = lowered
        .iter()
        .map(|&b| if b == b'\\' { b'/' } else { b })
        .collect();
    // Folding keeps every newline, so lines are counted in the text that was matched.
    let first = |hay: &[u8], matches: &dyn Fn(&[u8], usize) -> bool| {
        let at = (0..hay.len()).find(|&i| matches(hay, i))?;
        Some(1 + hay[..at].iter().filter(|&&b| b == b'\n').count())
    };
    for &(rule, matcher) in ESCAPE_RULES {
        if let Some(line) = first(&lowered, &matcher) {
            deny("ambiguous_encoding", rule, line);
        }
    }
    for &(code, name) in NAME_RULES {
        if let Some(line) = first(&folded, &|b, i| b[i..].starts_with(name.as_bytes())) {
            deny(code, name, line);
        }
    }
    for &(code, rule, matcher) in SHAPE_RULES {
        if let Some(line) = first(&folded, &matcher) {
            deny(code, rule, line);
        }
    }
}

/// The rule against a single character, given the one after it.
fn denied_character(c: char, next: Option<char>) -> Option<(&'static str, &'static str)> {
    match c {
        '\t' | '\n' => None,
        '\r' if next == Some('\n') => None,
        ' '..='~' => None,
        c if c.is_control() || is_invisible(c) => Some(("control_character", "control")),
        '\u{fffd}' => Some(("ambiguous_encoding", "replacement_character")),
        '\u{2044}' | '\u{2215}' | '\u{2216}' | '\u{2571}' | '\u{2572}' | '\u{27cb}'
        | '\u{27cd}' | '\u{29f5}' | '\u{29f6}' | '\u{29f8}' | '\u{29f9}' => {
            Some(("ambiguous_encoding", "slash_lookalike"))
        }
        c if is_plain_symbol(c) => None,
        c if c.is_alphanumeric() || is_combining(c) => {
            Some(("ambiguous_encoding", "non_ascii_letter"))
        }
        _ => Some(("ambiguous_encoding", "unlisted_symbol")),
    }
}

/// The only characters outside ASCII a brief may use: typography that cannot pass for a letter, a
/// digit or a path separator. [`lower`] folds the ones that can pass for a dash or a dot.
fn is_plain_symbol(c: char) -> bool {
    matches!(c,
        '§' | '±' | '·' | '×' | '÷' | '•' | '…' | '−' | '≈' | '≠' | '≤' | '≥' | '✓' | '✗'
        | '\u{2010}'..='\u{2015}' // dashes
        | '\u{2018}'..='\u{201f}' // quotation marks
        | '\u{2190}'..='\u{21ff}' // arrows
        | '\u{2500}'..='\u{257f}' // box drawing; its two diagonals are denied before this
    )
}

/// Format, separator and private-use characters. This only picks the name of the rule: one that is
/// missing here is denied as an unlisted symbol.
fn is_invisible(c: char) -> bool {
    matches!(c,
        '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{feff}'
        | '\u{200b}'..='\u{200f}'
        | '\u{2028}'..='\u{202e}'
        | '\u{2060}'..='\u{206f}'
        | '\u{e000}'..='\u{f8ff}'
        | '\u{fff9}'..='\u{fffb}'
        | '\u{e0000}'..='\u{10ffff}'
    )
}

/// Combining marks the standard library does not count as letters. As above, only for the name.
fn is_combining(c: char) -> bool {
    matches!(c,
        '\u{300}'..='\u{36f}'
        | '\u{1ab0}'..='\u{1aff}'
        | '\u{1dc0}'..='\u{1dff}'
        | '\u{20d0}'..='\u{20ff}'
        | '\u{fe00}'..='\u{fe0f}'
        | '\u{fe20}'..='\u{fe2f}'
    )
}

/// The text in lowercase ASCII: dashes as `-`, dots as `.`, and `?`, which no rule mentions, for
/// everything else.
fn lower(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '\u{2010}'..='\u{2015}' | '−' => out.push(b'-'),
            '·' => out.push(b'.'),
            '…' => out.extend_from_slice(b"..."),
            c if c.is_ascii() => out.push(c.to_ascii_lowercase() as u8),
            _ => out.push(b'?'),
        }
    }
    out
}

/// `^[a-z0-9_-][a-z0-9_.-]*(/[a-z0-9_-][a-z0-9_.-]*)*$` in either case, and without `..`. Tested on
/// the path as given, since that is the one the worker is handed.
fn is_relative_code_path(path: &str) -> bool {
    let plain = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    !path.contains("..")
        && path.split('/').all(|segment| {
            let bytes = segment.as_bytes();
            bytes.first().is_some_and(|&b| plain(b)) && bytes.iter().all(|&b| plain(b) || b == b'.')
        })
}

// The matchers. Each reads lowercased ASCII; past either end there is a NUL, which no rule mentions.

fn at(b: &[u8], i: usize) -> u8 {
    b.get(i).copied().unwrap_or(0)
}

fn before(b: &[u8], i: usize) -> u8 {
    i.checked_sub(1).map_or(0, |i| at(b, i))
}

/// The first position from `i` on whose byte is not `inside`.
fn skip(b: &[u8], mut i: usize, inside: impl Fn(u8) -> bool) -> usize {
    while i < b.len() && inside(b[i]) {
        i += 1;
    }
    i
}

fn are_hex(b: &[u8], from: usize, count: usize) -> bool {
    (from..from + count).all(|i| at(b, i).is_ascii_hexdigit())
}

/// `%2f`
fn percent_escape(b: &[u8], i: usize) -> bool {
    b[i] == b'%' && are_hex(b, i + 1, 2)
}

/// `\u002f`, `\u{2f}`, `\x2f`, `\x{2f}`, `\057`
fn backslash_escape(b: &[u8], i: usize) -> bool {
    b[i] == b'\\'
        && match at(b, i + 1) {
            b'u' => at(b, i + 2) == b'{' || are_hex(b, i + 2, 4),
            b'x' => at(b, i + 2) == b'{' || are_hex(b, i + 2, 2),
            _ => (i + 1..i + 4).all(|i| matches!(at(b, i), b'0'..=b'7')),
        }
}

/// `&#47;`, `&#x2f` (the semicolon is optional to many decoders), and any `&name;`
fn html_entity(b: &[u8], i: usize) -> bool {
    if b[i] != b'&' {
        return false;
    }
    if at(b, i + 1) == b'#' {
        let digits = if at(b, i + 2) == b'x' { i + 3 } else { i + 2 };
        return at(b, digits).is_ascii_hexdigit();
    }
    at(b, i + 1).is_ascii_alphabetic()
        && at(b, skip(b, i + 1, |c| c.is_ascii_alphanumeric())) == b';'
}

/// `q[._:# -]*[0-9]`
fn q_number(b: &[u8], i: usize) -> bool {
    b[i] == b'q' && at(b, skip(b, i + 1, |c| b"._:# -".contains(&c))).is_ascii_digit()
}

/// A lone letter before a colon, so "note: x" is fine; glued to a flag, "-ic:/x" is still a drive.
fn drive(b: &[u8], i: usize) -> bool {
    b[i].is_ascii_alphabetic()
        && at(b, i + 1) == b':'
        && (!before(b, i).is_ascii_alphanumeric() || at(b, i + 2) == b'/')
}

fn file_url(b: &[u8], i: usize) -> bool {
    b[i..].starts_with(b"file:") && !before(b, i).is_ascii_alphanumeric()
}

fn double_slash(b: &[u8], i: usize) -> bool {
    b[i..].starts_with(b"//")
}

/// A slash that starts a path, alone or glued to a flag ("-i/srv"). "src/a.ts" and "and/or" have a
/// name before it.
fn absolute(b: &[u8], i: usize) -> bool {
    let prev = before(b, i);
    let named = prev.is_ascii_alphanumeric() || b"_/-".contains(&prev);
    match b[i] {
        b'/' => !named && prev != b'.',
        b'-' => {
            let flag = at(b, i + 1).is_ascii_alphabetic();
            !named && at(b, if flag { i + 2 } else { i + 1 }) == b'/'
        }
        _ => false,
    }
}

/// `~/` and `~someone/`
fn home(b: &[u8], i: usize) -> bool {
    let name = |c: u8| c.is_ascii_alphanumeric() || b"_.-".contains(&c);
    b[i] == b'~' && at(b, skip(b, i + 1, name)) == b'/'
}

/// `../`, or a `..` standing alone. "1..5" and "..." are neither.
fn parent(b: &[u8], i: usize) -> bool {
    let joined = |c: u8| c.is_ascii_alphanumeric() || c == b'.';
    b[i..].starts_with(b"..")
        && (at(b, i + 2) == b'/' || (!joined(before(b, i)) && !joined(at(b, i + 2))))
}

/// `%userprofile%`
fn percent_variable(b: &[u8], i: usize) -> bool {
    let first = at(b, i + 1);
    let name = |c: u8| c.is_ascii_alphanumeric() || b"_()".contains(&c);
    b[i] == b'%'
        && (first.is_ascii_alphabetic() || first == b'_')
        && at(b, skip(b, i + 1, name)) == b'%'
}

/// `$home`, `${home}`, `$env:temp`, `$(pwd)`. "$5" is a price.
fn dollar_variable(b: &[u8], i: usize) -> bool {
    let next = at(b, i + 1);
    b[i] == b'$' && (next.is_ascii_alphabetic() || b"_{(".contains(&next))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(prompt: &str, allow: &[&str], freeze: &[&str]) -> Vec<String> {
        let owned = |paths: &[&str]| paths.iter().map(|p| p.to_string()).collect::<Vec<_>>();
        match authorize_dispatch(prompt, &owned(allow), &owned(freeze)) {
            Ok(()) => Vec::new(),
            Err(denied) => {
                assert!(!denied.reasons.is_empty());
                let name = |r: &FirewallReason| format!("{}:{}", r.code, r.rule);
                denied.reasons.iter().map(name).collect()
            }
        }
    }

    #[track_caller]
    fn denies(prompt: &str, expected: &str) {
        let got = rules(prompt, &[], &[]);
        assert!(got.iter().any(|r| r == expected), "{prompt:?} gave {got:?}");
    }

    #[test]
    fn ordinary_briefs_pass() {
        for prompt in [
            "Refactor the parser in src/lib/parse.ts and keep and/or semantics.",
            "Note: the test fails at 100% load.\r\n\tExpected: 3 retries, range 1..5.",
            "Use “curly quotes” — and arrows → freely… it costs $5 · a ≤ b.",
            "src\\lib\\parse.ts is the only file to change.",
            "Return Vec<u8> & keep `a && b`; see ./src/a.ts, [x](y), a|b.",
        ] {
            assert_eq!(rules(prompt, &["src/lib"], &["tests"]), [""; 0], "{prompt}");
        }
    }

    #[test]
    fn private_roots_are_denied_however_they_are_written() {
        denies("see YourContext", "private_root:yourcontext");
        denies("see Docs-Hub", "private_root:docs-hub");
        for dash in ['\u{2010}', '\u{2011}', '\u{2013}', '\u{2014}', '\u{2212}'] {
            denies(&format!("see docs{dash}hub"), "private_root:docs-hub");
        }
        denies("CAREER notes", "private_root:career");
        denies("a\\NEXUS\\b", "private_root:nexus");
        denies("the K3 plan", "private_root:k3");
        denies("QID list", "private_root:qid");
        for q in ["q1", "Q.2", "q_3", "q: 4", "Q#5", "q - 6", "q·7", "q–8"] {
            denies(&format!("answer {q}"), "private_root:q-number");
        }
    }

    #[test]
    fn local_paths_are_denied() {
        for (prompt, rule) in [
            ("open Z:\\work\\a.ts", "drive"),
            ("open z:a.ts", "drive"),
            ("e:/work", "drive"),
            ("cc -IZ:/inc", "drive"),
            ("open file:thing", "file_url"),
            ("open FILE:///x", "file_url"),
            ("open \\\\server\\share", "double_slash"),
            ("see https://example.com", "double_slash"),
            ("open /etc/hosts", "absolute"),
            ("/etc/hosts", "absolute"),
            ("one\n/etc/hosts", "absolute"),
            ("dir=`/srv/x`", "absolute"),
            ("“/srv/x”", "absolute"),
            ("cc -I/srv/x", "absolute"),
            ("open ~/notes", "home"),
            ("open ~\\notes", "home"),
            ("open ~someone/notes", "home"),
            ("open src/../../x", "parent"),
            ("open ..\\x", "parent"),
            ("open …/x", "parent"),
            ("cd ..", "parent"),
            ("open %USERPROFILE%", "percent_variable"),
            ("open %ProgramFiles(x86)%", "percent_variable"),
            ("open $HOME", "dollar_variable"),
            ("open ${HOME}", "dollar_variable"),
            ("open $env:TEMP", "dollar_variable"),
            ("open $(pwd)", "dollar_variable"),
        ] {
            denies(prompt, &format!("local_path:{rule}"));
        }
    }

    #[test]
    fn private_configs_are_denied() {
        for name in [".claude", ".codex", ".git", ".env"] {
            let expected = format!("private_config:{name}");
            denies(&format!("read {name}"), &expected);
            denies(&format!("read pkg\\{}\\x", name.to_uppercase()), &expected);
            denies(&format!("read {name}.local"), &expected);
        }
    }

    #[test]
    fn control_characters_and_ambiguous_encodings_are_denied() {
        for c in [
            '\0',
            '\u{1b}',
            '\u{7f}',
            '\u{85}',
            '\r',
            '\u{ad}',
            '\u{200b}',
            '\u{202e}',
            '\u{2028}',
            '\u{feff}',
            '\u{e000}',
            '\u{e0061}',
        ] {
            denies(&format!("a{c}b"), "control_character:control");
        }
        denies("ends in\r", "control_character:control");
        for text in [
            "n\u{435}xus",
            "nexu\u{301}s",
            "\u{ff2e}exus",
            "\u{1f17d}exus",
            "\u{212a}3",
            "K\u{b3}",
            "\u{665}",
        ] {
            denies(text, "ambiguous_encoding:non_ascii_letter");
        }
        for c in [
            '\u{2044}', '\u{2215}', '\u{2216}', '\u{2571}', '\u{2572}', '\u{27cb}', '\u{27cd}',
            '\u{29f5}', '\u{29f6}', '\u{29f8}', '\u{29f9}',
        ] {
            denies(&format!("src{c}lib"), "ambiguous_encoding:slash_lookalike");
        }
        // Normalization would make these a slash, a colon, a full stop and a space.
        for c in ['\u{ff0f}', '\u{ff1a}', '\u{2024}', '\u{a0}'] {
            denies(&format!("a{c}b"), "ambiguous_encoding:unlisted_symbol");
        }
        denies(
            "bad \u{fffd} byte",
            "ambiguous_encoding:replacement_character",
        );
        for e in ["%65", "%2F"] {
            denies(&format!("n{e}xus"), "ambiguous_encoding:percent_escape");
        }
        for e in [
            "\\u0065",
            "\\U00000065",
            "\\u{65}",
            "\\x65",
            "\\x{65}",
            "\\145",
        ] {
            denies(&format!("n{e}xus"), "ambiguous_encoding:backslash_escape");
        }
        for e in [
            "&#101;",
            "&#x65;",
            "&#X65;",
            "&#101",
            "&sol;",
            "&NewLine;",
            "&frac12;",
        ] {
            denies(&format!("n{e}xus"), "ambiguous_encoding:html_entity");
        }
    }

    #[test]
    fn an_empty_prompt_is_denied() {
        for prompt in ["", " ", "\r\n\t "] {
            assert_eq!(rules(prompt, &[], &[]), ["invalid_input:prompt_missing"]);
        }
    }

    #[test]
    fn every_path_is_validated_in_both_lists() {
        let prompt = "Fix the parser.";
        for p in ["a.ts", "src/lib/a-b_c.test.ts", "README.md", "_x/-y/0.js"] {
            assert_eq!(rules(prompt, &[p], &[p]), [""; 0], "{p}");
        }
        for p in [
            "",
            " ",
            " a.ts",
            "a.ts\n",
            "a b.ts",
            "/a.ts",
            "a/",
            "a//b",
            "./a.ts",
            "a/./b",
            "../a",
            "a/../b",
            "a..b",
            ".hidden",
            "a/.x",
            "a:b",
            "*.ts",
            "a;b",
            "z:/a.ts",
            "src\\a.ts",
            "\u{ff41}.ts",
            "a–b",
        ] {
            let shape = "unsafe_path:path_shape".to_owned();
            assert!(rules(prompt, &["ok.ts", p], &[]).contains(&shape), "{p:?}");
            assert!(rules(prompt, &[], &["ok.ts", p]).contains(&shape), "{p:?}");
        }
        assert_eq!(rules(prompt, &["Nexus/a.ts"], &[]), ["private_root:nexus"]);
        assert_eq!(rules(prompt, &[], &["x/q12"]), ["private_root:q-number"]);
        let non_ascii = "ambiguous_encoding:non_ascii_path".to_owned();
        assert!(rules(prompt, &["a–b"], &[]).contains(&non_ascii));
    }

    #[test]
    fn a_reason_says_where_but_never_what() {
        let denied = authorize_dispatch(
            "one\r\ntwo…\nopen /srv/hush-plan",
            &["ok.ts".into()],
            &["ok.ts".into(), "hush plan.ts".into()],
        )
        .unwrap_err();
        assert_eq!(
            denied.reasons,
            [
                FirewallReason {
                    code: "local_path",
                    rule: "absolute",
                    source: "prompt",
                    line: Some(3),
                    index: None,
                },
                FirewallReason {
                    code: "unsafe_path",
                    rule: "path_shape",
                    source: "freeze",
                    line: None,
                    index: Some(1),
                },
            ]
        );
        assert_eq!(
            denied.to_string(),
            "the dispatch firewall denied this request: local_path (absolute) in prompt line 3; \
             unsafe_path (path_shape) in freeze #2"
        );
        assert!(!format!("{denied:?}").contains("hush"));
    }
}
