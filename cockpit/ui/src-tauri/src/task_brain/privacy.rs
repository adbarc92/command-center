//! Deterministic privacy firewall: a handful of linear byte scanners, no regex.
//!
//! Secrets and explicit #l0 stay off disk, AI and phone. Personal tasks may reach
//! the paired phone, but never an AI queue. L1 covers contacts, L2 ordinary work.

use serde::{Deserialize, Serialize};

/// How private a piece of text is; lower is more private.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum PrivacyTier {
    #[serde(rename = "L0", alias = "L0Secret")]
    L0Secret,
    L0Personal,
    L1,
    L2,
}

impl PrivacyTier {
    /// Backwards compatibility for existing Task Brain clients and saved records.
    pub const L0: Self = Self::L0Secret;

    pub fn blocks_ai(self) -> bool {
        matches!(self, Self::L0Secret | Self::L0Personal)
    }
}

/// What [`classify_privacy`] found. Reasons name the kind of signal, never the matched text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyClassification {
    pub tier: PrivacyTier,
    pub reasons: Vec<String>,
    pub blocked: bool,
    /// For L0 only: the text with every matched span replaced by `[REDACTED]`.
    pub redacted_text: Option<String>,
}

type Pred = fn(u8) -> bool;

/// Case-sensitive token prefixes: (prefix, minimum body length, body bytes, reason).
const TOKEN_PREFIXES: &[(&str, usize, Pred, &str)] = &[
    ("sk-", 8, is_token, "api key"),
    ("sk_live_", 8, is_token, "api key"),
    ("sk_test_", 8, is_token, "api key"),
    ("ghp_", 8, is_token, "github token"),
    ("gho_", 20, is_token, "github token"),
    ("ghu_", 20, is_token, "github token"),
    ("ghs_", 20, is_token, "github token"),
    ("ghr_", 20, is_token, "github token"),
    ("github_pat_", 8, is_token, "github token"),
    ("AKIA", 8, is_upper_digit, "aws access key"),
    ("AIza", 20, is_token, "google api key"),
    ("xoxb-", 8, is_token, "slack token"),
    ("xoxa-", 10, is_token, "slack token"),
    ("xoxp-", 10, is_token, "slack token"),
    ("xoxr-", 10, is_token, "slack token"),
    ("xoxs-", 10, is_token, "slack token"),
];

const SECRET_KEYS: &[&str] = &["password", "secret", "api_key", "token", "authorization"];

const PRIVATE_TERMS: &[&str] = &[
    "bank account",
    "routing number",
    "social security",
    "tax return",
    "private vault",
];

const CONTACT_MARKERS: &[&str] = &[
    "outreach",
    "follow up",
    "follow-up",
    "cold email",
    "mailing address",
    "street address",
    "home address",
    "po box",
    "p.o. box",
    "zip code",
    "postal",
];

pub fn classify_privacy(text: &str) -> PrivacyClassification {
    let lower = text.to_ascii_lowercase();
    let mut hits = Hits::default();
    for &(prefix, min, pred, reason) in TOKEN_PREFIXES {
        prefixed(&mut hits, text, prefix, min, pred, reason);
    }
    prefixed(&mut hits, &lower, "bearer ", 20, is_bearer, "bearer token");
    pem_blocks(&mut hits, text);
    id_numbers(&mut hits, text.as_bytes());
    assignments(&mut hits, &lower);
    for span in tag_spans(&lower, "#l0") {
        hits.add(span, "l0 tag");
    }
    for &term in PRIVATE_TERMS {
        for (at, _) in lower.match_indices(term) {
            hits.add((at, at + term.len()), "private term");
        }
    }
    if !hits.reasons.is_empty() {
        return PrivacyClassification {
            tier: PrivacyTier::L0Secret,
            reasons: hits.reasons.into_iter().map(String::from).collect(),
            blocked: true,
            redacted_text: Some(redact(text, hits.spans)),
        };
    }

    let mut reasons = Vec::new();
    if has_email(text.as_bytes()) {
        reasons.push("email address".to_string());
    }
    if has_phone(text.as_bytes()) {
        reasons.push("phone number".to_string());
    }
    if CONTACT_MARKERS.iter().any(|&m| lower.contains(m)) || !tag_spans(&lower, "#l1").is_empty() {
        reasons.push("outreach or postal marker".to_string());
    }
    let tier = if [
        "#personal",
        "#l0personal",
        "therapy",
        "medical",
        "diagnosis",
        "prescription",
    ]
    .iter()
    .any(|term| lower.contains(term))
    {
        reasons.push("personal task".into());
        PrivacyTier::L0Personal
    } else if reasons.is_empty() {
        PrivacyTier::L2
    } else {
        PrivacyTier::L1
    };
    PrivacyClassification {
        tier,
        reasons,
        blocked: false,
        redacted_text: None,
    }
}

/// L0 matches: byte spans to redact, and distinct reasons in first-seen order.
#[derive(Default)]
struct Hits {
    spans: Vec<(usize, usize)>,
    reasons: Vec<&'static str>,
}

impl Hits {
    fn add(&mut self, span: (usize, usize), reason: &'static str) {
        self.spans.push(span);
        if !self.reasons.contains(&reason) {
            self.reasons.push(reason);
        }
    }
}

fn is_token(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_upper_digit(b: u8) -> bool {
    b.is_ascii_uppercase() || b.is_ascii_digit()
}

fn is_bearer(b: u8) -> bool {
    is_token(b) || matches!(b, b'.' | b'~' | b'+' | b'/' | b'=')
}

/// How many bytes from `from` on satisfy `pred`.
fn run(raw: &[u8], from: usize, pred: impl Fn(u8) -> bool) -> usize {
    raw.get(from..)
        .map_or(0, |rest| rest.iter().take_while(|&&b| pred(b)).count())
}

/// `prefix` at a word start followed by at least `min` bytes of `pred`. Search `hay` lowercased
/// (with a lowercase prefix) for a case-insensitive match; byte offsets are the same either way.
fn prefixed(
    hits: &mut Hits,
    hay: &str,
    prefix: &str,
    min: usize,
    pred: Pred,
    reason: &'static str,
) {
    let raw = hay.as_bytes();
    for (at, _) in hay.match_indices(prefix) {
        if at > 0 && raw[at - 1].is_ascii_alphanumeric() {
            continue;
        }
        let body = at + prefix.len();
        let len = run(raw, body, pred);
        if len >= min {
            hits.add((at, body + len), reason);
        }
    }
}

/// `-----BEGIN ` through the end of its `-----END ` line, or the end of the text.
fn pem_blocks(hits: &mut Hits, text: &str) {
    const BEGIN: &str = "-----BEGIN ";
    let mut from = 0;
    while let Some(rel) = text[from..].find(BEGIN) {
        let at = from + rel;
        let body = at + BEGIN.len();
        let end = text[body..].find("-----END ").map_or(text.len(), |e| {
            let end_at = body + e;
            text[end_at..].find('\n').map_or(text.len(), |n| end_at + n)
        });
        hits.add((at, end), "private key block");
        from = end;
    }
}

/// SSN `ddd-dd-dddd` and EIN `dd-ddddddd`, each group a whole digit run.
fn id_numbers(hits: &mut Hits, raw: &[u8]) {
    let digits = |from: usize| run(raw, from, |b| b.is_ascii_digit());
    let group = |from: usize| match raw.get(from) {
        Some(&b'-') => Some(digits(from + 1)).filter(|&n| n > 0),
        _ => None,
    };
    let mut i = 0;
    while i < raw.len() {
        let len = digits(i);
        if len == 0 {
            i += 1;
            continue;
        }
        match (len, group(i + len)) {
            (2, Some(7)) => hits.add((i, i + 10), "ein"),
            (3, Some(2)) if group(i + 6) == Some(4) => hits.add((i, i + 11), "ssn"),
            _ => {}
        }
        i += len;
    }
}

/// Secret assignment followed by a nonempty value.
fn assignments(hits: &mut Hits, lower: &str) {
    let raw = lower.as_bytes();
    let blank = |from: usize| run(raw, from, |b| b.is_ascii_whitespace());
    for &key in SECRET_KEYS {
        for (at, _) in lower.match_indices(key) {
            let mut j = at + key.len();
            j += usize::from(matches!(raw.get(j), Some(&(b'"' | b'\''))));
            j += blank(j);
            if !matches!(raw.get(j), Some(&(b':' | b'='))) {
                continue;
            }
            j += 1 + blank(j + 1);
            let value = run(raw, j, |b| !b.is_ascii_whitespace());
            if value > 0 {
                hits.add((at, j + value), "secret assignment");
            }
        }
    }
}

/// `tag` (already lowercase) not followed by a word byte.
fn tag_spans(lower: &str, tag: &str) -> Vec<(usize, usize)> {
    let raw = lower.as_bytes();
    lower
        .match_indices(tag)
        .map(|(at, _)| (at, at + tag.len()))
        .filter(|&(_, end)| {
            !raw.get(end)
                .is_some_and(|&b| b.is_ascii_alphanumeric() || b == b'_')
        })
        .collect()
}

/// A local-part byte before `@` and a domain with a dot followed by a letter after it.
fn has_email(raw: &[u8]) -> bool {
    let is_local =
        |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'%' | b'+' | b'-');
    let is_domain = |b: u8| b.is_ascii_alphanumeric() || b == b'.' || b == b'-';
    raw.iter().enumerate().any(|(i, &b)| {
        if b != b'@' || i == 0 || !is_local(raw[i - 1]) {
            return false;
        }
        let domain = &raw[i + 1..i + 1 + run(raw, i + 1, is_domain)];
        domain.first().is_some_and(u8::is_ascii_alphanumeric)
            && domain
                .windows(2)
                .any(|w| w[0] == b'.' && w[1].is_ascii_alphabetic())
    })
}

/// US numbers: digit groups 3-3-4 or 1-3-3-4 joined by up to two of `-. ()`.
fn has_phone(raw: &[u8]) -> bool {
    let digits = |from: usize| run(raw, from, |b| b.is_ascii_digit());
    let gap = |from: usize| run(raw, from, |b| matches!(b, b'-' | b'.' | b' ' | b'(' | b')'));
    let mut i = 0;
    while i < raw.len() {
        let first = digits(i);
        if first == 0 {
            i += 1;
            continue;
        }
        let (mut groups, mut n, mut j) = ([first, 0, 0, 0], 1, i + first);
        while n < groups.len() {
            let sep = gap(j);
            let next = digits(j + sep);
            if sep == 0 || sep > 2 || next == 0 {
                break;
            }
            groups[n] = next;
            n += 1;
            j += sep + next;
        }
        if groups[..n].starts_with(&[3, 3, 4]) || groups[..n].starts_with(&[1, 3, 3, 4]) {
            return true;
        }
        i += first;
    }
    false
}

fn redact(text: &str, mut spans: Vec<(usize, usize)>) -> String {
    spans.sort_unstable();
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for (start, end) in spans {
        if start >= last {
            out.push_str(&text[last..start]);
            out.push_str("[REDACTED]");
        }
        last = last.max(end);
    }
    out.push_str(&text[last..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hyphenated_words_and_dates_are_not_secrets() {
        for text in [
            "desk-ownground-batch2-send-followup",
            "risk-assessment-for-the-quarter",
            "Ship on 2026-12-19 at 10:30",
        ] {
            assert_eq!(classify_privacy(text).tier, PrivacyTier::L2, "{text}");
        }
    }

    #[test]
    fn l0_redacts_the_match_and_keeps_reasons_generic() {
        let res = classify_privacy("use Bearer abcdefghijklmnopqrstuvwxyz0123 now");
        assert!(res.blocked);
        assert_eq!(res.reasons, ["bearer token"]);
        assert_eq!(res.redacted_text.as_deref(), Some("use [REDACTED] now"));
    }

    #[test]
    fn personal_tasks_block_launch_and_secrets_take_priority() {
        let personal = classify_privacy("medical appointment #l0personal");
        assert_eq!(personal.tier, PrivacyTier::L0Personal);
        assert!(personal.tier.blocks_ai());
        assert!(!personal.blocked);
        for text in ["token=xyz", "SSN 123-45-6789", "sk_live_123456789"] {
            let secret = classify_privacy(&format!("{text} #personal"));
            assert_eq!(secret.tier, PrivacyTier::L0Secret);
            assert!(secret.blocked);
        }
    }

    #[test]
    fn phone_numbers_are_l1() {
        for text in ["Call (303) 555-1234", "text +1 303.555.1234 later"] {
            assert_eq!(classify_privacy(text).tier, PrivacyTier::L1, "{text}");
        }
    }
}
