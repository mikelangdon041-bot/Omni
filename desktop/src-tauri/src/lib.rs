// Omni Recorder — a tray app whose entire job is to remove the clicks between
// "this meeting is starting" and a recording that is running.
//
// The web app can already do all of this, but starting a recording there means
// opening a tab, ticking consent, and getting through a screen-share picker
// where the "share system audio" checkbox is easy to miss and silently costs
// you the far end of the call. Here it is one hotkey, and the audio devices
// were decided once in Settings.
//
// The shape of it:
//   hotkey / tray / window  ->  toggle()
//   toggle() start          ->  audio::Recorder writing an MP3
//   toggle() stop           ->  upload, transcribe, capture, open the meeting
//
// Everything long-running happens off the UI thread and reports back by
// emitting `status` events, which is the only thing the window renders.

// Public so the examples can exercise these on their own, without a window:
// `probe` checks a machine's audio devices, `e2e` runs a recording all the way
// through a real deployment. Both are how this app gets tested at all, given
// the alternative is starting a meeting.
pub mod audio;
pub mod auth;
pub mod omni;
mod session;
mod settings;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;

// Ctrl+Shift+R starts a meeting; this starts a piece of writing. Fixed rather
// than a Settings field like the recording hotkey — the recording one earns
// that because missing it costs you a meeting, this one only saves a few
// clicks either way. Easy to promote later if it turns out to matter.
//
// Ctrl+Shift+W specifically is a bad choice: it is "close window" in Firefox
// and several editors including this one, so it is already claimed
// system-wide on a normal dev machine before this app ever starts. Verified
// by hand — RegisterHotKey for Ctrl+Shift+W failed with
// ERROR_HOTKEY_ALREADY_REGISTERED here; Ctrl+Alt+W did not.
const COMPOSE_HOTKEY: &str = "Ctrl+Alt+W";

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    /// Signed out, or no Omni address yet.
    Setup,
    Idle,
    Recording,
    /// Uploading, transcribing, writing the notes.
    Working,
    Done,
    Error,
}

#[derive(Clone, Serialize)]
pub struct Status {
    phase: Phase,
    message: String,
    /// 0-100 while working; ignored otherwise.
    percent: u32,
    seconds: u64,
    /// Peak level 0-100 while recording, for the meter.
    level: u32,
    /// How long the recording has heard nothing. Shown so the window can say
    /// what the app is about to do rather than surprising you with it.
    quiet_seconds: u64,
    signed_in: bool,
    username: String,
    omni_url: String,
    hotkey: String,
    capture_mic: bool,
    capture_system: bool,
    keep_audio: bool,
    keep_transcript: bool,
    open_when_done: bool,
    start_at_login: bool,
    mic_device_id: String,
    system_device_id: String,
    stop_when_silent_minutes: u32,
    stop_when_screen_off: bool,
    long_recording_hours: u32,
    long_recording_repeat_minutes: u32,
    /// URL of the last finished meeting, so "Open it" works after the fact.
    last_meeting: String,
    /// Editable from the window at any point between the hotkey starting a
    /// recording and the notes actually being written — typed early, typed
    /// while it uploads, or left blank for the AI to name it instead.
    title: String,
    /// Who the meeting was with and what it was about — two folders rather
    /// than one, because a meeting is usually both (Priya, and a 1:1) and
    /// having to choose meant the topic folders only ever collected the
    /// meetings with nobody attached. Either can be left empty; both empty
    /// means Uncategorized, which still saves, with a reminder to file it
    /// shown on the web app's list. Chosen from the same window and in the
    /// same window of time as the title.
    person_folder_id: String,
    topic_folder_id: String,
    /// The folders' names, so the window can show what is selected without
    /// asking the server what those ids mean.
    person_folder_name: String,
    topic_folder_name: String,
    /// Recordings found on disk that never became meetings — the app was
    /// killed, the machine restarted, or an upload failed. Offered back rather
    /// than left in a folder nobody would think to look in.
    orphans: Vec<Orphan>,
}

#[derive(Clone, Serialize)]
pub struct Orphan {
    path: String,
    /// "23 May, 14:05" — enough to recognise which meeting it was.
    when: String,
    /// Rounded minutes, so a stray two-second file is obviously not a meeting.
    minutes: u64,
}

/// What a failed save leaves beside the mp3 so that retrying it is free.
///
/// Transcribing is the slow, paid half of turning a recording into a meeting,
/// and it has always already succeeded by the time the save itself can fail —
/// a deployment that has drifted behind the database, a dropped connection, a
/// session that expired while the upload ran. Without this, "Send it to Omni"
/// pays to transcribe the same forty-five minutes a second time.
///
/// Held only for a recording that has not become a meeting yet, and deleted
/// the moment one does, so this is a retry buffer rather than a kept
/// transcript — what gets stored server-side is still off by default.
#[derive(Serialize, Deserialize)]
struct Held {
    transcript: String,
    /// Where the uploaded audio landed, when keeping the audio is on. Empty
    /// otherwise, and re-sent as it is so a retry re-uploads nothing either.
    audio_path: String,
}

fn held_path(audio: &std::path::Path) -> PathBuf {
    // ".pending.json", so the extension is "json" and `find_orphans` — which
    // only counts mp3s — never mistakes one of these for a recording.
    audio.with_extension("pending.json")
}

fn read_held(audio: &std::path::Path) -> Option<Held> {
    let text = std::fs::read_to_string(held_path(audio)).ok()?;
    let held: Held = serde_json::from_str(&text).ok()?;
    (!held.transcript.trim().is_empty()).then_some(held)
}

fn write_held(audio: &std::path::Path, transcript: &str, audio_path: &str) {
    let held = Held {
        transcript: transcript.to_string(),
        audio_path: audio_path.to_string(),
    };
    if let Ok(text) = serde_json::to_string(&held) {
        let _ = std::fs::write(held_path(audio), text);
    }
}

/// Drop a recording and anything held for it. Always both: a transcript left
/// behind after its mp3 is gone would be a meeting's contents sitting in a
/// folder with nothing left to send it with.
fn forget_recording(audio: &std::path::Path) {
    let _ = std::fs::remove_file(audio);
    let _ = std::fs::remove_file(held_path(audio));
}

/// Whether a scan is allowed to tidy up after itself as it goes.
enum Stubs {
    /// Delete the tiny files that are a start which never got anywhere.
    Prune,
    /// Leave every file alone. Used the moment a save fails: that path tells
    /// you on screen that the recording is kept, and a recording of about a
    /// second is exactly the size the prune rule would delete out from under
    /// that promise.
    Keep,
}

/// Anything left in the recordings folder is by definition unfinished: a
/// recording is deleted the moment its meeting exists.
fn find_orphans(app: &AppHandle, stubs: Stubs) -> Vec<Orphan> {
    let dir = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("recordings");
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };

    // A recording still being made or still being sent is not lost. With a
    // meeting allowed to start while the last one is written up, a failure in
    // one would otherwise offer the other, still running, for recovery.
    let in_flight = app.state::<AppState>().in_flight.lock().unwrap().clone();

    let mut out: Vec<(std::time::SystemTime, Orphan)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("mp3") {
            continue;
        }
        if in_flight.contains(&path) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        // A file with nothing in it is a start that never got anywhere.
        if meta.len() < 8_000 {
            if matches!(stubs, Stubs::Prune) {
                forget_recording(&path);
            }
            continue;
        }
        let modified = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        let when: chrono::DateTime<chrono::Local> = modified.into();
        // 32 kbps mono, so bytes to seconds is a division. Near enough for
        // "was this the hour-long one or the short one?".
        let minutes = meta.len() / (4_000 * 60);
        out.push((
            modified,
            Orphan {
                path: path.to_string_lossy().to_string(),
                when: when.format("%-d %b, %H:%M").to_string(),
                minutes,
            },
        ));
    }
    // Newest first: the one you just lost is the one you want back.
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out.into_iter().map(|(_, o)| o).collect()
}

pub struct AppState {
    recorder: Mutex<Option<audio::Recorder>>,
    settings: Mutex<settings::Settings>,
    status: Mutex<Status>,
    tray: Mutex<Option<TrayIcon>>,
    /// The write-up whose progress the window shows. Starting a recording
    /// while one is still being written up sends that one to the background:
    /// it carries on, but no longer writes to the status line.
    foreground_job: Mutex<Option<u64>>,
    /// Title and folders of write-ups sent to the background, taken the moment
    /// the next recording started, so typing a title for the next meeting
    /// cannot rename the last one.
    detached: Mutex<HashMap<u64, Filing>>,
    next_job: AtomicU64,
    /// Recordings being made or sent right now; never offered as lost.
    in_flight: Mutex<HashSet<PathBuf>>,
}

#[derive(Clone, Default)]
struct Filing {
    title: String,
    person_folder_id: String,
    topic_folder_id: String,
}

impl AppState {
    fn new(settings: settings::Settings) -> Self {
        let signed_in = auth::has_stored_session(&settings.username);
        let status = Status {
            phase: if signed_in && !settings.normalized_url().is_empty() {
                Phase::Idle
            } else {
                Phase::Setup
            },
            message: String::new(),
            percent: 0,
            seconds: 0,
            level: 0,
            quiet_seconds: 0,
            signed_in,
            username: settings.username.clone(),
            omni_url: settings.normalized_url(),
            hotkey: settings.hotkey.clone(),
            capture_mic: settings.capture_mic,
            capture_system: settings.capture_system,
            keep_audio: settings.keep_audio,
            keep_transcript: settings.keep_transcript,
            open_when_done: settings.open_when_done,
            start_at_login: settings.start_at_login,
            mic_device_id: settings.mic_device_id.clone(),
            system_device_id: settings.system_device_id.clone(),
            stop_when_silent_minutes: settings.stop_when_silent_minutes,
            stop_when_screen_off: settings.stop_when_screen_off,
            long_recording_hours: settings.long_recording_hours,
            long_recording_repeat_minutes: settings.long_recording_repeat_minutes,
            last_meeting: String::new(),
            title: String::new(),
            person_folder_id: String::new(),
            topic_folder_id: String::new(),
            person_folder_name: String::new(),
            topic_folder_name: String::new(),
            orphans: Vec::new(),
        };
        Self {
            recorder: Mutex::new(None),
            settings: Mutex::new(settings),
            status: Mutex::new(status),
            tray: Mutex::new(None),
            foreground_job: Mutex::new(None),
            detached: Mutex::new(HashMap::new()),
            next_job: AtomicU64::new(0),
            in_flight: Mutex::new(HashSet::new()),
        }
    }
}

// ---------------------------------------------------------------------------
// Write-ups: one per stopped recording, any number running at once
// ---------------------------------------------------------------------------

/// Start a write-up. In the foreground it owns the status line; in the
/// background it gets its filing now, because the window belongs to
/// whatever is being recorded.
fn begin_job(app: &AppHandle, path: &std::path::Path, foreground: bool) -> u64 {
    let state = app.state::<AppState>();
    let id = state.next_job.fetch_add(1, Ordering::Relaxed) + 1;
    state.in_flight.lock().unwrap().insert(path.to_path_buf());
    if foreground {
        *state.foreground_job.lock().unwrap() = Some(id);
    } else {
        state.detached.lock().unwrap().insert(id, Filing::default());
    }
    id
}

fn is_foreground(app: &AppHandle, id: u64) -> bool {
    *app.state::<AppState>().foreground_job.lock().unwrap() == Some(id)
}

/// Send the foreground write-up to the background, keeping the title and
/// folders it had at this moment. Returns whether there was one.
fn detach_foreground(app: &AppHandle) -> bool {
    let state = app.state::<AppState>();
    let Some(id) = state.foreground_job.lock().unwrap().take() else {
        return false;
    };
    let filing = {
        let s = state.status.lock().unwrap();
        Filing {
            title: s.title.clone(),
            person_folder_id: s.person_folder_id.clone(),
            topic_folder_id: s.topic_folder_id.clone(),
        }
    };
    state.detached.lock().unwrap().insert(id, filing);
    true
}

/// Update the status line, but only for the write-up that owns it.
fn job_status(app: &AppHandle, id: u64, mutate: impl FnOnce(&mut Status)) {
    if is_foreground(app, id) {
        set_status(app, mutate);
    }
}

/// A write-up is over, however it went.
fn end_job(app: &AppHandle, id: u64, path: &std::path::Path) {
    let state = app.state::<AppState>();
    state.in_flight.lock().unwrap().remove(path);
    state.detached.lock().unwrap().remove(&id);
    let mut fg = state.foreground_job.lock().unwrap();
    if *fg == Some(id) {
        *fg = None;
    }
}

/// A write-up failed. In the foreground that is the usual error screen; in
/// the background a meeting is being recorded, so it says so in a
/// notification and adds the recording to the unfinished list, and leaves
/// the window alone.
fn job_fail(app: &AppHandle, id: u64, path: &std::path::Path, message: String) {
    let foreground = is_foreground(app, id);
    end_job(app, id, path);
    if foreground {
        fail(app, message);
    } else {
        let orphans = find_orphans(app, Stubs::Keep);
        set_status(app, move |s| s.orphans = orphans);
        notify(app, "A meeting could not be saved", &message);
    }
}

/// Update the status and tell the window about it. Every state change in the
/// app goes through here, so there is exactly one thing to keep consistent.
fn set_status(app: &AppHandle, mutate: impl FnOnce(&mut Status)) {
    let snapshot = {
        let state = app.state::<AppState>();
        let mut status = state.status.lock().unwrap();
        mutate(&mut status);
        status.clone()
    };
    let _ = app.emit("status", &snapshot);
    update_tray(app, &snapshot);
}

fn update_tray(app: &AppHandle, status: &Status) {
    let state = app.state::<AppState>();
    let tray = state.tray.lock().unwrap();
    let Some(tray) = tray.as_ref() else { return };

    let tooltip = match status.phase {
        Phase::Recording => format!("Omni Recorder, recording {}", mmss(status.seconds)),
        Phase::Working => format!("Omni Recorder, {} ({}%)", status.message, status.percent),
        Phase::Setup => "Omni Recorder, sign in to get started".to_string(),
        Phase::Error => format!("Omni Recorder, {}", status.message),
        _ => format!("Omni Recorder, press {} to record", status.hotkey),
    };
    let _ = tray.set_tooltip(Some(&tooltip));

    // The icon is the only status indicator visible when the window is shut,
    // so it has to say whether something is being recorded right now.
    let name = if status.phase == Phase::Recording {
        "icons/tray-recording.png"
    } else {
        "icons/tray-idle.png"
    };
    if let Ok(path) = app.path().resolve(name, tauri::path::BaseDirectory::Resource) {
        if let Ok(image) = Image::from_path(path) {
            let _ = tray.set_icon(Some(image));
        }
    }
}

fn mmss(seconds: u64) -> String {
    format!("{:02}:{:02}", seconds / 60, seconds % 60)
}

/// "2 hours", "2h 30m" — for a notification, where 02:30:00 reads as a
/// stopwatch rather than as how long you have been in this meeting.
fn human_duration(seconds: u64) -> String {
    let hours = seconds / 3600;
    let minutes = (seconds % 3600) / 60;
    match (hours, minutes) {
        (0, m) => format!("{m} minutes"),
        (h, 0) => format!("{h} hour{}", if h == 1 { "" } else { "s" }),
        (h, m) => format!("{h}h {m:02}m"),
    }
}

fn recording_path(app: &AppHandle) -> PathBuf {
    let dir = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("recordings");
    let stamp = chrono::Local::now().format("%Y-%m-%d-%H%M%S");
    dir.join(format!("meeting-{stamp}.mp3"))
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

fn start_recording(app: &AppHandle) -> Result<(), String> {
    let settings = {
        let state = app.state::<AppState>();
        let s = state.settings.lock().unwrap();
        s.clone()
    };

    if settings.normalized_url().is_empty() || !auth::has_stored_session(&settings.username) {
        return Err("Sign in to Omni first.".into());
    }

    let path = recording_path(app);
    app.state::<AppState>().in_flight.lock().unwrap().insert(path.clone());
    let recorder = audio::Recorder::start(
        path.clone(),
        settings.capture_mic.then(|| settings.mic_device_id.clone()),
        settings.capture_system.then(|| settings.system_device_id.clone()),
    )
    .map_err(|e| {
        app.state::<AppState>().in_flight.lock().unwrap().remove(&path);
        e.to_string()
    })?;

    {
        let state = app.state::<AppState>();
        *state.recorder.lock().unwrap() = Some(recorder);
    }
    set_status(app, |s| {
        s.phase = Phase::Recording;
        s.message = String::new();
        s.seconds = 0;
        s.percent = 0;
        s.last_meeting = String::new();
        s.title = String::new();
        s.quiet_seconds = 0;
        // Both folders deliberately survive. A title belongs to one meeting;
        // a destination is where meetings go, and re-picking the same person
        // and topic every time is the clicking this was built to remove.
        // Change either in the window whenever one meeting belongs elsewhere.
    });

    // Tick the elapsed time and level so the tray tooltip and the window both
    // show a recording that is visibly alive — and, on the same tick, watch
    // for the two ways a meeting ends without anybody stopping the recording:
    // it went quiet a long time ago, or it has been running long enough that
    // whether it is still a meeting is worth asking out loud.
    //
    // The rules are read once, here, rather than every tick: they are chosen
    // in a Settings screen nobody opens mid-meeting, and a recording that
    // changed its own rules halfway through would be harder to explain than
    // one that used what was set when it started.
    let silence_limit = settings.stop_when_silent_minutes as u64 * 60;
    let nudge_every = settings.long_recording_repeat_minutes.max(1) as u64 * 60;
    let mut next_nudge =
        (settings.long_recording_hours > 0).then(|| settings.long_recording_hours as u64 * 3600);
    let hotkey = settings.hotkey.clone();

    let app = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(250));
        let reading = {
            let state = app.state::<AppState>();
            let recorder = state.recorder.lock().unwrap();
            recorder
                .as_ref()
                .map(|r| (r.seconds() as u64, r.level(), r.quiet_seconds(), r.first_error()))
        };
        // No recorder means this recording is over, however it ended.
        let Some((seconds, level, quiet, error)) = reading else { break };
        set_status(&app, |s| {
            if s.phase == Phase::Recording {
                s.seconds = seconds;
                s.level = level;
                s.quiet_seconds = quiet;
                // A device that failed to open means half the meeting is
                // missing. Say so now, while there is time to do something.
                if let Some(error) = error {
                    s.message = error;
                }
            }
        });

        // Quiet for long enough is a meeting that ended without anyone
        // pressing anything: the far end hung up, or you walked away once the
        // call was over. Written up rather than discarded — the recording up
        // to that point is the meeting.
        if silence_limit > 0 && quiet >= silence_limit {
            auto_stop(
                &app,
                &format!(
                    "Nothing was heard for {} minutes, so the recording stopped and is being written up.",
                    silence_limit / 60
                ),
            );
            break;
        }

        // Long-running is not a fault, so this only asks — and asks again,
        // because the recording you forgot about is the one whose first
        // reminder you also missed.
        if let Some(at) = next_nudge {
            if seconds >= at {
                notify(
                    &app,
                    "Still recording",
                    &format!(
                        "{} so far. Press {hotkey} to stop and write it up, or carry on and this will ask again later.",
                        human_duration(seconds)
                    ),
                );
                next_nudge = Some(at + nudge_every);
            }
        }
    });

    Ok(())
}

/// Stop the way the hotkey would, from something that is not a person: a
/// silence that has gone on too long, or a screen that went black.
///
/// Says why, because a recording that ended without being asked to has to be
/// visible or it reads as a lost meeting. Does nothing when there is no
/// recording; a stop already under way has taken the recorder, so a second
/// one finds nothing and returns.
fn auto_stop(app: &AppHandle, why: &str) {
    if app.state::<AppState>().recorder.lock().unwrap().is_none() {
        return;
    }
    notify(app, "Recording stopped", why);
    tauri::async_runtime::spawn(stop_recording(app.clone()));
}

async fn stop_recording(app: AppHandle) {
    // The write-up is registered while the recorder slot is still locked, so
    // a press that lands in between sees it and starts the next recording
    // with this one already in the background, rather than this one taking
    // the status line back from it.
    let recorder = {
        let state = app.state::<AppState>();
        let mut slot = state.recorder.lock().unwrap();
        slot.take().map(|r| {
            let id = begin_job(&app, r.path(), true);
            (r, id)
        })
    };
    let Some((recorder, id)) = recorder else { return };
    let path = recorder.path().to_path_buf();

    job_status(&app, id, |s| {
        s.phase = Phase::Working;
        s.message = "Finishing the recording".into();
        s.percent = 0;
        s.level = 0;
    });
    // The one moment worth interrupting you for: the meeting just ended and
    // the title field is right there while the upload runs in the background,
    // rather than a separate prompt that would hold the upload up for it.
    show_window(&app);

    let recording = match recorder.stop() {
        Ok(r) => r,
        Err(e) => return job_fail(&app, id, &path, format!("Could not finish the recording: {e}")),
    };

    if recording.seconds < 1.0 {
        return job_fail(&app, id, &path, "That recording was too short to transcribe.".into());
    }
    if !recording.heard_mic && !recording.heard_system {
        let _ = std::fs::remove_file(&recording.path);
        return job_fail(
            &app,
            id,
            &path,
            "No sound reached the recorder. Check the devices in Settings.".into(),
        );
    }

    let settings = {
        let state = app.state::<AppState>();
        let s = state.settings.lock().unwrap();
        s.clone()
    };

    match upload_and_capture(&app, id, &settings, &recording.path).await {
        Ok(captured) => {
            let url = format!("{}{}", settings.normalized_url(), captured.path);
            forget_recording(&recording.path);
            let title = captured.title.clone();
            let foreground = is_foreground(&app, id);
            end_job(&app, id, &path);
            notify(&app, "Meeting saved", &captured.title);
            // In the background another meeting is being recorded: the
            // notification says it is saved, and the browser stays shut
            // rather than opening on top of that meeting.
            if foreground {
                set_status(&app, |s| {
                    s.phase = Phase::Done;
                    s.percent = 100;
                    s.message = title.clone();
                    s.last_meeting = url.clone();
                });
                if settings.open_when_done {
                    let _ = tauri_plugin_opener::open_url(&url, None::<&str>);
                }
            }
        }
        Err(e) => {
            // The recording stays on disk when the upload fails: it is the
            // only copy of the meeting, and it can be dropped into the web
            // uploader by hand.
            job_fail(
                &app,
                id,
                &path,
                format!("{e}\n\nThe recording is kept at {}", recording.path.display()),
            );
        }
    }
}

async fn upload_and_capture(
    app: &AppHandle,
    id: u64,
    settings: &settings::Settings,
    audio: &std::path::Path,
) -> Result<omni::Captured, String> {
    let base = settings.normalized_url();
    let config = auth::fetch_config(&base).await.map_err(|e| e.to_string())?;
    // Signed in at all? Asked up front so a signed-out app says so before
    // any upload starts; the client fetches its own tokens from here on.
    auth::access_token(&config, &settings.username)
        .await
        .map_err(|e| e.to_string())?;
    let client = omni::Client::new(&base, &config, &settings.username).map_err(|e| e.to_string())?;

    let progress = {
        let app = app.clone();
        move |p: omni::Progress| {
            job_status(&app, id, |s| {
                s.phase = Phase::Working;
                s.percent = p.percent;
                s.message = p.label;
            });
        }
    };

    // A retry after a failed save picks the transcript back up where it was
    // left rather than paying to transcribe the same audio again; see `Held`.
    let (transcript, audio_path) = match read_held(audio) {
        Some(held) => (held.transcript, held.audio_path),
        None => {
            let (transcript, _speakers, audio_path) = client
                .transcribe(audio, settings.keep_audio, &progress)
                .await
                .map_err(|e| e.to_string())?;

            if transcript.trim().is_empty() {
                return Err("No speech was picked up in that recording.".into());
            }

            // Written before the save is attempted, because the save is the
            // step that fails.
            write_held(audio, &transcript, &audio_path);
            (transcript, audio_path)
        }
    };

    job_status(app, id, |s| {
        s.phase = Phase::Working;
        s.percent = 100;
        s.message = "Writing your notes".into();
    });

    // Read now rather than earlier: this is the last moment a title typed —
    // or a person or topic picked — while the upload was running still makes
    // it in. Sent to the background, it uses what the window held when the
    // next recording started; the window now belongs to that meeting.
    let (title, person_folder_id, topic_folder_id) = {
        let state = app.state::<AppState>();
        // Held across the status read, so a recording starting this instant
        // waits for it instead of clearing the title in between.
        let detached = state.detached.lock().unwrap();
        match detached.get(&id).cloned() {
            Some(f) => (f.title, f.person_folder_id, f.topic_folder_id),
            None => {
                let status = state.status.lock().unwrap();
                (
                    status.title.clone(),
                    status.person_folder_id.clone(),
                    status.topic_folder_id.clone(),
                )
            }
        }
    };

    client
        .capture(
            &transcript,
            &audio_path,
            settings.keep_audio,
            settings.keep_transcript,
            &title,
            &person_folder_id,
            &topic_folder_id,
        )
        .await
        .map_err(|e| e.to_string())
}

fn fail(app: &AppHandle, message: String) {
    // A failure can be the moment the session died — a revoked or rotated
    // refresh token is dropped when it is refused, so re-reading the
    // credential store here is what moves the app back to the sign-in screen
    // instead of leaving it looking signed in and failing every time.
    let still_signed_in = {
        let state = app.state::<AppState>();
        let settings = state.settings.lock().unwrap();
        auth::has_stored_session(&settings.username)
    };
    // A failure is usually the exact moment a recording became an orphan: the
    // save broke and the mp3 is still on disk. Re-reading the folder here is
    // what puts the meeting you just lost at the top of the "Unfinished
    // recording" banner. Without it the list is whatever was there when the
    // app launched, so the window answers a failed save by offering you a
    // recording from three weeks ago.
    let orphans = find_orphans(app, Stubs::Keep);
    let for_status = message.clone();
    set_status(app, move |s| {
        s.signed_in = still_signed_in;
        s.phase = if still_signed_in { Phase::Error } else { Phase::Setup };
        s.message = for_status;
        s.percent = 0;
        s.orphans = orphans;
    });
    notify(app, "Omni Recorder", &message);
    show_window(app);
}

fn notify(app: &AppHandle, title: &str, body: &str) {
    let _ = app.notification().builder().title(title).body(body).show();
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// The one entry point every trigger shares: hotkey, tray, and the button.
fn toggle(app: &AppHandle) {
    let recording = {
        let state = app.state::<AppState>();
        let is_recording = state.recorder.lock().unwrap().is_some();
        is_recording
    };

    if recording {
        tauri::async_runtime::spawn(stop_recording(app.clone()));
        return;
    }

    // The last meeting may still be being written up. That used to refuse
    // the new recording, which with back-to-back meetings meant losing the
    // start of the next one. Now the write-up carries on in the background,
    // keeping the title and folders it had, and the window moves on to this
    // meeting.
    let previous = detach_foreground(app);

    match start_recording(app) {
        Ok(()) => notify(
            app,
            "Recording",
            if previous {
                "Omni is recording this meeting. The last one is still being written up and will be saved on its own."
            } else {
                "Omni is recording this meeting."
            },
        ),
        Err(e) => fail(app, e),
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_status(state: State<AppState>) -> Status {
    let status = state.status.lock().unwrap();
    status.clone()
}

#[tauri::command]
fn list_audio_devices() -> Result<serde_json::Value, String> {
    let inputs = audio::list_devices(false).map_err(|e| e.to_string())?;
    let outputs = audio::list_devices(true).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "inputs": inputs, "outputs": outputs }))
}

// Signing in is a username and a password. There is one Omni and the app
// already knows where it is, so asking for the address every time was one
// field of pure friction on the screen that exists to remove friction. It
// lives in Settings instead, for the day the deployment moves.
#[tauri::command]
async fn sign_in(app: AppHandle, username: String, password: String) -> Result<(), String> {
    let base = {
        let state = app.state::<AppState>();
        let settings = state.settings.lock().unwrap();
        let url = settings.normalized_url();
        if url.is_empty() {
            settings::DEFAULT_OMNI_URL.to_string()
        } else {
            url
        }
    };

    let config = auth::fetch_config(&base).await.map_err(|e| e.to_string())?;
    auth::sign_in(&config, &username, &password)
        .await
        .map_err(|e| e.to_string())?;

    let username = username.trim().to_lowercase();
    {
        let state = app.state::<AppState>();
        let mut settings = state.settings.lock().unwrap();
        settings.omni_url = base.clone();
        settings.username = username.clone();
        settings::save(&settings).map_err(|e| e.to_string())?;
    }
    set_status(&app, move |s| {
        s.signed_in = true;
        s.username = username;
        s.omni_url = base;
        s.phase = Phase::Idle;
        s.message = String::new();
    });
    Ok(())
}

/// `reason` is what the sign-in form says when it comes up: empty for a plain
/// sign-out, the next step when this is "Sign in again" after a failure.
#[tauri::command]
fn sign_out(app: AppHandle, reason: Option<String>) {
    let username = {
        let state = app.state::<AppState>();
        let settings = state.settings.lock().unwrap();
        settings.username.clone()
    };
    auth::sign_out(&username);
    set_status(&app, move |s| {
        s.signed_in = false;
        s.phase = Phase::Setup;
        s.message = reason.unwrap_or_default();
    });
}

#[derive(serde::Deserialize)]
pub struct SettingsPatch {
    omni_url: String,
    mic_device_id: String,
    system_device_id: String,
    capture_mic: bool,
    capture_system: bool,
    keep_audio: bool,
    keep_transcript: bool,
    open_when_done: bool,
    start_at_login: bool,
    hotkey: String,
    stop_when_silent_minutes: u32,
    stop_when_screen_off: bool,
    long_recording_hours: u32,
    long_recording_repeat_minutes: u32,
}

/// Keep the Windows run-at-login entry in step with the setting. Best effort:
/// a registry write that fails is worth reporting, never worth blocking the
/// rest of the settings over.
fn apply_autostart(app: &AppHandle, enabled: bool) {
    let manager = app.autolaunch();
    let _ = if enabled {
        manager.enable()
    } else {
        manager.disable()
    };
}

#[tauri::command]
fn save_settings(app: AppHandle, patch: SettingsPatch) -> Result<(), String> {
    let previous_hotkey = {
        let state = app.state::<AppState>();
        let mut settings = state.settings.lock().unwrap();
        let previous = settings.hotkey.clone();
        // An address cleared to nothing would lock the app out of its own
        // deployment, so an empty box means "put it back to the default".
        let typed = patch.omni_url.trim().trim_end_matches('/').to_string();
        settings.omni_url = if typed.is_empty() {
            settings::DEFAULT_OMNI_URL.to_string()
        } else if typed.starts_with("http") {
            typed
        } else {
            format!("https://{typed}")
        };
        settings.mic_device_id = patch.mic_device_id;
        settings.system_device_id = patch.system_device_id;
        settings.capture_mic = patch.capture_mic;
        settings.capture_system = patch.capture_system;
        settings.keep_audio = patch.keep_audio;
        settings.keep_transcript = patch.keep_transcript;
        settings.open_when_done = patch.open_when_done;
        settings.start_at_login = patch.start_at_login;
        settings.hotkey = if patch.hotkey.trim().is_empty() {
            settings::DEFAULT_HOTKEY.to_string()
        } else {
            patch.hotkey.trim().to_string()
        };
        // Clamped rather than trusted: these arrive as numbers typed into a
        // box, and "stop after 0 minutes of quiet" would end every recording
        // the moment nobody was mid-word. Zero still turns each off — the
        // window sends it deliberately, from the checkbox beside it.
        settings.stop_when_silent_minutes = match patch.stop_when_silent_minutes {
            0 => 0,
            m => m.clamp(1, 240),
        };
        settings.stop_when_screen_off = patch.stop_when_screen_off;
        settings.long_recording_hours = match patch.long_recording_hours {
            0 => 0,
            h => h.clamp(1, 24),
        };
        settings.long_recording_repeat_minutes = patch.long_recording_repeat_minutes.clamp(5, 240);
        settings::save(&settings).map_err(|e| e.to_string())?;
        previous
    };

    let settings = {
        let state = app.state::<AppState>();
        let s = state.settings.lock().unwrap();
        s.clone()
    };

    if previous_hotkey != settings.hotkey {
        register_hotkey(&app, &previous_hotkey, &settings.hotkey)?;
    }
    apply_autostart(&app, settings.start_at_login);

    set_status(&app, move |s| {
        s.start_at_login = settings.start_at_login;
        s.omni_url = settings.omni_url;
        s.mic_device_id = settings.mic_device_id;
        s.system_device_id = settings.system_device_id;
        s.capture_mic = settings.capture_mic;
        s.capture_system = settings.capture_system;
        s.keep_audio = settings.keep_audio;
        s.keep_transcript = settings.keep_transcript;
        s.open_when_done = settings.open_when_done;
        s.hotkey = settings.hotkey;
        s.stop_when_silent_minutes = settings.stop_when_silent_minutes;
        s.stop_when_screen_off = settings.stop_when_screen_off;
        s.long_recording_hours = settings.long_recording_hours;
        s.long_recording_repeat_minutes = settings.long_recording_repeat_minutes;
    });
    Ok(())
}

#[tauri::command]
fn toggle_recording(app: AppHandle) {
    toggle(&app);
}

// The window can be opened mid-recording — someone checking it's actually
// running, or realising partway through that this one shouldn't be kept at
// all. Stop and write it up assumes you want the meeting; this is the other
// answer: throw the audio away and go back to Idle without ever uploading.
#[tauri::command]
fn cancel_recording(app: AppHandle) {
    let recorder = {
        let state = app.state::<AppState>();
        let mut slot = state.recorder.lock().unwrap();
        slot.take()
    };
    let Some(recorder) = recorder else { return };
    app.state::<AppState>().in_flight.lock().unwrap().remove(recorder.path());
    if let Ok(recording) = recorder.stop() {
        let _ = std::fs::remove_file(&recording.path);
    }
    set_status(&app, |s| {
        s.phase = Phase::Idle;
        s.message = String::new();
        s.seconds = 0;
        s.percent = 0;
        s.level = 0;
        s.quiet_seconds = 0;
        s.title = String::new();
        // Both folders survive, same as a normal stop — they are where
        // meetings go, not something tied to the one just thrown away.
    });
}

// Fired on every keystroke in the title field, so this only touches the one
// field rather than going through save_settings — a title is part of the
// in-progress recording's status, not a remembered preference.
#[tauri::command]
fn set_title(app: AppHandle, title: String) {
    set_status(&app, |s| s.title = title);
}

// The same idea for where the meeting ends up, once per slot: `kind` is
// "person" or "topic", and the two are independent — filing under Priya does
// not clear the 1:1. Both halves of each are stored: the id is what the server
// needs, the name is what the window shows, and keeping the name here means
// selecting a destination costs no extra round trip to turn an opaque id back
// into words.
#[tauri::command]
fn set_folder(app: AppHandle, kind: String, id: String, name: String) {
    set_status(&app, |s| {
        if kind == "topic" {
            s.topic_folder_id = id;
            s.topic_folder_name = name;
        } else {
            s.person_folder_id = id;
            s.person_folder_name = name;
        }
    });
}

/// Every person/topic folder, for the destination picker.
///
/// Proxied through Rust rather than fetched by the window directly: the access
/// token lives on this side, and handing it to the webview to make its own
/// authenticated calls would put a credential somewhere it is not needed.
#[tauri::command]
async fn list_folders(app: AppHandle) -> Result<serde_json::Value, String> {
    let settings = {
        let state = app.state::<AppState>();
        let settings = state.settings.lock().unwrap();
        settings.clone()
    };
    let base = settings.normalized_url();
    let config = auth::fetch_config(&base).await.map_err(|e| e.to_string())?;
    // Signed in at all? Asked up front so a signed-out app says so before
    // any upload starts; the client fetches its own tokens from here on.
    auth::access_token(&config, &settings.username)
        .await
        .map_err(|e| e.to_string())?;
    let client = omni::Client::new(&base, &config, &settings.username).map_err(|e| e.to_string())?;
    client.list_folders().await.map_err(|e| e.to_string())
}

/// "+ New person" / "+ New topic" from the picker itself — the person you're
/// meeting doesn't have a folder yet, and stopping to open a browser tab for
/// one would defeat the point of a one-hotkey recorder.
#[tauri::command]
async fn create_folder(app: AppHandle, kind: String, name: String) -> Result<serde_json::Value, String> {
    let settings = {
        let state = app.state::<AppState>();
        let settings = state.settings.lock().unwrap();
        settings.clone()
    };
    let base = settings.normalized_url();
    let config = auth::fetch_config(&base).await.map_err(|e| e.to_string())?;
    // Signed in at all? Asked up front so a signed-out app says so before
    // any upload starts; the client fetches its own tokens from here on.
    auth::access_token(&config, &settings.username)
        .await
        .map_err(|e| e.to_string())?;
    let client = omni::Client::new(&base, &config, &settings.username).map_err(|e| e.to_string())?;
    client.create_folder(&kind, &name).await.map_err(|e| e.to_string())
}

// Send a recording that never made it — the app was killed mid-meeting, the
// machine restarted, or the upload failed. Same pipeline as a normal stop, so
// a recovered meeting is indistinguishable from one that went straight
// through.
#[tauri::command]
async fn recover(app: AppHandle, path: String) -> Result<(), String> {
    let file = std::path::PathBuf::from(&path);
    if !file.is_file() {
        return Err("That recording is no longer on disk.".into());
    }
    let settings = {
        let state = app.state::<AppState>();
        let s = state.settings.lock().unwrap();
        s.clone()
    };
    // Sent while a meeting is being recorded, it goes in the background with
    // no title of its own, and the window stays on that meeting. Otherwise any
    // write-up already showing moves to the background to make room.
    let recording = app.state::<AppState>().recorder.lock().unwrap().is_some();
    if !recording {
        detach_foreground(&app);
    }
    let id = begin_job(&app, &file, !recording);
    job_status(&app, id, |s| {
        s.phase = Phase::Working;
        s.percent = 0;
        s.message = "Sending the recovered recording".into();
        // A recovered recording is not the one the title field (if anything
        // was typed into it since) belongs to.
        s.title = String::new();
    });
    // Off the unfinished list while it is being sent.
    let orphans = find_orphans(&app, Stubs::Keep);
    set_status(&app, move |s| s.orphans = orphans);

    match upload_and_capture(&app, id, &settings, &file).await {
        Ok(captured) => {
            let url = format!("{}{}", settings.normalized_url(), captured.path);
            forget_recording(&file);
            let title = captured.title.clone();
            let foreground = is_foreground(&app, id);
            end_job(&app, id, &file);
            let orphans = find_orphans(&app, Stubs::Prune);
            if foreground {
                let for_status = url.clone();
                set_status(&app, move |s| {
                    s.phase = Phase::Done;
                    s.percent = 100;
                    s.message = title;
                    s.last_meeting = for_status;
                    s.orphans = orphans;
                });
                if settings.open_when_done {
                    let _ = tauri_plugin_opener::open_url(&url, None::<&str>);
                }
            } else {
                set_status(&app, move |s| s.orphans = orphans);
                notify(&app, "Meeting saved", &captured.title);
            }
            Ok(())
        }
        Err(e) => {
            // Left on disk deliberately: a failed recovery must not be the
            // thing that finally loses the recording.
            job_fail(&app, id, &file, e.clone());
            Err(e)
        }
    }
}

#[tauri::command]
fn discard_orphan(app: AppHandle, path: String) -> Result<(), String> {
    let file = std::path::PathBuf::from(&path);
    // Only ever inside our own recordings folder, so a bad path from the
    // window cannot be turned into deleting something else.
    let dir = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("recordings");
    if !file.starts_with(&dir) {
        return Err("that file is not one of the recorder's recordings".into());
    }
    forget_recording(&file);
    let orphans = find_orphans(&app, Stubs::Prune);
    set_status(&app, move |s| s.orphans = orphans);
    // Said out loud rather than swallowed: a delete that quietly failed left
    // the same card on screen, which reads as the button doing nothing.
    if file.exists() {
        return Err("Windows would not remove the file. Close anything that has it open and try again.".into());
    }
    Ok(())
}

#[tauri::command]
fn open_url(url: String) {
    let _ = tauri_plugin_opener::open_url(&url, None::<&str>);
}

#[tauri::command]
fn hide_window(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

// Each shortcut carries its own handler rather than one handler dispatching
// on every press, because that is what lets the recording hotkey and the
// compose hotkey coexist: a single blanket handler firing `toggle` for any
// registered shortcut would start a recording every time Ctrl+Shift+W was
// pressed too.
fn register_hotkey(app: &AppHandle, previous: &str, next: &str) -> Result<(), String> {
    let shortcuts = app.global_shortcut();
    if let Ok(old) = previous.parse::<Shortcut>() {
        let _ = shortcuts.unregister(old);
    }
    let parsed = next
        .parse::<Shortcut>()
        .map_err(|_| format!("\"{next}\" is not a shortcut Windows understands."))?;
    shortcuts
        .on_shortcut(parsed, |app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                toggle(app);
            }
        })
        .map_err(|e| format!("Could not claim {next}: {e}. Another app may already have it."))
}

/// Bring the window forward on whatever it's showing, and tell it to switch to
/// the compose picker instead of asking the Rust side to know anything about
/// Writing Studio — the six document types live in the window's own code,
/// same as every other piece of that UI.
fn open_composer(app: &AppHandle) {
    show_window(app);
    let _ = app.emit("open-compose", ());
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

pub fn run() {
    tauri::Builder::default()
        // Must be the first plugin registered: it is what makes a second
        // launch (autostart racing a manual open, or a stale process from
        // before an update) hand off to the already-running instance instead
        // of starting a rival that silently loses the hotkey registration.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            // The registry Run key rather than a Startup-folder shortcut, so
            // uninstalling takes it with it.
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            // Started by Windows, not by a person: go to the tray, do not pop
            // a window in front of whatever they are already doing.
            Some(vec!["--autostart"]),
        ))
        // No blanket handler here: each shortcut registers its own in
        // register_hotkey / the compose registration below, which is what
        // lets two different hotkeys coexist without one triggering the
        // other's action.
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            get_status,
            list_audio_devices,
            sign_in,
            sign_out,
            save_settings,
            toggle_recording,
            cancel_recording,
            set_title,
            set_folder,
            list_folders,
            create_folder,
            recover,
            discard_orphan,
            open_url,
            hide_window,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let config_path = handle
                .path()
                .app_config_dir()
                .unwrap_or_else(|_| std::env::temp_dir())
                .join("settings.json");
            settings::set_path(config_path);

            let mut loaded = settings::load();
            // The username lives in settings.json, and the refresh token is
            // filed under it, so losing that one file used to sign you out
            // with the credential still sitting there untouched. If the file
            // is gone or was never written, ask the credential store who was
            // signed in last and put it back.
            if loaded.username.trim().is_empty() {
                if let Some(user) = auth::last_user() {
                    loaded.username = user;
                    let _ = settings::save(&loaded);
                }
            }
            let hotkey = loaded.hotkey.clone();
            let start_at_login = loaded.start_at_login;
            app.manage(AppState::new(loaded));

            // Reassert it every launch: an app moved or reinstalled leaves a
            // Run entry pointing at a path that no longer exists.
            apply_autostart(&handle, start_at_login);

            // Tray first: it is the app's only permanent surface, and if the
            // window is closed it is the only way back in.
            let toggle_item =
                MenuItem::with_id(app, "toggle", "Start / stop recording", true, None::<&str>)?;
            let compose_item =
                MenuItem::with_id(app, "compose", "New writing piece", true, None::<&str>)?;
            let open_item =
                MenuItem::with_id(app, "open", "Open Omni Recorder", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[&toggle_item, &compose_item, &open_item, &quit_item],
            )?;

            let tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "toggle" => toggle(app),
                    "compose" => open_composer(app),
                    "open" => show_window(app),
                    "quit" => {
                        // Stopping first means a recording in progress is
                        // still written out rather than abandoned.
                        let recorder = {
                            let state = app.state::<AppState>();
                            let mut slot = state.recorder.lock().unwrap();
                            slot.take()
                        };
                        if let Some(recorder) = recorder {
                            let _ = recorder.stop();
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::DoubleClick { .. } = event {
                        show_window(tray.app_handle());
                    }
                })
                .build(app)?;

            {
                let state = handle.state::<AppState>();
                *state.tray.lock().unwrap() = Some(tray);
            }

            // A hotkey another app already owns is worth saying out loud, but
            // not worth refusing to start over.
            if let Err(e) = register_hotkey(&handle, "", &hotkey) {
                set_status(&handle, move |s| s.message = e);
            }

            // The compose hotkey is fixed, so it only needs registering once,
            // here, rather than going through save_settings like the
            // recording one does.
            if let Err(e) = handle
                .global_shortcut()
                .on_shortcut(COMPOSE_HOTKEY, |app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        open_composer(app);
                    }
                })
            {
                // Unlike the recording hotkey, nothing later ever surfaces
                // this: the window usually starts hidden, and there is no
                // failed-recording moment that would force it open. A silent
                // failure here means Ctrl+Alt+W looks like it does nothing,
                // forever, with no way to find out why — so it gets a
                // notification of its own rather than a status line nobody
                // is looking at.
                let message = format!(
                    "Could not claim {COMPOSE_HOTKEY} for Writing Studio: {e}. Another app may already have it."
                );
                notify(&handle, "Omni Recorder", &message);
                set_status(&handle, move |s| s.message = message);
            }

            // Windows says when the screen locks, the display sleeps, or the
            // machine suspends. Any of those means the meeting is not on this
            // screen any more, so the recording is stopped and written up
            // rather than left running into the night. Registered once, for
            // the life of the app; it only ever acts on a live recording.
            {
                let handle = handle.clone();
                session::watch(move |away| {
                    let enabled = {
                        let state = handle.state::<AppState>();
                        let settings = state.settings.lock().unwrap();
                        settings.stop_when_screen_off
                    };
                    if !enabled {
                        return;
                    }
                    auto_stop(
                        &handle,
                        match away {
                            session::Away::Locked => {
                                "The screen locked, so the recording stopped and is being written up."
                            }
                            session::Away::Suspending => {
                                "This PC went to sleep, so the recording stopped and is being written up."
                            }
                            session::Away::ScreenOff => {
                                "The screen went dark, so the recording stopped and is being written up."
                            }
                        },
                    );
                });
            }

            // A recording sitting in the folder means the last one never
            // became a meeting. Surface it now: on disk and unmentioned is the
            // same as lost.
            let orphans = find_orphans(&handle, Stubs::Prune);
            let recovered = !orphans.is_empty();
            set_status(&handle, move |s| s.orphans = orphans);

            let snapshot = {
                let state = handle.state::<AppState>();
                let s = state.status.lock().unwrap();
                s.clone()
            };
            update_tray(&handle, &snapshot);

            // Nothing to configure means nothing to look at: it starts in the
            // tray. The first run has no session, so it opens to sign-in —
            // unless Windows started it at login, where putting a window in
            // front of whatever someone is doing is not a welcome.
            let launched_by_windows = std::env::args().any(|a| a == "--autostart");
            if (snapshot.phase == Phase::Setup && !launched_by_windows) || recovered {
                // A recovered recording opens the window even at login: it is
                // the one thing worth interrupting for, because until it is
                // sent it is a meeting nobody has notes for.
                show_window(&handle);
            }
            if recovered {
                notify(
                    &handle,
                    "A recording was left behind",
                    "Omni Recorder has a recording that never became a meeting. Open it to send it.",
                );
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window is "get out of my way", not "quit" — the
            // hotkey has to keep working, which is the entire point.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Omni Recorder")
        .run(|_app, event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                // Same reason: the window closing must not take the tray with
                // it, or the app disappears the first time you tidy up. Quit
                // from the tray menu carries an exit code, and that one is
                // meant, so it is allowed through.
                if code.is_none() {
                    api.prevent_exit();
                }
            }
        });
}
