//! Cash & Conversion Radar: outreach threads and follow-up kill gates from the pipeline ledger's
//! `## ` pillar tables, plus an optional offline `revenue.json` export.

use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

const REVENUE_MAX_BYTES: u64 = 256 * 1024;
const REVENUE_STALE_DAYS: i64 = 3;
const DAY_MS: i64 = 86_400_000;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevenueApp {
    pub name: String,
    #[serde(default)]
    pub mrr_cents: i64,
    pub active_subs: Option<i64>,
    pub updated_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevenueTelemetry {
    pub configured: bool,
    pub mrr_cents: Option<i64>,
    pub stripe_last30d_cents: Option<i64>,
    pub source: Option<String>,
    pub stale: bool,
    pub apps: Vec<RevenueApp>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineThread {
    pub pillar: String,
    pub target: String,
    pub contact: Option<String>,
    pub stage: String,
    pub sent_date: Option<String>,
    pub follow_up_date: Option<String>,
    pub days_waiting: Option<i64>,
    pub opted_out: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KillGateUrgency {
    Ok,
    Soon,
    Due,
    Overdue,
}

impl KillGateUrgency {
    fn from_days(days: Option<i64>) -> Self {
        match days {
            Some(d) if d < 0 => Self::Overdue,
            Some(0) => Self::Due,
            Some(1..=2) => Self::Soon,
            _ => Self::Ok,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KillGateCountdown {
    pub label: String,
    pub target_date: String,
    pub days_remaining: Option<i64>,
    pub urgency: KillGateUrgency,
    pub pillar: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineCounts {
    pub active_sent: usize,
    pub awaiting_reply: usize,
    pub opted_out: usize,
    pub queued_batch: usize,
    pub follow_ups_due_now: usize,
    pub drafts_ready: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CashRadarSnapshot {
    pub target_summary: Option<String>,
    pub last_updated: Option<String>,
    pub threads: Vec<PipelineThread>,
    pub counts: PipelineCounts,
    pub kill_gates: Vec<KillGateCountdown>,
    pub revenue: RevenueTelemetry,
}

/// One pass over `markdown`: `## ` headings name the pillar, and each `|` table whose header has
/// a target and a stage column yields threads. Opted-out rows are counted but never kill gates.
pub fn parse_pipeline_ledger(
    markdown: &str,
    today_ymd: &str,
    revenue_path: Option<&Path>,
) -> CashRadarSnapshot {
    let today = parse_ymd(today_ymd);
    let mut snap = CashRadarSnapshot::default();
    let mut pillar = "";
    let mut header: Option<Vec<&str>> = None;
    let mut columns: Option<Columns> = None;
    for line in markdown.lines().map(str::trim) {
        if let Some(heading) = line.strip_prefix("## ") {
            pillar = heading.trim();
            (header, columns) = (None, None);
        } else if !line.starts_with('|') {
            (header, columns) = (None, None);
            if snap.target_summary.is_none() {
                snap.target_summary = field_after(line, "**Target:**");
            }
            if snap.last_updated.is_none() {
                snap.last_updated = field_after(line, "**Last Updated:**");
            }
        } else if let Some(cols) = columns {
            let thread = cols.thread(&split_row(line), pillar, today);
            if let Some(thread) = thread {
                record(&mut snap, thread, today);
            }
        } else {
            let cells = split_row(line);
            if header.is_some() && is_separator(&cells) {
                columns = header.take().and_then(|h| Columns::from_header(&h));
            } else {
                header = Some(cells);
            }
        }
    }
    let soonest = |g: &KillGateCountdown| g.days_remaining.unwrap_or(i64::MAX);
    snap.kill_gates.sort_by_key(soonest);
    if let Some(path) = revenue_path {
        snap.revenue = load_revenue(path, today).unwrap_or_default();
    }
    snap
}

/// Column positions in one ledger table.
#[derive(Clone, Copy)]
struct Columns {
    target: usize,
    stage: usize,
    contact: Option<usize>,
    sent: Option<usize>,
    follow: Option<usize>,
}

impl Columns {
    fn from_header(header: &[&str]) -> Option<Self> {
        Some(Self {
            target: column(header, &["target", "organization", "company"])?,
            stage: column(header, &["stage", "status"])?,
            contact: column(header, &["contact"]),
            sent: column(header, &["sent", "last touch"]),
            follow: column(header, &["follow", "next action"]),
        })
    }

    fn thread(self, cells: &[&str], pillar: &str, today: Option<i64>) -> Option<PipelineThread> {
        let cell = |i: usize| cells.get(i).copied().filter(|c| !is_blank(c));
        let target = cell(self.target)?;
        let stage = cell(self.stage).unwrap_or_default();
        let sent_date = self.sent.and_then(cell).and_then(find_ymd);
        let follow_up_date = self.follow.and_then(cell).and_then(find_ymd);
        let sent_day = sent_date.and_then(parse_ymd);
        let opted_out =
            contains_ci(stage, "opted") || cells.iter().any(|c| contains_ci(c, "do not contact"));
        Some(PipelineThread {
            pillar: pillar.to_string(),
            target: target.to_string(),
            contact: self.contact.and_then(cell).map(str::to_string),
            stage: stage.to_string(),
            sent_date: sent_date.map(str::to_string),
            follow_up_date: follow_up_date.map(str::to_string),
            days_waiting: sent_day.zip(today).map(|(sent, now)| now - sent),
            opted_out,
        })
    }
}

fn record(snap: &mut CashRadarSnapshot, thread: PipelineThread, today: Option<i64>) {
    let counts = &mut snap.counts;
    if thread.opted_out {
        counts.opted_out += 1;
    } else {
        let stage = thread.stage.as_str();
        counts.active_sent += usize::from(starts_with_ci(stage, "sent"));
        counts.awaiting_reply += usize::from(contains_ci(stage, "awaiting"));
        counts.queued_batch += usize::from(contains_ci(stage, "queued"));
        counts.drafts_ready += usize::from(contains_ci(stage, "draft"));
        if let Some(date) = &thread.follow_up_date {
            let days = parse_ymd(date).zip(today).map(|(due, now)| due - now);
            counts.follow_ups_due_now += usize::from(days.is_some_and(|d| d <= 0));
            snap.kill_gates.push(KillGateCountdown {
                label: thread.target.clone(),
                target_date: date.clone(),
                days_remaining: days,
                urgency: KillGateUrgency::from_days(days),
                pillar: Some(thread.pillar.clone()).filter(|p| !p.is_empty()),
            });
        }
    }
    snap.threads.push(thread);
}

fn column(header: &[&str], keys: &[&str]) -> Option<usize> {
    let wanted = |h: &&str| keys.iter().any(|k| contains_ci(h, k));
    header.iter().position(wanted)
}

fn split_row(line: &str) -> Vec<&str> {
    line.trim_matches('|').split('|').map(clean).collect()
}

fn clean(cell: &str) -> &str {
    cell.trim().trim_matches('`').trim()
}

fn is_separator(cells: &[&str]) -> bool {
    let rule = |c: &&str| !c.is_empty() && c.bytes().all(|b| matches!(b, b'-' | b':' | b' '));
    cells.iter().all(rule)
}

fn is_blank(cell: &str) -> bool {
    matches!(cell, "" | "-" | "—" | "–") || cell.eq_ignore_ascii_case("n/a")
}

fn contains_ci(hay: &str, needle: &str) -> bool {
    let needle = needle.as_bytes();
    let mut windows = hay.as_bytes().windows(needle.len());
    windows.any(|w| w.eq_ignore_ascii_case(needle))
}

fn starts_with_ci(hay: &str, prefix: &str) -> bool {
    matches!(hay.get(..prefix.len()), Some(head) if head.eq_ignore_ascii_case(prefix))
}

/// The value after `marker` on a `**Key:** value · **Key:** value` line.
fn field_after(line: &str, marker: &str) -> Option<String> {
    let rest = &line[line.find(marker)? + marker.len()..];
    let value = rest.find(" · ").map_or(rest, |end| &rest[..end]).trim();
    (!value.is_empty()).then(|| value.to_string())
}

/// The first `YYYY-MM-DD` in `cell`.
fn find_ymd(cell: &str) -> Option<&str> {
    let bytes = cell.as_bytes();
    let last = bytes.len().checked_sub(10)?;
    let at = (0..=last).find(|&i| is_ymd(&bytes[i..i + 10]))?;
    Some(&cell[at..at + 10])
}

fn is_ymd(b: &[u8]) -> bool {
    let ok = |(i, c): (usize, &u8)| match i {
        4 | 7 => *c == b'-',
        _ => c.is_ascii_digit(),
    };
    b.len() == 10 && b.iter().enumerate().all(ok)
}

/// Days since 1970-01-01 for a string starting `YYYY-MM-DD`.
fn parse_ymd(s: &str) -> Option<i64> {
    let s = s.get(..10).filter(|s| is_ymd(s.as_bytes()))?;
    let num = |r: std::ops::Range<usize>| s[r].parse::<i64>().ok();
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let valid = (1..=12).contains(&m) && (1..=31).contains(&d);
    valid.then(|| days_from_civil(y, m, d))
}

/// Howard Hinnant's `days_from_civil`: proleptic Gregorian date to days since the Unix epoch.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevenueFile {
    mrr_cents: Option<i64>,
    stripe_last30d_cents: Option<i64>,
    source: Option<String>,
    updated_at_ms: Option<i64>,
    #[serde(default)]
    apps: Vec<RevenueApp>,
}

/// The offline revenue export: a regular file (never a link) on this computer, at most 256 KiB.
fn load_revenue(path: &Path, today: Option<i64>) -> Option<RevenueTelemetry> {
    if !crate::reach::stays_here(path.parent()?, path) {
        return None;
    }
    // `symlink_metadata` does not follow links, so a link is never `is_file`.
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > REVENUE_MAX_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    let handle = fs::File::open(path).ok()?;
    handle
        .take(REVENUE_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > REVENUE_MAX_BYTES {
        return None;
    }
    let file: RevenueFile = serde_json::from_slice(&bytes).ok()?;
    let stamps = file.apps.iter().filter_map(|a| a.updated_at_ms);
    let newest = stamps.chain(file.updated_at_ms).max();
    let stale = match (newest.or_else(|| modified_ms(&meta)), today) {
        (Some(ms), Some(day)) => {
            day.saturating_mul(DAY_MS).saturating_sub(ms) > REVENUE_STALE_DAYS * DAY_MS
        }
        _ => false,
    };
    let app_total: i64 = file
        .apps
        .iter()
        .fold(0i64, |acc, a| acc.saturating_add(a.mrr_cents));
    let from_apps = (!file.apps.is_empty()).then_some(app_total);
    Some(RevenueTelemetry {
        configured: true,
        mrr_cents: file.mrr_cents.or(from_apps),
        stripe_last30d_cents: file.stripe_last30d_cents,
        source: file.source,
        stale,
        apps: file.apps,
    })
}

fn modified_ms(meta: &fs::Metadata) -> Option<i64> {
    let since = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(since.as_millis()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_days_match_known_dates() {
        assert_eq!(parse_ymd("1970-01-01"), Some(0));
        assert_eq!(parse_ymd("2000-03-01"), Some(11_017));
        assert_eq!(parse_ymd("2026-13-01"), None);
        assert_eq!(find_ymd("Day-3 follow-up 2026-12-22"), Some("2026-12-22"));
    }
}
