//! What a session used, in tokens, read from its saved transcripts: the metrics view (O8a).
//!
//! Every reply Claude Code saves carries the `usage` the provider reported for its request, and
//! the model that answered. This adds them up per model, over the session's transcript and those
//! of the agents it started (`<session id>/subagents/agent-*.jsonl`, see `agents.rs`). It reads
//! whole files, so it runs only when asked, and on the blocking pool. It starts nothing and asks
//! no one: what it reports is what the transcripts say. Prices are the UI's (`prices.ts`).
//!
//! Claude Code writes one line per block of a reply, each with the same message id and a copy of
//! the request's usage, so a request is counted once, by its message id (or its request id), with
//! the largest figure any of its lines reports.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, ErrorKind};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::sessions::is_session_id;

/// Agent transcripts looked at in one session's folder, whatever they are.
const MAX_AGENT_FILES: usize = 5_000;
/// JavaScript's `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
/// The model Claude Code names on a reply it wrote itself (an API error notice).
const SYNTHETIC: &str = "<synthetic>";

/// One model's share of a session. A request whose usage says it ran in fast mode, which is priced
/// differently, is counted apart from the same model's others.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    /// As the transcript names it; empty when a reply names none.
    pub model: String,
    pub fast: bool,
    pub requests: u64,
    /// Input that was neither read from the cache nor written to it.
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    /// Everything written to the cache, of either lifetime.
    pub cache_write_tokens: u64,
    /// Of `cache_write_tokens`, what the usage says was written for five minutes, and for an hour.
    /// The rest it does not say.
    pub cache_write_5m_tokens: u64,
    pub cache_write_1h_tokens: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionMetrics {
    /// Most tokens first.
    pub models: Vec<ModelUsage>,
    /// The transcripts of agents the session started that were read too.
    pub agent_files: u32,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Line {
    #[serde(rename = "type")]
    kind: Option<String>,
    request_id: Option<String>,
    message: Option<Message>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Message {
    id: Option<String>,
    model: Option<String>,
    usage: Option<Usage>,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct Usage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    cache_creation: Option<CacheCreation>,
    speed: Option<String>,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
struct CacheCreation {
    ephemeral_5m_input_tokens: Option<u64>,
    ephemeral_1h_input_tokens: Option<u64>,
}

/// One request's figures.
#[derive(Clone, Copy, Default)]
struct Counts {
    input: u64,
    output: u64,
    read: u64,
    write: u64,
    write_5m: u64,
    write_1h: u64,
}

impl Counts {
    fn of(usage: &Usage) -> Self {
        let cache = usage.cache_creation.clone().unwrap_or_default();
        Counts {
            input: usage.input_tokens.unwrap_or(0),
            output: usage.output_tokens.unwrap_or(0),
            read: usage.cache_read_input_tokens.unwrap_or(0),
            write: usage.cache_creation_input_tokens.unwrap_or(0),
            write_5m: cache.ephemeral_5m_input_tokens.unwrap_or(0),
            write_1h: cache.ephemeral_1h_input_tokens.unwrap_or(0),
        }
    }

    fn is_zero(&self) -> bool {
        self.input == 0 && self.output == 0 && self.read == 0 && self.write == 0
    }

    /// Another line of the same request: the largest of each.
    fn widen(&mut self, other: Counts) {
        self.input = self.input.max(other.input);
        self.output = self.output.max(other.output);
        self.read = self.read.max(other.read);
        self.write = self.write.max(other.write);
        self.write_5m = self.write_5m.max(other.write_5m);
        self.write_1h = self.write_1h.max(other.write_1h);
    }
}

/// The requests read so far, each once.
#[derive(Default)]
struct Tally {
    /// `(model, fast, counts)` in the order first seen.
    requests: Vec<(String, bool, Counts)>,
    /// A request's place in `requests`, by its message or request id.
    seen: HashMap<String, usize>,
}

impl Tally {
    fn line(&mut self, bytes: &[u8]) {
        let Ok(line) = serde_json::from_slice::<Line>(bytes) else {
            return;
        };
        if line.kind.as_deref() != Some("assistant") {
            return;
        }
        let Some(message) = line.message else { return };
        let Some(usage) = message.usage.as_ref() else {
            return;
        };
        let model = message.model.unwrap_or_default();
        let counts = Counts::of(usage);
        if model == SYNTHETIC || counts.is_zero() {
            return;
        }
        let fast = usage.speed.as_deref() == Some("fast");
        let id = message.id.or(line.request_id).filter(|id| !id.is_empty());
        match id.as_ref().and_then(|id| self.seen.get(id)) {
            Some(&at) => self.requests[at].2.widen(counts),
            None => {
                if let Some(id) = id {
                    self.seen.insert(id, self.requests.len());
                }
                self.requests.push((model, fast, counts));
            }
        }
    }

    fn file(&mut self, path: &Path) -> std::io::Result<()> {
        let mut reader = BufReader::new(File::open(path)?);
        let mut line = Vec::new();
        loop {
            line.clear();
            if reader.read_until(b'\n', &mut line)? == 0 {
                return Ok(());
            }
            let text = line.strip_suffix(b"\n").unwrap_or(&line);
            let text = text.strip_suffix(b"\r").unwrap_or(text);
            if !text.is_empty() {
                self.line(text);
            }
        }
    }

    fn finish(self, agent_files: u32) -> SessionMetrics {
        let mut by_model: Vec<ModelUsage> = Vec::new();
        for (model, fast, c) in self.requests {
            let at = match by_model
                .iter()
                .position(|m| m.model == model && m.fast == fast)
            {
                Some(at) => at,
                None => {
                    by_model.push(ModelUsage {
                        model,
                        fast,
                        ..ModelUsage::default()
                    });
                    by_model.len() - 1
                }
            };
            let m = &mut by_model[at];
            let add =
                |total: &mut u64, n: u64| *total = total.saturating_add(n).min(MAX_SAFE_INTEGER);
            add(&mut m.requests, 1);
            add(&mut m.input_tokens, c.input);
            add(&mut m.output_tokens, c.output);
            add(&mut m.cache_read_tokens, c.read);
            add(&mut m.cache_write_tokens, c.write);
            // A breakdown never says more was written than the total does.
            let write_5m = c.write_5m.min(c.write);
            add(&mut m.cache_write_5m_tokens, write_5m);
            add(
                &mut m.cache_write_1h_tokens,
                c.write_1h.min(c.write - write_5m),
            );
        }
        let total = |m: &ModelUsage| {
            [
                m.input_tokens,
                m.output_tokens,
                m.cache_read_tokens,
                m.cache_write_tokens,
            ]
            .iter()
            .fold(0u64, |sum, n| sum.saturating_add(*n))
        };
        by_model.sort_by(|a, b| {
            total(b)
                .cmp(&total(a))
                .then_with(|| a.model.cmp(&b.model))
                .then_with(|| a.fast.cmp(&b.fast))
        });
        SessionMetrics {
            models: by_model,
            agent_files,
        }
    }
}

/// The usage in a session's transcript, `transcript`, and in those of the agents it started.
pub fn read_metrics(transcript: &Path) -> Result<SessionMetrics, String> {
    let mut tally = Tally::default();
    tally.file(transcript).map_err(|e| match e.kind() {
        ErrorKind::NotFound => "No transcript was found for this session.".to_string(),
        _ => format!("cannot read the transcript: {e}"),
    })?;
    let mut agent_files = 0u32;
    let dir = transcript.with_extension("").join("subagents");
    // Neither the session's folder nor its agents' through a link.
    let is_folder = |path: &Path| std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir());
    if is_folder(&transcript.with_extension("")) && is_folder(&dir) {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            let mut files: Vec<_> = entries
                .take(MAX_AGENT_FILES)
                .flatten()
                .filter(|entry| {
                    let name = entry.file_name();
                    let is_agent = name
                        .to_str()
                        .and_then(|n| n.strip_prefix("agent-")?.strip_suffix(".jsonl"))
                        .is_some_and(is_session_id);
                    is_agent && entry.metadata().is_ok_and(|m| m.is_file())
                })
                .map(|entry| entry.path())
                .collect();
            files.sort();
            for path in files {
                // One that cannot be read leaves the rest counted.
                if tally.file(&path).is_ok() {
                    agent_files += 1;
                }
            }
        }
    }
    Ok(tally.finish(agent_files))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn tmp() -> PathBuf {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let d = std::env::temp_dir().join(format!("cc-metrics-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// A synthetic assistant line: no real session's content.
    fn reply(id: &str, model: &str, usage: &str) -> String {
        format!(
            r#"{{"type":"assistant","requestId":"req-{id}","message":{{"id":"msg-{id}","model":"{model}","content":[{{"type":"text","text":"ok"}}],"usage":{usage}}},"timestamp":"2026-01-01T10:00:00Z"}}"#
        )
    }

    fn usage(input: u64, output: u64, read: u64, w5: u64, w1: u64) -> String {
        format!(
            r#"{{"input_tokens":{input},"output_tokens":{output},"cache_read_input_tokens":{read},"cache_creation_input_tokens":{},"cache_creation":{{"ephemeral_5m_input_tokens":{w5},"ephemeral_1h_input_tokens":{w1}}}}}"#,
            w5 + w1
        )
    }

    fn write(path: &Path, lines: &[String]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, lines.join("\n") + "\n").unwrap();
    }

    /// The fixture the UI's figures are checked against by hand (see `metrics.test.ts`).
    #[test]
    fn adds_up_each_request_once_per_model() {
        let dir = tmp();
        let transcript = dir.join("store").join("sess-a.jsonl");
        write(
            &transcript,
            &[
                r#"{"type":"user","message":{"role":"user","content":"Synthetic prompt"},"timestamp":"2026-01-01T10:00:00Z"}"#.to_string(),
                // One request written as two lines (a thinking block, then text): counted once,
                // with the larger output figure of the two.
                reply("1", "claude-opus-4-8", &usage(10, 5, 0, 2_000, 0)),
                reply("1", "claude-opus-4-8", &usage(10, 400, 0, 2_000, 0)),
                reply("2", "claude-opus-4-8", &usage(20, 600, 2_000, 0, 1_000)),
                reply("3", "claude-haiku-4-5-20251001", &usage(300, 50, 0, 0, 0)),
                // Nothing to count.
                reply("4", "<synthetic>", &usage(0, 0, 0, 0, 0)),
                r#"{"type":"assistant","message":{"id":"msg-5","model":"claude-opus-4-8"}}"#.to_string(),
                "not json".to_string(),
            ],
        );
        let metrics = read_metrics(&transcript).unwrap();
        assert_eq!(metrics.agent_files, 0);
        assert_eq!(
            metrics.models,
            vec![
                ModelUsage {
                    model: "claude-opus-4-8".into(),
                    fast: false,
                    requests: 2,
                    input_tokens: 30,
                    output_tokens: 1_000,
                    cache_read_tokens: 2_000,
                    cache_write_tokens: 3_000,
                    cache_write_5m_tokens: 2_000,
                    cache_write_1h_tokens: 1_000,
                },
                ModelUsage {
                    model: "claude-haiku-4-5-20251001".into(),
                    fast: false,
                    requests: 1,
                    input_tokens: 300,
                    output_tokens: 50,
                    ..ModelUsage::default()
                },
            ]
        );
    }

    #[test]
    fn counts_the_agents_the_session_started_and_fast_mode_apart() {
        let dir = tmp();
        let transcript = dir.join("store").join("sess-b.jsonl");
        write(
            &transcript,
            &[reply("1", "claude-opus-5-5", &usage(1, 2, 3, 4, 0))],
        );
        let agents = dir.join("store").join("sess-b").join("subagents");
        write(
            &agents.join("agent-a1.jsonl"),
            &[
                reply("a1", "claude-sonnet-5-5", &usage(100, 10, 0, 0, 0)),
                // The same request recorded in two files is still one.
                reply("1", "claude-opus-5-5", &usage(1, 2, 3, 4, 0)),
            ],
        );
        // Not an agent's transcript.
        write(
            &agents.join("agent-a1.meta.json"),
            &[reply("x", "claude-sonnet-5-5", &usage(9, 9, 9, 9, 9))],
        );
        let fast = r#"{"input_tokens":5,"output_tokens":6,"speed":"fast"}"#;
        write(
            &agents.join("agent-a2.jsonl"),
            &[reply("a2", "claude-opus-5-5", fast)],
        );
        let metrics = read_metrics(&transcript).unwrap();
        assert_eq!(metrics.agent_files, 2);
        let found: Vec<_> = metrics
            .models
            .iter()
            .map(|m| (m.model.as_str(), m.fast, m.requests, m.input_tokens))
            .collect();
        assert_eq!(
            found,
            vec![
                ("claude-sonnet-5-5", false, 1, 100),
                ("claude-opus-5-5", true, 1, 5),
                ("claude-opus-5-5", false, 1, 1),
            ]
        );
    }

    #[test]
    fn a_write_with_no_lifetime_given_is_counted_but_not_split() {
        let dir = tmp();
        let transcript = dir.join("sess-c.jsonl");
        let bare = r#"{"input_tokens":1,"output_tokens":1,"cache_creation_input_tokens":70}"#;
        write(&transcript, &[reply("1", "claude-opus-4-8", bare)]);
        let m = &read_metrics(&transcript).unwrap().models[0];
        assert_eq!(
            (
                m.cache_write_tokens,
                m.cache_write_5m_tokens,
                m.cache_write_1h_tokens
            ),
            (70, 0, 0)
        );
    }

    #[test]
    fn a_missing_transcript_is_an_error_in_words() {
        let dir = tmp();
        let err = read_metrics(&dir.join("gone.jsonl")).unwrap_err();
        assert!(err.contains("No transcript"), "{err}");
    }
}
