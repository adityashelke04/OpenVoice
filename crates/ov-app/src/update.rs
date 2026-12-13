//! Finding, downloading and installing a new version.
//!
//! # The one request we make that nobody asked for
//!
//! Every other outbound request in OpenVoice is a model download the user chose
//! from a picker. This one is different in kind: nobody asks to be told about a
//! release, so it is the single place the local-first guarantee is deliberately
//! traded. ADR 0005 records the trade; this module is the implementation, and it
//! is written so the promise is visible in the code rather than only in prose.
//!
//! Three properties, all enforced here:
//!
//! - **Check, never install.** [`check`] resolves a version and stops.
//!   [`download`] and [`install`] only ever run from a command the user invoked
//!   by pressing a button. There is no path from "a newer version exists" to
//!   "it was applied".
//! - **Nothing rides along.** The request fetches a static, signed manifest. No
//!   identifier, no current-version histogram, no machine fingerprint — because
//!   there is nowhere in this code to put one.
//! - **Off means off.** [`spawn_schedule`] does not touch the network while the
//!   setting is false. Not "sends an opt-out flag": makes no request.
//!
//! # Why the signature matters more than the transport
//!
//! The installer is not code-signed, so Windows SmartScreen already warns about
//! it. An updater that merely downloaded an executable over HTTPS would be a
//! genuinely worse security position than the status quo, because the user would
//! stop seeing that warning while the app silently fetched code.
//!
//! So the artifact is verified against a minisign public key compiled into the
//! binary (`tauri.conf.json`, `plugins.updater.pubkey`). A tampered or
//! substituted update fails verification and is discarded. The private key is not
//! in this repository and never has been; it lives in the release workflow's
//! secrets. That check does not depend on trusting GitHub, TLS, or us.
//!
//! # Never over a dictation
//!
//! On Windows installing ends the process. [`Gate`] is what keeps that from
//! happening while somebody is speaking or their words are on the way.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::AppState;

/// How often an automatic check is made, after the first one.
const EVERY: Duration = Duration::from_secs(6 * 60 * 60);
/// How long after launch the first automatic check waits.
const FIRST: Duration = Duration::from_secs(30);
/// Time for a paste that has just finished to give the clipboard back, which
/// `ov-input` does on a one-second timer that process exit would cut off.
const CLIPBOARD_GRACE: Duration = Duration::from_millis(1500);

/// Keeps an install and a dictation from overlapping.
///
/// One lock holds both sides, so "nothing is running" and "nothing may start"
/// are a single step with no gap between them.
#[derive(Default)]
pub struct Gate(Mutex<GateState>);

#[derive(Default)]
struct GateState {
    /// The session machine is not idle.
    session: bool,
    /// Retries and pastes, which decode or insert outside the session machine.
    holds: u32,
    /// An installer is being launched; nothing new may start.
    closed: bool,
}

/// Released on drop. See [`Gate::hold`].
pub struct Hold<'a>(&'a Gate);

impl Drop for Hold<'_> {
    fn drop(&mut self) {
        self.0.state().holds -= 1;
    }
}

impl Gate {
    fn state(&self) -> MutexGuard<'_, GateState> {
        self.0.lock().expect("update gate")
    }

    /// Claim the gate for a press that may start a dictation. `false` means an
    /// install is under way and the press must be ignored.
    pub fn begin_session(&self) -> bool {
        let mut state = self.state();
        if !state.closed {
            state.session = true;
        }
        !state.closed
    }

    /// Record what the session machine says after handling an input.
    pub fn set_session(&self, busy: bool) {
        self.state().session = busy;
    }

    /// Claim the gate for work outside the session machine.
    pub fn hold(&self) -> Option<Hold<'_>> {
        let mut state = self.state();
        if state.closed {
            return None;
        }
        state.holds += 1;
        Some(Hold(self))
    }

    /// Shut the gate if nothing is running.
    fn close(&self) -> bool {
        let mut state = self.state();
        state.closed = !state.session && state.holds == 0;
        state.closed
    }

    fn open(&self) {
        self.state().closed = false;
    }
}

/// Where the update stands. Mirrored by the UI.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    #[default]
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Ready,
    Installing,
    Error,
}

/// The whole picture, as sent to the UI by every command and event.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    phase: Phase,
    current_version: String,
    /// The version offered, when one is.
    version: Option<String>,
    notes: Option<String>,
    /// Unix milliseconds of the last check that completed.
    last_checked: Option<u64>,
    downloaded: u64,
    total: Option<u64>,
    /// An install was asked for and is queued until dictation is idle.
    waiting: bool,
    /// The offered version is the one the user chose to skip.
    skipped: bool,
    /// Only set for actions the user started.
    error: Option<String>,
}

/// What survives a restart.
///
/// Its own file, not the settings document: that one is saved by the UI with
/// revisions, and a background check must not make the user's edit conflict.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Saved {
    last_checked: Option<u64>,
    skipped: Option<String>,
}

#[derive(Default)]
struct Inner {
    state: UpdateState,
    saved: Saved,
    path: PathBuf,
    update: Option<Update>,
    /// Signature of the release on offer, so a re-cut release is fetched again.
    signature: String,
    /// The downloaded installer, already verified.
    bytes: Option<Arc<Vec<u8>>>,
    installing: bool,
}

impl Inner {
    fn load(path: PathBuf) -> Self {
        // Missing or corrupt is not an error: both fields can be relearned.
        let saved: Saved = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let mut inner = Self {
            saved,
            path,
            ..Self::default()
        };
        inner.state.last_checked = inner.saved.last_checked;
        inner
    }

    fn save(&self) {
        let write = || -> std::io::Result<()> {
            if let Some(dir) = self.path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let tmp = self.path.with_extension("json.tmp");
            std::fs::write(&tmp, serde_json::to_vec(&self.saved)?)?;
            std::fs::rename(tmp, &self.path)
        };
        if let Err(error) = write() {
            tracing::warn!(%error, "could not save update state");
        }
    }

    fn busy(&self) -> bool {
        self.installing || self.state.phase == Phase::Downloading
    }

    /// Record a completed check. `offer` is version, notes and signature.
    /// Returns whether the UI should be told there is something new.
    fn checked(&mut self, offer: Option<(&str, Option<&str>, &str)>, now: u64) -> bool {
        self.saved.last_checked = Some(now);
        self.save();

        let signature = offer.map_or("", |o| o.2);
        if signature != self.signature {
            self.signature = signature.into();
            self.bytes = None;
            self.state.downloaded = 0;
            self.state.total = None;
        }
        let state = &mut self.state;
        state.last_checked = Some(now);
        state.error = None;
        state.version = offer.map(|o| o.0.into());
        state.notes = offer.and_then(|o| o.1.map(Into::into));
        state.skipped = offer.is_some() && state.version == self.saved.skipped;
        state.phase = match offer {
            None => Phase::UpToDate,
            Some(_) if self.bytes.is_some() => Phase::Ready,
            Some(_) => Phase::Available,
        };
        state.phase == Phase::Available && !state.skipped
    }

    fn skip(&mut self, version: String) {
        self.state.skipped = self.state.version.as_ref() == Some(&version);
        self.saved.skipped = Some(version);
        self.save();
    }

    fn fail(&mut self, error: String) {
        tracing::warn!(%error, "update failed");
        self.state.phase = Phase::Error;
        self.state.error = Some(error);
    }
}

/// The updater's state, owned by the app.
pub struct Updates {
    inner: Mutex<Inner>,
    /// Held across a check or a download, so two clicks, or a click and the
    /// schedule, never run two at once.
    op: tauri::async_runtime::Mutex<()>,
}

impl Updates {
    pub fn load(dir: &Path) -> Self {
        Self {
            inner: Mutex::new(Inner::load(dir.join("update.json"))),
            op: tauri::async_runtime::Mutex::new(()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().expect("updates")
    }

    pub fn skip(&self, version: String) {
        self.lock().skip(version);
    }
}

/// The current state, for the UI.
pub fn snapshot(app: &AppHandle) -> UpdateState {
    let mut state = app.state::<AppState>().updates.lock().state.clone();
    state.current_version = app.package_info().version.to_string();
    state
}

fn emit(app: &AppHandle, event: &str) {
    let _ = app.emit(event, snapshot(app));
}

async fn request(app: &AppHandle) -> Result<Option<Update>, String> {
    let exiting = app.clone();
    app.updater_builder()
        // Replaces the plugin's own hook, so `shutdown` must do its cleanup too.
        .on_before_exit(move || shutdown(&exiting))
        // A stalled connection must not hold `op` forever. These carry over to
        // the download; a total timeout would fail a slow but healthy one.
        .configure_client(|client| {
            client
                .connect_timeout(Duration::from_secs(30))
                .read_timeout(Duration::from_secs(60))
        })
        .build()
        .map_err(|e| format!("the updater is unavailable in this build: {e}"))?
        .check()
        .await
        .map_err(|e| e.to_string())
}

/// Ask whether a newer version exists.
///
/// A `manual` check reports its failure, because silence would be
/// indistinguishable from "you are up to date". An automatic one only logs:
/// offline is a normal state for this app.
pub async fn check(app: &AppHandle, manual: bool) -> UpdateState {
    let updates = &app.state::<AppState>().updates;
    if updates.lock().busy() {
        return snapshot(app);
    }
    let _op = updates.op.lock().await;
    let proceed = {
        let mut inner = updates.lock();
        let proceed = !inner.busy();
        if proceed && manual {
            inner.state.phase = Phase::Checking;
            inner.state.error = None;
        }
        proceed
    };
    if !proceed {
        return snapshot(app);
    }

    let result = request(app).await;

    let event = {
        let mut inner = updates.lock();
        match result {
            // An install was requested while we were asking; leave it be.
            _ if inner.installing => None,
            Ok(found) => {
                let offer = found
                    .as_ref()
                    .map(|u| (u.version.as_str(), u.body.as_deref(), u.signature.as_str()));
                let announce = inner.checked(offer, now_ms());
                inner.update = found;
                announce.then_some("update://available")
            }
            Err(e) if manual => {
                inner.fail(explain(&e));
                Some("update://error")
            }
            Err(e) => {
                tracing::debug!(reason = %e, "update check did not complete");
                None
            }
        }
    };
    if let Some(event) = event {
        emit(app, event);
    }
    snapshot(app)
}

/// Turn an updater failure into something worth reading.
///
/// The raw text is written for whoever wrote the plugin. "Could not fetch a valid
/// release JSON from the remote" describes an HTTP response; it does not tell
/// someone whether their app is broken, their network is down, or nothing has
/// been published yet — and the alarming reading is the wrong one, because by far
/// the most common cause is the last.
///
/// The detail is kept, after the explanation, so a real fault is still
/// diagnosable from a screenshot.
fn explain(raw: &str) -> String {
    let lower = raw.to_lowercase();
    // A missing or unparseable manifest is what a repository with no published
    // update feed returns, and it is indistinguishable from being offline
    // without inspecting the status code the plugin has already discarded.
    let benign = lower.contains("release json")
        || lower.contains("404")
        || lower.contains("not found")
        || lower.contains("status code")
        || lower.contains("dns")
        || lower.contains("connect")
        // What the plugin actually says with no network or no server.
        || lower.contains("error sending request");

    if benign {
        format!(
            "No update information was available. You may be offline, or no \
             release has been published yet — either way this copy keeps working. \
             ({raw})"
        )
    } else {
        format!("Could not check for updates: {raw}")
    }
}

/// Download the offered update and verify its signature.
///
/// The plugin checks the signature before returning the bytes, so nothing that
/// failed verification is ever kept.
pub async fn download(app: &AppHandle) -> Result<(), String> {
    let updates = &app.state::<AppState>().updates;
    let _op = updates.op.lock().await;
    let update = {
        let mut inner = updates.lock();
        if inner.installing {
            return Ok(());
        }
        if inner.bytes.is_some() {
            inner.state.phase = Phase::Ready;
            inner.state.error = None;
            None
        } else {
            let update = inner
                .update
                .clone()
                .ok_or("There is no update to download. Check for updates first.")?;
            inner.state.phase = Phase::Downloading;
            inner.state.error = None;
            inner.state.downloaded = 0;
            inner.state.total = None;
            Some(update)
        }
    };

    if let Some(update) = update {
        emit(app, "update://progress");
        let mut told = Instant::now();
        let result = update
            .download(
                |chunk, total| {
                    {
                        let mut inner = updates.lock();
                        inner.state.downloaded += chunk as u64;
                        inner.state.total = total;
                    }
                    if told.elapsed() >= Duration::from_millis(100) {
                        told = Instant::now();
                        emit(app, "update://progress");
                    }
                },
                || {},
            )
            .await;
        match result {
            Ok(bytes) => {
                let mut inner = updates.lock();
                inner.bytes = Some(Arc::new(bytes));
                inner.state.phase = Phase::Ready;
            }
            Err(e) => {
                let message = format!("Could not download the update: {e}");
                updates.lock().fail(message.clone());
                emit(app, "update://error");
                return Err(message);
            }
        }
    }
    emit(app, "update://ready");
    Ok(())
}

/// Install the downloaded update and restart, as soon as dictation is idle.
///
/// Returns once the request is accepted; a later failure arrives as
/// `update://error` and leaves the app running.
pub fn install(app: &AppHandle) -> Result<(), String> {
    let (update, bytes) = {
        let state = app.state::<AppState>();
        let mut inner = state.updates.lock();
        if inner.installing {
            return Ok(());
        }
        let (Some(update), Some(bytes)) = (inner.update.clone(), inner.bytes.clone()) else {
            return Err("Download the update before installing it.".into());
        };
        inner.installing = true;
        inner.state.phase = Phase::Ready;
        inner.state.error = None;
        (update, bytes)
    };

    let app = app.clone();
    std::thread::spawn(move || {
        let state = app.state::<AppState>();
        while !state.gate.close() {
            let was_waiting = std::mem::replace(&mut state.updates.lock().state.waiting, true);
            if !was_waiting {
                emit(&app, "update://ready");
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        {
            let mut inner = state.updates.lock();
            inner.state.waiting = false;
            inner.state.phase = Phase::Installing;
        }
        emit(&app, "update://ready");
        std::thread::sleep(CLIPBOARD_GRACE);

        tracing::info!(version = %update.version, "installing update");
        match update.install(bytes.as_slice()) {
            // Windows never gets here: the plugin exits the process itself.
            Ok(()) => app.restart(),
            Err(e) => {
                state.gate.open();
                {
                    let mut inner = state.updates.lock();
                    inner.installing = false;
                    inner.fail(format!("Could not install the update: {e}"));
                }
                emit(&app, "update://error");
            }
        }
    });
    Ok(())
}

/// Let go of everything before the process exits under the installer.
///
/// Runs only once the installer is unpacked and about to be launched, so a
/// failure before that point has torn nothing down.
fn shutdown(app: &AppHandle) {
    let state = app.state::<AppState>();
    if let Some(engine) = state.engine.lock().expect("engine").as_ref() {
        engine.shutdown();
    }
    // Waits out a settings save in progress; the write itself is atomic.
    drop(state.settings.get());
    if let Err(error) = state.store.flush() {
        tracing::warn!(%error, "could not flush history before updating");
    }
    app.cleanup_before_exit();
}

/// Whether an automatic check is owed. The setting is read by the caller on
/// every tick, so switching it off takes effect without a restart.
fn due(enabled: bool, last: Option<SystemTime>, now: SystemTime) -> bool {
    // A clock that moved backwards counts as due rather than stalling for years.
    enabled && last.is_none_or(|t| now.duration_since(t).map_or(true, |gap| gap >= EVERY))
}

/// Check shortly after launch and then periodically, while the user allows it.
pub fn spawn_schedule(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(FIRST);
        let mut last = None;
        loop {
            let settings = app.state::<AppState>().settings.get();
            // Unreadable settings might say "off", so they are treated as off.
            let enabled =
                settings.load_warning.is_none() && settings.config.updates.check_on_launch;
            // Wall-clock and polled: one long sleep would not count the time the
            // machine spent suspended.
            let now = SystemTime::now();
            if due(enabled, last, now) {
                last = Some(now);
                tauri::async_runtime::block_on(check(&app, false));
            }
            std::thread::sleep(Duration::from_secs(60));
        }
    });
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inner(name: &str) -> Inner {
        let path = std::env::temp_dir().join(format!("ov-update-{}-{name}", std::process::id()));
        let _ = std::fs::remove_file(&path);
        Inner::load(path)
    }

    fn offer(version: &'static str) -> Option<(&'static str, Option<&'static str>, &'static str)> {
        Some((version, Some("notes"), version))
    }

    #[test]
    fn checks_are_due_first_then_every_six_hours_and_never_when_off() {
        let start = UNIX_EPOCH + Duration::from_secs(1_000_000);
        assert!(!due(false, None, start));
        assert!(due(true, None, start));
        assert!(!due(
            true,
            Some(start),
            start + EVERY - Duration::from_secs(1)
        ));
        assert!(due(true, Some(start), start + EVERY));
        assert!(!due(false, Some(start), start + EVERY));
        assert!(due(true, Some(start), start - Duration::from_secs(1)));
    }

    #[test]
    fn a_skipped_version_stays_quiet_until_a_newer_one() {
        let mut i = inner("skip");
        assert!(i.checked(offer("2.0.0"), 1));
        i.skip("2.0.0".into());
        assert!(i.state.skipped);

        // Survives a restart.
        let mut i = Inner::load(i.path.clone());
        assert_eq!(i.state.last_checked, Some(1));
        assert!(!i.checked(offer("2.0.0"), 2));
        assert_eq!(i.state.phase, Phase::Available);
        assert!(i.state.skipped);

        assert!(i.checked(offer("2.1.0"), 3));
        assert!(!i.state.skipped);
        let _ = std::fs::remove_file(&i.path);
    }

    #[test]
    fn a_download_is_kept_only_while_the_same_release_is_offered() {
        let mut i = inner("keep");
        i.checked(offer("2.0.0"), 1);
        i.bytes = Some(Arc::new(vec![1]));
        assert!(!i.checked(offer("2.0.0"), 2));
        assert_eq!(i.state.phase, Phase::Ready);

        assert!(i.checked(offer("2.1.0"), 3));
        assert!(i.bytes.is_none());

        // A release that was pulled must not be installed from memory.
        i.bytes = Some(Arc::new(vec![1]));
        assert!(!i.checked(None, 4));
        assert!(i.bytes.is_none());
        assert_eq!(i.state.phase, Phase::UpToDate);
        assert_eq!(i.state.version, None);
        let _ = std::fs::remove_file(&i.path);
    }

    #[test]
    fn a_corrupt_state_file_is_ignored() {
        let path = inner("corrupt").path;
        std::fs::write(&path, b"{not json").unwrap();
        let i = Inner::load(path);
        assert_eq!(i.saved.last_checked, None);
        assert_eq!(i.saved.skipped, None);
        let _ = std::fs::remove_file(&i.path);
    }

    #[test]
    fn an_install_waits_for_idle_and_then_blocks_new_work() {
        let gate = Gate::default();
        assert!(gate.begin_session());
        assert!(!gate.close(), "closed over a dictation");
        gate.set_session(false);

        let paste = gate.hold().expect("open");
        assert!(!gate.close(), "closed over a paste");
        drop(paste);

        assert!(gate.close());
        assert!(!gate.begin_session());
        assert!(gate.hold().is_none());

        // A failed install leaves the app usable.
        gate.open();
        assert!(gate.begin_session());
    }

    #[test]
    fn a_missing_manifest_reads_as_ordinary_rather_than_broken() {
        // The exact string a repository with no published update feed produces.
        let msg = explain("Could not fetch a valid release JSON from the remote");
        assert!(
            msg.starts_with("No update information was available"),
            "{msg}"
        );
    }

    #[test]
    fn being_offline_reads_the_same_way() {
        assert!(explain("failed to connect to host").starts_with("No update information"));
        assert!(
            explain("error sending request for url (https://example.com)")
                .starts_with("No update information")
        );
    }

    #[test]
    fn the_original_text_is_always_kept_for_diagnosis() {
        // A screenshot has to remain enough to debug from.
        assert!(explain("some novel failure").contains("some novel failure"));
        assert!(explain("404 not found").contains("404 not found"));
    }

    #[test]
    fn an_unrecognised_failure_is_not_dressed_up_as_routine() {
        let msg = explain("signature verification failed");
        assert!(msg.starts_with("Could not check for updates"), "{msg}");
    }
}
