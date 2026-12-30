//! One converter: a raw Agent SDK message into the entries the transcript reader makes, each
//! with the key that tells it apart from its twin in the transcript file.

use serde::Serialize;
use serde_json::Value;

use crate::sessions::{line_from_value, transcript_entry, TranscriptEntry};

/// An entry and the key the UI merges the live stream and the transcript file by.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct KeyedEntry {
    #[serde(flatten)]
    pub entry: TranscriptEntry,
}

impl KeyedEntry {
    // Only the tests read it here; the UI merges by the serialized `key`.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn key(&self) -> &str {
        self.entry.key.as_deref().unwrap_or_default()
    }
}

/// What the SDK itself says of the agent's state in `system/status`.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SdkStatus {
    /// `requesting`, `compacting`, and so on; none when the SDK says it is clear.
    pub status: Option<String>,
    pub permission_mode: Option<String>,
}

/// The tokens a finished turn used.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub model: Option<String>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cache_read_input_tokens: Option<u64>,
    pub cache_creation_input_tokens: Option<u64>,
    pub total_cost_usd: Option<f64>,
}

#[derive(Debug, PartialEq)]
pub enum Converted {
    Message {
        entries: Vec<KeyedEntry>,
        parent_tool_use_id: Option<String>,
    },
    Partial {
        message_id: String,
        block_index: usize,
        text: String,
    },
    /// The main agent's model has begun to answer one request, and how long that took.
    Responding {
        ttft_ms: Option<u64>,
    },
    Status(SdkStatus),
    /// A turn ended well.
    Usage(Usage),
    TurnFailed {
        text: String,
        subtype: String,
    },
    /// A turn the operator interrupted: it ended, and nothing failed.
    TurnEnded,
    Task(Value),
    SessionChanged(String),
    /// Where a sent message is: `queued`, `started` (the agent has read it), `completed` or
    /// `cancelled`, by the uuid it was sent with.
    Lifecycle {
        uuid: String,
        state: String,
    },
    /// PLAN USAGE (C7b): a plan window changed state. A reason to read the usage again.
    RateLimit(RateLimitNote),
    Ignore,
}

/// What a `rate_limit_event` says that the plan-usage panel uses: no figures, only which window
/// and whether it now refuses requests.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RateLimitNote {
    /// `five_hour`, `seven_day` and so on, as the SDK names it; none when it does not say.
    pub window: Option<String>,
    pub rejected: bool,
    /// When that window resets, in Unix seconds.
    pub resets_at_s: Option<u64>,
}

/// What one message of the SDK's stream means to the chat view. Nothing in a message makes this
/// fail: what is not understood is [`Converted::Ignore`].
pub fn convert(msg: &Value) -> Converted {
    let text = |value: &Value, key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
    match msg.get("type").and_then(Value::as_str) {
        // The SDK never echoes what the host sent, so a `user` message is a tool result (or a
        // marker the agent's program wrote). An `attachment` is how the transcript file holds a
        // message sent mid-turn; the stream has none, but one that came would key right.
        Some("assistant" | "user" | "attachment") => message(msg),
        Some("stream_event") => partial(msg),
        Some("system") => match msg.get("subtype").and_then(Value::as_str) {
            Some("init") => {
                text(msg, "session_id").map_or(Converted::Ignore, Converted::SessionChanged)
            }
            Some("status") => Converted::Status(SdkStatus {
                status: text(msg, "status"),
                permission_mode: text(msg, "permissionMode"),
            }),
            Some(subtype) if subtype.starts_with("task_") => Converted::Task(msg.clone()),
            _ => Converted::Ignore,
        },
        Some("result") => result(msg),
        Some("command_lifecycle") => match (text(msg, "command_uuid"), text(msg, "state")) {
            (Some(uuid), Some(state)) => Converted::Lifecycle { uuid, state },
            _ => Converted::Ignore,
        },
        Some("rate_limit_event") => rate_limit(msg),
        _ => Converted::Ignore,
    }
}

/// A window's name is a short word; anything else is not one.
const RATE_LIMIT_WINDOW_MAX_CHARS: usize = 40;

fn rate_limit(msg: &Value) -> Converted {
    let info = &msg["rate_limit_info"];
    // Only a status this knows says whether the window refuses requests. Another is not read as
    // "allowed", which would take the mark off a window that still refuses them.
    let rejected = match info.get("status").and_then(Value::as_str) {
        Some("rejected") => true,
        Some("allowed" | "allowed_warning") => false,
        _ => return Converted::Ignore,
    };
    let window = info
        .get("rateLimitType")
        .and_then(Value::as_str)
        .filter(|name| {
            !name.is_empty()
                && name.len() <= RATE_LIMIT_WINDOW_MAX_CHARS
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
        .map(str::to_owned);
    let resets_at_s = info
        .get("resetsAt")
        .and_then(Value::as_f64)
        // From the first whole second: a fraction of one would be cut to 0, which is no time.
        .filter(|at| at.is_finite() && *at >= 1.0 && *at < 1e11)
        .map(|at| at as u64);
    Converted::RateLimit(RateLimitNote {
        window,
        rejected,
        resets_at_s,
    })
}

fn message(msg: &Value) -> Converted {
    let Some(line) = line_from_value(msg) else {
        return Converted::Ignore;
    };
    // Built by the reader's own code, so a live entry and the same entry read from the file are
    // one, key included.
    let Some(entry) = transcript_entry(line) else {
        return Converted::Ignore;
    };
    Converted::Message {
        entries: vec![KeyedEntry { entry }],
        parent_tool_use_id: msg
            .get("parent_tool_use_id")
            .and_then(Value::as_str)
            .map(str::to_owned),
    }
}

/// Only the main agent's text is drawn as it arrives; thinking and tool input wait for the whole
/// message. That a message has begun is told too: until then the model reads the prompt.
fn partial(msg: &Value) -> Converted {
    let from_subagent = msg
        .get("parent_tool_use_id")
        .is_some_and(|id| !id.is_null());
    let event = &msg["event"];
    if !from_subagent && event["type"] == "message_start" {
        return Converted::Responding {
            ttft_ms: msg.get("ttft_ms").and_then(Value::as_u64),
        };
    }
    let delta = &event["delta"];
    let part = (|| {
        if from_subagent
            || event.get("type")?.as_str()? != "content_block_delta"
            || delta.get("type")?.as_str()? != "text_delta"
        {
            return None;
        }
        Some(Converted::Partial {
            message_id: msg.get("api_message_id")?.as_str()?.to_owned(),
            block_index: usize::try_from(event.get("index")?.as_u64()?).ok()?,
            text: delta.get("text")?.as_str()?.to_owned(),
        })
    })();
    part.unwrap_or(Converted::Ignore)
}

/// A `result` is a failure when it says `is_error`, whatever its `subtype`: a bad model comes as
/// `success` with `is_error` set. One whose `terminal_reason` says it was aborted was interrupted.
fn result(msg: &Value) -> Converted {
    let subtype = msg
        .get("subtype")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if msg
        .get("terminal_reason")
        .and_then(Value::as_str)
        .is_some_and(|reason| reason.starts_with("aborted"))
    {
        return Converted::TurnEnded;
    }
    if msg.get("is_error").and_then(Value::as_bool) != Some(true) {
        let usage = &msg["usage"];
        let count = |key: &str| usage.get(key).and_then(Value::as_u64);
        return Converted::Usage(Usage {
            model: msg
                .get("modelUsage")
                .and_then(Value::as_object)
                .and_then(|models| models.keys().next().cloned()),
            input_tokens: count("input_tokens"),
            output_tokens: count("output_tokens"),
            cache_read_input_tokens: count("cache_read_input_tokens"),
            cache_creation_input_tokens: count("cache_creation_input_tokens"),
            total_cost_usd: msg.get("total_cost_usd").and_then(Value::as_f64),
        });
    }
    let nonempty = |text: Option<&str>| {
        text.filter(|text| !text.trim().is_empty())
            .map(str::to_owned)
    };
    let errors = msg.get("errors").and_then(Value::as_array).map(|errors| {
        errors
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join("; ")
    });
    let text = nonempty(msg.get("result").and_then(Value::as_str))
        .or_else(|| nonempty(errors.as_deref()))
        .or_else(|| nonempty(msg.get("terminal_reason").and_then(Value::as_str)))
        .unwrap_or_else(|| subtype.to_owned());
    Converted::TurnFailed {
        text,
        subtype: subtype.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::{dedupe_key, line_from_value, read_transcript, TEXT_MAX_CHARS};
    use serde_json::json;

    const P01: &str = include_str!("../../../agent-host/samples/p01-queue-interrupt.ndjson");
    const P08: &str = include_str!("../../../agent-host/samples/p08-identity.ndjson");
    const P10: &str = include_str!("../../../agent-host/samples/p10-failure-usage.ndjson");

    /// The `{t, dir, msg}` lines of a sample.
    fn lines(sample: &str) -> Vec<(String, Value)> {
        sample
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| {
                let v: Value = serde_json::from_str(line).expect("a sample line is JSON");
                (
                    v["dir"].as_str().unwrap_or_default().to_owned(),
                    v["msg"].clone(),
                )
            })
            .collect()
    }

    /// What the SDK sent out, of one type.
    fn out_of(sample: &str, kind: &str) -> Vec<Value> {
        lines(sample)
            .into_iter()
            .filter(|(dir, msg)| dir == "out" && msg["type"] == kind)
            .map(|(_, msg)| msg)
            .collect()
    }

    fn entries_of(converted: Converted) -> Vec<KeyedEntry> {
        match converted {
            Converted::Message { entries, .. } => entries,
            other => panic!("expected a message, got {other:?}"),
        }
    }

    fn assistant_text(uuid: &str, text: &str) -> Value {
        json!({
            "type": "assistant",
            "uuid": uuid,
            "timestamp": "2026-12-03T22:25:54.928Z",
            "parent_tool_use_id": null,
            "message": {
                "id": "msg_1", "model": "m", "role": "assistant", "stop_reason": null,
                "content": [{"type": "text", "text": text}]
            }
        })
    }

    #[test]
    fn assistant_blocks_convert_like_the_transcript() {
        // The samples keep no whole transcript lines, so the file is made from the stream's own
        // messages (the transcript writes the same fields) and read back by the real reader.
        let streamed: Vec<Value> = out_of(P08, "assistant")
            .into_iter()
            .chain(out_of(P08, "user"))
            .collect();
        assert!(streamed.len() >= 7);
        let dir = std::env::temp_dir().join(format!("vantage-convert-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.jsonl");
        let body: Vec<String> = streamed.iter().map(Value::to_string).collect();
        std::fs::write(&path, body.join("\n")).unwrap();
        let from_file = read_transcript(&path, Some(100)).unwrap();
        let _ = std::fs::remove_dir_all(&dir);

        let from_stream: Vec<KeyedEntry> = streamed
            .iter()
            .flat_map(|msg| match convert(msg) {
                Converted::Message { entries, .. } => entries,
                _ => Vec::new(),
            })
            .collect();
        assert!(!from_stream.is_empty());
        assert_eq!(
            serde_json::to_value(&from_stream).unwrap(),
            serde_json::to_value(&from_file).unwrap()
        );
        assert!(from_stream.iter().all(|entry| !entry.key().is_empty()));
    }

    #[test]
    fn recorded_transcript_lines_key_like_the_stream() {
        // p08 keeps its recorded transcript as summaries (uuid, message.id, blocks), not whole
        // lines, so each line is rebuilt from those fields alone, never from the stream message,
        // and read by the reader's code. Its key must be the recorded uuid (assistant) or
        // tool_use_id (result) and equal the key of the stream message converted live.
        let recorded = lines(P08)
            .into_iter()
            .find_map(|(_, msg)| msg["details"]["transcript"].as_array().cloned())
            .expect("p08 records its transcript");
        let streamed: Vec<Value> = out_of(P08, "assistant")
            .into_iter()
            .chain(out_of(P08, "user"))
            .collect();
        let (mut assistants, mut results) = (0, 0);
        for rec in &recorded {
            let kind = rec["type"].as_str().unwrap_or_default();
            let block = &rec["blocks"][0];
            let is_result = kind == "user" && block["type"] == "tool_result";
            if kind != "assistant" && !is_result {
                continue;
            }
            let (stream_msg, expected_key) = if is_result {
                let id = block["tool_use_id"].as_str().unwrap();
                let found = streamed
                    .iter()
                    .find(|m| m["message"]["content"][0]["tool_use_id"] == id);
                (found, id.to_owned())
            } else {
                let uuid = rec["uuid"].as_str().unwrap();
                (streamed.iter().find(|m| m["uuid"] == uuid), uuid.to_owned())
            };
            let stream_msg = stream_msg.expect("the stream has the recorded message");
            let content: Vec<Value> = rec["blocks"]
                .as_array()
                .unwrap()
                .iter()
                .map(|b| match b["type"].as_str().unwrap_or_default() {
                    "text" => json!({"type": "text", "text": b["text"]}),
                    "tool_use" => json!({"type": "tool_use", "id": b["id"], "name": b["name"], "input": {}}),
                    "tool_result" => json!({"type": "tool_result", "tool_use_id": b["tool_use_id"], "content": "x"}),
                    _ => json!({"type": "thinking", "thinking": "x"}),
                })
                .collect();
            let line = json!({
                "type": kind, "uuid": rec["uuid"],
                "message": {"id": rec["message.id"], "role": kind, "content": content}
            });
            let line = line_from_value(&line).unwrap();
            assert_eq!(dedupe_key(&line, 0), expected_key);
            let from_file = crate::sessions::transcript_entry(line).unwrap();
            assert_eq!(from_file.key.as_deref(), Some(expected_key.as_str()));
            if is_result {
                results += 1;
            } else {
                assistants += 1;
                // uuid and message.id differ, so a key built from message.id would fail here.
                assert_ne!(rec["uuid"], rec["message.id"]);
                assert_ne!(from_file.key.as_deref(), rec["message.id"].as_str());
            }
            if let Converted::Message { entries, .. } = convert(stream_msg) {
                assert_eq!(entries[0].key(), expected_key);
                assert_eq!(entries[0].entry.role, from_file.role);
            } else {
                // Only a thinking-only message makes no entry, on both sides.
                assert!(rec["blocks"][0]["type"] == "thinking");
            }
        }
        assert!(assistants >= 4, "{assistants}");
        assert!(results >= 1, "{results}");
    }

    #[test]
    fn keys_follow_the_probe_table() {
        let recorded = lines(P08)
            .into_iter()
            .find_map(|(_, msg)| msg["details"]["transcript"].as_array().cloned())
            .expect("p08 records its transcript");
        let transcript_uuids: Vec<&str> = recorded
            .iter()
            .filter(|line| line["type"] == "assistant")
            .filter_map(|line| line["uuid"].as_str())
            .collect();
        let assistants = out_of(P08, "assistant");
        assert!(!assistants.is_empty());
        for msg in &assistants {
            let uuid = msg["uuid"].as_str().unwrap();
            assert!(
                transcript_uuids.contains(&uuid),
                "{uuid} is in the transcript"
            );
            if let Converted::Message { entries, .. } = convert(msg) {
                assert_eq!(entries[0].key(), uuid);
            }
        }
        // A tool result keys by its tool use id.
        let results: Vec<Value> = out_of(P08, "user")
            .into_iter()
            .filter(|msg| msg["message"]["content"][0]["type"] == "tool_result")
            .collect();
        assert!(!results.is_empty());
        for msg in &results {
            let id = msg["message"]["content"][0]["tool_use_id"]
                .as_str()
                .unwrap();
            assert_eq!(entries_of(convert(msg))[0].key(), id);
        }
    }

    #[test]
    fn queued_message_keys_to_the_app_uuid() {
        // The stream never carries the attachment; the transcript does. Its source uuid is the
        // uuid the probe sent, which p08 records for the mid-turn message.
        let sent = lines(P08)
            .into_iter()
            .find_map(|(_, msg)| {
                msg["__dedupe_check"]["midTurn"]["sentUuid"]
                    .as_str()
                    .map(str::to_owned)
            })
            .expect("p08 records the mid-turn uuid");
        let probe_sent = lines(P08).into_iter().any(|(dir, msg)| {
            dir == "in"
                && msg["uuid"] == sent.as_str()
                && msg["message"]["content"]
                    .as_str()
                    .is_some_and(|t| t.contains("BANANA"))
        });
        assert!(probe_sent, "the probe sent that uuid as the BANANA message");

        let attachment = json!({
            "type": "attachment",
            "uuid": "be761f0e-2ec7-454d-952b-37964e6bf29e",
            "timestamp": "2026-12-03T22:25:55.000Z",
            "attachment": {
                "type": "queued_command", "commandMode": "prompt",
                "prompt": "Also include the word BANANA in your final reply.",
                "source_uuid": sent, "origin": {"kind": "human"}
            }
        });
        assert_eq!(dedupe_key(&line_from_value(&attachment).unwrap(), 0), sent);
        let entries = entries_of(convert(&attachment));
        assert_eq!(entries[0].key(), sent);
        assert_eq!(entries[0].entry.role, "user");

        // p01 has a mid-turn message too; it is in the stream only as lifecycle frames.
        assert!(lines(P01)
            .iter()
            .any(|(_, m)| m["type"] == "command_lifecycle"));
    }

    #[test]
    fn lifecycle_frames_name_the_sent_uuid_and_its_state() {
        let frames: Vec<Converted> = lines(P01)
            .into_iter()
            .filter(|(_, m)| m["type"] == "command_lifecycle")
            .map(|(_, m)| convert(&m))
            .collect();
        assert_eq!(
            frames[0],
            Converted::Lifecycle {
                uuid: "0eaf6b59-18e0-42b6-8443-a7238a3f0231".into(),
                state: "queued".into()
            }
        );
        assert!(frames
            .iter()
            .all(|f| matches!(f, Converted::Lifecycle { .. })));
        assert_eq!(
            convert(&json!({"type": "command_lifecycle", "state": "queued"})),
            Converted::Ignore
        );
    }

    #[test]
    fn a_merged_batch_keys_to_the_last_uuid() {
        let batch = lines(P01)
            .into_iter()
            .find_map(|(_, msg)| msg.get("__merged_batch_check").cloned())
            .expect("p01 records the merged batch");
        let last = batch["sentUuids"][1].as_str().unwrap();
        let line = json!({
            "type": "user", "uuid": last,
            "message": {"role": "user", "content": "QUEUED-THREE: say three\nQUEUED-FOUR: say four"}
        });
        assert_eq!(dedupe_key(&line_from_value(&line).unwrap(), 0), last);
    }

    #[test]
    fn oversized_text_is_capped() {
        let big = "x".repeat(TEXT_MAX_CHARS + 10);
        let msg = assistant_text("u-big", &big);
        let entries = entries_of(convert(&msg));
        let crate::sessions::TranscriptBlock::Text { text } = &entries[0].entry.blocks[0] else {
            panic!("a text block")
        };
        assert_eq!(text.chars().count(), TEXT_MAX_CHARS);

        let dir = std::env::temp_dir().join(format!("vantage-convert-big-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.jsonl");
        std::fs::write(&path, msg.to_string()).unwrap();
        let from_file = read_transcript(&path, Some(10)).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(
            serde_json::to_value(&entries).unwrap(),
            serde_json::to_value(&from_file).unwrap()
        );
    }

    #[test]
    fn stream_event_text_delta_becomes_partial() {
        let delta = out_of(P08, "stream_event")
            .into_iter()
            .find(|msg| msg["event"]["delta"]["type"] == "text_delta")
            .expect("p08 streams text");
        assert_eq!(
            convert(&delta),
            Converted::Partial {
                message_id: delta["api_message_id"].as_str().unwrap().to_owned(),
                block_index: delta["event"]["index"].as_u64().unwrap() as usize,
                text: delta["event"]["delta"]["text"].as_str().unwrap().to_owned(),
            }
        );
        // The rest of the stream's events say nothing the UI draws.
        let thinking = out_of(P08, "stream_event")
            .into_iter()
            .find(|msg| msg["event"]["delta"]["type"] == "thinking_delta")
            .unwrap();
        assert_eq!(convert(&thinking), Converted::Ignore);
    }

    #[test]
    fn a_message_s_start_says_how_long_the_first_token_took() {
        let mut start = out_of(P08, "stream_event")
            .into_iter()
            .find(|msg| msg["event"]["type"] == "message_start")
            .expect("p08 streams a message's start");
        let ttft_ms = start["ttft_ms"].as_u64();
        assert!(ttft_ms.is_some());
        assert_eq!(convert(&start), Converted::Responding { ttft_ms });
        // A subagent's says nothing of the main agent's turn.
        start["parent_tool_use_id"] = json!("toolu_parent");
        assert_eq!(convert(&start), Converted::Ignore);
        start["parent_tool_use_id"] = json!(null);
        start["ttft_ms"] = json!("soon");
        assert_eq!(convert(&start), Converted::Responding { ttft_ms: None });
    }

    #[test]
    fn result_with_error_becomes_turn_failed() {
        let results = out_of(P10, "result");
        let bad_model = results
            .iter()
            .find(|msg| msg["is_error"] == true && msg["subtype"] == "success")
            .expect("p10 has a success result that is an error");
        let text = bad_model["result"].as_str().unwrap();
        assert!(text.contains("claude-nonexistent-model-xyz"));
        assert_eq!(
            convert(bad_model),
            Converted::TurnFailed {
                text: text.to_owned(),
                subtype: "success".into()
            }
        );

        let max_turns = results
            .iter()
            .find(|msg| msg["subtype"] == "error_max_turns")
            .expect("p10 has a max-turns result");
        let Converted::TurnFailed { text, subtype } = convert(max_turns) else {
            panic!("a failure")
        };
        assert_eq!(subtype, "error_max_turns");
        assert!(text.contains("Reached maximum number of turns"), "{text}");
    }

    #[test]
    fn an_interrupted_turn_ends_without_failing() {
        let interrupted = out_of(P01, "result")
            .into_iter()
            .find(|msg| msg["subtype"] == "error_during_execution")
            .unwrap();
        assert_eq!(interrupted["terminal_reason"], "aborted_tools");
        assert_eq!(convert(&interrupted), Converted::TurnEnded);
    }

    #[test]
    fn a_good_result_reports_usage() {
        let ok = out_of(P08, "result")
            .into_iter()
            .find(|msg| msg["is_error"] == false)
            .unwrap();
        let Converted::Usage(usage) = convert(&ok) else {
            panic!("usage")
        };
        assert_eq!(usage.output_tokens, ok["usage"]["output_tokens"].as_u64());
        assert_eq!(usage.input_tokens, ok["usage"]["input_tokens"].as_u64());
        assert!(usage.model.is_some());
    }

    #[test]
    fn parent_tool_use_id_is_carried() {
        let mut msg = assistant_text("u-sub", "from a subagent");
        msg["parent_tool_use_id"] = json!("toolu_parent");
        let Converted::Message {
            entries,
            parent_tool_use_id,
        } = convert(&msg)
        else {
            panic!("a message")
        };
        assert_eq!(parent_tool_use_id.as_deref(), Some("toolu_parent"));
        assert_eq!(entries.len(), 1);
        let top = assistant_text("u-top", "main");
        let Converted::Message {
            parent_tool_use_id, ..
        } = convert(&top)
        else {
            panic!()
        };
        assert_eq!(parent_tool_use_id, None);
    }

    /// PLAN USAGE (C7b). Synthetic events in the shape of `SDKRateLimitEvent`.
    #[test]
    fn a_rate_limit_event_says_which_window_and_whether_it_refuses_and_carries_no_figures() {
        let event = |info: Value| json!({"type": "rate_limit_event", "rate_limit_info": info, "uuid": "u", "session_id": "s"});
        let warned = event(json!({
            "status": "allowed_warning", "rateLimitType": "seven_day", "resetsAt": 1_893_474_000,
            "utilization": 0.81, "surpassedThreshold": 0.75,
        }));
        assert_eq!(
            convert(&warned),
            Converted::RateLimit(RateLimitNote {
                window: Some("seven_day".into()),
                rejected: false,
                resets_at_s: Some(1_893_474_000),
            })
        );
        let rejected = event(json!({"status": "rejected", "rateLimitType": "five_hour"}));
        assert_eq!(
            convert(&rejected),
            Converted::RateLimit(RateLimitNote {
                window: Some("five_hour".into()),
                rejected: true,
                resets_at_s: None,
            })
        );
        // A name that is not a short word, and a time that is not one, are left out.
        let odd =
            event(json!({"status": "allowed", "rateLimitType": "five hour!", "resetsAt": -5}));
        assert_eq!(
            convert(&odd),
            Converted::RateLimit(RateLimitNote {
                window: None,
                rejected: false,
                resets_at_s: None,
            })
        );
        // A time under one second is not cut to 0.
        let early =
            event(json!({"status": "rejected", "rateLimitType": "five_hour", "resetsAt": 0.5}));
        assert_eq!(
            convert(&early),
            Converted::RateLimit(RateLimitNote {
                window: Some("five_hour".into()),
                rejected: true,
                resets_at_s: None,
            })
        );
        // Without a status it says nothing.
        assert_eq!(
            convert(&event(json!({"rateLimitType": "five_hour"}))),
            Converted::Ignore
        );
        // Nor with one this does not know: it is not taken for "allowed", which would unmark a
        // window that refuses requests.
        for status in [
            json!(""),
            json!("throttled"),
            json!("REJECTED"),
            json!(1),
            json!(null),
        ] {
            let odd = event(json!({"status": status, "rateLimitType": "seven_day"}));
            assert_eq!(convert(&odd), Converted::Ignore, "{status}");
        }
    }

    #[test]
    fn system_messages_map_and_unknown_ones_never_panic() {
        let status = out_of(P01, "system")
            .into_iter()
            .find(|msg| msg["subtype"] == "status" && msg["status"] == "requesting")
            .unwrap();
        assert_eq!(
            convert(&status),
            Converted::Status(SdkStatus {
                status: Some("requesting".into()),
                permission_mode: None
            })
        );
        let mode = json!({"type": "system", "subtype": "status", "status": null, "permissionMode": "default"});
        assert_eq!(
            convert(&mode),
            Converted::Status(SdkStatus {
                status: None,
                permission_mode: Some("default".into())
            })
        );
        let init = out_of(P01, "system")
            .into_iter()
            .find(|m| m["subtype"] == "init")
            .unwrap();
        assert_eq!(
            convert(&init),
            Converted::SessionChanged(init["session_id"].as_str().unwrap().to_owned())
        );
        let started = out_of(P01, "system")
            .into_iter()
            .find(|m| m["subtype"] == "task_started")
            .unwrap();
        assert_eq!(convert(&started), Converted::Task(started.clone()));

        let boundary =
            json!({"type": "system", "subtype": "compact_boundary", "compact_metadata": {}});
        assert!(matches!(
            convert(&boundary),
            Converted::Ignore | Converted::Status(_)
        ));
        for odd in [
            json!({"type": "rate_limit_event"}),
            json!({"type": "rate_limit_event", "rate_limit_info": 5}),
            json!({"type": "rate_limit_event", "rate_limit_info": {"resetsAt": 1}}),
            json!({"type": "command_lifecycle", "state": "queued"}),
            json!({"type": "brand_new_thing", "x": 1}),
            json!({"type": "system"}),
            json!({"type": "assistant"}),
            json!({"type": "assistant", "message": 5}),
            json!({"type": "user", "message": {"content": [{"type": "tool_result"}]}}),
            json!({"type": "stream_event"}),
            json!({"type": "result"}),
            json!({}),
            json!(null),
            json!("text"),
            json!([1, 2]),
        ] {
            let _ = convert(&odd);
        }
        for msg in lines(P01)
            .into_iter()
            .chain(lines(P08))
            .chain(lines(P10))
            .map(|(_, m)| m)
        {
            let _ = convert(&msg);
        }
    }

    #[test]
    fn transcript_entries_carry_the_same_key() {
        let msg = out_of(P08, "assistant")
            .into_iter()
            .find(|msg| msg["message"]["content"][0]["type"] == "text")
            .unwrap();
        let from_stream = entries_of(convert(&msg)).remove(0);
        let from_reader =
            crate::sessions::transcript_entry(line_from_value(&msg).unwrap()).unwrap();
        assert_eq!(from_reader.key.as_deref(), Some(from_stream.key()));
        assert_eq!(from_stream.key(), msg["uuid"].as_str().unwrap());
        let json = serde_json::to_value(&from_reader).unwrap();
        assert_eq!(json["key"], msg["uuid"]);
    }
}
