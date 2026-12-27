//! The agents that a session's own agent started.
//!
//! Claude Code keeps them beside the session's transcript, in `<session id>/subagents`: a
//! transcript per agent, `agent-<id>.jsonl`, and mostly a small record of it,
//! `agent-<id>.meta.json`. None of it is documented, so whatever is missing or odd leaves the rest
//! working. The JSON shape here is the contract in `src/lib/sessions/types.ts`.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::sessions::{
    has_block, is_interrupt_marker, is_session_id, is_true, json_len, mtime_ms, non_empty_lines,
    origin_kind, read_first_lines, read_tail, text_of_field, texts_of, tool_result_text,
    truncate_chars, whole_id, Content, RawTimestamp, LABEL_MAX_CHARS,
};

/// The newest are kept.
const MAX_AGENTS: usize = 200;
/// Looked at in a folder, whatever they are.
const MAX_FILES: usize = 20_000;
/// A record is a few hundred bytes.
const META_MAX_BYTES: u64 = 64 * 1024;
/// The furthest into a transcript the first time in it is looked for.
const HEAD_MAX_BYTES: u64 = 1024 * 1024;
/// Read from the end of a transcript for how the agent ended.
const TAIL_BYTES: u64 = 128 * 1024;
/// Read once more, wider, when that did not tell.
const TAIL_WIDE_BYTES: u64 = 1024 * 1024;
const REPORT_MAX_BYTES: usize = 64 * 1024;
/// The JSON size of one reply. Reports that go past it are left out, the oldest agents' first.
const REPLY_MAX_BYTES: usize = 16 * 1024 * 1024;
/// For so long after it was written, text with no reason to stop may be a remark before the next
/// call: a long call takes minutes to write.
const MAY_GO_ON_MS: u64 = 300_000;

/// The tool some agents hand their report over with.
const HANDBACK: &str = "SubagentHandback";
/// How the result begins of one that was not taken.
const NOT_TAKEN: &str = r#"{"success":false"#;
/// Agents the program runs for itself.
const OWN_AGENTS: [&str; 2] = ["acompact-", "aprompt_suggestion-"];

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAgent {
    pub id: String,
    /// The agent that started it, when that was not the session's own.
    pub parent_id: Option<String>,
    /// The call that started it.
    pub tool_use_id: Option<String>,
    pub r#type: Option<String>,
    pub description: Option<String>,
    pub started_ms: Option<i64>,
    pub last_ms: Option<i64>,
    /// `None` when it cannot be told. `Some(false)`: it works, or it was cut off.
    pub finished: Option<bool>,
    pub report: Option<String>,
    /// The report is longer than what is here.
    pub report_cut: bool,
}

struct AgentFile {
    path: PathBuf,
    id: String,
    mtime_ms: i64,
}

/// The agents of the session whose folder this is, newest activity first.
pub fn read_agents(session_dir: &Path, now_ms: i64) -> Result<Vec<SessionAgent>, String> {
    let dir = session_dir.join("subagents");
    // Neither of the two through a link.
    if !is_folder(session_dir) || !is_folder(&dir) {
        return Ok(Vec::new());
    }
    let mut files = match list_files(&dir) {
        Ok(files) => files,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("cannot read the agents' folder: {e}")),
    };
    files.sort_by(|a, b| b.mtime_ms.cmp(&a.mtime_ms).then_with(|| a.id.cmp(&b.id)));
    files.truncate(MAX_AGENTS);

    let mut agents = Vec::with_capacity(files.len());
    let mut ended_in_text = HashSet::new();
    for file in &files {
        let Some((agent, in_text)) = read_agent(&dir, file, now_ms) else {
            continue;
        };
        if in_text {
            ended_in_text.insert(agent.id.clone());
        }
        agents.push(agent);
    }
    // One that only said it was done goes on when an agent of its own ends.
    let waited_for: HashSet<String> = agents
        .iter()
        .filter(|agent| agent.finished != Some(true))
        .filter_map(|agent| agent.parent_id.clone())
        .collect();
    for agent in &mut agents {
        if ended_in_text.contains(&agent.id) && waited_for.contains(&agent.id) {
            agent.finished = None;
        }
    }
    limit_reports(&mut agents);
    Ok(agents)
}

fn is_folder(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir())
}

fn list_files(dir: &Path) -> std::io::Result<Vec<AgentFile>> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(dir)?.take(MAX_FILES).flatten() {
        let name = entry.file_name();
        let id = name
            .to_str()
            .and_then(|name| name.strip_prefix("agent-")?.strip_suffix(".jsonl"))
            .filter(|id| is_session_id(id))
            .filter(|id| !OWN_AGENTS.iter().any(|own| id.starts_with(own)));
        let Some(id) = id else { continue };
        // Of the entry itself, not of what a link names.
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_file() {
            files.push(AgentFile {
                path: entry.path(),
                id: id.to_owned(),
                mtime_ms: mtime_ms(&meta),
            });
        }
    }
    Ok(files)
}

/// The agent, and whether its having finished is known only from text it ended in.
fn read_agent(dir: &Path, agent: &AgentFile, now_ms: i64) -> Option<(SessionAgent, bool)> {
    let mut file = File::open(&agent.path).ok()?;
    let size = file.metadata().ok().filter(|meta| meta.is_file())?.len();
    let mut end = End::read(&read_tail(&mut file, TAIL_BYTES, size).ok()?);
    if size > TAIL_BYTES && !end.tells() {
        end = End::read(&read_tail(&mut file, TAIL_WIDE_BYTES, size).ok()?);
    }
    let started_ms = first_time(&mut file);

    let meta = read_meta(&dir.join(format!("agent-{}.meta.json", agent.id)));
    let field = |key: &str| meta.as_ref()?.get(key)?.as_str();
    let label = |key: &str| {
        let text = field(key)?.trim();
        (!text.is_empty()).then(|| truncate_chars(text, LABEL_MAX_CHARS))
    };
    let says_finished =
        meta.as_ref().and_then(|meta| meta.get("finished")) == Some(&Value::Bool(true));
    let finished = match (says_finished, end.state) {
        // The record is of the time before it was asked to go on.
        (true, Some(State::GoingOn)) => None,
        (true, _) | (_, Some(State::Ended | State::EndedInText)) => Some(true),
        (_, Some(State::GoingOn)) => Some(false),
        (_, Some(State::Text | State::Stopped) | None) => None,
    };
    let last_ms = end.last_ms.unwrap_or(agent.mtime_ms);
    let may_go_on = end.state == Some(State::Text)
        && finished.is_none()
        && now_ms.abs_diff(last_ms) < MAY_GO_ON_MS;
    let report = end.report.filter(|_| !may_go_on);
    let (report, report_cut) = match report {
        Some(report) => cut_report(report),
        None => (None, false),
    };
    let agent = SessionAgent {
        id: agent.id.clone(),
        parent_id: field("parentAgentId")
            .filter(|parent| is_session_id(parent) && *parent != agent.id)
            .map(str::to_owned),
        tool_use_id: whole_id(field("toolUseId")),
        r#type: label("agentType"),
        description: label("description"),
        started_ms,
        last_ms: Some(last_ms),
        finished,
        report,
        report_cut,
    };
    Some((
        agent,
        !says_finished && end.state == Some(State::EndedInText),
    ))
}

/// An agent's record, if it is one.
fn read_meta(path: &Path) -> Option<Value> {
    // Not through a link, and not from anything that blocks when it is opened.
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > META_MAX_BYTES {
        return None;
    }
    let mut text = Vec::new();
    let file = File::open(path).ok()?;
    file.take(META_MAX_BYTES).read_to_end(&mut text).ok()?;
    let record = serde_json::from_slice::<Content>(&text).ok()?.0;
    record.is_object().then_some(record)
}

/// The first time in a transcript.
fn first_time(file: &mut File) -> Option<i64> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Stamp {
        timestamp: Option<RawTimestamp>,
    }
    let mut found = None;
    read_first_lines(file, HEAD_MAX_BYTES, |line| {
        let stamp = serde_json::from_slice::<Stamp>(line).unwrap_or_default();
        found = stamp.timestamp.as_ref().and_then(RawTimestamp::ms);
        found.is_none()
    })
    .ok()?;
    found
}

/// At most [`REPORT_MAX_BYTES`] of it, and whether that cut it.
fn cut_report(mut report: String) -> (Option<String>, bool) {
    let is_cut = report.len() > REPORT_MAX_BYTES;
    if is_cut {
        let end = (0..=REPORT_MAX_BYTES)
            .rev()
            .find(|end| report.is_char_boundary(*end));
        report.truncate(end.unwrap_or(0));
    }
    (Some(report), is_cut)
}

/// Leave out the reports that do not fit in a reply, but none of the agents.
fn limit_reports(agents: &mut [SessionAgent]) {
    let without: Vec<SessionAgent> = agents
        .iter()
        .map(|agent| SessionAgent {
            report: None,
            report_cut: agent.report.is_some() || agent.report_cut,
            ..agent.clone()
        })
        .collect();
    // Each can grow from `true` to `false`.
    let mut bytes = json_len(&without) + without.len();
    let mut full = false;
    for (agent, without) in agents.iter_mut().zip(without) {
        bytes += json_len(&agent.report);
        full |= bytes > REPLY_MAX_BYTES;
        if full {
            *agent = without;
        }
    }
}

// ---------------------------------------------------------------------------------------------
// How a transcript ends
// ---------------------------------------------------------------------------------------------

/// A line of an agent's transcript. A field of an odd type leaves the line's others.
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct AgentLine {
    #[serde(rename = "type")]
    kind: Option<Content>,
    timestamp: Option<RawTimestamp>,
    is_meta: Option<Content>,
    is_api_error_message: Option<Content>,
    tool_ends_turn: Option<Content>,
    origin: Option<Content>,
    message: Option<AgentMessage>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct AgentMessage {
    stop_reason: Option<Content>,
    content: Option<Content>,
}

/// What the last line of an agent's conversation says of it.
#[derive(Clone, Copy, Debug, PartialEq)]
enum State {
    /// It handed its report over, or something else whose result is the end.
    Ended,
    /// It said it was done.
    EndedInText,
    /// Something is certain to follow, unless it was cut off.
    GoingOn,
    /// It said something, and not whether it goes on.
    Text,
    /// Something else made it stop.
    Stopped,
}

#[derive(Default)]
struct End {
    state: Option<State>,
    report: Option<String>,
    last_ms: Option<i64>,
}

impl End {
    /// Nothing more would be learned from what is further back. One that goes on mostly has no
    /// report yet, so it is not looked for.
    fn tells(&self) -> bool {
        self.report.is_some() || self.state == Some(State::GoingOn)
    }

    /// From the last lines of a transcript. Those that are no conversation, or do not parse, are
    /// passed over.
    ///
    /// The report is what the agent handed over, or, when nothing was taken from it since it was
    /// last asked something, the text it ended in.
    fn read(tail: &[u8]) -> Self {
        let mut end = End::default();
        let mut text: Option<String> = None;
        // Whether a call whose result has been passed was taken.
        let mut taken: HashMap<String, bool> = HashMap::new();
        for line in non_empty_lines(tail).rev() {
            let Ok(line) = serde_json::from_slice::<AgentLine>(line) else {
                continue;
            };
            let time = line.timestamp.as_ref().and_then(RawTimestamp::ms);
            end.last_ms = end.last_ms.or(time);
            let message = line.message.as_ref();
            let content = message.and_then(|message| message.content.as_ref());
            let Some(content) = content.map(|content| &content.0) else {
                continue;
            };
            match text_of_field(&line.kind) {
                Some("user") => {
                    let ends = is_true(&line.tool_ends_turn);
                    let state = if ends { State::Ended } else { State::GoingOn };
                    end.state.get_or_insert(state);
                    if has_block(content, "tool_result") {
                        note_results(content, &mut taken);
                    } else if text.is_some() && is_request(&line, content) {
                        break;
                    }
                }
                Some("assistant") => {
                    let state = line.assistant_state(content);
                    let is_last = end.state.is_none();
                    end.state.get_or_insert(state);
                    if let Some(report) = handed_back(content, &taken) {
                        end.report = Some(report);
                        return end;
                    }
                    let may_be_report = match state {
                        State::Ended | State::EndedInText | State::Stopped => true,
                        State::Text => is_last,
                        State::GoingOn => false,
                    };
                    if text.is_none() && may_be_report {
                        let texts = texts_of(content);
                        text = (!texts.is_empty()).then(|| texts.join("\n\n"));
                    }
                }
                _ => {}
            }
        }
        end.report = text;
        end
    }
}

impl AgentLine {
    fn assistant_state(&self, content: &Value) -> State {
        let message = self.message.as_ref();
        let stop = message.and_then(|message| text_of_field(&message.stop_reason));
        match stop {
            _ if has_block(content, "tool_use") => State::GoingOn,
            _ if is_true(&self.is_api_error_message) => State::Stopped,
            Some("end_turn") => State::EndedInText,
            Some("tool_use" | "pause_turn") => State::GoingOn,
            Some(_) => State::Stopped,
            None if texts_of(content).is_empty() => State::GoingOn,
            None => State::Text,
        }
    }
}

/// A `user` line that asks the agent something, and so is the start of what it last did: not an
/// interruption, and nothing that the harness or a task of the agent's own has to say.
fn is_request(line: &AgentLine, content: &Value) -> bool {
    let interrupted = texts_of(content).into_iter().any(is_interrupt_marker);
    match origin_kind(line.origin.as_ref().map(|origin| &origin.0)) {
        _ if interrupted => false,
        Some("task-notification") => false,
        Some(_) => true,
        None => !is_true(&line.is_meta),
    }
}

fn note_results(content: &Value, taken: &mut HashMap<String, bool>) {
    for block in content.as_array().into_iter().flatten() {
        let Some(id) = block.get("tool_use_id").and_then(Value::as_str) else {
            continue;
        };
        let failed = block.get("is_error") == Some(&Value::Bool(true));
        let text = tool_result_text(block.get("content"));
        let refused = failed || text.trim_start().starts_with(NOT_TAKEN);
        taken.insert(id.to_owned(), !refused);
    }
}

/// The report that a line hands over, unless it was not taken.
fn handed_back(content: &Value, taken: &HashMap<String, bool>) -> Option<String> {
    let is_taken = |block: &&Value| {
        let id = block.get("id").and_then(Value::as_str).unwrap_or_default();
        taken.get(id) != Some(&false)
    };
    content
        .as_array()?
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"))
        .filter(|block| block.get("name").and_then(Value::as_str) == Some(HANDBACK))
        .filter(is_taken)
        .filter_map(|block| block.get("input")?.get("message")?.as_str())
        .find(|report| !report.trim().is_empty())
        .map(str::to_owned)
}

// ---------------------------------------------------------------------------------------------
// What a local model server runs
// ---------------------------------------------------------------------------------------------

/// How long a local server has to list its models.
const MODELS_TIMEOUT: Duration = Duration::from_secs(3);
/// A list of models is a few kilobytes.
const MODELS_MAX_BYTES: usize = 1024 * 1024;

/// A model a local server lists, as the picker shows it: `ModelOption` in `model-catalog.ts`.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub value: String,
    pub display_name: String,
}

/// `local_endpoint_models { baseUrl } -> ModelInfo[]`: the models that the OpenAI-compatible server
/// at `base_url` lists. The server is all that is asked: no model folder is read, no CLI is run.
#[tauri::command]
pub async fn local_endpoint_models(base_url: String) -> Result<Vec<ModelInfo>, String> {
    let url = endpoint_url(&base_url, MODELS_PATH)?;
    let body = ask_endpoint(url, MODELS_TIMEOUT)
        .await
        .map_err(|e| e.to_string())?;
    parse_models(&body)
}

/// Where an OpenAI-compatible server lists its models.
pub(crate) const MODELS_PATH: &str = "/v1/models";

/// Why a local server gave no body.
#[derive(Debug, PartialEq)]
pub(crate) enum AskError {
    /// Nothing answered in time.
    TimedOut,
    /// Nothing answered.
    Unreachable,
    /// It answered, and not with a success. A redirect is one of these: it is not followed.
    Status(u16),
    TooLong,
    /// It answered, and the rest of the answer never came.
    CutShort,
}

impl std::fmt::Display for AskError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AskError::TimedOut => f.write_str("The local server did not answer in time."),
            AskError::Unreachable => f.write_str("The local server could not be reached."),
            AskError::Status(status) => write!(f, "The local server answered HTTP {status}."),
            AskError::TooLong => f.write_str("The local server's list of models is too long."),
            AskError::CutShort => f.write_str("The local server's answer did not arrive whole."),
        }
    }
}

/// What a local server answers a GET with, of at most [`MODELS_MAX_BYTES`]. It is sent nothing but
/// the address. Straight to that address: not through a proxy, and not on to wherever it redirects.
pub(crate) async fn ask_endpoint(
    url: reqwest::Url,
    timeout: Duration,
) -> Result<Vec<u8>, AskError> {
    let failed = |e: reqwest::Error| {
        if e.is_timeout() {
            AskError::TimedOut
        } else {
            AskError::Unreachable
        }
    };
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .build()
        .map_err(failed)?;
    let mut response = client.get(url).send().await.map_err(failed)?;
    if !response.status().is_success() {
        return Err(AskError::Status(response.status().as_u16()));
    }
    let mut body = Vec::new();
    // It has answered by now: what fails from here on is the answer, broken off or stalled.
    while let Some(chunk) = response.chunk().await.map_err(|_| AskError::CutShort)? {
        if body.len() + chunk.len() > MODELS_MAX_BYTES {
            return Err(AskError::TooLong);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// `path` on the server at `base_url`, if that is the address of one.
pub(crate) fn endpoint_url(base_url: &str, path: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(base_url.trim()).ok().filter(|url| {
        matches!(url.scheme(), "http" | "https") && url.query().or(url.fragment()).is_none()
    });
    let mut url = url.ok_or("The local server's address is not an http or https address.")?;
    let path = format!("{}{path}", url.path().trim_end_matches('/'));
    url.set_path(&path);
    Ok(url)
}

/// `{ "data": [{ "id" }] }`. Anything else is no list of models.
fn parse_models(body: &[u8]) -> Result<Vec<ModelInfo>, String> {
    #[derive(Deserialize)]
    struct Models {
        data: Vec<Model>,
    }
    #[derive(Deserialize)]
    struct Model {
        id: String,
    }
    let models: Models = serde_json::from_slice(body)
        .map_err(|_| "The local server did not answer with a list of models.")?;
    let named = models.data.into_iter().filter(|m| !m.id.trim().is_empty());
    Ok(named
        .map(|m| ModelInfo {
            display_name: m.id.clone(),
            value: m.id,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::{date_ms, parse_iso8601_ms, DATE_MAX_MS};
    use serde_json::json;
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::UNIX_EPOCH;

    /// Long after every time in these transcripts.
    const LATER: i64 = DATE_MAX_MS;

    /// A session's folder, with an empty `subagents`.
    fn session() -> PathBuf {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("cc-agents-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("subagents")).unwrap();
        dir
    }

    fn put(session: &Path, id: &str, lines: &[String]) {
        let path = session.join("subagents").join(format!("agent-{id}.jsonl"));
        fs::write(path, lines.join("\n") + "\n").unwrap();
    }

    fn put_meta(session: &Path, id: &str, meta: &str) {
        let name = format!("agent-{id}.meta.json");
        fs::write(session.join("subagents").join(name), meta).unwrap();
    }

    fn list(session: &Path) -> Vec<SessionAgent> {
        read_agents(session, LATER).unwrap()
    }

    /// The only agent, whose transcript is `lines` and whose record is `meta`.
    fn agent(meta: &str, lines: &[String]) -> SessionAgent {
        let dir = session();
        put(&dir, "a1", lines);
        put_meta(&dir, "a1", meta);
        let mut all = list(&dir);
        assert_eq!(all.len(), 1);
        all.remove(0)
    }

    fn at(second: u32) -> String {
        format!("2026-01-01T10:00:{second:02}Z")
    }

    fn line(second: u32, kind: &str, fields: &str, stop: &str, content: &str) -> String {
        format!(
            r#"{{"isSidechain":true,"agentId":"a1","type":"{kind}"{fields},"message":{{"role":"{kind}","stop_reason":{stop},"content":{content}}},"uuid":"x{second}","timestamp":"{}"}}"#,
            at(second)
        )
    }

    fn prompt(second: u32, text: &str) -> String {
        line(second, "user", "", "null", &json!(text).to_string())
    }

    fn says(second: u32, text: &str, stop: &str) -> String {
        let stop = if stop.is_empty() {
            json!(null)
        } else {
            json!(stop)
        };
        let content = json!([{ "type": "text", "text": text }]);
        line(
            second,
            "assistant",
            "",
            &stop.to_string(),
            &content.to_string(),
        )
    }

    fn thinks(second: u32, stop: &str) -> String {
        let content = json!([{ "type": "thinking", "thinking": "hm" }]);
        line(
            second,
            "assistant",
            "",
            &json!(stop).to_string(),
            &content.to_string(),
        )
    }

    fn calls(second: u32, name: &str, input: Value) -> String {
        let id = format!("t{second}");
        let content = json!([{ "type": "tool_use", "id": id, "name": name, "input": input }]);
        line(
            second,
            "assistant",
            "",
            r#""tool_use""#,
            &content.to_string(),
        )
    }

    fn hands_back(second: u32, report: &str) -> String {
        calls(second, "SubagentHandback", json!({ "message": report }))
    }

    /// The result of the call made at `call`.
    fn result(second: u32, call: u32, fields: &str, text: &str) -> String {
        let content = json!([{
            "type": "tool_result",
            "tool_use_id": format!("t{call}"),
            "content": [{ "type": "text", "text": text }],
        }]);
        line(second, "user", fields, "null", &content.to_string())
    }

    const ENDS: &str = r#","toolEndsTurn":true"#;
    const DELIVERED: &str = r#"{"success":true,"message":"Report delivered to your caller."}"#;
    const REFUSED: &str = r#"{"success":false,"message":"Nothing was sent."}"#;
    const META: &str =
        r#"{"agentType":"scout","description":"Look for others","toolUseId":"t9","spawnDepth":1}"#;
    const FINISHED: &str = r#"{"agentType":"scout","description":"Look for others","toolUseId":"t9","spawnDepth":1,"finished":true}"#;

    fn handed_back() -> Vec<String> {
        vec![
            prompt(1, "look"),
            calls(2, "Bash", json!({ "command": "ls" })),
            result(3, 2, "", "ok"),
            hands_back(4, "One more gate."),
            result(5, 4, ENDS, DELIVERED),
        ]
    }

    #[test]
    fn an_agent_has_the_contract_s_shape() {
        let found = agent(FINISHED, &handed_back());
        assert_eq!(
            serde_json::to_value(found).unwrap(),
            json!({
                "id": "a1",
                "parentId": null,
                "toolUseId": "t9",
                "type": "scout",
                "description": "Look for others",
                "startedMs": parse_iso8601_ms(&at(1)),
                "lastMs": parse_iso8601_ms(&at(5)),
                "finished": true,
                "report": "One more gate.",
                "reportCut": false,
            })
        );
    }

    #[test]
    fn a_record_that_is_missing_or_odd_leaves_the_rest() {
        let without = |found: SessionAgent| {
            assert_eq!(found.id, "a1");
            assert_eq!((found.r#type, found.description), (None, None));
            assert_eq!((found.tool_use_id, found.parent_id), (None, None));
            assert_eq!(found.finished, Some(true), "the transcript tells");
            assert_eq!(found.report.as_deref(), Some("One more gate."));
            assert!(found.started_ms.is_some() && found.last_ms.is_some());
        };
        let dir = session();
        put(&dir, "a1", &handed_back());
        without(list(&dir).remove(0));

        let huge = format!(r#"{{"agentType":"scout","x":"{}"}}"#, "x".repeat(70_000));
        for meta in [
            "",
            "not json",
            r#"{"agentType":"scout""#,
            "[]",
            "7",
            r#""scout""#,
            "{}",
            &huge,
            r#"{"agentType":7,"description":[],"toolUseId":{},"parentAgentId":7,"finished":"true"}"#,
            r#"{"agentType":" ","description":"","toolUseId":"","parentAgentId":""}"#,
            // It did not start itself.
            r#"{"parentAgentId":"a1"}"#,
            r#"{"parentAgentId":"../a2"}"#,
        ] {
            without(agent(meta, &handed_back()));
        }
        // One odd field says nothing about the others.
        let found = agent(
            r#"{"agentType":7,"description":"Look","finished":1}"#,
            &handed_back(),
        );
        assert_eq!(
            (found.r#type, found.description.as_deref()),
            (None, Some("Look"))
        );

        let long = "d".repeat(1000);
        let meta =
            format!(r#"{{"agentType":"{long}","description":"{long}","toolUseId":"{long}"}}"#);
        let found = agent(&meta, &handed_back());
        assert_eq!(found.r#type.unwrap().chars().count(), 256);
        assert_eq!(found.description.unwrap().chars().count(), 256);
        assert_eq!(
            found.tool_use_id, None,
            "cut, it could be the same as another's"
        );
    }

    #[test]
    fn whether_an_agent_finished_is_told_by_its_record_or_its_last_line() {
        let working = vec![prompt(1, "look"), calls(2, "Bash", json!({}))];
        let with = |last: String| vec![prompt(1, "look"), last];
        let api_error = line(
            2,
            "assistant",
            r#","isApiErrorMessage":true"#,
            r#""stop_sequence""#,
            r#"[{"type":"text","text":"API Error"}]"#,
        );
        for (meta, lines, finished) in [
            (FINISHED, handed_back(), Some(true)),
            (FINISHED, with(says(2, "done", "end_turn")), Some(true)),
            (FINISHED, with(says(2, "done", "")), Some(true)),
            (FINISHED, with(api_error.clone()), Some(true)),
            (FINISHED, vec!["not json".into()], Some(true)),
            // It was asked to go on, so the record is of the time before.
            (FINISHED, working.clone(), None),
            // Versions before the field: the transcript's ending tells.
            (META, handed_back(), Some(true)),
            (META, with(says(2, "done", "end_turn")), Some(true)),
            // Working, or cut off.
            (META, working.clone(), Some(false)),
            (META, with(thinks(2, "tool_use")), Some(false)),
            (META, with(says(2, "I will look", "tool_use")), Some(false)),
            (META, vec![prompt(1, "look")], Some(false)),
            (
                META,
                vec![
                    prompt(1, "look"),
                    calls(2, "Bash", json!({})),
                    result(3, 2, "", "ok"),
                ],
                Some(false),
            ),
            (
                META,
                with(prompt(2, "[Request interrupted by user]")),
                Some(false),
            ),
            (
                META,
                [handed_back(), vec![prompt(6, "and the rest")]].concat(),
                Some(false),
            ),
            // Cannot be told.
            (META, with(says(2, "done", "")), None),
            (META, with(says(2, "done", "max_tokens")), None),
            (META, with(api_error), None),
            (META, vec!["not json".into()], None),
            (META, vec![], None),
            ("", working, Some(false)),
        ] {
            let found = agent(meta, &lines);
            assert_eq!(found.finished, finished, "{meta} {lines:#?}");
        }
        // A line that is being written says nothing yet.
        let half = calls(9, "Bash", json!({}));
        let mut lines = handed_back();
        lines.push(half[..half.len() / 2].to_owned());
        assert_eq!(agent(META, &lines).finished, Some(true));
    }

    #[test]
    fn an_agent_that_ended_in_text_while_its_own_agents_work_may_go_on() {
        let dir = session();
        put(
            &dir,
            "a1",
            &[prompt(1, "look"), says(2, "Started one.", "end_turn")],
        );
        put_meta(&dir, "a1", META);
        put(
            &dir,
            "a2",
            &[prompt(3, "look"), calls(4, "Bash", json!({}))],
        );
        put_meta(&dir, "a2", r#"{"parentAgentId":"a1"}"#);
        let finished = |id: &str| {
            let all = list(&dir);
            all.into_iter().find(|a| a.id == id).unwrap().finished
        };
        assert_eq!((finished("a1"), finished("a2")), (None, Some(false)));
        // Its record outweighs that, and so does a child that finished.
        put_meta(&dir, "a1", FINISHED);
        assert_eq!(finished("a1"), Some(true));
        put_meta(&dir, "a1", META);
        put(&dir, "a2", &handed_back());
        assert_eq!((finished("a1"), finished("a2")), (Some(true), Some(true)));
    }

    #[test]
    fn the_report_is_what_the_agent_handed_back_or_its_last_text() {
        let report = |lines: &[String]| agent(META, lines).report;
        let some = |text: &str| Some(text.to_owned());
        assert_eq!(report(&handed_back()), some("One more gate."));

        let text = |stop: &str| {
            vec![
                prompt(1, "look"),
                thinks(2, "end_turn"),
                says(3, "No gate.", stop),
            ]
        };
        assert_eq!(report(&text("end_turn")), some("No gate."));
        assert_eq!(report(&text("")), some("No gate."));
        assert_eq!(report(&text("max_tokens")), some("No gate."));
        let blocks = r#"[{"type":"text","text":"One."},{"type":"text","text":" "},{"type":"image"},{"type":"text","text":"Two."},7]"#;
        let two = line(2, "assistant", "", r#""end_turn""#, blocks);
        assert_eq!(report(&[prompt(1, "look"), two]), some("One.\n\nTwo."));

        // Some versions let the agent go on after it handed back: that is not the report.
        let mut lines = handed_back()[..4].to_vec();
        lines.push(result(5, 4, "", DELIVERED));
        lines.push(says(6, "Report delivered.", "end_turn"));
        assert_eq!(report(&lines), some("One more gate."));
        // Nor is what it says when a task of its own ends.
        let task = r#","isMeta":true,"origin":{"kind":"task-notification"}"#;
        lines.push(line(7, "user", task, "null", r#""A task ended""#));
        lines.push(says(8, "Nothing to add.", "end_turn"));
        assert_eq!(report(&lines), some("One more gate."));
        // But an answer to something new is.
        let caller = r#","isMeta":true,"origin":{"kind":"coordinator"}"#;
        lines.push(line(9, "user", caller, "null", r#""And the south?""#));
        lines.push(says(10, "None in the south.", "end_turn"));
        assert_eq!(report(&lines), some("None in the south."));

        // One that was not taken is not a report; the text it fell back on is.
        let refused = |fields: &str, text: &str| {
            vec![
                prompt(1, "look"),
                hands_back(2, "Too early."),
                result(3, 2, fields, text),
                says(4, "No gate.", "end_turn"),
            ]
        };
        assert_eq!(report(&refused("", REFUSED)), some("No gate."));
        // And a second one that was not taken leaves the first.
        let mut lines = handed_back();
        lines.push(hands_back(6, "Again."));
        lines.push(result(7, 6, "", REFUSED));
        lines.push(says(8, "It was sent.", "end_turn"));
        assert_eq!(report(&lines), some("One more gate."));

        // Odd calls are no report, and no reason to fail.
        for input in [
            json!({}),
            json!({ "message": 7 }),
            json!({ "message": " " }),
            json!("x"),
            json!(null),
        ] {
            let lines = vec![
                prompt(1, "look"),
                calls(2, "SubagentHandback", input),
                result(3, 2, ENDS, DELIVERED),
            ];
            assert_eq!(report(&lines), None);
        }
    }

    #[test]
    fn an_agent_at_work_has_no_report_but_an_earlier_one() {
        let report = |lines: &[String]| agent(META, lines).report;
        let working = vec![
            prompt(1, "look"),
            says(2, "I will look.", "tool_use"),
            calls(3, "Bash", json!({})),
        ];
        assert_eq!(report(&working), None);
        assert_eq!(report(&working[..2]), None);
        assert_eq!(report(&working[..1]), None);
        let mut resumed = handed_back();
        resumed.push(prompt(6, "and the rest"));
        resumed.push(says(7, "I will look.", "tool_use"));
        assert_eq!(report(&resumed).as_deref(), Some("One more gate."));

        // Text without a reason to stop is the last there is, or a remark before the next call:
        // while it is new, that cannot be told.
        let dir = session();
        put(&dir, "a1", &[prompt(1, "look"), says(2, "Hm.", "")]);
        let last = parse_iso8601_ms(&at(2)).unwrap();
        let report_at = |now: i64| read_agents(&dir, now).unwrap().remove(0).report;
        assert_eq!(report_at(last + 60_000), None);
        assert_eq!(report_at(last + 301_000).as_deref(), Some("Hm."));
        // A clock that is behind is no reason to hide it for longer than that.
        assert_eq!(report_at(last - 301_000).as_deref(), Some("Hm."));
        // One with a reason is its report at once.
        put(
            &dir,
            "a1",
            &[prompt(1, "look"), says(2, "Done.", "end_turn")],
        );
        assert_eq!(report_at(last).as_deref(), Some("Done."));
    }

    #[test]
    fn a_report_is_cut_at_64_kb_and_says_so() {
        let of = |text: &str| {
            let handed = vec![
                prompt(1, "look"),
                hands_back(2, text),
                result(3, 2, ENDS, DELIVERED),
            ];
            let found = agent(META, &handed);
            let said = agent(META, &[prompt(1, "look"), says(2, text, "end_turn")]);
            assert_eq!(
                (&said.report, said.report_cut),
                (&found.report, found.report_cut)
            );
            (found.report.unwrap(), found.report_cut)
        };
        let fits = "x".repeat(64 * 1024);
        assert_eq!(of(&fits), (fits.clone(), false));
        assert_eq!(of(&format!("{fits}y")), (fits, true));
        // On a character's boundary.
        let (cut, is_cut) = of(&format!("x{}", "é".repeat(40_000)));
        assert!(is_cut && cut.len() == 64 * 1024 - 1 && cut.ends_with('é'));
        // Further back than the first read of the end.
        let (cut, is_cut) = of(&"z".repeat(300_000));
        assert!(is_cut && cut.len() == 64 * 1024);
    }

    #[test]
    fn a_reply_is_bounded_and_keeps_the_newest_reports() {
        let dir = session();
        // Each byte of these is six in JSON.
        let text = "\u{1}".repeat(64 * 1024);
        for i in 0..60 {
            put(
                &dir,
                &format!("a{i}"),
                &[prompt(1, "look"), says(2, &text, "end_turn")],
            );
        }
        let all = list(&dir);
        assert_eq!(all.len(), 60, "an agent is listed without its report");
        let bytes = serde_json::to_vec(&all).unwrap().len();
        assert!(bytes <= REPLY_MAX_BYTES, "{bytes}");
        assert!(bytes > REPLY_MAX_BYTES / 2);
        let with = all.iter().filter(|a| a.report.is_some()).count();
        assert!(all[..with]
            .iter()
            .all(|a| a.report.is_some() && !a.report_cut));
        assert!(all[with..]
            .iter()
            .all(|a| a.report.is_none() && a.report_cut));
    }

    #[test]
    fn only_the_end_of_a_transcript_is_read() {
        let dir = session();
        let path = dir.join("subagents").join("agent-a1.jsonl");
        // The report is further back than is read, and what is between is no conversation.
        let mut lines = handed_back();
        let filler = r#"{"type":"progress","timestamp":"2026-01-01T10:00:30Z"}"#;
        lines.extend(vec![filler.to_owned(); 60_000]);
        put(&dir, "a1", &lines);
        assert!(fs::metadata(&path).unwrap().len() > 2 * 1024 * 1024);
        let found = list(&dir).remove(0);
        assert_eq!((found.finished, &found.report), (None, &None));
        assert_eq!(found.started_ms, parse_iso8601_ms(&at(1)));
        assert_eq!(found.last_ms, parse_iso8601_ms(&at(30)));

        // Within reach of the wider read, it is found.
        lines.truncate(5 + 10_000);
        put(&dir, "a1", &lines);
        assert!(fs::metadata(&path).unwrap().len() > 2 * TAIL_BYTES);
        let found = list(&dir).remove(0);
        assert_eq!(found.finished, Some(true));
        assert_eq!(found.report.as_deref(), Some("One more gate."));

        // Without any time in it, the file's own is the last.
        put(&dir, "a1", &["{}".to_owned()]);
        let found = list(&dir).remove(0);
        assert_eq!(found.started_ms, None);
        let meta = fs::metadata(&path).unwrap();
        assert_eq!(found.last_ms, Some(mtime_ms(&meta)));
        // The first line can be one that has none.
        let mut lines = vec![r#"{"type":"fork-context-ref"}"#.to_owned()];
        lines.extend(handed_back());
        put(&dir, "a1", &lines);
        assert_eq!(list(&dir)[0].started_ms, parse_iso8601_ms(&at(1)));
    }

    #[test]
    fn a_nested_agent_names_the_one_that_started_it() {
        let dir = session();
        for id in ["a1", "a2", "a3"] {
            put(&dir, id, &handed_back());
        }
        put_meta(&dir, "a1", META);
        put_meta(&dir, "a2", r#"{"parentAgentId":"a1","spawnDepth":2}"#);
        // Also when that one is not there.
        put_meta(&dir, "a3", r#"{"parentAgentId":"gone","spawnDepth":3}"#);
        let mut all: Vec<_> = list(&dir)
            .into_iter()
            .map(|a| (a.id, a.parent_id))
            .collect();
        all.sort();
        let expected = [("a1", None), ("a2", Some("a1")), ("a3", Some("gone"))];
        assert_eq!(
            all,
            expected.map(|(id, parent)| (id.to_owned(), parent.map(str::to_owned)))
        );
    }

    #[test]
    fn only_an_agent_s_own_transcript_is_one() {
        let dir = session();
        let agents = dir.join("subagents");
        put(&dir, "a1", &handed_back());
        // The program's own, which no agent started.
        put(&dir, "acompact-1234", &handed_back());
        put(&dir, "aprompt_suggestion-1234", &handed_back());
        put(&dir, "", &handed_back());
        put(&dir, "-x", &handed_back());
        put(&dir, "a b", &handed_back());
        put(&dir, "a.b", &handed_back());
        put(&dir, "é", &handed_back());
        put(&dir, &"a".repeat(129), &handed_back());
        for name in [
            "journal.jsonl",
            "agent-a2.json",
            "agent-a3.jsonl.bak",
            "xagent-a4.jsonl",
        ] {
            fs::write(agents.join(name), handed_back().join("\n")).unwrap();
        }
        put_meta(&dir, "a5", META);
        fs::create_dir(agents.join("agent-a6.jsonl")).unwrap();
        fs::create_dir_all(agents.join("workflows").join("w1")).unwrap();
        fs::write(
            agents.join("workflows").join("w1").join("agent-a7.jsonl"),
            handed_back().join("\n"),
        )
        .unwrap();
        // A folder where the record should be.
        fs::create_dir(agents.join("agent-a1.meta.json")).unwrap();
        let ids: Vec<String> = list(&dir).into_iter().map(|a| a.id).collect();
        assert_eq!(ids, ["a1"]);
    }

    /// False where this machine does not let a test make one.
    fn link_file(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(target, link);
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_file(target, link);
        made.is_ok()
    }

    fn link_dir(target: &Path, link: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        // A junction: unlike a symbolic link, anybody may make one.
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .args([link, target])
            .output()
            .unwrap()
            .status
            .success());
    }

    #[test]
    fn no_link_is_followed() {
        let elsewhere = session();
        put(&elsewhere, "a1", &handed_back());
        put_meta(&elsewhere, "a1", META);
        assert_eq!(list(&elsewhere).len(), 1);
        let there = elsewhere.join("subagents");

        // The session's folder, or the one in it.
        let link = elsewhere.join("linked-session");
        link_dir(&elsewhere, &link);
        assert!(list(&link).is_empty());
        let dir = elsewhere.join("other-session");
        fs::create_dir(&dir).unwrap();
        link_dir(&there, &dir.join("subagents"));
        assert!(list(&dir).is_empty());

        // A transcript, or a record.
        let dir = session();
        let here = dir.join("subagents");
        let (file, meta) = ("agent-a1.jsonl", "agent-a1.meta.json");
        if link_file(&there.join(file), &here.join(file)) {
            assert!(list(&dir).is_empty());
            fs::remove_file(here.join(file)).unwrap();
        }
        put(&dir, "a1", &handed_back());
        if link_file(&there.join(meta), &here.join(meta)) {
            assert_eq!(list(&dir).remove(0).description, None);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_pipe_is_not_a_transcript() {
        let dir = session();
        let pipe = dir.join("subagents").join("agent-a1.jsonl");
        let pipe = std::ffi::CString::new(pipe.to_str().unwrap()).unwrap();
        // SAFETY: a NUL-terminated path and a mode.
        assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);
        assert!(list(&dir).is_empty());
    }

    #[test]
    fn at_most_200_agents_are_listed_the_newest() {
        let dir = session();
        let lines = handed_back();
        for i in 0..210 {
            let id = format!("a{i:03}");
            put(&dir, &id, &lines);
            let path = dir.join("subagents").join(format!("agent-{id}.jsonl"));
            let file = fs::OpenOptions::new().append(true).open(path).unwrap();
            let time = UNIX_EPOCH + Duration::from_secs(1_700_000_000 + i);
            file.set_modified(time).unwrap();
        }
        let all = list(&dir);
        assert_eq!(all.len(), 200);
        assert_eq!((all[0].id.as_str(), all[199].id.as_str()), ("a209", "a010"));
    }

    #[test]
    fn a_session_without_agents_has_an_empty_list() {
        let dir = session();
        assert!(list(&dir).is_empty());
        fs::remove_dir(dir.join("subagents")).unwrap();
        assert!(list(&dir).is_empty());
        fs::write(dir.join("subagents"), "a file").unwrap();
        assert!(list(&dir).is_empty());
        assert!(list(&dir.join("missing")).is_empty());
    }

    #[test]
    fn only_an_http_address_is_asked_for_its_models() {
        for (base, asked) in [
            ("http://localhost:1234", "http://localhost:1234/v1/models"),
            ("http://localhost:1234/", "http://localhost:1234/v1/models"),
            (" https://desk.lan/llm/ ", "https://desk.lan/llm/v1/models"),
        ] {
            assert_eq!(endpoint_url(base, MODELS_PATH).unwrap().as_str(), asked);
        }
        for refused in [
            "",
            "localhost:1234",
            "//localhost:1234",
            "http://",
            "file:///C:/models",
            "ftp://localhost",
            "http://localhost:1234?to=elsewhere",
            "http://localhost:1234#models",
        ] {
            assert!(endpoint_url(refused, MODELS_PATH).is_err(), "{refused}");
        }
    }

    /// A server that gives one request `answer`, and the first line of what it was sent.
    async fn server(answer: String) -> (String, tokio::task::JoinHandle<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let asked = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 4096];
            let read = stream.read(&mut request).await.unwrap();
            stream.write_all(answer.as_bytes()).await.unwrap();
            let request = String::from_utf8_lossy(&request[..read]).into_owned();
            request.lines().next().unwrap_or_default().to_owned()
        });
        (base, asked)
    }

    #[tokio::test]
    async fn a_local_server_s_models_are_what_it_lists_and_nothing_else() {
        let http = |status: &str, body: &str| {
            let length = body.len();
            format!(
                "HTTP/1.1 {status}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}"
            )
        };
        let list = r#"{"object":"list","data":[{"id":"qwen/qwen3-coder","object":"model"},{"id":" "},{"id":"gpt-oss-20b"}]}"#;
        let (base, asked) = server(http("200 OK", list)).await;
        let models = local_endpoint_models(base).await.unwrap();
        assert_eq!(asked.await.unwrap(), "GET /v1/models HTTP/1.1");
        assert_eq!(
            serde_json::to_value(models).unwrap(),
            json!([
                { "value": "qwen/qwen3-coder", "displayName": "qwen/qwen3-coder" },
                { "value": "gpt-oss-20b", "displayName": "gpt-oss-20b" },
            ])
        );

        let too_long = format!(r#"{{"data":[],"x":"{}"}}"#, "x".repeat(MODELS_MAX_BYTES));
        for (answer, why) in [
            (http("200 OK", "<html>"), "a list of models"),
            (http("200 OK", r#"{"models":[]}"#), "a list of models"),
            (http("200 OK", r#"{"data":[{"n":1}]}"#), "a list of models"),
            (http("200 OK", &too_long), "too long"),
            (http("500 Oops", list), "HTTP 500"),
            // Where it leads is not asked.
            (http("302 Found\r\nLocation: /v1/models", list), "HTTP 302"),
            (
                "HTTP/1.1 200 OK\r\nContent-Length: 999\r\n\r\n{\"data\":[".to_owned(),
                "did not arrive whole",
            ),
        ] {
            let (base, _asked) = server(answer).await;
            let err = local_endpoint_models(base).await.unwrap_err();
            assert!(err.contains(why), "{err}");
        }
    }

    #[tokio::test]
    async fn a_server_that_stalls_partway_through_its_answer_has_answered() {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let url = endpoint_url(&base, MODELS_PATH).unwrap();
        let stall = async {
            let (mut stream, _) = listener.accept().await.unwrap();
            let begun = b"HTTP/1.1 200 OK\r\nContent-Length: 999\r\n\r\n{";
            stream.write_all(begun).await.unwrap();
            std::future::pending::<()>().await;
        };
        tokio::select! {
            answer = ask_endpoint(url, Duration::from_secs(1)) => {
                assert_eq!(answer, Err(AskError::CutShort));
            }
            () = stall => unreachable!(),
        }
    }

    /// Reads the agents of every session of the real store and prints counts only.
    #[test]
    #[ignore = "reads this machine's real Claude Code store"]
    fn real_store_agents_counts_and_timing() {
        let root = crate::sessions::default_claude_projects_dir();
        let now = date_ms(
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap(),
        );
        let mut counts = std::collections::BTreeMap::<(Option<bool>, bool), usize>::new();
        let (mut sessions, mut most, mut slowest) = (0, 0, 0);
        let folders = |dir: &Path| fs::read_dir(dir).into_iter().flatten().flatten();
        for session in folders(&root).flat_map(|store| folders(&store.path())) {
            let t = std::time::Instant::now();
            let all = read_agents(&session.path(), now).unwrap();
            slowest = slowest.max(t.elapsed().as_millis());
            sessions += usize::from(!all.is_empty());
            most = most.max(all.len());
            for agent in all {
                *counts
                    .entry((agent.finished, agent.report.is_some()))
                    .or_default() += 1;
            }
        }
        println!("sessions with agents {sessions}, most agents {most}, slowest {slowest} ms");
        println!("(finished, has a report): {counts:?}");
    }
}
