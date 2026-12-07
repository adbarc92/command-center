//! Remote Control (R1): an endpoint in the app's own process that a paired phone reaches over the
//! operator's private network. Spec: `docs/superpowers/specs/remote-control-design.md`.
//!
//! Off by default. Settings → Remote Control → Turn on asks for the host name, the address and
//! port, and the certificate's two files, and shows a native confirmation before anything is
//! saved; the switch and the devices live in `<data>/remote/` (`store`), never in `config.json`.
//! Turning it off, the failure limit, or Quit stops the listener; starting the app with the switch
//! on starts it again. In R1 a signed-in phone can only ask "who am I": no session is reachable.

mod auth;
mod net;
mod perms;
mod server;
mod store;
mod tls;

use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::sync::{oneshot, watch};
use webauthn_rs::prelude::Uuid;

use server::{Desk, Remote, ServeOptions};
use store::{DeviceView, Settings, Store};

/// Sent to the page whenever what Settings shows of Remote Control changes.
pub const CHANGED_EVENT: &str = "remote://changed";

struct Running {
    /// Which start this is, so a late report from an endpoint already replaced stops nothing.
    generation: u64,
    remote: Arc<Remote>,
    stop: watch::Sender<bool>,
    not_after: u64,
}

/// Tauri-managed: the endpoint while it runs, and why it is not running when it should be.
#[derive(Default)]
pub struct RemoteControl {
    generation: std::sync::atomic::AtomicU64,
    running: Mutex<Option<Running>>,
    problem: Mutex<Option<String>>,
    /// The pairing link shown at the desk, while it is open.
    pairing: Mutex<Option<(String, Instant)>>,
}

fn store_of(app: &AppHandle) -> Result<Store, String> {
    let dir: PathBuf = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve the data directory: {e}"))?
        .join("remote");
    Store::open(dir)
}

struct TauriDesk(AppHandle, u64);

impl Desk for TauriDesk {
    fn confirm_pairing(&self, name: String, comparison: String, reply: oneshot::Sender<bool>) {
        let mut dialog = self
            .0
            .dialog()
            .message(format!(
                "Pair “{name}” with Vantage?\n\nComparison code: {comparison}\n\nThe phone \
                 shows the same code. Refuse if your phone shows no code or a different one."
            ))
            .title("Pair a phone")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Pair".to_owned(),
                "Refuse".to_owned(),
            ));
        if let Some(window) = crate::tray::main_window(&self.0) {
            dialog = dialog.parent(&window);
        }
        dialog.show(move |yes| {
            let _ = reply.send(yes);
        });
    }

    fn changed(&self) {
        let _ = self.0.emit(CHANGED_EVENT, ());
    }

    fn notify(&self, text: &str) {
        use tauri_plugin_notification::NotificationExt;
        let _ = self
            .0
            .notification()
            .builder()
            .title("Vantage Remote Control")
            .body(text)
            .show();
    }

    fn stopped(&self, why: String) {
        let control = self.0.state::<RemoteControl>();
        let current = control
            .running
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|r| r.generation == self.1);
        if current {
            stop_running(&control);
            *control.problem.lock().unwrap() = Some(why);
        }
        self.changed();
    }
}

fn stop_running(control: &RemoteControl) {
    if let Some(running) = control.running.lock().unwrap().take() {
        running
            .remote
            .core
            .lock()
            .unwrap()
            .end_all("Remote Control was turned off");
        let _ = running.stop.send(true);
    }
    *control.pairing.lock().unwrap() = None;
}

/// Start the endpoint from saved settings. Every check is made again: the address must still be
/// the desk's and private, the key file closed to others, the certificate valid for the name.
async fn start(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let control = app.state::<RemoteControl>();
    stop_running(&control);
    let store = store_of(app)?;
    let name = net::check_name(&settings.name)?;
    let address: IpAddr = settings
        .address
        .parse()
        .map_err(|_| format!("{} is not an address", settings.address))?;
    let own = net::own_addresses();
    let block = net::check_bind(address, &own)?;
    if settings.port == 0 {
        return Err("choose a port".into());
    }
    let cert = tls::load(
        settings.cert_path.as_ref(),
        settings.key_path.as_ref(),
        &name,
    )?;
    let endpoint = net::Endpoint {
        name,
        port: settings.port,
    };
    let generation = control
        .generation
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1;
    let remote = Arc::new(Remote::new(
        endpoint,
        store,
        Arc::new(TauriDesk(app.clone(), generation)),
        settings.user_handle,
    )?);
    let listener = tokio::net::TcpListener::bind(SocketAddr::new(address, settings.port))
        .await
        .map_err(|e| format!("cannot listen on {address}:{}: {e}", settings.port))?;
    let (stop, stopped) = watch::channel(false);
    let options = ServeOptions {
        tls: Some(tokio_rustls::TlsAcceptor::from(cert.config)),
        policy: net::SourcePolicy::new(block, own),
        address: Some(address),
        not_after: Some(cert.not_after),
    };
    remote.housekeeping();
    remote.store.log(
        "",
        &format!(
            "listening on {address}:{} for {}",
            settings.port,
            remote.endpoint.origin()
        ),
    );
    tauri::async_runtime::spawn(server::serve(
        listener,
        Arc::clone(&remote),
        options,
        stopped,
    ));
    *control.running.lock().unwrap() = Some(Running {
        generation,
        remote,
        stop,
        not_after: cert.not_after,
    });
    *control.problem.lock().unwrap() = None;
    Ok(())
}

/// At app start: when the switch is on, start the endpoint. A failure is shown in Settings.
pub fn start_if_on(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let settings = match store_of(&app).and_then(|s| s.settings()) {
            Ok(Some(settings)) if settings.enabled => settings,
            Ok(_) => return,
            Err(e) => {
                *app.state::<RemoteControl>().problem.lock().unwrap() = Some(e);
                return;
            }
        };
        if let Err(e) = start(&app, &settings).await {
            log::warn!("remote control: not started: {e}");
            *app.state::<RemoteControl>().problem.lock().unwrap() = Some(e);
        }
    });
}

/// At Quit: stop the endpoint. The switch stays as it is.
pub fn stop_at_quit(app: &AppHandle) {
    if let Some(control) = app.try_state::<RemoteControl>() {
        stop_running(&control);
    }
}

// ── commands ───────────────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pairing {
    url: String,
    qr_svg: String,
    expires_in_seconds: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    enabled: bool,
    listening: bool,
    problem: Option<String>,
    name: Option<String>,
    address: Option<String>,
    port: Option<u16>,
    cert_path: Option<String>,
    key_path: Option<String>,
    /// Seconds since 1970, while listening.
    cert_expires: Option<u64>,
    cert_expires_soon: bool,
    devices: Vec<DeviceView>,
    signed_in: Vec<String>,
    pairing: Option<Pairing>,
    /// The desk's addresses Remote Control could listen on.
    addresses: Vec<String>,
    log: Vec<String>,
}

fn status(app: &AppHandle) -> Result<Status, String> {
    let control = app.state::<RemoteControl>();
    let store = store_of(app)?;
    let settings = store.settings()?;
    let running = control.running.lock().unwrap();
    let (signed_in, cert_expires, pairing) = match running.as_ref() {
        Some(r) => {
            let core = r.remote.core.lock().unwrap();
            let pairing = core.pairing_expires().and_then(|expires| {
                let (url, _) = control.pairing.lock().unwrap().clone()?;
                let left = expires.saturating_duration_since(Instant::now()).as_secs();
                (left > 0).then(|| Pairing {
                    qr_svg: qr_svg(&url),
                    url,
                    expires_in_seconds: left,
                })
            });
            (core.signed_in(), Some(r.not_after), pairing)
        }
        None => (Vec::new(), None, None),
    };
    let devices = store.devices()?;
    let names = |ids: Vec<String>| {
        ids.iter()
            .filter_map(|id| devices.iter().find(|d| &d.id == id).map(|d| d.name.clone()))
            .collect()
    };
    let now = store::now_secs();
    let problem = control.problem.lock().unwrap().clone();
    Ok(Status {
        enabled: settings.as_ref().is_some_and(|s| s.enabled),
        listening: running.is_some(),
        problem,
        name: settings.as_ref().map(|s| s.name.clone()),
        address: settings.as_ref().map(|s| s.address.clone()),
        port: settings.as_ref().map(|s| s.port),
        cert_path: settings.as_ref().map(|s| s.cert_path.clone()),
        key_path: settings.as_ref().map(|s| s.key_path.clone()),
        cert_expires,
        cert_expires_soon: cert_expires
            .is_some_and(|t| t.saturating_sub(now) < tls::EXPIRY_WARNING.as_secs()),
        signed_in: names(signed_in),
        devices: devices.iter().map(|d| d.view()).collect(),
        pairing,
        addresses: net::bindable(&net::own_addresses())
            .into_iter()
            .map(|a| a.to_string())
            .collect(),
        log: store.log_tail(20),
    })
}

fn qr_svg(url: &str) -> String {
    use qrcode::render::svg;
    qrcode::QrCode::new(url.as_bytes())
        .map(|code| {
            code.render::<svg::Color>()
                .min_dimensions(200, 200)
                .quiet_zone(true)
                .build()
        })
        .unwrap_or_default()
}

/// A native yes/no question, answered off the event loop.
async fn confirm(app: &AppHandle, title: &str, message: String, yes: &str) -> bool {
    let (tx, rx) = oneshot::channel();
    let mut dialog = app
        .dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            yes.to_owned(),
            "Cancel".to_owned(),
        ));
    if let Some(window) = crate::tray::main_window(app) {
        dialog = dialog.parent(&window);
    }
    dialog.show(move |answer| {
        let _ = tx.send(answer);
    });
    rx.await.unwrap_or(false)
}

/// `remote_status {} -> Status`
#[tauri::command]
pub async fn remote_status(app: AppHandle) -> Result<Status, String> {
    status(&app)
}

/// `remote_turn_on { name, address, port } -> Status`: the operator picks the certificate and key
/// files here, then confirms natively. Nothing is saved before that confirmation.
#[tauri::command]
pub async fn remote_turn_on(
    app: AppHandle,
    name: String,
    address: String,
    port: u16,
) -> Result<Status, String> {
    let name = net::check_name(&name)?;
    let ip: IpAddr = address
        .trim()
        .parse()
        .map_err(|_| format!("{address} is not an address"))?;
    net::check_bind(ip, &net::own_addresses())?;
    if port == 0 {
        return Err("choose a port".into());
    }
    let pick = |title: &str| {
        let mut picker = app
            .dialog()
            .file()
            .set_title(title)
            .add_filter("PEM", &["pem", "crt", "key"]);
        if let Some(window) = crate::tray::main_window(&app) {
            picker = picker.set_parent(&window);
        }
        picker.blocking_pick_file().and_then(|p| p.into_path().ok())
    };
    let Some(cert_path) = pick(&format!("The certificate for {name}")) else {
        return status(&app);
    };
    let Some(key_path) = pick(&format!("The private key for {name}")) else {
        return status(&app);
    };
    // Checked before asking, so the question is only asked of something that would work.
    tls::load(&cert_path, &key_path, &name)?;
    let store = store_of(&app)?;
    let previous = store.settings()?;
    let origin = net::Endpoint {
        name: name.clone(),
        port,
    }
    .origin();
    let yes = confirm(
        &app,
        "Turn on Remote Control?",
        format!(
            "Vantage will listen at {origin} on {ip}, for phones you pair at this desk.\n\n\
             Certificate: {}\nKey: {}",
            cert_path.display(),
            key_path.display()
        ),
        "Turn on",
    )
    .await;
    if !yes {
        return status(&app);
    }
    let settings = Settings {
        enabled: true,
        name,
        address: ip.to_string(),
        port,
        cert_path: cert_path.to_string_lossy().into_owned(),
        key_path: key_path.to_string_lossy().into_owned(),
        user_handle: previous
            .map(|p| p.user_handle)
            .unwrap_or_else(|| Uuid::from_bytes(auth::random::<16>())),
    };
    store.save_settings(&settings)?;
    store.log("", "turned on at the desk");
    if let Err(e) = start(&app, &settings).await {
        *app.state::<RemoteControl>().problem.lock().unwrap() = Some(e.clone());
        return Err(e);
    }
    status(&app)
}

/// `remote_turn_off {} -> Status`, after a native confirmation.
#[tauri::command]
pub async fn remote_turn_off(app: AppHandle) -> Result<Status, String> {
    let yes = confirm(
        &app,
        "Turn off Remote Control?",
        "Signed-in phones are signed out, and no phone can reach Vantage until you turn it on \
         again here."
            .into(),
        "Turn off",
    )
    .await;
    if yes {
        let store = store_of(&app)?;
        store.turn_off()?;
        store.log("", "turned off at the desk");
        let control = app.state::<RemoteControl>();
        stop_running(&control);
        *control.problem.lock().unwrap() = None;
    }
    status(&app)
}

/// `remote_pair_start {} -> Status`: a new one-time pairing code, shown as a QR code.
#[tauri::command]
pub async fn remote_pair_start(app: AppHandle) -> Result<Status, String> {
    {
        let control = app.state::<RemoteControl>();
        let running = control.running.lock().unwrap();
        let Some(running) = running.as_ref() else {
            return Err("turn Remote Control on first".into());
        };
        let code = running
            .remote
            .core
            .lock()
            .unwrap()
            .start_pairing(Instant::now());
        // The code goes after `#`, so the phone never sends it in a request line.
        let url = format!("{}/#pair={code}", running.remote.endpoint.origin());
        *control.pairing.lock().unwrap() = Some((url, Instant::now()));
        running.remote.store.log("", "pairing code shown");
    }
    status(&app)
}

/// `remote_pair_cancel {} -> Status`
#[tauri::command]
pub async fn remote_pair_cancel(app: AppHandle) -> Result<Status, String> {
    {
        let control = app.state::<RemoteControl>();
        if let Some(running) = control.running.lock().unwrap().as_ref() {
            running.remote.core.lock().unwrap().cancel_pairing();
        }
        *control.pairing.lock().unwrap() = None;
    }
    status(&app)
}

/// `remote_device_revoke { id } -> Status`, after a native confirmation. Its sign-ins end at once.
#[tauri::command]
pub async fn remote_device_revoke(app: AppHandle, id: String) -> Result<Status, String> {
    let store = store_of(&app)?;
    let Some(device) = store.devices()?.into_iter().find(|d| d.id == id) else {
        return status(&app);
    };
    let yes = confirm(
        &app,
        "Revoke this phone?",
        format!(
            "“{}” will be signed out and can no longer sign in. To use it again, pair it again.",
            device.name
        ),
        "Revoke",
    )
    .await;
    if yes {
        let devices: Vec<_> = store
            .devices()?
            .into_iter()
            .filter(|d| d.id != id)
            .collect();
        store.save_devices(&devices)?;
        store.log(&device.name, "revoked at the desk");
        if let Some(running) = app
            .state::<RemoteControl>()
            .running
            .lock()
            .unwrap()
            .as_ref()
        {
            running.remote.end_device(&id);
        }
    }
    status(&app)
}
