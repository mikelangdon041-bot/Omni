// The window is a view of one thing: the status the Rust side emits. It never
// keeps its own copy of what is happening, so a recording started by the
// hotkey while this window was hidden shows up correctly the moment it opens.

// Plain HTML with no bundler, so Tauri is reached through the global rather
// than an npm import. That global exists because `withGlobalTauri` is on in
// tauri.conf.json; without it this line is the first thing that breaks, and
// the window renders as a blank rectangle.
const invoke = window.__TAURI__.core.invoke;
const listen = window.__TAURI__.event.listen;

const $ = (id) => document.getElementById(id);
const show = (id, on) => {
  $(id).hidden = !on;
};

/// The three views are very different heights — two fields to sign in, a
/// button to record, a page of settings — so one fixed window size leaves
/// most of it empty most of the time. Size to whatever is actually on screen.
///
/// setSize takes the *outer* size, so the title bar and borders have to be
/// added on top of the content; measuring them beats guessing, because it is
/// the difference between a snug window and one with a scrollbar in it.
async function fitWindow() {
  // Everything on screen, not just the active section: the unfinished-recording
  // banner sits outside them all, and measuring only sections cropped it off.
  const shown = [...document.body.children].filter(
    (el) => !el.hidden && el.tagName !== "SCRIPT" && el.getBoundingClientRect().height > 0,
  );
  if (!shown.length) return;
  const tops = shown.map((el) => el.getBoundingClientRect().top);
  const bottoms = shown.map((el) => el.getBoundingClientRect().bottom);
  const content = Math.max(...bottoms) - Math.min(...tops);
  const { getCurrentWindow, LogicalSize } = window.__TAURI__.window;
  const win = getCurrentWindow();
  try {
    const [outer, inner, scale] = await Promise.all([
      win.outerSize(),
      win.innerSize(),
      win.scaleFactor(),
    ]);
    const chrome = (outer.height - inner.height) / scale;
    // Body padding, top and bottom, plus the frame.
    const height = Math.ceil(content) + 44 + chrome;
    await win.setSize(new LogicalSize(440, Math.min(820, Math.max(240, height))));
  } catch {
    // Sizing is a nicety; a window that will not resize is still usable.
  }
}

// Content height is only known after layout, and again after fonts land.
const refit = () => requestAnimationFrame(() => requestAnimationFrame(fitWindow));

let status = null;
// The compose picker sits outside the phase-driven views below — it can come
// up regardless of whether recording is signed in, idle, or mid-upload, so it
// is tracked as its own flag rather than folded into `status.phase`.
let showingCompose = false;
let devices = { inputs: [], outputs: [] };
// Declared up here with the rest of the module state because render() reads it,
// and render() must never be the thing that touches it first.
let folders = [];
let foldersAsked = false;
// Which phase we last fetched folders for — resets `foldersAsked` on every
// fresh recording rather than once per app launch, so a folder created on
// the website while this app sat in the tray shows up next time, not only
// after a restart.
let lastPhase = null;
// "+ New person" / "+ New topic" chosen from the select — which kind, so the
// form knows what it's creating and can send the right label.
let creatingFolderKind = null;
/** Settings is a separate view rather than a state of the main one. */
let showingSettings = false;

const mmss = (s) =>
  `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;

function render() {
  if (!status) return;

  // The picker takes over the whole window while it's up, independent of
  // sign-in or recording state: it never touches the desktop session at all,
  // it just opens a browser tab, so nothing about auth or recording gates it.
  show("compose", showingCompose);
  if (showingCompose) {
    show("setup", false);
    show("main", false);
    show("settings", false);
    show("recovered", false);
    refit();
    return;
  }

  const signedIn = status.signed_in && status.omni_url;

  // A recording that outlived the run that made it, offered back rather than
  // left in a folder nobody would think to look in. Shown above both views on
  // purpose: a crash can also cost the session, and a stranded recording that
  // only appears once you happen to sign in is stranded twice.
  const orphan = (status.orphans || [])[0];
  const busy = status.phase === "recording" || status.phase === "working";
  show("recovered", Boolean(orphan) && !busy);
  if (orphan) {
    const length = orphan.minutes >= 1 ? `about ${orphan.minutes} min` : "under a minute";
    const more =
      status.orphans.length > 1 ? ` ${status.orphans.length - 1} more after this.` : "";
    $("recovered-note").textContent = signedIn
      ? `From ${orphan.when}, ${length}. It never became a meeting.${more}`
      : `From ${orphan.when}, ${length}. Sign in and it can still be sent.${more}`;
    $("recover-send").disabled = !signedIn;
  }

  show("setup", !signedIn);
  show("settings", signedIn && showingSettings);
  show("main", signedIn && !showingSettings);
  if (!signedIn) {
    // Being thrown back here mid-flow (an expired session, a recording that
    // could not be uploaded) has to say why, and where the recording went.
    $("setup-error").textContent = status.message || "";
    $("setup-error").hidden = !status.message;
    // Never overwrite a field being typed into: this runs on every status
    // event, not just the first.
    if (document.activeElement !== $("username")) {
      $("username").value = status.username || "";
    }
    refit();
    return;
  }

  const recording = status.phase === "recording";
  const working = status.phase === "working";

  $("headline").textContent = recording
    ? "Recording"
    : working
      ? "Writing it up"
      : status.phase === "done"
        ? "Saved to Omni"
        : status.phase === "error"
          ? "Something went wrong"
          : "Ready";

  show("timer", recording);
  show("meter", recording);
  $("elapsed").textContent = mmss(status.seconds || 0);
  // A meter that only moves in the top of its range reads as broken during
  // speech, which sits low. Square-rooting it makes normal talking visible.
  $("meter-fill").style.width = `${Math.round(Math.sqrt((status.level || 0) / 100) * 100)}%`;

  // Open the whole time a title could still make it into the meeting: from
  // the first second of recording through the last second of the upload,
  // since capture() only reads it once the notes are about to be written.
  show("title-field", recording || working);
  if (document.activeElement !== $("meeting-title")) {
    $("meeting-title").value = status.title || "";
  }

  // Asked fresh for every new recording, not once per app launch: this app
  // can sit in the tray for days, and a folder created on the website in the
  // meantime has to show up next time without restarting the recorder.
  if (recording && lastPhase !== "recording" && lastPhase !== "working") {
    foldersAsked = false;
  }
  lastPhase = status.phase;
  if (recording || working) void loadFolders();

  // Same window of time as the title. Shown whenever a recording is live or
  // being written up — unlike the OneNote picker this replaced, it's always
  // useful: leaving it on Uncategorized is a fine answer, but it's always a
  // question worth asking.
  show("destination-field", (recording || working) && !creatingFolderKind);
  show("new-folder-form", (recording || working) && Boolean(creatingFolderKind));
  // Each slot independently, and never over one being used: this runs on every
  // status event, which is four times a second while recording.
  for (const [id, chosen] of [
    ["person-select", status.person_folder_id],
    ["topic-select", status.topic_folder_id],
  ]) {
    if (document.activeElement === $(id)) continue;
    $(id).value = folders.some((f) => f.id === chosen) ? chosen : "";
  }

  show("progress", working);
  $("progress-fill").style.width = `${status.percent || 0}%`;
  $("progress-label").textContent = status.message || "Working";
  $("progress-pct").textContent = `${status.percent || 0}%`;

  const note = $("note");
  note.className = "note";
  if (status.phase === "error") {
    note.textContent = status.message;
    note.classList.add("bad");
  } else if (status.phase === "done") {
    note.textContent = status.message ? `“${status.message}”` : "";
    note.classList.add("good");
  } else if (recording) {
    // The silence clock takes precedence over what is being captured: one is
    // a setting you already know, the other is about to end the recording.
    note.textContent = quietLine() || capturingLine();
  } else if (working) {
    note.textContent = "You can close this window. It keeps going in the tray.";
  } else {
    note.textContent = capturingLine();
  }

  // Every sign-in failure says "sign in", whichever layer refused it.
  show("sign-in-again", status.phase === "error" && /sign[- ]in/i.test(status.message || ""));

  const button = $("record");
  button.textContent = recording ? "Stop and write it up" : "Start recording";
  button.classList.toggle("stop", recording);
  button.disabled = working;

  // Only offered while it's still recording — once Stop hands it off to
  // upload/transcribe, the audio is on its way out and cancelling would just
  // orphan a half-finished job instead of cleanly discarding one.
  show("cancel-recording", recording);

  show("open-meeting", Boolean(status.last_meeting));
  $("hotkey-hint").textContent = status.hotkey;
  $("who").textContent = status.username;
  refit();
}

/** What the silence clock is up to, once it has been quiet long enough to be
    worth saying. Nothing before a minute: a pause between sentences is not
    news, and a line that appeared every time somebody stopped talking would be
    ignored by the time it mattered. */
function quietLine() {
  const limit = (status.stop_when_silent_minutes || 0) * 60;
  const quiet = status.quiet_seconds || 0;
  if (!limit || quiet < 60) return "";
  const left = Math.ceil((limit - quiet) / 60);
  return left > 0
    ? `Nothing heard for ${Math.floor(quiet / 60)} min. Stops and writes up in ${left} min.`
    : "Nothing heard for a while. Stopping and writing it up.";
}

/** Say plainly what will and will not be captured — this is the setting that
    silently costs you half a meeting when it is wrong. */
function capturingLine() {
  const parts = [];
  if (status.capture_system) parts.push("what you hear");
  if (status.capture_mic) parts.push("your microphone");
  if (parts.length === 0) return "Nothing is selected to record. Open Settings.";
  return `Capturing ${parts.join(" and ")}.`;
}

function fillDeviceSelects() {
  const build = (select, list, chosen, defaultLabel) => {
    select.innerHTML = "";
    const auto = document.createElement("option");
    auto.value = "";
    const fallback = list.find((d) => d.is_default);
    auto.textContent = fallback
      ? `${defaultLabel} (${fallback.name})`
      : defaultLabel;
    select.append(auto);
    for (const device of list) {
      const option = document.createElement("option");
      option.value = device.id;
      option.textContent = device.name;
      select.append(option);
    }
    select.value = list.some((d) => d.id === chosen) ? chosen : "";
  };
  build($("mic-device"), devices.inputs, status.mic_device_id, "Windows default");
  build($("system-device"), devices.outputs, status.system_device_id, "Windows default");
}

async function openSettings() {
  try {
    devices = await invoke("list_audio_devices");
  } catch (e) {
    $("settings-error").textContent = String(e);
    $("settings-error").hidden = false;
  }
  $("capture-mic").checked = status.capture_mic;
  $("capture-system").checked = status.capture_system;
  $("keep-audio").checked = status.keep_audio;
  $("keep-transcript").checked = status.keep_transcript;
  $("open-when-done").checked = status.open_when_done;
  $("start-at-login").checked = status.start_at_login;
  $("hotkey").value = status.hotkey;
  // Each rule is a checkbox plus a number, and zero is how the Rust side
  // stores "off" — so the box reflects whether there is a number at all, and
  // the field keeps a sensible one to switch back on with.
  $("stop-when-silent").checked = status.stop_when_silent_minutes > 0;
  $("silent-minutes").value = status.stop_when_silent_minutes || 5;
  $("stop-when-screen-off").checked = status.stop_when_screen_off;
  $("long-nudge").checked = status.long_recording_hours > 0;
  $("nudge-hours").value = status.long_recording_hours || 2;
  $("nudge-repeat").value = status.long_recording_repeat_minutes || 30;
  $("url").value = status.omni_url;
  fillDeviceSelects();
  showingSettings = true;
  render();
}

// --- wiring ----------------------------------------------------------------

$("signin").addEventListener("submit", async (e) => {
  e.preventDefault();
  const button = $("signin-button");
  const error = $("setup-error");
  error.hidden = true;
  button.disabled = true;
  button.textContent = "Signing in…";
  try {
    await invoke("sign_in", {
      username: $("username").value,
      password: $("password").value,
    });
    $("password").value = "";
  } catch (e) {
    error.textContent = String(e);
    error.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = "Sign in";
  }
});

$("record").addEventListener("click", () => invoke("toggle_recording"));

/** Two clicks to throw a recording away, both inside this window. The first
    turns the button into the question; the second, within a few seconds,
    means it. window.confirm() was used here and never came back true inside
    the recorder's webview, so "Delete it" silently did nothing. */
function armed(button, question, act) {
  const label = button.textContent;
  let timer = null;
  button.addEventListener("click", () => {
    if (button.dataset.armed) {
      clearTimeout(timer);
      delete button.dataset.armed;
      button.textContent = label;
      button.classList.remove("danger");
      act();
      return;
    }
    button.dataset.armed = "1";
    button.textContent = question;
    button.classList.add("danger");
    timer = setTimeout(() => {
      delete button.dataset.armed;
      button.textContent = label;
      button.classList.remove("danger");
    }, 4000);
  });
}

// No confirm on Stop — losing that would cost a whole meeting — but this
// button's entire purpose is throwing the recording away, so it asks: opening
// the window mid-meeting to check on it is exactly the moment a stray click
// here would otherwise cost the meeting for real.
armed($("cancel-recording"), "Click again to discard it for good", () => {
  void invoke("cancel_recording");
});

$("meeting-title").addEventListener("input", () => {
  void invoke("set_title", { title: $("meeting-title").value });
});

// --- Where the meeting is filed ------------------------------------------

// Fetched once, lazily, the first time a recording could use them. Doing it at
// startup would put a network call on the path of an app that is meant to sit
// in the tray costing nothing, for a feature most launches never touch.
async function loadFolders() {
  if (foldersAsked) return;
  foldersAsked = true;
  try {
    folders = await invoke("list_folders");
    fillFolderSelects();
    $("folders-error").hidden = true;
    render();
  } catch (e) {
    // Worth saying rather than swallowing: an empty picker and a picker that
    // failed to load look identical otherwise, and a silent one reads as
    // "you have no folders" when the real answer is "this couldn't reach
    // Omni." Tries again fresh on the next recording, same as any other load.
    $("folders-error").textContent = `Could not load your people/topics: ${e}`;
    $("folders-error").hidden = false;
    refit();
  }
}

// Fills one <select> from the folders of one kind, plus a trailing "+ New…"
// — shared by both the person and topic dropdowns rather than written twice.
function fillOneSelect(select, kind, newLabel) {
  const chosen = select.value;
  select.innerHTML = '<option value="">— none —</option>';
  for (const f of folders.filter((f) => f.kind === kind)) {
    const option = document.createElement("option");
    option.value = f.id;
    option.textContent = f.name;
    select.appendChild(option);
  }
  const create = document.createElement("option");
  create.value = "__new__";
  create.textContent = newLabel;
  select.appendChild(create);
  select.value = folders.some((f) => f.id === chosen) ? chosen : "";
}

function fillFolderSelects() {
  fillOneSelect($("person-select"), "person", "+ New person…");
  fillOneSelect($("topic-select"), "topic", "+ New topic…");
}

// The two slots are independent: a meeting is filed under a person, a topic,
// both, or neither, and picking one never disturbs the other.
function chooseFolder(select, kind) {
  if (select.value === "__new__") {
    creatingFolderKind = kind;
    $("new-folder-heading").textContent = kind === "person" ? "New person" : "New topic";
    $("new-folder-name").value = "";
    render();
    requestAnimationFrame(() => $("new-folder-name").focus());
    return;
  }
  void invoke("set_folder", {
    kind,
    id: select.value,
    // The empty option's label is "— none —", which is not a folder name.
    name: select.value ? select.selectedOptions[0]?.textContent || "" : "",
  });
}

$("person-select").addEventListener("change", () => chooseFolder($("person-select"), "person"));
$("topic-select").addEventListener("change", () => chooseFolder($("topic-select"), "topic"));

$("new-folder-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("new-folder-name").value.trim();
  if (!name || !creatingFolderKind) return;
  try {
    const folder = await invoke("create_folder", { kind: creatingFolderKind, name });
    folders = [...folders, folder];
    fillFolderSelects();
    // Only its own slot: creating a topic mid-meeting must not unfile the
    // person the meeting is already with.
    $(folder.kind === "person" ? "person-select" : "topic-select").value = folder.id;
    await invoke("set_folder", { kind: folder.kind, id: folder.id, name: folder.name });
  } catch (e) {
    window.alert(String(e));
  } finally {
    creatingFolderKind = null;
    render();
  }
});

$("new-folder-cancel").addEventListener("click", () => {
  creatingFolderKind = null;
  render();
});

$("recover-send").addEventListener("click", () => {
  const orphan = (status.orphans || [])[0];
  if (orphan) void invoke("recover", { path: orphan.path }).catch(() => {});
});

// The recording is the only copy, so this asks once before it goes.
armed($("recover-discard"), "Delete for good?", () => {
  const orphan = (status.orphans || [])[0];
  if (!orphan) return;
  invoke("discard_orphan", { path: orphan.path }).catch((e) => {
    $("recovered-note").textContent = `Could not delete it: ${e}`;
  });
});
$("open-meeting").addEventListener("click", () => invoke("open_url", { url: status.last_meeting }));
$("settings-open").addEventListener("click", openSettings);
$("settings-close").addEventListener("click", () => {
  showingSettings = false;
  render();
});

$("settings-save").addEventListener("click", async () => {
  const error = $("settings-error");
  error.hidden = true;
  try {
    await invoke("save_settings", {
      patch: {
        omni_url: $("url").value,
        mic_device_id: $("mic-device").value,
        system_device_id: $("system-device").value,
        capture_mic: $("capture-mic").checked,
        capture_system: $("capture-system").checked,
        keep_audio: $("keep-audio").checked,
        keep_transcript: $("keep-transcript").checked,
        open_when_done: $("open-when-done").checked,
        start_at_login: $("start-at-login").checked,
        hotkey: $("hotkey").value,
        // Whole positive numbers only: these cross to Rust as u32, and a
        // blank or negative box would fail the whole save rather than the one
        // field. Unchecked sends 0, which is how each rule is turned off.
        stop_when_silent_minutes: $("stop-when-silent").checked ? minutes("silent-minutes", 5) : 0,
        stop_when_screen_off: $("stop-when-screen-off").checked,
        long_recording_hours: $("long-nudge").checked ? minutes("nudge-hours", 2) : 0,
        long_recording_repeat_minutes: minutes("nudge-repeat", 30),
      },
    });
    showingSettings = false;
    render();
  } catch (e) {
    // Most often a shortcut another app already owns, which has to be said
    // rather than silently left unregistered.
    error.textContent = String(e);
    error.hidden = false;
  }
});

/** One number box, as a whole number of at least 1. */
function minutes(id, fallback) {
  const value = Math.round(Number($(id).value));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// Drops the stored session and goes to the sign-in form with the username
// already filled in. Any unfinished recording stays in the banner above it,
// and becomes sendable again the moment the sign-in works.
$("sign-in-again").addEventListener("click", () => {
  void invoke("sign_out", {
    reason: "Sign in again, then press Send it to Omni to save the recording.",
  });
});

$("sign-out").addEventListener("click", async () => {
  await invoke("sign_out");
  showingSettings = false;
});

// Typing a shortcut is guesswork; capturing the keypress is not.
$("hotkey").addEventListener("keydown", (e) => {
  e.preventDefault();
  const parts = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Super");
  const key = e.key;
  if (!["Control", "Alt", "Shift", "Meta"].includes(key)) {
    parts.push(key.length === 1 ? key.toUpperCase() : key);
  }
  if (parts.length) $("hotkey").value = parts.join("+");
});

// --- Writing Studio picker ---------------------------------------------

function closeCompose() {
  showingCompose = false;
  render();
  // Same reflex as closing after a recording finishes: it opened to do one
  // thing, and once it's done it should get out of the way again.
  void invoke("hide_window");
}

$("compose-close").addEventListener("click", closeCompose);

// Same handoff as the type tiles, with the website told there is a message on
// the clipboard waiting. It is the browser that reads the clipboard, not this
// app: Windows will hand it over here without asking, but the piece has to be
// created against the signed-in web session anyway, so the read happens where
// the piece does — behind one click, which is what Chrome requires.
$("compose-reply").addEventListener("click", () => {
  void invoke("open_url", { url: `${status.omni_url}/writing-studio?reply=1` });
  closeCompose();
});

for (const button of document.querySelectorAll(".type-btn")) {
  button.addEventListener("click", () => {
    const type = button.dataset.type;
    // The website already knows how to turn a type into a fresh piece — see
    // the `type` query param handling in writing-studio/page.tsx. Sending you
    // there rather than rebuilding the intake box here is the whole point:
    // one prompt, one set of chips, one place to keep in sync.
    void invoke("open_url", { url: `${status.omni_url}/writing-studio?type=${type}` });
    closeCompose();
  });
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && showingCompose) closeCompose();
});

listen("open-compose", () => {
  showingCompose = true;
  render();
});

listen("status", (event) => {
  status = event.payload;
  render();
});

invoke("get_status").then((s) => {
  status = s;
  render();
});
