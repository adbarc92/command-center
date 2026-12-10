//! Who may use Remote Control: pairing codes, passkey challenges, action-bound re-checks, sign-in
//! tokens and the failure limits. Plain state with the time passed in, so every rule here is tested
//! without waiting.
//!
//! - **Pairing code:** 128 random bits, valid 5 minutes from when the desk shows it, single use. A
//!   second post of a code already in use cancels that pairing. The whole pairing, through the
//!   passkey's registration, must finish inside the same 5 minutes.
//! - **Challenge:** single use, valid 60 seconds.
//! - **Re-check challenge:** single use, valid 60 seconds, bound to the signed-in device's id and
//!   the SHA-256 digest of the exact action being authorized. Cannot be reused for another action,
//!   another card/answer, or another device.
//! - **Token:** 256 random bits, kept here only as its SHA-256. It ends after 15 minutes idle, 12
//!   hours after sign-in, when its device is revoked or Remote Control stops. One live connection
//!   per token: attaching a second ends the first.
//! - **Limits:** per source address, 5 failures in 10 minutes block it for an hour; 50 failures in
//!   an hour from all sources together turn Remote Control off.

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::time::{Duration, Instant};

use base64::Engine;
use sha2::{Digest, Sha256};
use tokio::sync::oneshot;
use webauthn_rs::prelude::{PasskeyAuthentication, PasskeyRegistration};

pub const CODE_LIFETIME: Duration = Duration::from_secs(5 * 60);
pub const CHALLENGE_LIFETIME: Duration = Duration::from_secs(60);
pub const TOKEN_IDLE: Duration = Duration::from_secs(15 * 60);
pub const TOKEN_MAX: Duration = Duration::from_secs(12 * 60 * 60);
pub const SOURCE_WINDOW: Duration = Duration::from_secs(10 * 60);
pub const SOURCE_MAX_FAILURES: usize = 5;
pub const SOURCE_BLOCK: Duration = Duration::from_secs(60 * 60);
pub const GLOBAL_WINDOW: Duration = Duration::from_secs(60 * 60);
pub const GLOBAL_MAX_FAILURES: usize = 50;
/// Sign-in challenges outstanding at once; the oldest goes first.
const MAX_CHALLENGES: usize = 16;
/// Re-check challenges outstanding at once; the oldest goes first.
const MAX_RECHECKS: usize = 32;

/// `n` random bytes from the OS.
pub fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).expect("the OS random source");
    bytes
}

pub fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn digest(s: &str) -> [u8; 32] {
    sha256_bytes(s.as_bytes())
}

// ── failure limits ─────────────────────────────────────────────────────────────

#[derive(Default)]
struct SourceRecord {
    failures: VecDeque<Instant>,
    blocked_until: Option<Instant>,
}

/// What counting a failure did.
#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Counted,
    /// This failure blocked its source for an hour.
    SourceBlocked,
    /// This failure was the 50th in an hour: Remote Control must turn off.
    Tripped,
}

#[derive(Default)]
pub struct Limits {
    sources: HashMap<IpAddr, SourceRecord>,
    global: VecDeque<Instant>,
    tripped: bool,
}

impl Limits {
    pub fn is_blocked(&mut self, source: IpAddr, now: Instant) -> bool {
        match self.sources.get_mut(&source) {
            Some(r) => match r.blocked_until {
                Some(until) if now < until => true,
                Some(_) => {
                    r.blocked_until = None;
                    false
                }
                None => false,
            },
            None => false,
        }
    }

    pub fn tripped(&self) -> bool {
        self.tripped
    }

    pub fn fail(&mut self, source: IpAddr, now: Instant) -> Outcome {
        let r = self.sources.entry(source).or_default();
        while r
            .failures
            .front()
            .is_some_and(|t| now.duration_since(*t) >= SOURCE_WINDOW)
        {
            r.failures.pop_front();
        }
        r.failures.push_back(now);
        let mut outcome = Outcome::Counted;
        if r.failures.len() >= SOURCE_MAX_FAILURES && r.blocked_until.is_none() {
            r.blocked_until = Some(now + SOURCE_BLOCK);
            r.failures.clear();
            outcome = Outcome::SourceBlocked;
        }
        while self
            .global
            .front()
            .is_some_and(|t| now.duration_since(*t) >= GLOBAL_WINDOW)
        {
            self.global.pop_front();
        }
        self.global.push_back(now);
        if self.global.len() >= GLOBAL_MAX_FAILURES && !self.tripped {
            self.tripped = true;
            return Outcome::Tripped;
        }
        // Old, unblocked sources are forgotten, so the map cannot grow without end.
        if self.sources.len() > 4096 {
            self.sources.retain(|_, r| {
                r.blocked_until.is_some_and(|u| now < u)
                    || r.failures
                        .back()
                        .is_some_and(|t| now.duration_since(*t) < SOURCE_WINDOW)
            });
        }
        outcome
    }
}

// ── pairing ────────────────────────────────────────────────────────────────────

/// Why a pairing step was refused.
#[derive(Debug, PartialEq, Eq)]
pub enum PairRefusal {
    /// No pairing code is open, or this is not it. Counts as a failure.
    WrongCode,
    /// The code is older than 5 minutes. Counts as a failure.
    Expired,
    /// A second post of a code already in use: the pairing is cancelled. Counts as a failure.
    SecondPost,
    /// The pairing id is not the open one's. Counts as a failure.
    WrongPairing,
    /// The desk refused, or has not answered yet.
    NotConfirmed,
    Refused,
}

pub enum PairState {
    /// Shown at the desk; no phone has posted it.
    Open,
    /// A phone posted it: waiting for the desk, then for the passkey.
    InUse {
        pairing: [u8; 32],
        name: String,
        confirmed: Option<bool>,
        registration: Option<PasskeyRegistration>,
    },
}

pub struct Pairing {
    code: [u8; 32],
    created: Instant,
    pub state: PairState,
}

/// What the phone gets back from posting the code.
pub struct Begun {
    pub pairing: String,
    pub comparison: String,
}

// ── re-checks ──────────────────────────────────────────────────────────────────

/// A single-use re-check challenge bound to one signed-in device and one exact action digest.
pub struct RecheckEntry {
    pub id_hash: [u8; 32],
    pub device_id: String,
    pub action_digest: [u8; 32],
    pub issued: Instant,
    pub state: PasskeyAuthentication,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RecheckRefusal {
    UnknownOrExpired,
    WrongDevice,
    WrongAction,
}

// ── sign-in tokens ─────────────────────────────────────────────────────────────

pub struct Session {
    pub device: String,
    issued: Instant,
    last_active: Instant,
    /// The live connection: its id and how to end it.
    conn: Option<(u64, oneshot::Sender<&'static str>)>,
}

/// Why a token was not accepted.
#[derive(Debug, PartialEq, Eq)]
pub enum TokenRefusal {
    Unknown,
    Expired,
}

// ── the whole state ────────────────────────────────────────────────────────────

#[derive(Default)]
pub struct Core {
    pub limits: Limits,
    pairing: Option<Pairing>,
    challenges: VecDeque<([u8; 32], Instant, PasskeyAuthentication)>,
    rechecks: VecDeque<RecheckEntry>,
    sessions: HashMap<[u8; 32], Session>,
}

impl Core {
    /// A new pairing code, replacing any open one. The code itself is returned once, for the QR
    /// code, and kept here only as its hash.
    pub fn start_pairing(&mut self, now: Instant) -> String {
        let code = b64(&random::<16>());
        self.pairing = Some(Pairing {
            code: digest(&code),
            created: now,
            state: PairState::Open,
        });
        code
    }

    pub fn cancel_pairing(&mut self) -> bool {
        self.pairing.take().is_some()
    }

    /// When the open pairing code expires, if one is open.
    pub fn pairing_expires(&self) -> Option<Instant> {
        self.pairing.as_ref().map(|p| p.created + CODE_LIFETIME)
    }

    /// A phone posts the code with its name.
    pub fn pair_begin(
        &mut self,
        code: &str,
        name: &str,
        now: Instant,
    ) -> Result<Begun, PairRefusal> {
        let Some(p) = self.pairing.as_mut() else {
            return Err(PairRefusal::WrongCode);
        };
        if p.code != digest(code) {
            return Err(PairRefusal::WrongCode);
        }
        if now.duration_since(p.created) >= CODE_LIFETIME {
            self.pairing = None;
            return Err(PairRefusal::Expired);
        }
        if matches!(p.state, PairState::InUse { .. }) {
            // Someone else posted it first, or this is a second phone: nobody pairs with it.
            self.pairing = None;
            return Err(PairRefusal::SecondPost);
        }
        let pairing = b64(&random::<16>());
        let n = u32::from_le_bytes(random::<4>()) % 1_000_000;
        let comparison = format!("{n:06}");
        p.state = PairState::InUse {
            pairing: digest(&pairing),
            name: name.to_owned(),
            confirmed: None,
            registration: None,
        };
        Ok(Begun {
            pairing,
            comparison,
        })
    }

    /// The open pairing, if `pairing` is its id and its code has not expired.
    fn in_use(&mut self, pairing: &str, now: Instant) -> Result<&mut Pairing, PairRefusal> {
        let expired = self
            .pairing
            .as_ref()
            .is_some_and(|p| now.duration_since(p.created) >= CODE_LIFETIME);
        if expired {
            self.pairing = None;
            return Err(PairRefusal::Expired);
        }
        match self.pairing.as_mut() {
            Some(p) if matches!(&p.state, PairState::InUse { pairing: id, .. } if *id == digest(pairing)) => {
                Ok(p)
            }
            _ => Err(PairRefusal::WrongPairing),
        }
    }

    /// The desk's answer to "Pair *name*?".
    pub fn pair_confirm(&mut self, pairing_hash: [u8; 32], yes: bool) {
        let Some(Pairing {
            state: PairState::InUse {
                pairing, confirmed, ..
            },
            ..
        }) = self.pairing.as_mut()
        else {
            return;
        };
        if *pairing != pairing_hash || confirmed.is_some() {
            return;
        }
        if yes {
            *confirmed = Some(true);
        } else {
            self.pairing = None;
        }
    }

    pub fn pairing_hash(pairing: &str) -> [u8; 32] {
        digest(pairing)
    }

    /// The desk's answer so far: `Ok(name)` once it said yes.
    pub fn pair_confirmed(&mut self, pairing: &str, now: Instant) -> Result<String, PairRefusal> {
        let p = self.in_use(pairing, now)?;
        match &p.state {
            PairState::InUse {
                confirmed: Some(true),
                name,
                ..
            } => Ok(name.clone()),
            PairState::InUse {
                confirmed: None, ..
            } => Err(PairRefusal::NotConfirmed),
            _ => Err(PairRefusal::Refused),
        }
    }

    /// Keep the registration state the passkey's answer will be checked against.
    pub fn pair_registering(
        &mut self,
        pairing: &str,
        registration: PasskeyRegistration,
        now: Instant,
    ) -> Result<(), PairRefusal> {
        let p = self.in_use(pairing, now)?;
        match &mut p.state {
            PairState::InUse {
                confirmed: Some(true),
                registration: slot @ None,
                ..
            } => {
                *slot = Some(registration);
                Ok(())
            }
            // Options are given once: a second request ends the pairing.
            _ => {
                self.pairing = None;
                Err(PairRefusal::Refused)
            }
        }
    }

    /// Take the registration state, ending the pairing whatever the passkey's answer turns out to
    /// be: the code is spent. The phone's name with it.
    pub fn pair_finish(
        &mut self,
        pairing: &str,
        now: Instant,
    ) -> Result<(String, PasskeyRegistration), PairRefusal> {
        self.in_use(pairing, now)?;
        match self.pairing.take().map(|p| p.state) {
            Some(PairState::InUse {
                name,
                registration: Some(r),
                ..
            }) => Ok((name, r)),
            _ => Err(PairRefusal::Refused),
        }
    }

    // ── sign-in challenges ─────────────────────────────────────────────────────

    pub fn add_challenge(&mut self, state: PasskeyAuthentication, now: Instant) -> String {
        self.challenges
            .retain(|(_, at, _)| now.duration_since(*at) < CHALLENGE_LIFETIME);
        while self.challenges.len() >= MAX_CHALLENGES {
            self.challenges.pop_front();
        }
        let id = b64(&random::<16>());
        self.challenges.push_back((digest(&id), now, state));
        id
    }

    /// Single use: the challenge is gone after this, whatever it returns.
    pub fn take_challenge(&mut self, id: &str, now: Instant) -> Option<PasskeyAuthentication> {
        let hash = digest(id);
        let at = self.challenges.iter().position(|(h, _, _)| *h == hash)?;
        let (_, issued, state) = self.challenges.remove(at)?;
        (now.duration_since(issued) < CHALLENGE_LIFETIME).then_some(state)
    }

    // ── action-bound re-check challenges ───────────────────────────────────────

    pub fn add_recheck(
        &mut self,
        device_id: String,
        action_digest: [u8; 32],
        state: PasskeyAuthentication,
        now: Instant,
    ) -> String {
        self.rechecks
            .retain(|entry| now.duration_since(entry.issued) < CHALLENGE_LIFETIME);
        while self.rechecks.len() >= MAX_RECHECKS {
            self.rechecks.pop_front();
        }
        let id = b64(&random::<16>());
        self.rechecks.push_back(RecheckEntry {
            id_hash: digest(&id),
            device_id,
            action_digest,
            issued: now,
            state,
        });
        id
    }

    /// Single use: always consumes the challenge if found, then verifies expiry, device id, and
    /// exact action digest.
    pub fn take_recheck(
        &mut self,
        id: &str,
        device_id: &str,
        action_digest: &[u8; 32],
        now: Instant,
    ) -> Result<PasskeyAuthentication, RecheckRefusal> {
        let hash = digest(id);
        let Some(at) = self.rechecks.iter().position(|e| e.id_hash == hash) else {
            return Err(RecheckRefusal::UnknownOrExpired);
        };
        let entry = self
            .rechecks
            .remove(at)
            .ok_or(RecheckRefusal::UnknownOrExpired)?;
        if now.duration_since(entry.issued) >= CHALLENGE_LIFETIME {
            return Err(RecheckRefusal::UnknownOrExpired);
        }
        if entry.device_id != device_id {
            return Err(RecheckRefusal::WrongDevice);
        }
        if entry.action_digest != *action_digest {
            return Err(RecheckRefusal::WrongAction);
        }
        Ok(entry.state)
    }

    // ── tokens ─────────────────────────────────────────────────────────────────

    pub fn issue(&mut self, device: &str, now: Instant) -> String {
        let token = b64(&random::<32>());
        self.sessions.insert(
            digest(&token),
            Session {
                device: device.to_owned(),
                issued: now,
                last_active: now,
                conn: None,
            },
        );
        token
    }

    fn live(session: &Session, now: Instant) -> bool {
        now.duration_since(session.last_active) < TOKEN_IDLE
            && now.duration_since(session.issued) < TOKEN_MAX
    }

    /// Attach a connection to a token, ending the one attached before. The token's device.
    pub fn attach(
        &mut self,
        token: &str,
        conn: u64,
        end: oneshot::Sender<&'static str>,
        now: Instant,
    ) -> Result<String, TokenRefusal> {
        let key = digest(token);
        let session = self.sessions.get_mut(&key).ok_or(TokenRefusal::Unknown)?;
        if !Self::live(session, now) {
            if let Some((_, old)) = self.sessions.remove(&key).and_then(|s| s.conn) {
                let _ = old.send("signed out");
            }
            return Err(TokenRefusal::Expired);
        }
        if let Some((_, old)) = session.conn.replace((conn, end)) {
            let _ = old.send("signed in on another connection");
        }
        session.last_active = now;
        Ok(session.device.clone())
    }

    /// A message on connection `conn`: the token stays alive, if it still is, and it is still this
    /// connection's. Its device and when it ends at the latest.
    pub fn touch(
        &mut self,
        token: &str,
        conn: u64,
        now: Instant,
    ) -> Result<(String, Instant), TokenRefusal> {
        let key = digest(token);
        let session = self.sessions.get_mut(&key).ok_or(TokenRefusal::Unknown)?;
        if session.conn.as_ref().map(|(c, _)| *c) != Some(conn) {
            return Err(TokenRefusal::Unknown);
        }
        if !Self::live(session, now) {
            self.sessions.remove(&key);
            return Err(TokenRefusal::Expired);
        }
        session.last_active = now;
        Ok((session.device.clone(), session.issued + TOKEN_MAX))
    }

    /// Whether connection `conn` may stay: its token is alive and still its own.
    pub fn still_live(&mut self, token: &str, conn: u64, now: Instant) -> bool {
        let key = digest(token);
        match self.sessions.get(&key) {
            Some(s) if s.conn.as_ref().map(|(c, _)| *c) == Some(conn) => {
                if Self::live(s, now) {
                    true
                } else {
                    self.sessions.remove(&key);
                    false
                }
            }
            _ => false,
        }
    }

    pub fn sign_out(&mut self, token: &str) {
        self.sessions.remove(&digest(token));
    }

    /// End every token of `device`, closing its connections and clearing its re-checks.
    pub fn end_device(&mut self, device: &str) {
        self.rechecks.retain(|e| e.device_id != device);
        self.sessions.retain(|_, s| {
            if s.device != device {
                return true;
            }
            if let Some((_, end)) = s.conn.take() {
                let _ = end.send("this device was revoked");
            }
            false
        });
    }

    /// End every token, closing every connection.
    pub fn end_all(&mut self, why: &'static str) {
        for (_, mut s) in self.sessions.drain() {
            if let Some((_, end)) = s.conn.take() {
                let _ = end.send(why);
            }
        }
        self.pairing = None;
        self.challenges.clear();
        self.rechecks.clear();
    }

    /// Forget expired tokens and challenges, closing their connections.
    pub fn sweep(&mut self, now: Instant) {
        self.challenges
            .retain(|(_, at, _)| now.duration_since(*at) < CHALLENGE_LIFETIME);
        self.rechecks
            .retain(|e| now.duration_since(e.issued) < CHALLENGE_LIFETIME);
        self.sessions.retain(|_, s| {
            if Self::live(s, now) {
                return true;
            }
            if let Some((_, end)) = s.conn.take() {
                let _ = end.send("signed out");
            }
            false
        });
    }

    /// Devices signed in now, for the desk.
    pub fn signed_in(&self) -> Vec<String> {
        let mut out: Vec<String> = self
            .sessions
            .values()
            .filter(|s| s.conn.is_some())
            .map(|s| s.device.clone())
            .collect();
        out.sort();
        out.dedup();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn five_failures_in_ten_minutes_block_a_source_for_an_hour() {
        let mut l = Limits::default();
        let t = Instant::now();
        let a = ip("100.64.0.9");
        for i in 0..4 {
            assert_eq!(l.fail(a, t + Duration::from_secs(i * 60)), Outcome::Counted);
        }
        assert!(!l.is_blocked(a, t + Duration::from_secs(300)));
        assert_eq!(
            l.fail(a, t + Duration::from_secs(300)),
            Outcome::SourceBlocked
        );
        assert!(l.is_blocked(a, t + Duration::from_secs(301)));
        assert!(!l.is_blocked(ip("100.64.0.10"), t + Duration::from_secs(301)));
        assert!(l.is_blocked(
            a,
            t + Duration::from_secs(300) + SOURCE_BLOCK - Duration::from_secs(1)
        ));
        assert!(!l.is_blocked(a, t + Duration::from_secs(300) + SOURCE_BLOCK));
    }

    #[test]
    fn failures_spread_over_more_than_ten_minutes_do_not_block() {
        let mut l = Limits::default();
        let t = Instant::now();
        let a = ip("100.64.0.9");
        for i in 0..20 {
            assert_eq!(
                l.fail(a, t + Duration::from_secs(i * 151)),
                Outcome::Counted,
                "{i}"
            );
        }
        assert!(!l.is_blocked(a, t + Duration::from_secs(20 * 151)));
    }

    #[test]
    fn fifty_failures_in_an_hour_from_all_sources_trip_the_switch() {
        let mut l = Limits::default();
        let t = Instant::now();
        for i in 0..49u64 {
            let source = ip(&format!("100.64.1.{i}"));
            assert_ne!(
                l.fail(source, t + Duration::from_secs(i * 60)),
                Outcome::Tripped
            );
        }
        assert!(!l.tripped());
        assert_eq!(
            l.fail(ip("100.64.2.1"), t + Duration::from_secs(49 * 60)),
            Outcome::Tripped
        );
        assert!(l.tripped());
        let mut l = Limits::default();
        for i in 0..100u64 {
            let source = ip(&format!("100.64.{}.{}", i / 200, i % 200));
            assert_ne!(
                l.fail(source, t + Duration::from_secs(i * 80)),
                Outcome::Tripped,
                "{i}"
            );
        }
    }

    #[test]
    fn a_pairing_code_works_once() {
        let mut c = Core::default();
        let t = Instant::now();
        let code = c.start_pairing(t);
        assert_eq!(code.len(), 22, "128 bits, base64url");
        assert_eq!(
            c.pair_begin("nope", "Phone", t).err(),
            Some(PairRefusal::WrongCode)
        );
        let begun = c.pair_begin(&code, "Phone", t).ok().unwrap();
        assert_eq!(begun.comparison.len(), 6);
        c.pair_confirm(Core::pairing_hash(&begun.pairing), true);
        assert_eq!(c.pair_confirmed(&begun.pairing, t).unwrap(), "Phone");
        assert!(
            c.pair_finish(&begun.pairing, t).is_err(),
            "no registration yet"
        );
        assert_eq!(
            c.pair_begin(&code, "Phone", t).err(),
            Some(PairRefusal::WrongCode)
        );
    }

    #[test]
    fn a_pairing_code_does_not_work_after_five_minutes() {
        let mut c = Core::default();
        let t = Instant::now();
        let code = c.start_pairing(t);
        let late = t + CODE_LIFETIME;
        assert_eq!(
            c.pair_begin(&code, "Phone", late).err(),
            Some(PairRefusal::Expired)
        );
        assert_eq!(
            c.pair_begin(&code, "Phone", t).err(),
            Some(PairRefusal::WrongCode)
        );
        let code = c.start_pairing(t);
        let begun = c
            .pair_begin(&code, "Phone", t + Duration::from_secs(10))
            .ok()
            .unwrap();
        c.pair_confirm(Core::pairing_hash(&begun.pairing), true);
        assert_eq!(
            c.pair_confirmed(&begun.pairing, late).err(),
            Some(PairRefusal::Expired)
        );
    }

    #[test]
    fn a_second_post_of_a_pairing_code_cancels_the_pairing() {
        let mut c = Core::default();
        let t = Instant::now();
        let code = c.start_pairing(t);
        let first = c.pair_begin(&code, "Onlooker", t).ok().unwrap();
        assert_eq!(
            c.pair_begin(&code, "Owner", t).err(),
            Some(PairRefusal::SecondPost)
        );
        c.pair_confirm(Core::pairing_hash(&first.pairing), true);
        assert_eq!(
            c.pair_confirmed(&first.pairing, t).err(),
            Some(PairRefusal::WrongPairing)
        );
        assert_eq!(
            c.pair_begin(&code, "Owner", t).err(),
            Some(PairRefusal::WrongCode)
        );
    }

    #[test]
    fn a_refused_pairing_ends() {
        let mut c = Core::default();
        let t = Instant::now();
        let code = c.start_pairing(t);
        let begun = c.pair_begin(&code, "Phone", t).ok().unwrap();
        assert_eq!(
            c.pair_confirmed(&begun.pairing, t).err(),
            Some(PairRefusal::NotConfirmed)
        );
        c.pair_confirm(Core::pairing_hash(&begun.pairing), false);
        assert!(c.pair_confirmed(&begun.pairing, t).is_err());
        assert!(c.pairing_expires().is_none());
    }

    #[test]
    fn tokens_end_after_fifteen_idle_minutes_or_twelve_hours() {
        let mut c = Core::default();
        let t = Instant::now();
        let token = c.issue("dev", t);
        let (tx, _rx) = oneshot::channel();
        assert_eq!(c.attach(&token, 1, tx, t).unwrap(), "dev");
        let mut now = t;
        while now < t + TOKEN_MAX - TOKEN_IDLE {
            now += TOKEN_IDLE - Duration::from_secs(1);
            assert!(c.touch(&token, 1, now).is_ok(), "{:?}", now - t);
        }
        assert_eq!(
            c.touch(&token, 1, t + TOKEN_MAX).err(),
            Some(TokenRefusal::Expired)
        );
        let token = c.issue("dev", t);
        let (tx, _rx) = oneshot::channel();
        c.attach(&token, 2, tx, t).unwrap();
        assert!(!c.still_live(&token, 2, t + TOKEN_IDLE));
        assert_eq!(
            c.touch(&token, 2, t + TOKEN_IDLE).err(),
            Some(TokenRefusal::Unknown)
        );
    }

    #[test]
    fn a_wrong_token_is_refused() {
        let mut c = Core::default();
        let t = Instant::now();
        c.issue("dev", t);
        let (tx, _rx) = oneshot::channel();
        assert_eq!(
            c.attach("not-a-token", 1, tx, t).err(),
            Some(TokenRefusal::Unknown)
        );
    }

    #[test]
    fn a_second_connection_with_a_token_ends_the_first() {
        let mut c = Core::default();
        let t = Instant::now();
        let token = c.issue("dev", t);
        let (tx1, mut rx1) = oneshot::channel();
        c.attach(&token, 1, tx1, t).unwrap();
        let (tx2, mut rx2) = oneshot::channel();
        c.attach(&token, 2, tx2, t).unwrap();
        assert!(
            rx1.try_recv().is_ok(),
            "the first connection is told to end"
        );
        assert!(rx2.try_recv().is_err());
        assert!(
            c.touch(&token, 1, t).is_err(),
            "the first connection's messages are refused"
        );
        assert!(c.touch(&token, 2, t).is_ok());
    }

    #[test]
    fn revoking_a_device_ends_its_tokens() {
        let mut c = Core::default();
        let t = Instant::now();
        let token = c.issue("dev", t);
        let other = c.issue("other", t);
        let (tx, mut rx) = oneshot::channel();
        c.attach(&token, 1, tx, t).unwrap();
        c.end_device("dev");
        assert!(rx.try_recv().is_ok());
        assert!(c.touch(&token, 1, t).is_err());
        let (tx, _rx) = oneshot::channel();
        assert!(c.attach(&other, 2, tx, t).is_ok());
    }
}
