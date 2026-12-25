//! ADR 0016. The private server owns its SQLite database and receives
//! CONSTELLATION_BIND=127.0.0.1:port and CONSTELLATION_TOKEN via its environment.
//! Only typed views cross the UI boundary. No HTTP error bodies or credentials do.

use crate::task_brain::privacy::classify_privacy;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use std::net::{Ipv4Addr, TcpListener};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use zeroize::Zeroizing;

#[derive(Debug, Clone, Serialize)]
pub struct SidecarHealth {
    pub online: bool,
    pub url: Option<String>,
    pub detail: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ConstellationEffortView {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub starving: bool,
    #[serde(default)]
    pub active_ai: bool,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct ConstellationViewSnapshot {
    pub online: bool,
    pub efforts: Vec<ConstellationEffortView>,
    pub starving_count: usize,
    pub active_ai_count: usize,
}

/// Async route handlers should call these methods from spawn_blocking.
pub trait ConstellationClient: Send + Sync {
    fn health(&self) -> SidecarHealth;
    fn constellation_snapshot(&self) -> ConstellationViewSnapshot;
    fn capture(&self, text: &str) -> Result<(), String>;
    fn complete_item(&self, item_id: &str) -> Result<(), String>;
}

pub struct DegradedConstellationClient {
    detail: String,
}

impl DegradedConstellationClient {
    pub fn new(detail: impl Into<String>) -> Self {
        Self {
            detail: detail.into(),
        }
    }
}

impl ConstellationClient for DegradedConstellationClient {
    fn health(&self) -> SidecarHealth {
        SidecarHealth {
            online: false,
            url: None,
            detail: self.detail.clone(),
        }
    }

    fn constellation_snapshot(&self) -> ConstellationViewSnapshot {
        ConstellationViewSnapshot::default()
    }

    fn capture(&self, _: &str) -> Result<(), String> {
        Err(self.detail.clone())
    }

    fn complete_item(&self, _: &str) -> Result<(), String> {
        Err(self.detail.clone())
    }
}

pub struct SidecarProcess {
    child: Mutex<Child>,
    #[cfg(windows)]
    job: crate::agent_host::job::Job,
}

impl SidecarProcess {
    /// Call once at app startup. The last client reference owns shutdown.
    pub fn start() -> Arc<dyn ConstellationClient> {
        match Self::launch() {
            Ok(client) => Arc::new(client),
            Err(detail) => Arc::new(DegradedConstellationClient::new(detail)),
        }
    }

    fn launch() -> Result<LoopbackConstellationClient, &'static str> {
        let binary = match std::env::var_os("VANTAGE_CONSTELLATION_BIN") {
            Some(path) => PathBuf::from(path),
            None => std::env::current_exe()
                .map_err(|_| "Cannot locate the Vantage executable")?
                .with_file_name(format!(
                    "constellation-server{}",
                    std::env::consts::EXE_SUFFIX
                )),
        };
        let binary = binary
            .canonicalize()
            .ok()
            .filter(|p| p.is_file())
            .ok_or("constellation-server binary not found")?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .map_err(|_| "Cannot reserve a loopback port")?;
        let addr = listener
            .local_addr()
            .map_err(|_| "Cannot read loopback address")?;
        let mut secret = Zeroizing::new([0u8; 32]);
        getrandom::fill(&mut *secret).map_err(|_| "Cannot generate a sidecar token")?;
        let mut client = LoopbackConstellationClient::new(
            addr.port(),
            URL_SAFE_NO_PAD.encode(secret.as_slice()),
        )?;
        let mut command = Command::new(binary);
        command
            .env("CONSTELLATION_BIND", addr.to_string())
            .env("CONSTELLATION_TOKEN", client.token.as_str())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        let job = {
            use std::os::windows::process::CommandExt;
            command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
            crate::agent_host::job::Job::new().map_err(|_| "Cannot create sidecar job")?
        };
        drop(listener);
        let child = command
            .spawn()
            .map_err(|_| "Cannot start constellation-server")?;
        let process = Self {
            child: Mutex::new(child),
            #[cfg(windows)]
            job,
        };
        #[cfg(windows)]
        {
            let guard = process.child.lock().map_err(|_| "Sidecar unavailable")?;
            process
                .job
                .assign(&guard)
                .map_err(|_| "Cannot assign sidecar job")?;
        }
        client.process = Some(process);
        Ok(client)
    }
}

impl Drop for SidecarProcess {
    fn drop(&mut self) {
        let child = self.child.get_mut().unwrap_or_else(|e| e.into_inner());
        let _ = child.kill();
        let _ = child.wait();
    }
}

struct SidecarRequest {
    path: &'static str,
    body: Option<String>,
    reply: mpsc::SyncSender<Result<Vec<u8>, &'static str>>,
}

struct PooledTransport {
    tx: Mutex<Option<mpsc::SyncSender<SidecarRequest>>>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl PooledTransport {
    fn start(url: String, token: Zeroizing<String>) -> Result<Self, &'static str> {
        const OFFLINE: &str = "Constellation unavailable";
        let (tx, rx) = mpsc::sync_channel::<SidecarRequest>(16);
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), &'static str>>(1);
        let handle = std::thread::Builder::new()
            .name("constellation-sidecar-http".into())
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(rt) => rt,
                    Err(_) => {
                        let _ = ready_tx.send(Err(OFFLINE));
                        return;
                    }
                };
                let http = match reqwest::Client::builder()
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(Duration::from_secs(3))
                    .pool_max_idle_per_host(2)
                    .build()
                {
                    Ok(c) => c,
                    Err(_) => {
                        let _ = ready_tx.send(Err(OFFLINE));
                        return;
                    }
                };
                let _ = ready_tx.send(Ok(()));
                while let Ok(req) = rx.recv() {
                    let result = runtime.block_on(async {
                        let full_url = format!("{url}{}", req.path);
                        let builder = match req.body {
                            None => http.get(full_url),
                            Some(json_body) => http
                                .post(full_url)
                                .header(reqwest::header::CONTENT_TYPE, "application/json")
                                .body(json_body),
                        };
                        let mut response = builder
                            .bearer_auth(token.as_str())
                            .send()
                            .await
                            .map_err(|_| OFFLINE)?;
                        if !response.status().is_success() {
                            return Err(OFFLINE);
                        }
                        let mut bytes = Vec::new();
                        while let Some(chunk) = response.chunk().await.map_err(|_| OFFLINE)? {
                            if bytes.len() + chunk.len() > 1024 * 1024 {
                                return Err("Sidecar response too large");
                            }
                            bytes.extend_from_slice(&chunk);
                        }
                        Ok(bytes)
                    });
                    let _ = req.reply.send(result);
                }
            })
            .map_err(|_| OFFLINE)?;
        match ready_rx.recv() {
            Ok(Ok(())) => Ok(Self {
                tx: Mutex::new(Some(tx)),
                worker: Mutex::new(Some(handle)),
            }),
            _ => {
                let _ = handle.join();
                Err(OFFLINE)
            }
        }
    }

    fn send(&self, path: &'static str, body: Option<String>) -> Result<Vec<u8>, &'static str> {
        const OFFLINE: &str = "Constellation unavailable";
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        {
            let guard = self.tx.lock().map_err(|_| OFFLINE)?;
            let Some(tx) = guard.as_ref() else {
                return Err(OFFLINE);
            };
            tx.send(SidecarRequest {
                path,
                body,
                reply: reply_tx,
            })
            .map_err(|_| OFFLINE)?;
        }
        reply_rx.recv().map_err(|_| OFFLINE)?
    }
}

impl Drop for PooledTransport {
    fn drop(&mut self) {
        if let Ok(mut tx) = self.tx.lock() {
            tx.take();
        }
        if let Ok(mut worker) = self.worker.lock() {
            if let Some(handle) = worker.take() {
                let _ = handle.join();
            }
        }
    }
}

pub struct LoopbackConstellationClient {
    url: String,
    token: Zeroizing<String>,
    transport: PooledTransport,
    process: Option<SidecarProcess>,
}

impl LoopbackConstellationClient {
    /// Accept only a port so callers cannot redirect requests to another host.
    pub fn new(port: u16, token: String) -> Result<Self, &'static str> {
        if port == 0 || token.trim().is_empty() {
            return Err("Missing sidecar port or token");
        }
        let url = format!("http://127.0.0.1:{port}");
        let token = Zeroizing::new(token);
        let transport = PooledTransport::start(url.clone(), token.clone())?;
        Ok(Self {
            url,
            token,
            transport,
            process: None,
        })
    }

    fn request(
        &self,
        path: &'static str,
        body: Option<serde_json::Value>,
    ) -> Result<Vec<u8>, String> {
        const OFFLINE: &str = "Constellation unavailable";
        if let Some(process) = &self.process {
            let mut child = process.child.lock().map_err(|_| OFFLINE)?;
            if child.try_wait().map_err(|_| OFFLINE)?.is_some() {
                return Err(OFFLINE.into());
            }
        }
        self.transport
            .send(path, body.map(|v| v.to_string()))
            .map_err(str::to_owned)
    }
}

impl ConstellationClient for LoopbackConstellationClient {
    fn health(&self) -> SidecarHealth {
        let result = self.request("/health", None);
        SidecarHealth {
            online: result.is_ok(),
            url: Some(self.url.clone()),
            detail: result.map(|_| "Online".into()).unwrap_or_else(|err| err),
        }
    }

    fn constellation_snapshot(&self) -> ConstellationViewSnapshot {
        let Some(mut snapshot) = self
            .request("/api/constellation", None)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<ConstellationViewSnapshot>(&bytes).ok())
            .filter(|view| view.online)
        else {
            return ConstellationViewSnapshot::default();
        };
        snapshot.efforts.retain(|effort| {
            [&effort.id, &effort.title, &effort.status]
                .into_iter()
                .all(|field| {
                    !field.contains(self.token.as_str()) && !classify_privacy(field).blocked
                })
        });
        snapshot
    }

    fn capture(&self, text: &str) -> Result<(), String> {
        if text.trim().is_empty() || classify_privacy(text).blocked {
            return Err("Capture refused".into());
        }
        self.request("/api/capture", Some(serde_json::json!({ "text": text })))
            .map(|_| ())
    }

    fn complete_item(&self, item_id: &str) -> Result<(), String> {
        if item_id.trim().is_empty() || classify_privacy(item_id).blocked {
            return Err("Invalid item id".into());
        }
        self.request(
            "/api/complete",
            Some(serde_json::json!({ "item_id": item_id })),
        )
        .map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::Request,
        response::{IntoResponse, Redirect},
        Router,
    };
    use serde_json::json;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn authenticated_loopback_projects_safe_efforts_and_posts_json() {
        let server = Router::new().fallback(|req: Request| async move {
            assert_eq!(req.headers()["authorization"], "Bearer test-session");
            let (parts, body) = req.into_parts();
            let bytes = axum::body::to_bytes(body, 4096).await.unwrap();
            match (parts.method.as_str(), parts.uri.path()) {
                ("GET", "/health") => json!({"online": true}),
                ("GET", "/api/constellation") => json!({
                    "online": true, "starving_count": 1, "active_ai_count": 0,
                    "efforts": [
                        {"id": "e1", "title": "Ship the prototype", "starving": true, "internal": "hidden"},
                        {"id": "e2", "title": "Bearer abcdefghijklmnopqrstuvwxyz0123"},
                        {"id": "e3", "title": "token test-session"}
                    ]
                }),
                ("POST", "/api/capture") => {
                    assert_eq!(serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(), json!({"text": "Buy tea"}));
                    json!({})
                }
                ("POST", "/api/complete") => {
                    assert_eq!(serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(), json!({"item_id": "i-1"}));
                    json!({})
                }
                _ => panic!("unexpected sidecar request"),
            }.to_string()
        });
        let client = serve(server).await;
        assert!(client.health().online);
        let view = client.constellation_snapshot();
        assert!(view.online);
        assert_eq!(view.efforts.len(), 1);
        assert_eq!(view.efforts[0].id, "e1");
        assert!(!serde_json::to_string(&view).unwrap().contains("hidden"));
        client.capture("Buy tea").unwrap();
        client.complete_item("i-1").unwrap();
        assert_eq!(
            client
                .capture("Bearer abcdefghijklmnopqrstuvwxyz0123")
                .unwrap_err(),
            "Capture refused"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn refuses_redirects_and_invalid_snapshots() {
        let server = Router::new().fallback(|req: Request| async move {
            if req.uri().path() == "/health" {
                Redirect::temporary("/other").into_response()
            } else {
                "not json".into_response()
            }
        });
        let client = serve(server).await;
        assert!(!client.health().online);
        assert!(!client.constellation_snapshot().online);
    }

    async fn serve(server: Router) -> LoopbackConstellationClient {
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
        LoopbackConstellationClient::new(port, "test-session".into()).unwrap()
    }
}
