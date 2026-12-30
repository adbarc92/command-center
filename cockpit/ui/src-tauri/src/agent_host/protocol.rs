//! The helper's wire contract, mirrored from `agent-host/src/protocol.ts`: one JSON object per
//! line, `HostCommand`s on its stdin and `HostEvent`s on its stdout. Field names are camelCase on
//! the wire.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The `source` of a chat the helper itself runs against a model server on this machine, and what
/// [`crate::providers::LOCAL_ADAPTER`] is set to for one.
pub const LOCAL_NATIVE: &str = "local-native";

/// Which agent runtime protocol a chat channel speaks.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AdapterKind {
    #[default]
    Claude,
    Acp,
    /// The helper's own agent loop: no agent CLI is started.
    #[serde(rename = "local-native")]
    LocalNative,
}

impl AdapterKind {
    pub fn is_claude(&self) -> bool {
        matches!(self, AdapterKind::Claude)
    }

    pub fn source_name(&self) -> &'static str {
        match self {
            AdapterKind::Claude => crate::sessions::CLAUDE_CODE,
            AdapterKind::Acp => crate::antigravity::ANTIGRAVITY,
            AdapterKind::LocalNative => LOCAL_NATIVE,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionMode {
    Auto,
    Plan,
    Default,
    AcceptEdits,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QueryMethod {
    SupportedCommands,
    SupportedModels,
    SupportedAgents,
    GetContextUsage,
    McpServerStatus,
    ReconnectMcpServer,
    ToggleMcpServer,
}

/// How a message sent while the agent works reaches it: `steer` is read after the current step,
/// in the same turn (`priority: 'next'`); `queue` waits for the end of the turn (`'later'`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Delivery {
    #[default]
    Steer,
    Queue,
}

/// Rust to helper. The first line written is always [`HostCommand::Go`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HostCommand {
    Go,
    Open {
        channel_id: String,
        session_id: String,
        resume: bool,
        cwd: String,
        permission_mode: PermissionMode,
        claude_path: String,
        /// May hold a profile's key: `Debug` prints the names only.
        env: crate::providers::RedactedEnv,
        /// Inherited variables the helper deletes from the child environment before applying `env`.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        remove_env: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "AdapterKind::is_claude")]
        adapter: AdapterKind,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
        /// Keyed sessions never get Claude's own Remote Control (R-spec + Probe 2).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        disable_remote_control: bool,
        /// Only the project's settings are loaded: the operator's own plugins and MCP servers would
        /// fill a local model's context.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        lean_context: bool,
        /// A checkpoint is saved after each turn: the helper lets the next one change no file until
        /// it is told [`HostCommand::Checkpointed`].
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        checkpoints: bool,
    },
    Send {
        channel_id: String,
        uuid: String,
        text: String,
        #[serde(default)]
        delivery: Delivery,
    },
    Cancel {
        channel_id: String,
        uuid: String,
    },
    Interrupt {
        channel_id: String,
    },
    SetMode {
        channel_id: String,
        mode: PermissionMode,
    },
    SetModel {
        channel_id: String,
        model: String,
    },
    Answer {
        channel_id: String,
        request_id: String,
        /// The SDK's own `PermissionResult`, passed through unchanged.
        result: Value,
    },
    Query {
        channel_id: String,
        call_id: String,
        method: QueryMethod,
        args: Vec<Value>,
    },
    /// Once for each turn that ended in a chat opened with `checkpoints`, and for each new session
    /// that took over from another there: its checkpoint is saved, or could not be.
    Checkpointed {
        channel_id: String,
    },
    Close {
        channel_id: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClosedReason {
    Requested,
    Ended,
    Error,
}

/// Helper to Rust.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HostEvent {
    Ready {
        sdk_version: String,
        claude_version: Option<String>,
    },
    /// A raw `SDKMessage`; `convert` turns it into what the UI draws.
    Sdk {
        channel_id: String,
        #[serde(default)]
        message: Value,
    },
    Permission {
        channel_id: String,
        request_id: String,
        tool_name: String,
        #[serde(default)]
        input: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        blocked_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        suggestions: Option<Vec<Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        suppress_always_allow_rule: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        default_to_no: Option<bool>,
        tool_use_id: String,
    },
    Question {
        channel_id: String,
        request_id: String,
        tool_use_id: String,
        questions: Vec<Value>,
    },
    Withdrawn {
        channel_id: String,
        request_id: String,
    },
    /// From `interrupt()`: the sent messages it took back unread.
    StillQueued {
        channel_id: String,
        uuids: Vec<String>,
    },
    QueryResult {
        channel_id: String,
        call_id: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Closed {
        channel_id: String,
        reason: ClosedReason,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// Each `claude` process a channel starts.
    Pid { channel_id: String, pid: u32 },
    Error {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        channel_id: Option<String>,
        message: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn commands_are_written_with_the_wire_names() {
        assert_eq!(
            serde_json::to_value(HostCommand::Go).unwrap(),
            json!({"type": "go"})
        );
        let set_mode = HostCommand::SetMode {
            channel_id: "c1".into(),
            mode: PermissionMode::AcceptEdits,
        };
        assert_eq!(
            serde_json::to_value(set_mode).unwrap(),
            json!({"type": "setMode", "channelId": "c1", "mode": "acceptEdits"})
        );
        let open = HostCommand::Open {
            channel_id: "c1".into(),
            session_id: "s1".into(),
            resume: false,
            cwd: "C:/w".into(),
            permission_mode: PermissionMode::Auto,
            claude_path: "C:/claude.exe".into(),
            env: Default::default(),
            remove_env: Vec::new(),
            model: None,
            adapter: AdapterKind::Claude,
            args: Vec::new(),
            disable_remote_control: false,
            lean_context: false,
            checkpoints: false,
        };
        assert_eq!(
            serde_json::to_value(open).unwrap(),
            json!({"type": "open", "channelId": "c1", "sessionId": "s1", "resume": false,
                   "cwd": "C:/w", "permissionMode": "auto", "claudePath": "C:/claude.exe", "env": {}})
        );
        let open_remove = HostCommand::Open {
            channel_id: "c1".into(),
            session_id: "s1".into(),
            resume: false,
            cwd: "C:/w".into(),
            permission_mode: PermissionMode::Auto,
            claude_path: "C:/claude.exe".into(),
            env: Default::default(),
            remove_env: vec!["ANTHROPIC_API_KEY".into()],
            model: None,
            adapter: AdapterKind::Claude,
            args: Vec::new(),
            disable_remote_control: true,
            lean_context: true,
            checkpoints: true,
        };
        let open_remove_val = serde_json::to_value(open_remove).unwrap();
        assert_eq!(open_remove_val["removeEnv"], json!(["ANTHROPIC_API_KEY"]));
        assert_eq!(open_remove_val["disableRemoteControl"], json!(true));
        assert_eq!(open_remove_val["leanContext"], json!(true));
        assert_eq!(open_remove_val["checkpoints"], json!(true));
        let checkpointed = HostCommand::Checkpointed {
            channel_id: "c1".into(),
        };
        assert_eq!(
            serde_json::to_value(checkpointed).unwrap(),
            json!({"type": "checkpointed", "channelId": "c1"})
        );
        let send = HostCommand::Send {
            channel_id: "c1".into(),
            uuid: "u1".into(),
            text: "t".into(),
            delivery: Delivery::Queue,
        };
        assert_eq!(
            serde_json::to_value(send).unwrap(),
            json!({"type": "send", "channelId": "c1", "uuid": "u1", "text": "t", "delivery": "queue"})
        );
        let cancel = HostCommand::Cancel {
            channel_id: "c1".into(),
            uuid: "u1".into(),
        };
        assert_eq!(
            serde_json::to_value(cancel).unwrap(),
            json!({"type": "cancel", "channelId": "c1", "uuid": "u1"})
        );
        let query = HostCommand::Query {
            channel_id: "c1".into(),
            call_id: "q1".into(),
            method: QueryMethod::McpServerStatus,
            args: vec![],
        };
        assert_eq!(
            serde_json::to_value(query).unwrap(),
            json!({"type": "query", "channelId": "c1", "callId": "q1",
                   "method": "mcpServerStatus", "args": []})
        );
    }

    #[test]
    fn adapters_have_the_helpers_names() {
        for (adapter, wire, source) in [
            (AdapterKind::Claude, "claude", "claude-code"),
            (AdapterKind::Acp, "acp", "antigravity"),
            (AdapterKind::LocalNative, "local-native", "local-native"),
        ] {
            assert_eq!(serde_json::to_value(adapter).unwrap(), json!(wire));
            assert_eq!(
                serde_json::from_value::<AdapterKind>(json!(wire)).unwrap(),
                adapter
            );
            assert_eq!(adapter.source_name(), source);
        }
        let open = HostCommand::Open {
            channel_id: "c1".into(),
            session_id: "s1".into(),
            resume: false,
            cwd: "C:/w".into(),
            permission_mode: PermissionMode::Default,
            claude_path: String::new(),
            env: Default::default(),
            remove_env: Vec::new(),
            model: None,
            adapter: AdapterKind::LocalNative,
            args: Vec::new(),
            disable_remote_control: false,
            lean_context: true,
            checkpoints: true,
        };
        let written = serde_json::to_value(open).unwrap();
        assert_eq!(written["adapter"], json!("local-native"));
        assert_eq!(written["leanContext"], json!(true));
        assert_eq!(written["checkpoints"], json!(true));
    }

    #[test]
    fn events_are_read_with_the_wire_names() {
        let read = |v: Value| serde_json::from_value::<HostEvent>(v).unwrap();
        assert_eq!(
            read(json!({"type": "ready", "sdkVersion": "0.3.336", "claudeVersion": null})),
            HostEvent::Ready {
                sdk_version: "0.3.336".into(),
                claude_version: None
            }
        );
        assert_eq!(
            read(json!({"type": "stillQueued", "channelId": "c", "uuids": ["u"]})),
            HostEvent::StillQueued {
                channel_id: "c".into(),
                uuids: vec!["u".into()]
            }
        );
        assert_eq!(
            read(json!({"type": "pid", "channelId": "c", "pid": 4242})),
            HostEvent::Pid {
                channel_id: "c".into(),
                pid: 4242
            }
        );
        assert_eq!(
            read(json!({"type": "closed", "channelId": "c", "reason": "ended"})),
            HostEvent::Closed {
                channel_id: "c".into(),
                reason: ClosedReason::Ended,
                error: None
            }
        );
        // `input: unknown` may be left out by JSON.stringify when it is undefined.
        let permission = read(
            json!({"type": "permission", "channelId": "c", "requestId": "r",
                                     "toolName": "Bash", "toolUseId": "t", "blockedPath": "/x"}),
        );
        let HostEvent::Permission {
            input,
            blocked_path,
            ..
        } = permission
        else {
            panic!("not a permission event");
        };
        assert_eq!((input, blocked_path), (Value::Null, Some("/x".into())));
        assert_eq!(
            read(json!({"type": "error", "message": "m"})),
            HostEvent::Error {
                channel_id: None,
                message: "m".into()
            }
        );
    }
}
