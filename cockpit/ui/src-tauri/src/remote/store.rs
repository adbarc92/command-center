//! What Remote Control keeps on disk, in `<data>/remote/`, and nowhere else.
//!
//! - `settings.json`: the switch, the name, address and port, the certificate's two files, and
//!   push preferences.
//! - `devices.json`: the paired phones, each with its passkey's public half.
//! - `push.json`: Web Push subscriptions per paired device (never contains agent text).
//! - `remote.log`: one line per pairing, sign-in, refusal and change: time, device, action. Never a
//!   token, a code or message text.
//!
//! None of it is in `config.json`, which the webview can write whole (`config_set`): nothing the
//! webview sends can turn Remote Control on or add a device. The folder is the user's alone
//! (`perms`). Reading never writes, and an unreadable file is an error, not the defaults.

use std::io::Write;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use webauthn_rs::prelude::{Passkey, Uuid};

use super::perms;

pub const SETTINGS: &str = "settings.json";
pub const DEVICES: &str = "devices.json";
pub const PUSH: &str = "push.json";
pub const LOG: &str = "remote.log";
/// A device not used for this long is revoked by itself.
pub const UNUSED_LIMIT_SECS: u64 = 30 * 24 * 60 * 60;
/// The log is cut back to its newer half past this size.
const LOG_MAX_BYTES: u64 = 512 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub enabled: bool,
    pub name: String,
    pub address: String,
    pub port: u16,
    pub cert_path: String,
    pub key_path: String,
    /// The one WebAuthn user every phone's passkey is made for.
    pub user_handle: Uuid,
    /// Whether Web Push lock-screen text may include project folder names (off by default).
    #[serde(default)]
    pub push_project_names: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    /// As the phone named itself: at most 40 characters, no control characters.
    pub name: String,
    /// Seconds since 1970.
    pub paired_at: u64,
    pub last_used: u64,
    /// The passkey may be copied to other devices of the phone maker's account (WebAuthn BE).
    pub synced: bool,
    /// It has been (WebAuthn BS).
    pub backed_up: bool,
    pub passkey: Passkey,
}

/// What the desk's Settings and paired-devices screen show of a device.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView {
    pub id: String,
    pub name: String,
    pub paired_at: u64,
    pub last_used: u64,
    pub synced: bool,
}

impl Device {
    pub fn view(&self) -> DeviceView {
        DeviceView {
            id: self.id.clone(),
            name: self.name.clone(),
            paired_at: self.paired_at,
            last_used: self.last_used,
            synced: self.synced,
        }
    }
}

/// A paired device's Web Push subscription (RFC 8291).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PushSubscription {
    pub device_id: String,
    pub endpoint: String,
    /// Base64url-encoded 65-byte uncompressed P-256 public key.
    pub p256dh: String,
    /// Base64url-encoded 16-byte authentication secret.
    pub auth: String,
}

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// `<data>/remote`, made the user's alone.
#[derive(Clone)]
pub struct Store {
    dir: PathBuf,
}

impl Store {
    pub fn open(dir: PathBuf) -> Result<Self, String> {
        perms::make_user_only_dir(&dir)?;
        Ok(Store { dir })
    }

    #[cfg(test)]
    pub fn dir(&self) -> &std::path::Path {
        &self.dir
    }

    fn read_json<T: for<'de> Deserialize<'de>>(&self, file: &str) -> Result<Option<T>, String> {
        let path = self.dir.join(file);
        match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|e| format!("{} cannot be read: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("cannot read {}: {e}", path.display())),
        }
    }

    fn write_json<T: Serialize>(&self, file: &str, value: &T) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
        perms::write_private(&self.dir.join(file), &bytes)
    }

    pub fn settings(&self) -> Result<Option<Settings>, String> {
        self.read_json(SETTINGS)
    }

    pub fn save_settings(&self, settings: &Settings) -> Result<(), String> {
        self.write_json(SETTINGS, settings)
    }

    /// Turn the switch off, keeping the rest.
    pub fn turn_off(&self) -> Result<(), String> {
        if let Some(mut s) = self.settings()? {
            if s.enabled {
                s.enabled = false;
                self.save_settings(&s)?;
            }
        }
        Ok(())
    }

    pub fn devices(&self) -> Result<Vec<Device>, String> {
        Ok(self.read_json(DEVICES)?.unwrap_or_default())
    }

    pub fn save_devices(&self, devices: &[Device]) -> Result<(), String> {
        self.write_json(DEVICES, &devices)
    }

    pub fn push_subscriptions(&self) -> Result<Vec<PushSubscription>, String> {
        Ok(self.read_json(PUSH)?.unwrap_or_default())
    }

    pub fn save_push_subscriptions(&self, subs: &[PushSubscription]) -> Result<(), String> {
        self.write_json(PUSH, &subs)
    }

    pub fn upsert_push_subscription(&self, sub: PushSubscription) -> Result<(), String> {
        let mut subs = self.push_subscriptions()?;
        subs.retain(|s| s.device_id != sub.device_id);
        subs.push(sub);
        self.save_push_subscriptions(&subs)
    }

    pub fn remove_push_subscription(&self, device_id: &str) -> Result<(), String> {
        let mut subs = self.push_subscriptions()?;
        let before = subs.len();
        subs.retain(|s| s.device_id != device_id);
        if subs.len() != before {
            self.save_push_subscriptions(&subs)?;
        }
        Ok(())
    }

    /// Revoke the devices unused for 30 days. Their ids and names.
    pub fn prune_unused(&self, now: u64) -> Result<Vec<(String, String)>, String> {
        let devices = self.devices()?;
        let (keep, gone): (Vec<_>, Vec<_>) = devices
            .into_iter()
            .partition(|d| now.saturating_sub(d.last_used.max(d.paired_at)) < UNUSED_LIMIT_SECS);
        if !gone.is_empty() {
            self.save_devices(&keep)?;
            for d in &gone {
                let _ = self.remove_push_subscription(&d.id);
            }
        }
        Ok(gone.into_iter().map(|d| (d.id, d.name)).collect())
    }

    /// One line in `remote.log`. Fields are made single-line; callers never pass a token, a code
    /// or message text.
    pub fn log(&self, device: &str, action: &str) {
        let path = self.dir.join(LOG);
        if std::fs::metadata(&path).is_ok_and(|m| m.len() > LOG_MAX_BYTES) {
            if let Ok(text) = std::fs::read_to_string(&path) {
                let half = text.len() / 2;
                let cut = text.as_bytes()[half..]
                    .iter()
                    .position(|&b| b == b'\n')
                    .map_or(text.len(), |i| half + i + 1);
                let _ = perms::write_private(&path, &text.as_bytes()[cut..]);
            }
        }
        let line = format!(
            "{}\t{}\t{}\n",
            now_secs(),
            one_line(if device.is_empty() { "-" } else { device }),
            one_line(action)
        );
        let file = if path.exists() {
            std::fs::OpenOptions::new().append(true).open(&path)
        } else {
            perms::write_private(&path, b"")
                .and_then(|()| {
                    std::fs::OpenOptions::new()
                        .append(true)
                        .open(&path)
                        .map_err(|e| e.to_string())
                })
                .map_err(std::io::Error::other)
        };
        if let Ok(mut file) = file {
            let _ = file.write_all(line.as_bytes());
        }
    }

    /// The log's last `n` lines, newest last.
    pub fn log_tail(&self, n: usize) -> Vec<String> {
        let text = std::fs::read_to_string(self.dir.join(LOG)).unwrap_or_default();
        let lines: Vec<&str> = text.lines().collect();
        lines[lines.len().saturating_sub(n)..]
            .iter()
            .map(|l| (*l).to_owned())
            .collect()
    }
}

/// Tabs, line breaks and other control characters become spaces.
pub fn one_line(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

/// A phone's name for itself: trimmed, control characters dropped, at most 40 characters.
pub fn device_name(raw: &str) -> Result<String, String> {
    let name: String = raw.chars().filter(|c| !c.is_control()).collect();
    let name = name.trim();
    if name.is_empty() {
        return Err("name the phone".into());
    }
    if name.chars().count() > 40 {
        return Err("a phone's name has at most 40 characters".into());
    }
    Ok(name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings() -> Settings {
        Settings {
            enabled: true,
            name: "desk.example.ts.net".into(),
            address: "100.64.0.2".into(),
            port: 8743,
            cert_path: "c.pem".into(),
            key_path: "k.pem".into(),
            user_handle: Uuid::from_bytes([7; 16]),
            push_project_names: false,
        }
    }

    #[test]
    fn settings_round_trip_and_turn_off() {
        let store = Store::open(perms::tmp_dir("store").join("remote")).unwrap();
        assert_eq!(store.settings().unwrap(), None);
        store.save_settings(&settings()).unwrap();
        assert_eq!(store.settings().unwrap(), Some(settings()));
        store.turn_off().unwrap();
        assert!(!store.settings().unwrap().unwrap().enabled);
        assert!(store.devices().unwrap().is_empty());
    }

    #[test]
    fn an_unreadable_settings_file_is_an_error_not_the_defaults() {
        let store = Store::open(perms::tmp_dir("store-bad").join("remote")).unwrap();
        std::fs::write(store.dir().join(SETTINGS), b"{nope").unwrap();
        assert!(store.settings().is_err());
    }

    /// `config_set` writes `config.json` in the config folder, whole, from what the webview sends.
    /// Whatever it holds, Remote Control's switch and devices are read only from `<data>/remote`.
    #[test]
    fn config_set_cannot_change_the_switch_or_the_devices() {
        let root = perms::tmp_dir("store-config");
        let store = Store::open(root.join("remote")).unwrap();
        let mut off = settings();
        off.enabled = false;
        store.save_settings(&off).unwrap();
        let mut config = crate::config::AppConfig::default();
        config.extra.insert(
            "remoteControl".into(),
            serde_json::json!({"enabled": true, "devices": [{"id": "x", "name": "intruder"}]}),
        );
        config
            .extra
            .insert("enabled".into(), serde_json::json!(true));
        crate::config::save_to(&root, &config).unwrap();
        assert!(!store.settings().unwrap().unwrap().enabled);
        assert!(store.devices().unwrap().is_empty());
        let config_code = include_str!("../config.rs");
        assert!(
            !config_code.contains("remote"),
            "config.rs must not touch Remote Control"
        );
    }

    #[test]
    fn the_log_is_one_line_per_entry() {
        let store = Store::open(perms::tmp_dir("store-log").join("remote")).unwrap();
        store.log("Pixel\nfake line", "signed in");
        store.log("", "refused: wrong Host");
        let tail = store.log_tail(10);
        assert_eq!(tail.len(), 2);
        assert!(
            tail[0].ends_with("\tPixel fake line\tsigned in"),
            "{}",
            tail[0]
        );
        assert!(tail[1].ends_with("\t-\trefused: wrong Host"));
        assert!(!perms::open_to_others(&store.dir().join(LOG)).unwrap());
    }

    #[test]
    fn device_names() {
        assert_eq!(device_name("  My phone\u{7} ").unwrap(), "My phone");
        assert!(device_name("  ").is_err());
        assert!(device_name(&"x".repeat(41)).is_err());
        assert_eq!(device_name(&"é".repeat(40)).unwrap().chars().count(), 40);
    }
}
