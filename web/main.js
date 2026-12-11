// Main-thread side of the web build: fetches the game data, spawns the
// engine worker, forwards keyboard input through a SharedArrayBuffer ring,
// and blits the RGBA frames the worker posts back onto the canvas.

// Every data file the engine reads (upper-case DOS names, served from ../pal/).
const FILES = [
  "ABC.MKF", "BALL.MKF", "DATA.MKF", "F.MKF", "FBP.MKF", "FIRE.MKF",
  "GOP.MKF", "M.MSG", "MAP.MKF", "MGO.MKF", "MUS.MKF", "PAT.MKF",
  "RGM.MKF", "RNG.MKF", "SSS.MKF", "VOC.MKF",
  "WOR16.ASC", "WOR16.FON", "WORD.DAT",
];

// Localization files: [engine key, served path]. Optional — a data set without
// the English translation still boots (Chinese). The engine looks files up by
// upper-case name, and Pages is case-sensitive, hence the two spellings.
const OPTIONAL_FILES = [{ key: "M_ENG.SLF", path: "m_eng.slf" }];

// Order MUST match WEB_KEYS in src/web.rs: key events are sent as indexes.
const KEY_CODES = [
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Escape", "Insert", "Enter", "Space", "ControlLeft",
  "PageUp", "PageDown", "Home", "End",
  "KeyR", "KeyA", "KeyD", "KeyE", "KeyW", "KeyQ", "KeyF", "KeyS",
];
// Aliases folded onto an equivalent entry above.
const KEY_ALIASES = { NumpadEnter: "Enter", AltLeft: "Escape", AltRight: "Escape" };

const RING_CAPACITY = 128;

// Language: `?lang=en|zh`, persisted. Default English — the fork's point.
const LANG = (
  new URLSearchParams(location.search).get("lang") ||
  localStorage.getItem("pal-lang") ||
  "en"
).toLowerCase();
localStorage.setItem("pal-lang", LANG);

const canvas = document.getElementById("screen");
const status = document.getElementById("status");

// WebGL2 upscaling presenter (upscale.js); falls back to 2d internally.
const presenter = new PalPresenter(canvas);
const filterSel = document.getElementById("filter");
if (presenter.gl) {
  filterSel.value = presenter.filter;
  filterSel.addEventListener("change", () => {
    presenter.setFilter(filterSel.value);
    filterSel.blur(); // give the keyboard back to the game
  });
  // The NN upscaler degrades to xbr when WebGPU/shader-f16 is unavailable;
  // keep the dropdown in sync and gray the option out.
  presenter.onFilterChange = (f) => { filterSel.value = f; };
  presenter.onNNFailed = () => {
    filterSel.querySelector('option[value="nn"]').disabled = true;
  };
} else {
  document.getElementById("filterbar").hidden = true;
}

// Language picker: the engine's text table is chosen at boot, so a change
// reloads the page with the new `?lang=`.
const langSel = document.getElementById("lang");
if (langSel) {
  langSel.value = LANG.startsWith("zh") ? "zh" : "en";
  langSel.addEventListener("change", () => {
    localStorage.setItem("pal-lang", langSel.value);
    location.search = `?lang=${langSel.value}`;
  });
}

// Page chrome follows the same language as the game (English by default);
// Chinese strings are the upstream originals.
const STRINGS = {
  en: {
    filter: "Graphics:", nn: "AI HD (Real-ESRGAN)", xbr: "Smooth (xBR)",
    anime4k: "Anime (Anime4K)", off: "Original pixels",
    keys: "Arrow keys move · Space/Enter confirm · Esc menu · Battle keys: R combo, A auto, D defend, E item, W throw, Q flee, F magic, S status",
    about: "A complete Rust port (from SDLPAL) of the Legend of Sword and Fairy DOS engine, running the original game data directly in the browser via wasm ·",
    repo: "GitHub repository",
    copyright: "Legend of Sword and Fairy is copyright Softstar Entertainment; this page is for technical study and nostalgia only, no commercial use · Engine ported from",
    gpl: "(GPL-3.0)", sound: "🔇 Tap the screen to enable sound",
    repeat: "Combo", cancel: "Cancel", ok: "Confirm",
  },
  zh: {
    filter: "畫質增強:", nn: "AI 高清（Real-ESRGAN）", xbr: "平滑（xBR）",
    anime4k: "動漫（Anime4K）", off: "原始像素",
    keys: "方向鍵 移動 · 空格/回車 確認 · Esc 菜單 · 戰鬥: R 連擊 A 自動 D 防禦 E 物品 W 投擲 Q 逃跑 F 仙術 S 狀態",
    about: "《仙劍奇俠傳 DOS 版》遊戲引擎的完整 Rust 移植（自 SDLPAL），以 wasm 直接在瀏覽器中運行原版遊戲數據 ·",
    repo: "GitHub 倉庫",
    copyright: "《仙劍奇俠傳》版權歸大宇資訊股份有限公司所有，本頁面僅供技術研究與懷舊交流，禁止商業用途 · 引擎自",
    gpl: "移植（GPL-3.0）", sound: "🔇 點擊畫面開啟聲音 / tap to enable sound",
    repeat: "連擊", cancel: "取消", ok: "確認",
  },
};
const UI = STRINGS[LANG.startsWith("zh") ? "zh" : "en"];
for (const el of document.querySelectorAll("[data-i18n]")) {
  const v = UI[el.dataset.i18n];
  if (v) el.textContent = v;
}
for (const el of document.querySelectorAll("[data-touch]")) {
  const v = UI[el.dataset.touch];
  if (v) el.textContent = v;
}
const soundEl = document.getElementById("sound");
if (soundEl) soundEl.textContent = UI.sound;

async function boot() {
  if (typeof SharedArrayBuffer === "undefined") {
    status.textContent =
      "SharedArrayBuffer unavailable — serve with COOP/COEP headers (use web/serve.py).";
    return;
  }

  // Key-event ring buffer: [0] = write count, [1] = engine read count
  // (debug), then RING_CAPACITY slots. Created (and listeners attached)
  // before the data fetch so keys pressed while loading aren't lost.
  const inputSab = new SharedArrayBuffer(4 * (2 + RING_CAPACITY));
  const input = new Int32Array(inputSab);
  window.__palInput = input; // debug handle

  const pushKey = (code, pressed) => {
    const id = KEY_CODES.indexOf(KEY_ALIASES[code] ?? code);
    if (id < 0) return false;
    const seq = Atomics.load(input, 0);
    Atomics.store(input, 2 + (seq % RING_CAPACITY), (id << 1) | (pressed ? 1 : 0));
    Atomics.store(input, 0, seq + 1);
    return true;
  };
  window.addEventListener("keydown", (e) => {
    if (pushKey(e.code, true)) e.preventDefault();
  });
  window.addEventListener("keyup", (e) => {
    if (pushKey(e.code, false)) e.preventDefault();
  });

  // Virtual gamepad (touch devices): buttons push the same key ring entries.
  // Pointer capture keeps the release firing even if the finger slides off.
  for (const btn of document.querySelectorAll("#touch [data-key]")) {
    const code = btn.dataset.key;
    btn.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      pushKey(code, true);
      try { btn.setPointerCapture(e.pointerId); } catch (_) {}
    });
    for (const ev of ["pointerup", "pointercancel"]) {
      btn.addEventListener(ev, (e) => {
        e.preventDefault();
        pushKey(code, false);
      });
    }
    btn.addEventListener("contextmenu", (e) => e.preventDefault());
  }

  // Audio: an AudioWorklet drains a sample ring the engine worker fills.
  // 8-byte header (write/read counters) + 16384 stereo f32 frames.
  let audioSab = null;
  let audioRate = 44100;
  let audioCtx = null;
  try {
    // iOS 17+: without a "playback" audio session, the ringer/silent switch
    // mutes Web Audio entirely even when the context is running.
    if (navigator.audioSession) navigator.audioSession.type = "playback";
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    audioRate = audioCtx.sampleRate;
    audioSab = new SharedArrayBuffer(8 + 16384 * 2 * 4);
    await audioCtx.audioWorklet.addModule("worklet.js");
    const node = new AudioWorkletNode(audioCtx, "pal-audio", {
      outputChannelCount: [2],
      processorOptions: { sab: audioSab },
    });
    node.connect(audioCtx.destination);
    window.__palAudio = audioSab; // debug handle
  } catch (e) {
    console.warn("audio unavailable:", e);
    audioSab = null;
  }
  // Browsers keep the context suspended until a user gesture. On touch
  // devices there is no keydown, and tap "click" events can be swallowed by
  // zoom heuristics — touchend/pointerup are the activation events that
  // reliably fire on a tap. A visible hint shows until the context runs.
  const soundHint = document.getElementById("sound");
  const updateSoundHint = () => {
    soundHint.hidden = !audioCtx || audioCtx.state === "running";
  };
  const resumeAudio = () => {
    if (!audioCtx || audioCtx.state === "running") return;
    audioCtx.resume();
    // WebKit needs an actual (silent) buffer played from within the gesture
    // to unlock the output path on some iOS versions.
    const src = audioCtx.createBufferSource();
    src.buffer = audioCtx.createBuffer(1, 1, audioCtx.sampleRate);
    src.connect(audioCtx.destination);
    src.start(0);
  };
  if (audioCtx) {
    audioCtx.onstatechange = updateSoundHint;
    updateSoundHint();
  }
  for (const ev of ["keydown", "click", "pointerup", "touchend"]) {
    window.addEventListener(ev, resumeAudio);
  }

  // Fetch all game data up front (~13 MB).
  let loaded = 0;
  const total = FILES.length + OPTIONAL_FILES.length;
  const files = {};
  await Promise.all(FILES.map(async (name) => {
    const resp = await fetch(`../pal/${name}`);
    if (!resp.ok) throw new Error(`fetch ${name}: HTTP ${resp.status}`);
    files[name] = new Uint8Array(await resp.arrayBuffer());
    status.textContent = `loading game data… ${++loaded}/${total}`;
  }));

  // Localization files are optional: a data set without them still boots.
  await Promise.all(OPTIONAL_FILES.map(async ({ key, path }) => {
    try {
      const resp = await fetch(`../pal/${path}`);
      if (resp.ok) files[key] = new Uint8Array(await resp.arrayBuffer());
    } catch (_) {
      // Ignore: the engine falls back to the original Big5 text.
    }
    status.textContent = `loading game data… ${++loaded}/${total}`;
  }));

  // English needs the translation file; Chinese pins the original M.MSG.
  const wantEn = !LANG.startsWith("zh");
  if (wantEn && !files["M_ENG.SLF"]) {
    console.warn("m_eng.slf not found — falling back to the Chinese text");
  }
  const msgFile = wantEn && files["M_ENG.SLF"] ? "m_eng.slf" : "off";

  // Seed saved games (slots 1-5) from localStorage into the file map.
  for (let slot = 1; slot <= 5; slot++) {
    const b64 = localStorage.getItem(`pal-save-${slot}`);
    if (!b64) continue;
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    files[`${slot}.RPG`] = u8;
  }

  const worker = new Worker("worker.js");
  worker.onmessage = (e) => {
    if (e.data && e.data.byteLength === 320 * 200 * 4) {
      status.textContent = "";
      presenter.present(new Uint8Array(e.data.buffer));
    } else if (e.data && e.data.palSave !== undefined) {
      // Persist a saved game posted by the engine.
      const u8 = e.data.data;
      let bin = "";
      for (let i = 0; i < u8.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
      }
      localStorage.setItem(`pal-save-${e.data.palSave}`, btoa(bin));
    } else if (typeof e.data === "string") {
      status.textContent = e.data; // worker status/error text
    }
  };
  worker.onerror = (e) => { status.textContent = `worker error: ${e.message}`; };
  worker.postMessage({ files, input: inputSab, audio: audioSab, audioRate, msgFile },
    Object.values(files).map((u8) => u8.buffer));
  status.textContent = "starting engine…";
}

boot().catch((e) => { status.textContent = String(e); });
