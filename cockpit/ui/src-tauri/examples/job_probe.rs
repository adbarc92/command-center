//! Probe 6 against the real job: start the agent helper the way the app does, open one real
//! Claude session in a scratch folder and have it leave a background `ping` and a foreground one
//! running. Then hard-kill this process from outside (`taskkill /F /PID`, no `/T`) and check that
//! nothing it started survives.
//!
//! `cargo run --example job_probe -- <scratch cwd> <claude path> <session id> <log file>`
//!
//! Prints one line per helper event and answers every permission request with allow. Runs until
//! it is killed, or until the helper ends.

use app_lib::protocol::{HostCommand, HostEvent, PermissionMode};
use app_lib::{find_node, helper_dir, AgentHost, HelperEvent};
use serde_json::{json, Value};

const CHANNEL: &str = "probe";
const PROMPT: &str =
    "Run `ping -n 300 127.0.0.1` in the background with Bash's run_in_background, \
then also run `ping -n 300 127.0.0.1` in the foreground.";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [cwd, claude_path, session_id, log] = args.as_slice() else {
        eprintln!("usage: job_probe <scratch cwd> <claude path> <session id> <log file>");
        std::process::exit(2);
    };
    let node = find_node().expect("node is not on PATH");
    let (helper, events) =
        AgentHost::spawn(&helper_dir(None), &node, log.as_ref()).expect("spawn the helper");
    println!(
        "probe pid {} helper pid {}",
        std::process::id(),
        helper.pid()
    );

    let send = |cmd: HostCommand| helper.send(&cmd).expect("write to the helper");
    send(HostCommand::Open {
        channel_id: CHANNEL.into(),
        session_id: session_id.clone(),
        resume: false,
        cwd: cwd.clone(),
        permission_mode: PermissionMode::AcceptEdits,
        claude_path: claude_path.clone(),
        adapter: Default::default(),
        args: Vec::new(),
        env: Default::default(),
        remove_env: Vec::new(),
        model: None,
        disable_remote_control: false,
        lean_context: false,
        checkpoints: false,
    });
    send(HostCommand::Send {
        channel_id: CHANNEL.into(),
        uuid: "00000000-0000-4000-8000-000000000006".into(),
        text: PROMPT.into(),
        delivery: Default::default(),
    });

    for event in events.iter() {
        let HelperEvent::Event(event) = event else {
            break;
        };
        match &event {
            HostEvent::Permission {
                request_id,
                tool_name,
                input,
                ..
            } => {
                println!("permission {tool_name} {input} -> allow");
                send(HostCommand::Answer {
                    channel_id: CHANNEL.into(),
                    request_id: request_id.clone(),
                    result: json!({ "behavior": "allow", "updatedInput": input }),
                });
            }
            HostEvent::Sdk { message, .. } => println!("sdk {}", summary(message)),
            other => println!("{}", serde_json::to_string(other).unwrap_or_default()),
        }
    }
    println!("helper ended");
}

/// The message's type and subtype, and any tool call it makes.
fn summary(message: &Value) -> String {
    let field = |key: &str| message.get(key).and_then(Value::as_str).unwrap_or("");
    let mut out = format!("{} {}", field("type"), field("subtype"));
    let blocks = message
        .pointer("/message/content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten();
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("tool_use") {
            out.push_str(&format!(" tool_use {} {}", block["name"], block["input"]));
        }
    }
    out
}
