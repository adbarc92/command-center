//! Handing a task to an AI backend: the [`AiLauncher`] seam, a loopback-only ConversationService
//! client, and the `llm-worker` command line.

use std::fmt;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const CREATE_PATH: &str = "/product.v1.ConversationService/CreateConversation";
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_RESPONSE_BYTES: u64 = 256 * 1024;
const BAD_RESPONSE: &str = "malformed response from the conversation service";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiLaunchRequest {
    pub task_id: String,
    pub title: String,
    pub prompt: String,
    pub tags: Vec<String>,
    pub model: String,
    pub project_id: Option<String>,
    pub resume_conversation_id: Option<String>,
    pub repo: Option<String>,
    pub role: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiLaunchResult {
    pub backend: String,
    pub conversation_id: Option<String>,
    pub worker_job_id: Option<String>,
    pub summary: String,
}

pub trait AiLauncher: Send + Sync {
    fn launch(&self, req: &AiLaunchRequest) -> Result<AiLaunchResult, String>;
}

/// `addr` as an IP literal and port on this machine; host names and other IPs are refused.
pub fn validate_loopback_address(addr: &str) -> Result<SocketAddr, String> {
    let parsed: SocketAddr = addr
        .trim()
        .parse()
        .map_err(|_| "expected a loopback IP and port, such as 127.0.0.1:41234".to_string())?;
    if parsed.ip().is_loopback() && parsed.port() != 0 {
        Ok(parsed)
    } else {
        Err("only loopback addresses are allowed".into())
    }
}

pub fn build_conversation_request(
    title: &str,
    prompt: &str,
    tags: &[&str],
    model: &str,
    project_id: Option<&str>,
) -> Value {
    let mut req = json!({
        "title": title,
        "prompt": [{ "text": prompt }],
        "tags": tags,
        "model": model,
    });
    if let Some(id) = project_id {
        req["projectId"] = json!(id);
    }
    req
}

/// The local ConversationService. Its CSRF token is sent only in the request header: never in
/// errors, logs or `Debug` output.
pub struct ConversationServiceClient {
    addr: SocketAddr,
    csrf_token: String,
}

impl fmt::Debug for ConversationServiceClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConversationServiceClient")
            .field("addr", &self.addr)
            .finish_non_exhaustive()
    }
}

impl ConversationServiceClient {
    pub fn new(addr: &str, csrf_token: &str) -> Result<Self, String> {
        let addr = validate_loopback_address(addr)?;
        let token = csrf_token.trim();
        if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("the conversation service CSRF token is missing or malformed".into());
        }
        Ok(Self {
            addr,
            csrf_token: token.to_string(),
        })
    }

    /// From `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`.
    pub fn from_env() -> Result<Self, String> {
        let var = |name: &str| std::env::var(name).map_err(|_| format!("{name} is not set"));
        Self::new(
            &var("ANTIGRAVITY_LS_ADDRESS")?,
            &var("ANTIGRAVITY_CSRF_TOKEN")?,
        )
    }

    /// One bounded HTTP/1.1 exchange. Only 2xx is accepted, so redirects are never followed.
    fn post(&self, path: &str, body: &[u8]) -> Result<Vec<u8>, String> {
        let io = |e: std::io::Error| format!("conversation service: {e}");
        let mut stream = TcpStream::connect_timeout(&self.addr, IO_TIMEOUT).map_err(io)?;
        stream.set_read_timeout(Some(IO_TIMEOUT)).map_err(io)?;
        stream.set_write_timeout(Some(IO_TIMEOUT)).map_err(io)?;
        let (host, token, len) = (self.addr, &self.csrf_token, body.len());
        let head = format!(
            "POST {path} HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\n\
             Connect-Protocol-Version: 1\r\nx-antigravity-csrf-token: {token}\r\n\
             Content-Length: {len}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(head.as_bytes()).map_err(io)?;
        stream.write_all(body).map_err(io)?;
        let mut raw = Vec::new();
        let mut limited = stream.take(MAX_RESPONSE_BYTES + 1);
        limited.read_to_end(&mut raw).map_err(io)?;
        if raw.len() as u64 > MAX_RESPONSE_BYTES {
            return Err("conversation service response is over 256 KiB".into());
        }
        response_body(&raw)
    }
}

impl AiLauncher for ConversationServiceClient {
    fn launch(&self, req: &AiLaunchRequest) -> Result<AiLaunchResult, String> {
        let tags: Vec<&str> = req.tags.iter().map(String::as_str).collect();
        let mut body = build_conversation_request(
            &req.title,
            &req.prompt,
            &tags,
            &req.model,
            req.project_id.as_deref(),
        );
        if let Some(id) = &req.resume_conversation_id {
            body["resumeConversationId"] = json!(id);
        }
        let bytes = serde_json::to_vec(&body).map_err(|e| e.to_string())?;
        let reply = self.post(CREATE_PATH, &bytes)?;
        let reply: Value = serde_json::from_slice(&reply).map_err(|_| BAD_RESPONSE)?;
        let id = reply
            .get("conversationId")
            .or_else(|| reply.pointer("/conversation/id"))
            .and_then(Value::as_str);
        Ok(AiLaunchResult {
            backend: "conversation-service".into(),
            conversation_id: id.map(str::to_string),
            worker_job_id: None,
            summary: format!("Started {}", req.title),
        })
    }
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

fn response_body(raw: &[u8]) -> Result<Vec<u8>, String> {
    let split = find(raw, b"\r\n\r\n").ok_or(BAD_RESPONSE)?;
    let head = std::str::from_utf8(&raw[..split]).map_err(|_| BAD_RESPONSE)?;
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let status: u16 = status_line
        .split(' ')
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or(BAD_RESPONSE)?;
    if !(200..300).contains(&status) {
        return Err(format!("conversation service answered HTTP {status}"));
    }
    let body = &raw[split + 4..];
    if lines.any(is_chunked) {
        dechunk(body)
    } else {
        Ok(body.to_vec())
    }
}

fn is_chunked(header: &str) -> bool {
    header.split_once(':').is_some_and(|(name, value)| {
        name.trim().eq_ignore_ascii_case("transfer-encoding")
            && value.to_ascii_lowercase().contains("chunked")
    })
}

fn dechunk(mut rest: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let line_end = find(rest, b"\r\n").ok_or(BAD_RESPONSE)?;
        let line = std::str::from_utf8(&rest[..line_end]).map_err(|_| BAD_RESPONSE)?;
        let size_hex = line.split(';').next().unwrap_or_default().trim();
        let size = usize::from_str_radix(size_hex, 16).map_err(|_| BAD_RESPONSE)?;
        rest = &rest[line_end + 2..];
        if size == 0 {
            return Ok(out);
        }
        out.extend_from_slice(rest.get(..size).ok_or(BAD_RESPONSE)?);
        rest = rest.get(size + 2..).ok_or(BAD_RESPONSE)?;
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LlmWorkerCommandSpec {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
}

impl LlmWorkerCommandSpec {
    /// `llm-worker run --role <role> --fallback --cwd <cwd> --prompt-file <file>`; never
    /// `--use-api-key`.
    pub fn build(role: &str, cwd: &Path, prompt_file: &Path) -> Self {
        let cwd_arg = cwd.display().to_string();
        let prompt_arg = prompt_file.display().to_string();
        let args = [
            "run",
            "--role",
            role,
            "--fallback",
            "--cwd",
            &cwd_arg,
            "--prompt-file",
            &prompt_arg,
        ];
        Self {
            program: "llm-worker".into(),
            args: args.iter().map(ToString::to_string).collect(),
            cwd: cwd.to_path_buf(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn responses_are_bounded_to_2xx_and_dechunked() {
        let plain = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}";
        assert_eq!(response_body(plain).unwrap(), b"{}");
        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n";
        assert_eq!(response_body(chunked).unwrap(), b"{}");
        let redirect = b"HTTP/1.1 302 Found\r\nLocation: http://example.com/\r\n\r\n";
        assert!(response_body(redirect).is_err());
    }

    #[test]
    fn debug_output_never_shows_the_token() {
        let client = ConversationServiceClient::new("127.0.0.1:41234", "CANARY_TOKEN").unwrap();
        assert!(!format!("{client:?}").contains("CANARY_TOKEN"));
    }
}
