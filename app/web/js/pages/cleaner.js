import { api, confirmDialog, debounce, esc, fmtBytes, fmtDate, fmtNum, pollJob, toast } from '../api.js';
import { icon } from '../icons.js';
import { JunkStack } from '../clean-stack.js';
import { Odometer, Sfx, relTime, sinceLabel } from '../fx.js';

const ICONS = {
  user_temp: 'eraser',
  browser_cache: 'globe',
  thumbnails: 'layers',
  gpu_shaders: 'sparkles',
  dev_caches: 'package',
  recent_items: 'clock',
  recycle_bin: 'trash-2',
  crash_dumps: 'file',
  error_reports: 'triangle-alert',
  update_cache: 'refresh-cw',
  prefetch: 'zap',
  system_temp: 'sparkles',
  win_logs: 'file',
  kernel_reports: 'triangle-alert',
  font_cache: 'layers',
};

const SHORT = {
  user_temp: 'User temp',
  browser_cache: 'Browser cache',
  thumbnails: 'Thumbnails',
  gpu_shaders: 'Shaders',
  dev_caches: 'Dev caches',
  recent_items: 'Recent items',
  recycle_bin: 'Recycle Bin',
  crash_dumps: 'Crash dumps',
  error_reports: 'Error reports',
  update_cache: 'Update cache',
  prefetch: 'Prefetch',
  system_temp: 'System temp',
  win_logs: 'Windows logs',
  kernel_reports: 'Kernel reports',
  font_cache: 'Font cache',
};

const RISK_RANK = { Safe: 0, 'Usually safe': 0, Rebuilds: 1, 'Re-downloads': 1, 'Slows next start': 2, 'Slows next launch once': 2, Permanent: 3 };
const RISK_TONE = { Safe: 'ok', 'Usually safe': 'ok', Rebuilds: 'warn', 'Re-downloads': 'warn', 'Slows next start': 'warn', 'Slows next launch once': 'warn', Permanent: 'bad' };

const KEEP_KEY = 'sahri.cleaner.keep';
const AUTO_KEY = 'sahri.cleaner.auto';
const AGE_KEY = 'sahri.cleaner.age';
const SNAP_KEY = 'sahri.cleaner.snap';
const TARGET_KEY = 'sahri.cleaner.target';
const AGE_CHOICES = [0, 1, 7, 30];
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const ARM_MS = 8000;
const AMBIENT_MS = 30000;
const GB = 1024 ** 3;

const WIN_TOOL_LABEL = {
  disk_cleanup: 'Disk Cleanup',
  storage_settings: 'Storage settings',
  defrag: 'Defrag drives',
  apps: 'Installed apps',
  startup: 'Startup apps',
  windows_update: 'Windows Update',
  task_mgr: 'Task Manager',
  power: 'Power & sleep',
};

const LEFTOVER_ICONS = {
  windows_old: 'layers',
  hiberfil: 'moon',
  pagefile: 'hard-drive',
  swapfile: 'layers',
  installer_cache: 'package',
  upgrade_leftovers: 'arrow-up-down',
  upgrade_leftovers_ws: 'arrow-up-down',
  package_cache: 'package',
  winsxs: 'box',
};

function loadAge() {
  try {
    const n = Number(localStorage.getItem(AGE_KEY) || 0);
    return AGE_CHOICES.includes(n) ? n : 0;
  } catch {
    return 0;
  }
}

function loadSnap() {
  try {
    const raw = JSON.parse(localStorage.getItem(SNAP_KEY) || 'null');
    if (!raw || typeof raw !== 'object' || !raw.ts || !raw.bytes || typeof raw.bytes !== 'object') return null;
    const bytes = {};
    for (const [k, v] of Object.entries(raw.bytes)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) bytes[k] = v;
    }
    return { ts: Number(raw.ts) || 0, bytes };
  } catch {
    return null;
  }
}

function loadTarget() {
  try {
    const n = Number(localStorage.getItem(TARGET_KEY) || 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function ageLabel(days) {
  return days === 0 ? 'any age' : days === 1 ? 'older than 1 day' : `older than ${days} days`;
}

function loadKeep() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEEP_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((t) => typeof t === 'string' && t.length >= 2).slice(0, 8) : [];
  } catch {
    return [];
  }
}

function parseKeep(text) {
  return String(text || '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 2)
    .slice(0, 8);
}

function loadAuto() {
  try {
    const raw = JSON.parse(localStorage.getItem(AUTO_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return { on: false, minutes: 15 };
    return { on: Boolean(raw.on), minutes: [5, 15, 30, 60].includes(Number(raw.minutes)) ? Number(raw.minutes) : 15 };
  } catch {
    return { on: false, minutes: 15 };
  }
}

export function mount(root, ctx) {
  let cats = [];
  let sizes = {};
  let disk = null;
  let tempDir = '';
  let selected = new Set();
  let scanning = false;
  let scanningLabel = '';
  let cleanScan = 0;
  let cleaning = false;
  let armed = false;
  let armTimer = 0;
  let armRaf = 0;
  let scanned = false;
  let lastHadScan = false;
  let lastScanAt = null;
  let lastScanMs = 0;
  let lastScanTotal = 0;
  let inspecting = null; // { id, state, current, data, error, tab }
  let history = { sessions: [], lifetime: { freed: 0, deleted: 0, sessions: 0 }, by_cat: {} };
  let showAllHistory = false;
  let keepTerms = loadKeep();
  let keepDirty = false;
  let disposed = false;
  let sortMode = 'size';
  let filterMode = 'all';
  let auto = loadAuto();
  let autoTimer = 0;
  let autoNext = 0;
  let autoTick = 0;
  let dryRunning = false;
  let dryResult = null;
  let activity = [];
  let ambientTimer = 0;
  let ambient = false;
  let workshop = false;
  let paletteOpen = false;
  let tipsOpen = new Set();
  let lastScanTs = 0;
  let scanDone = 0;
  let scanTotal = 0;
  let simProgress = null;
  let simJob = null;
  let overlayEl = null;
  let palItems = [];
  let palIdx = 0;
  let palShown = [];
  let viewMode = 'stack';
  let explode = false;
  let whitelist = null;
  let ageDays = loadAge();
  let prevSnap = loadSnap();
  let snapDelta = null;
  let targetGB = loadTarget();
  let excluded = [];
  let leftovers = { state: 'idle', items: [], ts: 0, secs: 0, error: null };
  let leftoverJob = null;
  let wlBusy = false;
  const timers = [];
  const admin = Boolean(ctx.overview && ctx.overview.admin);
  const sfx = new Sfx();

  root.innerHTML = `
    <section class="cl-hero" id="cl-hero">
      <div class="cl-hazard" aria-hidden="true"></div>
      <div class="cl-hero-grid">
        <div class="cl-lead">
          <div class="cl-kicker-row">
            <span class="kicker">Recoverable space</span>
            <span class="cl-scan-state" id="cl-scan-state"><i></i>Starting</span>
            <span class="cl-ambient-tag" id="cl-ambient-tag" aria-hidden="true">Standby</span>
          </div>
          <div class="cl-total"><div class="cl-big" id="clean-total" role="status" aria-live="polite"></div></div>
          <div class="cl-meta" id="clean-meta">Scanning the usual hiding places…</div>
          <div class="cl-leds" id="cl-leds">
            <span class="cl-led" data-led="scan"><i></i><b>Scan</b><em>idle</em></span>
            <span class="cl-led" data-led="arm"><i></i><b>Arm</b><em>locked</em></span>
            <span class="cl-led" data-led="guard"><i></i><b>Guard</b><em>off</em></span>
            <span class="cl-led" data-led="watch"><i></i><b>Watch</b><em>off</em></span>
          </div>
          <div class="cl-health" id="cl-health" data-grade="none">
            <div class="cl-health-dial" role="img" aria-label="Drive health dial">
              <svg viewBox="0 0 80 80" width="80" height="80" aria-hidden="true">
                <circle class="cl-health-track" cx="40" cy="40" r="33"></circle>
                <circle class="cl-health-fill" id="health-arc" cx="40" cy="40" r="33" stroke-dasharray="207.345" stroke-dashoffset="207.345"></circle>
              </svg>
              <span class="cl-health-score mono" id="health-score">—</span>
            </div>
            <div class="cl-health-text">
              <div class="cl-health-top">
                <span class="kicker">Drive health</span>
                <b class="cl-health-grade" id="health-grade">Waiting for scan</b>
                <button type="button" class="btn sm cl-health-btn" id="cl-smart" title="Pick the safest categories automatically (H)">${icon('zap', 14)}Smart sweep</button>
              </div>
              <p class="cl-health-verdict" id="health-verdict">Scanning the drive to score it.</p>
              <p class="cl-health-why" id="health-why"></p>
            </div>
          </div>
          <div class="cl-progress hidden" id="cl-progress">
            <div class="cl-progress-track"><i></i></div>
            <span class="cl-progress-label" id="clean-progress-label"></span>
          </div>
          <div class="cl-stamp" id="cl-stamp"></div>
          <div class="cl-ticker" id="cl-ticker" aria-hidden="true"><i></i><span id="cl-ticker-text">Booting…</span></div>
          <div class="cl-pick">
            <span class="cl-pick-label">Pick</span>
            <div class="cl-chips" role="group" aria-label="Selection presets">
              <button type="button" class="chip" data-preset="all">Everything</button>
              <button type="button" class="chip" data-preset="caches">Caches only</button>
              <button type="button" class="chip" data-preset="none">None</button>
              <button type="button" class="chip" data-preset="top3" title="Select the three biggest categories only">${icon('focus', 13)}Top 3</button>
            </div>
            <span class="cl-pick-count" id="cl-pick-count"></span>
          </div>
          <div class="cl-actions">
            <button class="btn ghost" id="clean-rescan" type="button">${icon('refresh-cw', 16)}Rescan</button>
            <button class="btn ghost cl-iconbtn" id="cl-sound" type="button" aria-pressed="true" title="Sound effects (S)">${icon('volume-2', 16)}<span class="cl-sr">Sound</span></button>
            <button class="btn ghost cl-iconbtn" id="cl-keys" type="button" title="Keyboard shortcuts (?)">${icon('keyboard', 16)}<span class="cl-sr">Shortcuts</span></button>
            <button class="btn ghost cl-iconbtn" id="cl-contrast" type="button" aria-pressed="false" title="Workshop contrast (C)">${icon('eye', 16)}<span class="cl-sr">Contrast</span></button>
            <div class="cl-arm" id="cl-arm">
              <button type="button" class="arm-switch" id="arm-switch" role="switch" aria-checked="false" aria-label="Arm cleaning"><span class="arm-knob"></span></button>
              <span class="arm-text"><span class="arm-title" id="arm-title">Not armed</span><span class="arm-sub" id="arm-sub">Flip the switch to unlock cleaning</span></span>
              <span class="arm-timer" id="arm-timer" aria-hidden="true"><i></i></span>
            </div>
            <button class="btn primary cl-run" id="clean-run" type="button" disabled>${icon('eraser', 16)}<span id="clean-run-label">Clean selected</span></button>
          </div>
        </div>
        <div class="cl-stage" id="cl-stage">
          <div class="cl-stage-hud" aria-hidden="true">
            <span class="hud-corner tl"></span><span class="hud-corner tr"></span>
            <span class="hud-corner bl"></span><span class="hud-corner br"></span>
            <span class="hud-tick t"></span><span class="hud-tick b"></span>
          </div>
          <canvas id="junk-stack" role="img" aria-label="Junk chamber: every category drawn in 3D, sized by the space it holds. Drag to turn, click a shape to toggle it."></canvas>
          <div class="stack-tip hidden" id="stack-tip"></div>
          <div class="cl-stage-tools">
            <div class="cl-view" role="group" aria-label="Chamber view">
              <button type="button" class="cl-view-btn" data-view="stack" aria-pressed="true" title="Stacked discs">${icon('layers', 14)}<span>Stack</span></button>
              <button type="button" class="cl-view-btn" data-view="blocks" aria-pressed="false" title="Isometric blocks">${icon('box', 14)}<span>Blocks</span></button>
              <button type="button" class="cl-view-btn" data-view="ring" aria-pressed="false" title="Orbiting slabs">${icon('orbit', 14)}<span>Ring</span></button>
            </div>
            <button type="button" class="cl-view-btn cl-explode" id="cl-explode" aria-pressed="false" title="Explode the chamber">${icon('maximize-2', 14)}<span>Explode</span></button>
          </div>
          <div class="cl-stage-cap">${icon('layers', 14)}<span>Junk chamber · drag to turn · click a shape to toggle · <b>Ctrl K</b> to jump</span></div>
        </div>
      </div>
      <div class="cl-projection" id="cl-projection"></div>
    </section>
    <div id="cl-alert"></div>
    <div id="clean-banner" class="hidden"></div>
    <section class="panel cl-panel">
      <div class="panel-head cl-panel-head">
        <div>
          <h2 class="panel-title">What Sahri can clear</h2>
          <p class="panel-sub">Known junk locations only. Nothing outside this list is ever touched.</p>
        </div>
        <div class="cl-head-tools">
          <button type="button" class="btn ghost sm" id="cl-whitelist">${icon('shield-check', 15)}<span id="cl-wl-btn-label">Whitelist</span></button>
          <label class="cl-all"><input type="checkbox" class="check" id="clean-all"> Select all</label>
        </div>
      </div>
      <div class="cl-guard">
        <span class="cl-guard-label">Name guard</span>
        <div class="field cl-guard-field">${icon('shield', 15)}<input id="keep-input" type="text" placeholder="Names to leave alone, e.g. opencode, projects" autocomplete="off" spellcheck="false" aria-label="Names to leave alone"></div>
        <button type="button" class="btn ghost sm hidden" id="keep-recount">${icon('refresh-cw', 14)}Recount</button>
        <div class="cl-age" role="group" aria-label="Age guard: only delete files older than">
          <span class="cl-guard-label">Age guard</span>
          <div class="cl-age-chips">
            <button type="button" class="chip xs" data-age="0">Any age</button>
            <button type="button" class="chip xs" data-age="1">1 day</button>
            <button type="button" class="chip xs" data-age="7">7 days</button>
            <button type="button" class="chip xs" data-age="30">30 days</button>
          </div>
        </div>
        <span class="cl-guard-hint" id="keep-hint"></span>
      </div>
      <div class="cl-manifest-bar">
        <div class="cl-filters" role="group" aria-label="Filter by risk">
          <button type="button" class="chip xs" data-filter="all">All</button>
          <button type="button" class="chip xs" data-filter="safe">Safe</button>
          <button type="button" class="chip xs" data-filter="rebuild">Rebuilds</button>
          <button type="button" class="chip xs" data-filter="risky">Slows or permanent</button>
          <button type="button" class="chip xs" data-filter="selected">Selected</button>
        </div>
        <div class="cl-bar-right">
          <button type="button" class="btn ghost sm" id="cl-sort">${icon('arrow-up-down', 14)}<span id="cl-sort-label">Size</span></button>
          <button type="button" class="btn ghost sm" id="cl-simulate">${icon('play', 14)}Simulate</button>
        </div>
      </div>
      <div class="cl-selstrip" id="cl-selstrip"></div>
      <div class="panel-body flush" id="clean-list"></div>
    </section>
    <section class="panel cl-leftovers" id="cl-leftovers" aria-labelledby="cl-leftovers-title">
      <div class="panel-head cl-panel-head">
        <div>
          <h2 class="panel-title" id="cl-leftovers-title">Beyond the whitelist</h2>
          <p class="panel-sub">Big Windows files Sahri will never delete. A read-only look, so you know what is sitting there and which Windows tool handles it.</p>
        </div>
        <div class="cl-head-tools">
          <span class="cl-leftovers-stamp mono" id="cl-leftovers-stamp"></span>
          <button type="button" class="btn ghost sm" id="cl-leftovers-run">${icon('refresh-cw', 14)}Check again</button>
        </div>
      </div>
      <div class="panel-body flush" id="cl-leftovers-body">${leftoversHtml()}</div>
    </section>
    <div class="cl-lower">
      <section class="panel cl-log">
        <div class="panel-head cl-panel-head cl-log-head">
          <div>
            <h2 class="panel-title">Recovery log</h2>
            <p class="panel-sub">What Sahri has freed on this PC</p>
          </div>
          <div class="cl-log-tools">
            <div class="cl-life" id="life"></div>
            <div class="cl-export" role="group" aria-label="Export the report">
              <button type="button" class="btn ghost sm" id="export-csv" title="Download the manifest and log as CSV">${icon('file', 14)}Export CSV</button>
              <button type="button" class="btn ghost sm" id="export-json" title="Download the full report as JSON (X)">${icon('file', 14)}Export JSON</button>
            </div>
          </div>
        </div>
        <div class="panel-body" id="history-body"></div>
      </section>
      <div class="cl-side">
        <section class="panel cl-console">
          <div class="panel-head">
            <div>
              <h2 class="panel-title">Console</h2>
              <p class="panel-sub">Simulation, watch and activity</p>
            </div>
          </div>
          <div class="panel-body cl-console-body">
            <div class="cl-watch" id="cl-watch">
              <div class="cl-watch-head">
                <span class="cl-watch-title">${icon('timer', 14)}Auto-scan watch</span>
                <button type="button" class="arm-switch sm" id="watch-switch" role="switch" aria-checked="false" aria-label="Auto-scan watch"><span class="arm-knob"></span></button>
              </div>
              <div class="cl-watch-row">
                <span>Every</span>
                <select class="cl-select" id="watch-every" aria-label="Auto-scan interval">
                  <option value="5">5 min</option><option value="15">15 min</option><option value="30">30 min</option><option value="60">60 min</option>
                </select>
                <span class="cl-watch-next mono" id="watch-next">off</span>
              </div>
              <p class="cl-watch-note">Runs only while this page is open. Nothing is cleaned without the arm switch and a confirmation.</p>
            </div>
            <div class="cl-sim" id="cl-sim"></div>
            <div class="cl-activity">
              <div class="cl-activity-head">${icon('terminal', 13)}<span>Activity</span></div>
              <ul class="cl-activity-list" id="cl-activity"></ul>
            </div>
            <div class="cl-tool-body">
              <button class="cl-tool" id="flush-dns" type="button"><span class="cl-tool-icon">${icon('wind', 16)}</span><span class="cl-tool-text"><b>Flush DNS cache</b><span>Makes Windows look up site addresses again</span></span></button>
              <button class="cl-tool" id="restart-explorer" type="button"><span class="cl-tool-icon">${icon('rotate-ccw', 16)}</span><span class="cl-tool-text"><b>Restart Explorer</b><span>Brings the taskbar and Start menu back when they freeze</span></span></button>
              <button class="cl-tool" id="open-temp" type="button"><span class="cl-tool-icon">${icon('folder-open', 16)}</span><span class="cl-tool-text"><b>Open temp folder</b><span>Browse the biggest junk folder yourself</span></span></button>
              <button class="cl-tool" id="open-recycle" type="button"><span class="cl-tool-icon">${icon('trash-2', 16)}</span><span class="cl-tool-text"><b>Open Recycle Bin</b><span>Look inside before you empty it</span></span></button>
            </div>
            <div class="cl-winbox" id="cl-winbox">
              <div class="cl-winbox-head">${icon('external-link', 13)}<span>Windows toolbox</span></div>
              <div class="cl-winbox-grid" role="group" aria-label="Open a Windows tool">
                <button type="button" class="cl-win-tool" data-wintool="disk_cleanup" title="Opens cleanmgr.exe in its own window">${icon('hard-drive', 14)}<span>Disk Cleanup</span></button>
                <button type="button" class="cl-win-tool" data-wintool="storage_settings" title="Opens Windows Storage settings">${icon('layers', 14)}<span>Storage settings</span></button>
                <button type="button" class="cl-win-tool" data-wintool="defrag" title="Opens dfrgui.exe in its own window">${icon('gauge', 14)}<span>Defrag drives</span></button>
                <button type="button" class="cl-win-tool" data-wintool="apps" title="Opens Installed apps in Settings">${icon('box', 14)}<span>Installed apps</span></button>
                <button type="button" class="cl-win-tool" data-wintool="startup" title="Opens Startup apps in Settings">${icon('zap', 14)}<span>Startup apps</span></button>
                <button type="button" class="cl-win-tool" data-wintool="windows_update" title="Opens Windows Update in Settings">${icon('refresh-cw', 14)}<span>Windows Update</span></button>
                <button type="button" class="cl-win-tool" data-wintool="task_mgr" title="Opens taskmgr.exe in its own window">${icon('cpu', 14)}<span>Task Manager</span></button>
                <button type="button" class="cl-win-tool" data-wintool="power" title="Opens Power and sleep settings">${icon('power', 14)}<span>Power &amp; sleep</span></button>
              </div>
              <p class="cl-winbox-note">Opens the real Windows tool in its own window. Sahri does not change anything inside it. <kbd>L</kbd> checks what is beyond the whitelist.</p>
            </div>
          </div>
        </section>
      </div>
    </div>
    <div class="cl-overlay-root" id="cl-overlay-root"></div>`;

  const $ = (sel) => root.querySelector(sel);

  /* ---------------------------------------------------------------- sound */

  const soundBtn = $('#cl-sound');
  function paintSound() {
    soundBtn.setAttribute('aria-pressed', sfx.enabled ? 'true' : 'false');
    soundBtn.classList.toggle('is-off', !sfx.enabled);
    soundBtn.innerHTML = `${icon(sfx.enabled ? 'volume-2' : 'volume-x', 16)}<span class="cl-sr">Sound</span>`;
  }
  paintSound();
  const snd = (fn) => { try { fn(); } catch { /* never break the page for audio */ } };

  /* ---------------------------------------------------------------- activity */

  function logActivity(text, tone = '') {
    activity.unshift({ text, tone, ts: Date.now() });
    activity = activity.slice(0, 40);
    paintActivity();
  }
  function paintActivity() {
    const box = $('#cl-activity');
    if (!box) return;
    if (!activity.length) {
      box.innerHTML = '<li class="cl-act-empty">Nothing yet. Actions and results show up here.</li>';
      return;
    }
    box.innerHTML = activity.slice(0, 8).map((a) => {
      const t = new Date(a.ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      return `<li class="cl-act ${a.tone}"><span class="mono">${t}</span><span>${esc(a.text)}</span></li>`;
    }).join('');
  }

  /* ---------------------------------------------------------------- odometer */

  const odo = new Odometer($('#clean-total'));
  odo.setText('Scanning…');

  /* ---------------------------------------------------------------- stack */

  const stackTip = $('#stack-tip');
  const stack = new JunkStack($('#junk-stack'), {
    onHover: (layer, clientX, clientY) => {
      if (!layer) {
        stackTip.classList.add('hidden');
        return;
      }
      const stage = $('#cl-stage').getBoundingClientRect();
      const info = sizes[layer.id] || { bytes: layer.bytes, files: 0 };
      const cat = cats.find((c) => c.id === layer.id);
      stackTip.innerHTML = `<b>${esc(layer.name)}</b><span class="mono">${fmtBytes(info.bytes)} · ${fmtNum(info.files || 0)} items</span><span class="stack-tip-hint">${cat ? esc(cat.risk) : ''}${layer.on ? ' · selected, click to drop' : ' · click to select'}</span>`;
      stackTip.classList.remove('hidden');
      let x = clientX - stage.left + 14;
      let y = clientY - stage.top - 12;
      const tw = stackTip.offsetWidth;
      const th = stackTip.offsetHeight;
      if (x + tw > stage.width - 8) x = clientX - stage.left - tw - 14;
      if (y + th > stage.height - 8) y = stage.height - th - 8;
      if (y < 4) y = 4;
      stackTip.style.left = `${Math.max(4, x)}px`;
      stackTip.style.top = `${y}px`;
      if (layer.id !== hoveredLayer) {
        hoveredLayer = layer.id;
        snd(() => sfx.hover());
      }
    },
    onSelect: (id) => {
      toggleCat(id);
    },
  });
  let hoveredLayer = null;

  /* ---------------------------------------------------------------- state helpers */

  function canUse(c) {
    return admin || !c.admin;
  }
  function allSelectable() {
    return cats.filter((c) => canUse(c) && (sizes[c.id]?.bytes || 0) > 0);
  }
  function cacheSelectable() {
    return allSelectable().filter((c) => c.group === 'Temp and caches');
  }
  function selectedBytes() {
    let s = 0;
    for (const id of selected) s += sizes[id]?.bytes || 0;
    return s;
  }
  function selectedCats() {
    return cats.filter((c) => selected.has(c.id));
  }
  function stackLayers() {
    return cats.map((c) => ({
      id: c.id,
      name: c.name,
      short: SHORT[c.id] || c.name,
      bytes: sizes[c.id]?.bytes || 0,
      on: selected.has(c.id),
      usable: canUse(c),
    }));
  }
  function rank(c) {
    return RISK_RANK[c.risk] ?? 0;
  }
  function needsAdminText(c) {
    return c.admin ? (admin ? 'Administrator' : 'Needs administrator') : '';
  }

  /* ---------------------------------------------------------------- hero */

  function setTotal(bytes, animate = true) {
    if (odo.mode === 'text') {
      odo.setUnit(Math.max(bytes, lastScanTotal, 1));
    }
    odo.set(bytes, animate);
  }

  function paintLeds() {
    const led = (name) => root.querySelector(`.cl-led[data-led="${name}"]`);
    const set = (name, state, text) => {
      const el = led(name);
      if (!el) return;
      el.dataset.state = state;
      el.querySelector('em').textContent = text;
    };
    set('scan', scanning ? 'live' : scanned ? 'ok' : 'idle', scanning ? 'running' : scanned ? 'ready' : 'idle');
    set('arm', armed ? 'live' : 'idle', armed ? 'unlocked' : 'locked');
    set('guard', keepTerms.length ? 'warn' : 'idle', keepTerms.length ? `${keepTerms.length} name${keepTerms.length === 1 ? '' : 's'}` : 'off');
    set('watch', auto.on ? 'live' : 'idle', auto.on ? `${auto.minutes} min` : 'off');
  }

  function paintStamp() {
    const el = $('#cl-stamp');
    if (!el) return;
    if (!scanned || !lastScanAt) {
      el.innerHTML = `<span class="cl-stamp-id">SCAN —</span><span class="cl-stamp-sep"></span><span class="cl-stamp-cell">waiting for the first pass</span>`;
      return;
    }
    const usable = cats.filter(canUse).length;
    const skipped = cats.length - usable;
    const deltaCell = snapDelta && Math.abs(snapDelta.total) >= 0.5 * GB
      ? `<span class="cl-stamp-cell delta ${snapDelta.total > 0 ? 'up' : 'down'}">${snapDelta.total > 0 ? '+' : '−'}${fmtBytes(Math.abs(snapDelta.total))} vs last scan</span>`
      : '';
    el.innerHTML = `
      <span class="cl-stamp-id">SCAN ${String(cleanScan).padStart(2, '0')}</span>
      <span class="cl-stamp-sep"></span>
      <span class="cl-stamp-cell">${lastScanAt}</span>
      <span class="cl-stamp-cell">${usable}/${cats.length} categories</span>
      <span class="cl-stamp-cell">${lastScanMs ? `${(lastScanMs / 1000).toFixed(1)} s` : '—'}</span>
      ${ageDays > 0 ? `<span class="cl-stamp-cell age">only files ${esc(ageLabel(ageDays))}</span>` : ''}
      ${excluded.length ? `<span class="cl-stamp-cell age">${excluded.length} location${excluded.length === 1 ? '' : 's'} left alone</span>` : ''}
      ${deltaCell}
      ${skipped ? `<span class="cl-stamp-cell warn">${skipped} need admin</span>` : ''}`;
  }

  /* ---------------------------------------------------------------- health dial */

  function healthState() {
    if (!disk || !disk.total || !scanned) return null;
    const total = disk.total || 1;
    const freePct = (disk.free / total) * 100;
    const usedPct = 100 - freePct;
    const totalAll = Object.values(sizes).reduce((s, v) => s + (v.bytes || 0), 0);
    const junkShare = totalAll / total;
    const reasons = [];
    let score = 100;

    const freePenalty = freePct >= 25 ? 0 : freePct <= 5 ? 30 : Math.round((30 * (25 - freePct)) / 20);
    score -= freePenalty;
    reasons.push(`${Math.round(freePct)}% of the drive is free`);
    const junkPenalty = junkShare <= 0.001 ? 0 : junkShare >= 0.08 ? 32 : Math.round(32 * (junkShare / 0.08));
    if (junkPenalty > 0) {
      score -= junkPenalty;
      const n = Object.values(sizes).filter((v) => (v.bytes || 0) > 0).length;
      reasons.push(`${fmtBytes(totalAll)} of recoverable junk in ${n} ${n === 1 ? 'category' : 'categories'}`);
    } else {
      reasons.push('No recoverable junk found');
    }
    const age = lastScanTs ? Math.floor(Date.now() / 1000 - lastScanTs) : 0;
    if (age > 300) {
      score -= 8;
      reasons.push('this scan is over five minutes old');
    }
    const skipped = cats.filter((c) => !canUse(c)).length;
    if (skipped) {
      score -= Math.min(12, skipped * 4);
      reasons.push(`${skipped} categories need administrator to check`);
    }
    score = Math.max(5, Math.min(100, Math.round(score)));

    let grade = 'Healthy';
    let tone = 'ok';
    let verdict = 'Good shape. A light sweep now and then keeps it that way.';
    if (score < 45) {
      grade = 'Critical';
      tone = 'bad';
      verdict = 'Almost full. Sweep the safe categories now and look at what is beyond the whitelist.';
    } else if (score < 65) {
      grade = 'Needs a sweep';
      tone = 'warn';
      verdict = 'Filling up. Smart sweep picks the safest categories to clear.';
    } else if (score < 85) {
      grade = 'Fine';
      tone = 'ok';
      verdict = 'In decent shape. A quick sweep would tidy it up.';
    }
    return { score, grade, tone, verdict, reasons, freePct, usedPct, junk: totalAll, age };
  }

  function paintHealth() {
    const box = $('#cl-health');
    if (!box) return;
    const h = healthState();
    const arc = $('#health-arc');
    const C = 207.345;
    if (!h) {
      box.dataset.grade = 'none';
      $('#health-score').textContent = '—';
      $('#health-grade').textContent = scanning ? 'Scanning…' : 'Waiting for scan';
      $('#health-verdict').textContent = 'Scanning the drive to score it.';
      $('#health-why').textContent = '';
      if (arc) arc.setAttribute('stroke-dashoffset', String(C));
      box.setAttribute('aria-label', 'Drive health: waiting for the scan');
      return;
    }
    box.dataset.grade = h.tone;
    $('#health-score').textContent = String(h.score);
    $('#health-grade').textContent = h.grade;
    $('#health-verdict').textContent = h.verdict;
    $('#health-why').textContent = h.reasons.slice(0, 3).join(' · ');
    if (arc) arc.setAttribute('stroke-dashoffset', (C * (1 - h.score / 100)).toFixed(2));
    box.setAttribute('aria-label', `Drive health ${h.score} out of 100: ${h.grade}`);
  }

  function smartSweep() {
    if (scanning || cleaning) {
      snd(() => sfx.denied());
      return;
    }
    const pool = allSelectable();
    if (!pool.length) {
      snd(() => sfx.denied());
      toast('Nothing to sweep yet. Run a scan first.', 'info');
      return;
    }
    const safe = pool.filter((c) => rank(c) === 0);
    const rebuild = pool.filter((c) => rank(c) === 1);
    const full = disk && disk.total ? 1 - disk.free / disk.total : 0;
    let chosen = safe.slice();
    if (full >= 0.85) chosen = chosen.concat(rebuild);
    if (!chosen.length) {
      chosen = [...pool].sort((a, b) => (sizes[b.id]?.bytes || 0) - (sizes[a.id]?.bytes || 0)).slice(0, 3);
    }
    const uniq = [...new Map(chosen.map((c) => [c.id, c])).values()]
      .sort((a, b) => (sizes[b.id]?.bytes || 0) - (sizes[a.id]?.bytes || 0))
      .slice(0, 6);
    if (!uniq.length) return;
    setSelection(uniq.map((c) => c.id));
    const bytes = uniq.reduce((s, c) => s + (sizes[c.id]?.bytes || 0), 0);
    const names = uniq.map((c) => SHORT[c.id] || c.name).join(', ');
    toast(`Smart sweep picked ${uniq.length} safe ${uniq.length === 1 ? 'category' : 'categories'} · ${fmtBytes(bytes)}. Review, then arm to clean.`, 'good');
    logActivity(`Smart sweep picked ${uniq.length} categories (${fmtBytes(bytes)}): ${names}`, 'good');
    stack.ripple(0.9);
    const list = $('#clean-list');
    if (list && list.scrollIntoView) { try { list.scrollIntoView({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' }); } catch { /* ignore */ } }
  }

  function targetFreeGB() {
    if (!disk || !disk.total) return 0;
    const freeGB = disk.free / GB;
    const totalGB = Math.max(disk.total / GB, freeGB + 0.5);
    const raw = targetGB > 0 ? targetGB : Math.min(totalGB, freeGB + 10);
    const snapped = Math.round(raw * 2) / 2;
    return Math.max(freeGB, Math.min(totalGB, snapped));
  }

  function renderProjection(rebuild = false) {
    const box = $('#cl-projection');
    if (!disk) {
      box.innerHTML = '';
      box.dataset.built = '';
      return;
    }
    const total = disk.total || 1;
    const sel = selectedBytes();
    const junk = Math.min(sel, disk.used);
    const rest = sel - junk;
    const freeAfter = Math.min(total, disk.free + junk);
    const usedAfter = Math.max(0, total - freeAfter);
    const pUsed = (usedAfter / total) * 100;
    const pJunk = (junk / total) * 100;
    const pFree = Math.max(0, 100 - pUsed - pJunk);
    const freeGB = disk.free / GB;
    const totalGB = disk.total / GB;
    const target = targetFreeGB();
    if (rebuild || box.dataset.built !== '1') {
      const mountName = (disk.mount || 'C:\\').replace(/\\+$/, '');
      box.dataset.built = '1';
      box.innerHTML = `
        <div class="cl-proj-head">
          <span class="kicker">Drive ${esc(mountName)} after cleaning</span>
          <span class="cl-proj-delta" id="proj-delta"></span>
        </div>
        <div class="cl-proj-bar" role="img"><i class="p-used"></i><i class="p-junk"></i><i class="p-free"></i><i class="p-target" id="proj-target" aria-hidden="true"></i></div>
        <div class="cl-proj-legend">
          <span><i class="dot d-used"></i>In use <b class="mono" id="pl-used"></b></span>
          <span><i class="dot d-junk"></i>Junk selected <b class="mono" id="pl-junk"></b></span>
          <span><i class="dot d-free"></i>Free <b class="mono" id="pl-free1"></b> → <b class="mono accent" id="pl-free2"></b></span>
          <span><i class="dot d-target"></i>Target <b class="mono accent" id="pl-target"></b></span>
          <span class="cl-proj-pct" id="pl-pct"></span>
        </div>
        <p class="cl-proj-say" id="pl-say"></p>
        <div class="cl-target">
          <div class="cl-target-head">
            <label class="cl-target-label" for="target-slider">Free-space target</label>
            <span class="cl-target-val mono" id="target-label"></span>
            <button type="button" class="btn sm cl-reach" id="cl-reach">${icon('focus', 14)}Reach target</button>
          </div>
          <input type="range" class="cl-target-slider" id="target-slider" min="${freeGB.toFixed(2)}" max="${Math.max(totalGB, freeGB + 0.5).toFixed(2)}" step="0.5" value="${target.toFixed(2)}" aria-label="How much free space you want on this drive, in gigabytes">
          <div class="cl-target-scale mono"><span>${fmtBytes(disk.free)} free now</span><span>${fmtBytes(disk.total)} · drive completely empty</span></div>
        </div>`;
      const slider = box.querySelector('#target-slider');
      if (slider) slider.value = String(target);
    }
    const bar = box.querySelector('.cl-proj-bar');
    bar.querySelector('.p-used').style.width = `${pUsed.toFixed(2)}%`;
    bar.querySelector('.p-junk').style.width = `${pJunk.toFixed(2)}%`;
    bar.querySelector('.p-free').style.width = `${pFree.toFixed(2)}%`;
    bar.setAttribute('aria-label', `Drive space: ${fmtBytes(usedAfter)} in use, ${fmtBytes(junk)} selected junk, ${fmtBytes(freeAfter)} free after cleaning`);
    $('#proj-delta').textContent = junk > 0
      ? `+${fmtBytes(junk)} free on this drive`
      : rest > 0 ? `${fmtBytes(rest)} of the selection sits on other drives` : 'Nothing selected';
    $('#pl-used').textContent = fmtBytes(usedAfter);
    $('#pl-junk').textContent = fmtBytes(junk);
    $('#pl-free1').textContent = fmtBytes(disk.free);
    $('#pl-free2').textContent = fmtBytes(freeAfter);
    $('#pl-pct').innerHTML = `${Math.round((1 - disk.free / total) * 100)}% full → <b class="accent">${Math.round((1 - freeAfter / total) * 100)}%</b>`;

    // free-space target: label, bar marker and the "are we there yet" line
    const tBytes = target * GB;
    const tEl = $('#pl-target');
    if (tEl) tEl.textContent = fmtBytes(tBytes);
    const tLabel = $('#target-label');
    if (tLabel) tLabel.textContent = `${fmtBytes(tBytes)} free · ${tBytes > disk.free + 1 ? `+${fmtBytes(tBytes - disk.free)} more than now` : 'already free right now'}`;
    const marker = $('#proj-target');
    if (marker) marker.style.left = `${Math.max(0, Math.min(100, (1 - tBytes / total) * 100)).toFixed(2)}%`;
    const reach = $('#cl-reach');
    if (reach) reach.disabled = scanning || cleaning || !scanned;
    const short = tBytes - freeAfter;

    // what the number means in something you can picture
    const say = $('#pl-say');
    if (say) {
      const parts = [];
      if (junk > 0) {
        const photos = Math.round(junk / (4 * 1024 * 1024));
        const songs = Math.round(junk / (5 * 1024 * 1024));
        const films = Math.round(junk / (1.4 * 1024 ** 3 * 1));
        if (photos > 0) parts.push(`${fmtNum(photos)} phone photos`);
        if (songs > 0) parts.push(`${fmtNum(songs)} songs`);
        if (films > 0) parts.push(`${fmtNum(films)} HD films`);
        say.innerHTML = `That is about <b>${esc(parts.slice(0, 2).join(' or '))}</b> of room. ${short <= 0 ? `<b class="ok">Target covered.</b>` : `Still <b>${esc(fmtBytes(short))}</b> short of your target.`}`;
      } else {
        say.textContent = 'Pick a category to see what the space would buy you.';
      }
    }
  }

  function onTargetInput(value) {
    if (!disk || !disk.total) return;
    const freeGB = disk.free / GB;
    const totalGB = Math.max(disk.total / GB, freeGB + 0.5);
    const v = Number(value);
    if (!Number.isFinite(v)) return;
    targetGB = Math.max(freeGB, Math.min(totalGB, v));
    try { localStorage.setItem(TARGET_KEY, String(targetGB)); } catch { /* private mode */ }
    renderProjection();
    paintTargetLabel();
  }

  function paintTargetLabel() {
    const el = $('#target-label');
    if (!el || !disk) return;
    const tBytes = targetFreeGB() * GB;
    el.textContent = `${fmtBytes(tBytes)} free · ${tBytes > disk.free + 1 ? `+${fmtBytes(tBytes - disk.free)} more than now` : 'already free right now'}`;
  }

  function reachTarget() {
    if (scanning || cleaning) {
      snd(() => sfx.denied());
      return;
    }
    if (!disk || !disk.total || !scanned) {
      toast('Wait for the scan to finish first.', 'info');
      return;
    }
    const target = targetFreeGB() * GB;
    const need = target - disk.free;
    if (need <= 0) {
      snd(() => sfx.denied());
      toast('That target is already met: the drive has at least that much free right now.', 'info');
      return;
    }
    const pool = allSelectable().slice().sort((a, b) => rank(a) - rank(b) || (sizes[b.id]?.bytes || 0) - (sizes[a.id]?.bytes || 0));
    const picked = [];
    let got = 0;
    for (const c of pool) {
      if (got >= need) break;
      picked.push(c);
      got += sizes[c.id]?.bytes || 0;
    }
    if (!picked.length) {
      snd(() => sfx.denied());
      toast('No selectable categories to pick from. Run a scan first.', 'info');
      return;
    }
    setSelection(picked.map((c) => c.id));
    const label = fmtBytes(target);
    if (got < need) {
      toast(`Cleaning everything Sahri is allowed to touch frees ${fmtBytes(got)}, not ${label}. Try the Windows toolbox below for the rest.`, 'info');
      logActivity(`Reach target ${label}: out of reach, picked all ${picked.length} selectable categories (${fmtBytes(got)})`, 'warn');
    } else {
      toast(`Picked ${picked.length} ${picked.length === 1 ? 'category' : 'categories'} to reach ${label} free. Review, then arm to clean.`, 'good');
      logActivity(`Reach target ${label}: picked ${picked.length} categories (${fmtBytes(got)})`, 'good');
    }
    stack.ripple(0.9);
  }

  function selectionSentence() {
    const list = selectedCats();
    if (!list.length) return 'Nothing selected. Pick categories, or use Top 3 for the quickest win.';
    const risky = list.filter((c) => rank(c) >= 3);
    const slow = list.filter((c) => rank(c) === 2);
    const rebuild = list.filter((c) => rank(c) === 1);
    const bits = [`Cleaning ${list.length} ${list.length === 1 ? 'category' : 'categories'} frees ${fmtBytes(selectedBytes())}.`];
    if (rebuild.length) bits.push(`${rebuild.map((c) => SHORT[c.id] || c.name).join(', ')} rebuild on next use.`);
    if (slow.length) bits.push(`The next launch of a few apps is slower once.`);
    if (risky.length) bits.push(`${risky.map((c) => SHORT[c.id] || c.name).join(', ')} cannot be undone.`);
    return bits.join(' ');
  }

  function paintArmTimer() {
    const bar = $('#arm-timer');
    if (!bar) return;
    if (!armed) {
      bar.style.setProperty('--t', '0');
      bar.classList.remove('run');
      return;
    }
    bar.classList.add('run');
    const t0 = performance.now();
    const step = (now) => {
      if (!armed || disposed) return;
      const left = Math.max(0, 1 - (now - t0) / ARM_MS);
      bar.style.setProperty('--t', left.toFixed(3));
      if (left <= 0) return;
      armRaf = requestAnimationFrame(step);
    };
    cancelAnimationFrame(armRaf);
    armRaf = requestAnimationFrame(step);
  }

  function renderHero() {
    const firstScan = scanning && !scanned;
    if (firstScan) {
      odo.setText('Scanning…');
    } else {
      if (odo.mode === 'text') odo.setUnit(Math.max(lastScanTotal, 1));
      const totalAll = Object.values(sizes).reduce((s, v) => s + (v.bytes || 0), 0);
      setTotal(totalAll, !scanning);
    }

    const skipped = cats.filter((c) => !canUse(c)).length;
    const meta = [];
    if (scanned && lastScanAt) {
      meta.push(`${cats.filter(canUse).length} categories scanned at ${lastScanAt}`);
      if (skipped) meta.push(`${skipped} need administrator`);
      if (snapDelta && Math.abs(snapDelta.total) >= 0.25 * GB) {
        meta.push(`junk ${snapDelta.total > 0 ? 'up' : 'down'} ${fmtBytes(Math.abs(snapDelta.total))} since the previous scan`);
      }
    } else if (!cats.length) meta.push('Loading categories…');
    else meta.push('Scanning the usual hiding places…');
    $('#clean-meta').textContent = meta.join(' · ');

    const state = $('#cl-scan-state');
    state.classList.toggle('live', scanning);
    state.innerHTML = `<i></i>${scanning ? 'Scanning' : scanned ? 'Ready' : 'Starting'}`;

    $('#cl-progress').classList.toggle('hidden', !scanning);
    if (scanning) $('#clean-progress-label').textContent = scanningLabel ? `Checking ${scanningLabel}…` : 'Scanning the usual hiding places…';

    const list = allSelectable();
    const sel = selected.size;
    const isAll = list.length > 0 && list.every((c) => selected.has(c.id));
    const caches = cacheSelectable();
    const isCaches = caches.length > 0 && selected.size === caches.length && caches.every((c) => selected.has(c.id));
    const top3 = [...list].sort((a, b) => (sizes[b.id]?.bytes || 0) - (sizes[a.id]?.bytes || 0)).slice(0, 3);
    const isTop3 = top3.length > 0 && selected.size === top3.length && top3.every((c) => selected.has(c.id));
    const isNone = sel === 0;
    root.querySelectorAll('[data-preset]').forEach((b) => {
      const p = b.dataset.preset;
      b.classList.toggle('active', (p === 'all' && isAll) || (p === 'caches' && isCaches) || (p === 'top3' && isTop3) || (p === 'none' && isNone));
      b.disabled = scanning || cleaning;
    });
    const selBytes = selectedBytes();
    $('#cl-pick-count').textContent = list.length ? `${sel} of ${list.length} categories · ${fmtBytes(selBytes)}` : '';

    const armBtn = $('#arm-switch');
    armBtn.classList.toggle('on', armed);
    armBtn.setAttribute('aria-checked', armed ? 'true' : 'false');
    armBtn.disabled = scanning || cleaning || sel === 0;
    $('#arm-title').textContent = armed ? 'Armed' : 'Not armed';
    $('#arm-sub').textContent = armed
      ? 'Unlocked for 8 s. One clean, then it locks again.'
      : sel ? 'Flip the switch to unlock cleaning' : 'Pick at least one category first';

    const run = $('#clean-run');
    run.disabled = scanning || cleaning || sel === 0 || !armed;
    run.classList.toggle('armed', armed && sel > 0 && !scanning && !cleaning);
    $('#clean-run-label').textContent = cleaning
      ? 'Cleaning…'
      : sel === 0 ? 'Clean selected' : armed ? `Clean ${sel} selected · ${fmtBytes(selBytes)}` : `Arm first to clean · ${fmtBytes(selBytes)}`;
    $('#clean-rescan').disabled = scanning || cleaning;
    $('#cl-simulate').disabled = scanning || cleaning || dryRunning || sel === 0;

    const all = $('#clean-all');
    if (all) {
      all.disabled = scanning || cleaning || list.length === 0;
      all.checked = isAll;
      all.indeterminate = !isAll && list.some((c) => selected.has(c.id));
    }

    paintLeds();
    paintStamp();
    paintHealth();
    paintArmTimer();
    paintSelStrip();
    stack.setLayers(stackLayers());
    renderProjection();
  }

  function paintSelStrip() {
    const box = $('#cl-selstrip');
    if (!box) return;
    const list = selectedCats();
    if (!list.length) {
      box.className = 'cl-selstrip is-empty';
      box.innerHTML = `<span class="cl-sel-empty">${icon('info', 14)}Nothing selected. ${scanned ? 'Try <b>Top 3</b> for the biggest win.' : 'Waiting for the scan.'}</span>`;
      return;
    }
    box.className = 'cl-selstrip';
    box.innerHTML = `
      <span class="cl-sel-label">Selected manifest</span>
      <div class="cl-sel-chips">
        ${list.map((c) => `<button type="button" class="cl-sel-chip" data-unsel="${esc(c.id)}" title="Remove ${esc(c.name)}">${esc(SHORT[c.id] || c.name)}<span class="mono">${fmtBytes(sizes[c.id]?.bytes || 0)}</span>${icon('x', 11)}</button>`).join('')}
      </div>
      <span class="cl-sel-sum mono">${fmtBytes(selectedBytes())}</span>
      <p class="cl-sel-say">${esc(selectionSentence())}</p>`;
  }

  /* ---------------------------------------------------------------- list */

  function guarded(name) {
    const low = String(name).toLowerCase();
    return keepTerms.some((t) => low.includes(t));
  }

  function sortCats(list) {
    const arr = [...list];
    if (sortMode === 'name') arr.sort((a, b) => a.name.localeCompare(b.name));
    else if (sortMode === 'risk') arr.sort((a, b) => rank(a) - rank(b) || (sizes[b.id]?.bytes || 0) - (sizes[a.id]?.bytes || 0));
    else arr.sort((a, b) => (sizes[b.id]?.bytes || 0) - (sizes[a.id]?.bytes || 0));
    return arr;
  }

  function passFilter(c) {
    if (filterMode === 'selected') return selected.has(c.id);
    if (filterMode === 'safe') return rank(c) === 0;
    if (filterMode === 'rebuild') return rank(c) === 1;
    if (filterMode === 'risky') return rank(c) >= 2;
    return true;
  }

  function paintListTools() {
    root.querySelectorAll('[data-filter]').forEach((b) => b.classList.toggle('active', b.dataset.filter === filterMode));
    const sl = $('#cl-sort-label');
    if (sl) sl.textContent = sortMode === 'size' ? 'Sort: size' : sortMode === 'name' ? 'Sort: name' : 'Sort: risk';
  }

  function buildList(opts = {}) {
    const box = $('#clean-list');
    inspecting = null;
    paintListTools();
    if (!cats.length) {
      box.innerHTML = `<div class="empty">${icon('eraser', 24)}<div class="empty-title">Nothing to show yet</div><div class="empty-text">The scan could not list any categories. Try Rescan.</div></div>`;
      renderHero();
      return;
    }
    const maxBytes = Math.max(1, ...Object.values(sizes).map((s) => s.bytes || 0));
    const sorted = sortCats(cats);
    let rows = [];
    if (filterMode === 'all' && sortMode === 'size') {
      // grouped by where the junk lives, biggest group member first
      const groups = [];
      const groupOf = new Map();
      for (const c of sorted) {
        let g = groupOf.get(c.group);
        if (!g) {
          g = { name: c.group, items: [] };
          groupOf.set(c.group, g);
          groups.push(g);
        }
        g.items.push(c);
      }
      rows = groups.map((g) => ({ group: g.name, items: g.items }));
    } else {
      const items = sorted.filter(passFilter);
      rows = items.length ? [{ group: '', items }] : [];
    }
    if (!rows.length) {
      box.innerHTML = `<div class="cl-nomatch">${icon('info', 18)}<span>No category matches this filter right now.</span><button type="button" class="btn ghost xs" data-filter="all">Show all</button></div>`;
      renderHero();
      return;
    }
    let idx = 0;
    const html = [];
    for (const g of rows) {
      if (g.group) html.push(`<div class="cat-group-label">${esc(g.group)}</div>`);
      for (const c of g.items) {
        const info = sizes[c.id] || { bytes: 0, files: 0, guarded: 0 };
        const usable = canUse(c);
        const empty = info.bytes <= 0;
        const on = selected.has(c.id);
        const off = !usable || empty || scanning || cleaning;
        const badge = c.admin ? `<span class="badge ${admin ? 'admin' : ''}">${needsAdminText(c)}</span>` : '';
        const guardChip = info.guarded > 0 ? `<span class="cat-guard" title="Top-level entries matching your name guard. Cleaning skips them.">${icon('shield', 11)}Shielded ${fmtNum(info.guarded)}</span>` : '';
        const tone = RISK_TONE[c.risk] || 'ok';
        const riskIcon = tone === 'bad' ? 'triangle-alert' : tone === 'warn' ? 'info' : 'shield';
        const tipOpen = tipsOpen.has(c.id);
        const pct = info.bytes > 0 ? Math.max(3, (info.bytes / maxBytes) * 100) : 0;
        const i = idx;
        idx += 1;
        const itemsText = info.files > 0 ? `${fmtNum(info.files)} ${info.files === 1 ? 'item' : 'items'}` : (scanning ? 'scanning…' : 'clean');
        const d = snapDelta && snapDelta.byCat ? (snapDelta.byCat[c.id] || 0) : 0;
        const deltaHtml = Math.abs(d) >= 1024 * 1024
          ? `<span class="cat-delta ${d > 0 ? 'up' : 'down'}" title="Change since the previous scan${snapDelta.prevAt ? ` at ${esc(snapDelta.prevAt)}` : ''}">${d > 0 ? '+' : '−'}${fmtBytes(Math.abs(d))} since last scan</span>`
          : '';
        html.push(`<label class="cat-row ${on ? 'on' : ''} ${off ? 'off' : ''} ${info.guarded ? 'has-guard' : ''}" data-id="${esc(c.id)}" data-idx="${i}" style="--i:${i};--w:${pct.toFixed(1)}%">
          <input type="checkbox" class="check" data-check="${esc(c.id)}" ${on ? 'checked' : ''} ${off ? 'disabled' : ''} aria-label="${esc(c.name)}">
          <span class="cat-idx mono" aria-hidden="true">${String(i + 1).padStart(2, '0')}</span>
          <span class="cat-icon">${icon(ICONS[c.id] || 'eraser', 18)}</span>
          <span class="cat-text">
            <span class="cat-title">
              <span class="cat-name">${esc(c.name)}</span>
              ${badge}
              ${guardChip}
              <button type="button" class="cat-risk tone-${tone}" data-tip="${esc(c.id)}" aria-expanded="${tipOpen ? 'true' : 'false'}" aria-label="What cleaning ${esc(c.name)} means">${icon(riskIcon, 11)}<span>${esc(c.risk)}</span>${icon('chevron-down', 11)}</button>
            </span>
            <span class="cat-desc">${esc(c.desc)}</span>
            <span class="cat-tip ${tipOpen ? 'open' : ''}" data-tiprow="${esc(c.id)}">${icon('info', 13)}<span>${esc(c.tip || 'No notes for this category.')}</span></span>
          </span>
          <span class="cat-meta">
            <span class="cat-size">${info.bytes > 0 ? fmtBytes(info.bytes) : '—'}</span>
            <span class="cat-files">${itemsText}</span>
            ${deltaHtml}
          </span>
          <span class="cat-bar"><i></i></span>
          <button type="button" class="cat-inspect" data-inspect="${esc(c.id)}" aria-expanded="false" aria-label="Inspect ${esc(c.name)}" title="See what is inside">${icon('search', 15)}<span>Inspect</span></button>
        </label>`);
      }
    }
    box.innerHTML = html.join('');

    renderHero();
    if (!reduceMotion) {
      requestAnimationFrame(() => requestAnimationFrame(() => box.classList.add('settled')));
    } else {
      box.classList.add('settled');
    }
    if (opts.focusId) {
      const cb = box.querySelector(`input[data-check="${CSS.escape(opts.focusId)}"]`);
      if (cb) cb.focus({ preventScroll: false });
    }
  }

  function rowEl(id) {
    return root.querySelector(`#clean-list .cat-row[data-id="${id}"]`);
  }

  function syncSelection(opts = {}) {
    if (filterMode === 'selected') {
      buildList(opts);
      return;
    }
    root.querySelectorAll('#clean-list .cat-row').forEach((row) => {
      const id = row.dataset.id;
      const on = selected.has(id);
      const c = cats.find((x) => x.id === id);
      const off = !c || !canUse(c) || (sizes[id]?.bytes || 0) <= 0 || scanning || cleaning;
      row.classList.toggle('on', on);
      row.classList.toggle('off', off);
      const cb = row.querySelector('input[data-check]');
      if (cb) {
        cb.checked = on;
        cb.disabled = off;
      }
    });
    renderHero();
  }

  function toggleCat(id) {
    if (scanning || cleaning) {
      snd(() => sfx.denied());
      return;
    }
    const c = cats.find((x) => x.id === id);
    if (!c || !canUse(c) || (sizes[id]?.bytes || 0) <= 0) {
      snd(() => sfx.denied());
      return;
    }
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    snd(() => sfx.toggle(selected.has(id)));
    syncSelection({ focusId: id });
    stack.ripple(0.6);
  }

  function setSelection(ids, quiet = false) {
    selected = new Set(ids);
    if (!quiet) snd(() => sfx.preset());
    syncSelection();
    stack.ripple(0.8);
  }

  /* ---------------------------------------------------------------- arm */

  function arm(on, quiet = false) {
    const next = Boolean(on);
    if (armed === next) return;
    armed = next;
    clearTimeout(armTimer);
    if (armed) {
      if (!quiet) snd(() => sfx.arm(true));
      armTimer = setTimeout(() => {
        if (!armed) return;
        armed = false;
        toast('Arm timed out after 8 seconds. Flip the switch again when you are ready.', 'info');
        snd(() => sfx.arm(false));
        if (!disposed) renderHero();
      }, ARM_MS);
      stack.ripple(0.5);
    } else if (!quiet) {
      snd(() => sfx.arm(false));
    }
    renderHero();
  }

  /* ---------------------------------------------------------------- inspect */

  function closeInspect() {
    if (!inspecting) return;
    const el = root.querySelector('.cat-detail');
    if (el) el.remove();
    const btn = rowEl(inspecting.id)?.querySelector('.cat-inspect');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    root.querySelectorAll('.cat-row.expanded').forEach((r) => r.classList.remove('expanded'));
    inspecting = null;
  }

  function detailHead(cat) {
    const revealBtn = '';
    return `<div class="det-head">
        <span class="kicker">Inside ${esc(cat ? cat.name : '')}</span>
        <div class="det-head-actions">
          <button type="button" class="btn ghost xs" data-copy-report>${icon('clipboard-list', 14)}Copy report</button>
          <button type="button" class="btn ghost xs" data-close-detail>${icon('x', 14)}Close</button>
        </div>
      </div>${revealBtn}`;
  }

  function breakdownHtml(d) {
    const roots = d.roots || [];
    const rootRows = roots.slice(0, 6).map((p) => `<li class="mono" title="${esc(p)}">${esc(p)}</li>`).join('')
      + (roots.length > 6 ? `<li class="dim">and ${roots.length - 6} more</li>` : '');
    const dirs = d.top_dirs || [];
    const maxDir = Math.max(1, ...dirs.map((x) => x.bytes || 0));
    const dirRows = dirs.slice(0, 6).map((x) => {
      const kept = guarded(x.name);
      return `<div class="det-bar-row ${kept ? 'kept' : ''}">
        <span class="det-bar-name mono" title="${esc(x.name)}">${esc(x.name)}</span>
        <span class="det-bar-track"><i style="width:${Math.max(4, ((x.bytes || 0) / maxDir) * 100).toFixed(1)}%"></i></span>
        <span class="det-bar-val mono">${fmtBytes(x.bytes || 0)}${kept ? ' · guarded' : ''}</span>
      </div>`;
    }).join('');
    const exts = d.exts || [];
    const maxExt = Math.max(1, ...exts.map((x) => x.bytes || 0));
    const extRows = exts.map((x) => `<div class="det-bar-row">
        <span class="det-bar-name mono" title="${esc(x.ext)}">${esc(x.ext)}</span>
        <span class="det-bar-track"><i style="width:${Math.max(4, ((x.bytes || 0) / maxExt) * 100).toFixed(1)}%"></i></span>
        <span class="det-bar-val mono">${fmtBytes(x.bytes || 0)}</span>
      </div>`).join('');
    const files = d.top_files || [];
    const fileRows = files.slice(0, 10).map((f) => `<li class="det-file">
        <span class="det-file-main"><span class="det-file-name">${esc(f.name)}</span><span class="det-file-rel mono" title="${esc(f.rel)}">${esc(f.rel)}</span></span>
        <span class="det-file-size mono">${fmtBytes(f.bytes || 0)}</span>
      </li>`).join('');
    const revealBtn = roots.length && d.kind !== 'recycle'
      ? `<button type="button" class="btn ghost xs" data-reveal="${esc(roots[0])}">${icon('folder-open', 14)}Open folder</button>` : '';
    return `<div class="det-grid">
        <div class="det-col">
          <div class="det-label-row"><span class="det-label">Locations on disk</span>${revealBtn}</div>
          <ul class="det-roots">${rootRows || '<li class="dim">No folder on disk right now.</li>'}</ul>
          ${extRows ? `<div class="det-label">By file type</div><div class="det-bars">${extRows}</div>` : ''}
        </div>
        <div class="det-col">
          ${dirs.length ? `<div class="det-label">Largest folders</div><div class="det-bars">${dirRows}</div>` : ''}
          ${files.length ? `<div class="det-label">Largest files</div><ul class="det-files">${fileRows}</ul>` : ''}
          ${!dirs.length && !files.length && !d.note ? '<div class="det-none hint">Nothing in here right now.</div>' : ''}
        </div>
      </div>`;
  }

  function agesHtml(d) {
    const ages = d.ages || [];
    if (!ages.length || !ages.some((a) => a.files > 0)) return '<div class="det-none hint">No dated files to chart in here right now.</div>';
    const max = Math.max(1, ...ages.map((a) => a.bytes || 0));
    const totalFiles = ages.reduce((s, a) => s + (a.files || 0), 0);
    const cols = ages.map((a) => {
      const h = a.bytes > 0 ? Math.max(3, Math.round((a.bytes / max) * 100)) : 0;
      return `<div class="det-hist-col" title="${esc(a.label)} — ${fmtBytes(a.bytes || 0)} across ${fmtNum(a.files || 0)} files">
        <span class="det-hist-val mono">${a.bytes > 0 ? fmtBytes(a.bytes) : ''}</span>
        <span class="det-hist-track"><i style="height:${h}%"></i></span>
        <span class="det-hist-k">${esc(a.label)}</span>
        <span class="det-hist-n mono">${fmtNum(a.files || 0)} files</span>
      </div>`;
    }).join('');
    const oldest = d.oldest ? `Oldest file: ${fmtDate(d.oldest * 1000)}` : '';
    return `<div class="det-hist" role="img" aria-label="File age histogram across ${totalFiles} files">${cols}</div>
      <p class="det-hist-note">${icon('clock', 13)}<span>${esc(oldest || 'No dates recorded')} · ${fmtBytes(d.bytes || 0)} in total</span></p>`;
  }

  function sampleHtml(d) {
    const recent = d.recent || [];
    if (!recent.length) return '<div class="det-none hint">No files to sample in here right now.</div>';
    const rows = recent.map((f) => `<li class="det-file">
        <span class="det-file-main"><span class="det-file-name">${esc(f.name)}</span><span class="det-file-rel mono" title="${esc(f.rel)}">${esc(f.rel)}</span></span>
        <span class="det-file-size mono">${fmtBytes(f.bytes || 0)}</span>
        <span class="det-file-when" title="${f.mtime ? esc(fmtDate(f.mtime * 1000)) : ''}">${f.mtime ? esc(relTime(f.mtime)) : '—'}</span>
      </li>`).join('');
    return `<div class="det-label">Newest ${recent.length} files in here</div><ul class="det-files det-sample">${rows}</ul>`;
  }

  function renderDetail() {
    const old = root.querySelector('.cat-detail');
    if (old) old.remove();
    if (!inspecting) return;
    const row = rowEl(inspecting.id);
    if (!row) {
      inspecting = null;
      return;
    }
    const cat = cats.find((c) => c.id === inspecting.id);
    row.classList.add('expanded');
    const btn = row.querySelector('.cat-inspect');
    if (btn) btn.setAttribute('aria-expanded', 'true');

    const el = document.createElement('div');
    el.className = 'cat-detail';
    el.dataset.detail = inspecting.id;
    const head = detailHead(cat);

    if (inspecting.state === 'loading') {
      el.innerHTML = `${head}
        <div class="det-loading">
          <div class="progress-track indeterminate"></div>
          <span id="det-current">${esc(inspecting.current || 'Reading folders…')}</span>
        </div>`;
    } else if (inspecting.state === 'error') {
      el.innerHTML = `${head}<div class="det-note bad">${icon('triangle-alert', 16)}<span>${esc(inspecting.error || 'Could not read this category')}</span></div>`;
    } else {
      const d = inspecting.data;
      const tab = inspecting.tab || 'breakdown';
      const stats = [];
      stats.push(`${fmtNum(d.files)} ${d.files === 1 ? 'file' : 'files'}`);
      stats.push(fmtBytes(d.bytes));
      if (d.oldest) stats.push(`oldest ${fmtDate(d.oldest * 1000)}`);
      if (d.guarded) stats.push(`${d.guarded} guarded`);
      const risk = cat ? `<span class="det-risk tone-${RISK_TONE[cat.risk] || 'ok'}">${esc(cat.risk)}</span>` : '';
      const tip = cat && cat.tip ? `<div class="det-tip">${icon('info', 14)}<span>${esc(cat.tip)}</span></div>` : '';
      const note = d.note ? `<div class="det-note">${icon('info', 16)}<span>${esc(d.note)}</span></div>` : '';
      const tabs = [
        ['breakdown', 'Breakdown'],
        ['ages', 'By age'],
        ['sample', 'Newest files'],
      ].map(([id, label]) => `<button type="button" role="tab" class="det-tab ${tab === id ? 'active' : ''}" data-tab="${id}" aria-selected="${tab === id ? 'true' : 'false'}">${label}</button>`).join('');
      const pane = tab === 'ages' ? agesHtml(d) : tab === 'sample' ? sampleHtml(d) : breakdownHtml(d);
      el.innerHTML = `${head}
        ${note}
        <div class="det-stats">${stats.map((s) => `<span>${esc(s)}</span>`).join('')}${risk}</div>
        ${tip}
        <div class="det-tabs" role="tablist" aria-label="Inspect views">${tabs}</div>
        <div class="det-pane">${pane}</div>`;
    }
    row.after(el);
  }

  async function toggleInspect(id, tab) {
    if (inspecting && inspecting.id === id && !tab) {
      snd(() => sfx.close());
      closeInspect();
      return;
    }
    if (inspecting && inspecting.id === id && tab) {
      inspecting.tab = tab;
      renderDetail();
      snd(() => sfx.tick());
      return;
    }
    closeInspect();
    snd(() => sfx.open());
    inspecting = { id, state: 'loading', current: 'Reading folders…', data: null, error: null, tab: tab || 'breakdown' };
    renderDetail();
    const box = root.querySelector('.cat-detail');
    if (box && box.scrollIntoView && !reduceMotion) {
      try { box.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* older engines */ }
    }
    try {
      const job0 = await api('/jobs/cleaner-inspect', { method: 'POST', body: { id, min_age_days: ageDays } });
      if (disposed || !inspecting || inspecting.id !== id) return;
      const job = await pollJob(job0.id, {
        signal: ctx.signal(),
        interval: 220,
        onProgress: (j) => {
          if (disposed || !inspecting || inspecting.id !== id || inspecting.state !== 'loading') return;
          const cur = j.progress && j.progress.current;
          if (cur && cur !== inspecting.current) {
            inspecting.current = cur;
            const node = root.querySelector('#det-current');
            if (node) node.textContent = `Reading ${cur}…`;
          }
        },
      });
      if (disposed || !inspecting || inspecting.id !== id) return;
      if (job.state === 'error') throw new Error(job.error || 'Could not read this category');
      if (job.state === 'cancelled') {
        closeInspect();
        return;
      }
      inspecting.state = 'done';
      inspecting.data = job.result;
      renderDetail();
    } catch (err) {
      if (err.name === 'AbortError') return;
      if (inspecting && inspecting.id === id) {
        inspecting.state = 'error';
        inspecting.error = err.message;
        renderDetail();
      }
    }
  }

  function reportText(id) {
    const cat = cats.find((c) => c.id === id);
    const info = sizes[id] || { bytes: 0, files: 0, guarded: 0 };
    const lines = [];
    lines.push(`Sahri cleaner report - ${cat ? cat.name : id}`);
    lines.push(`Generated ${new Date().toLocaleString('en-GB')}`);
    lines.push(`Risk: ${cat ? cat.risk : '?'}${cat && cat.tip ? ` - ${cat.tip}` : ''}`);
    lines.push(`Scanned: ${fmtBytes(info.bytes)} across ${fmtNum(info.files)} items${info.guarded ? `, ${info.guarded} shielded by the name guard` : ''}`);
    if (keepTerms.length) lines.push(`Name guard: ${keepTerms.join(', ')}`);
    const d = inspecting && inspecting.id === id && inspecting.state === 'done' ? inspecting.data : null;
    if (d) {
      if (d.roots && d.roots.length) {
        lines.push('Locations:');
        for (const r of d.roots.slice(0, 6)) lines.push(`  ${r}`);
      }
      if (d.top_dirs && d.top_dirs.length) {
        lines.push('Largest folders:');
        for (const x of d.top_dirs.slice(0, 6)) lines.push(`  ${fmtBytes(x.bytes || 0)}  ${x.name}`);
      }
      if (d.top_files && d.top_files.length) {
        lines.push('Largest files:');
        for (const f of d.top_files.slice(0, 8)) lines.push(`  ${fmtBytes(f.bytes || 0)}  ${f.rel || f.name}`);
      }
      if (d.ages && d.ages.length) {
        lines.push('By age:');
        for (const a of d.ages) lines.push(`  ${a.label}: ${fmtBytes(a.bytes || 0)} (${fmtNum(a.files || 0)} files)`);
      }
    }
    return lines.join('\n');
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* fall through to the old way */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  async function copyReport(id) {
    const ok = await copyText(reportText(id));
    if (ok) {
      snd(() => sfx.coin());
      logActivity(`Copied report for ${SHORT[id] || id}`, 'good');
      toast('Report copied to the clipboard', 'good');
    } else {
      snd(() => sfx.denied());
      toast('Could not reach the clipboard from this window', 'bad');
    }
  }

  /* ---------------------------------------------------------------- history */

  function paintPlaques(lt, sessions) {
    const life = $('#life');
    if (!lt.sessions) {
      life.innerHTML = `<div class="cl-plaque"><span>Freed so far</span><b class="dim">0 B</b></div><div class="cl-plaque"><span>Runs</span><b class="dim">0</b></div><div class="cl-plaque"><span>Last clean</span><b class="dim">never</b></div>`;
      return;
    }
    const best = sessions.reduce((m, s) => Math.max(m, s.freed || 0), 0);
    const last = sessions[0];
    life.innerHTML = `
      <div class="cl-plaque"><span>Freed so far</span><b class="accent">${fmtBytes(lt.freed)}</b></div>
      <div class="cl-plaque"><span>Runs</span><b>${fmtNum(lt.sessions)}</b></div>
      <div class="cl-plaque"><span>Best run</span><b>${fmtBytes(best)}</b></div>
      <div class="cl-plaque"><span>Last clean</span><b title="${esc(last ? fmtDate(last.ts * 1000) : '')}">${last ? esc(relTime(last.ts)) : '—'}</b></div>`;
  }

  function renderHistory() {
    const body = $('#history-body');
    const lt = history.lifetime || { freed: 0, deleted: 0, sessions: 0 };
    const sessions = history.sessions || [];
    paintPlaques(lt, sessions);
    if (!sessions.length) {
      body.innerHTML = `<div class="empty cl-empty">${icon('clock', 22)}<div class="empty-title">Nothing cleaned yet</div><div class="empty-text">After your first clean, every run lands here with the space it freed and when it happened.</div></div>`;
      return;
    }
    const barsSrc = sessions.slice(0, 18).reverse();
    const maxFreed = Math.max(1, ...barsSrc.map((s) => s.freed || 0));
    const bars = barsSrc.map((s, i) => {
      const pct = Math.max(6, Math.round(((s.freed || 0) / maxFreed) * 100));
      const d = new Date(s.ts * 1000);
      const label = `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} · ${fmtBytes(s.freed || 0)}`;
      return `<i class="${i === barsSrc.length - 1 ? 'now' : ''}" style="height:${pct}%" title="${esc(label)}"></i>`;
    }).join('');
    const shown = showAllHistory ? sessions : sessions.slice(0, 4);
    const rows = shown.map((s) => {
      const d = new Date(s.ts * 1000);
      const when = `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} · ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
      const catsIn = Object.keys(s.by_cat || {});
      const icons = catsIn.slice(0, 4).map((cid) => `<span class="cl-log-cat" title="${esc(SHORT[cid] || cid)}">${icon(ICONS[cid] || 'eraser', 12)}</span>`).join('');
      const extra = [`${fmtNum(s.deleted || 0)} ${s.deleted === 1 ? 'item' : 'items'}`];
      if (catsIn.length) extra.push(`${catsIn.length} ${catsIn.length === 1 ? 'category' : 'categories'}`);
      if (s.skipped) extra.push(`${fmtNum(s.skipped)} in use`);
      if (s.kept) extra.push(`${fmtNum(s.kept)} guarded`);
      return `<li class="cl-log-row" title="${esc(when)}">
        <span class="cl-log-cats">${icons}</span>
        <span class="cl-log-main"><b class="cl-log-when">${esc(relTime(s.ts))}</b><span class="cl-log-abs">${esc(when)}</span><span class="cl-log-meta">${esc(extra.join(' · '))}</span></span>
        <span class="cl-log-freed mono">${fmtBytes(s.freed || 0)}</span>
      </li>`;
    }).join('');
    const footBits = [];
    if (sessions.length > 4) footBits.push(`<button type="button" class="btn ghost xs" id="log-more">${showAllHistory ? 'Show fewer' : `Show all ${sessions.length}`}</button>`);
    footBits.push(`<button type="button" class="btn ghost xs cl-log-clear" id="log-clear">${icon('trash-2', 13)}Clear log</button>`);
    body.innerHTML = `<div class="cl-bars" aria-hidden="true">${bars}</div><ul class="cl-log-list">${rows}</ul><div class="cl-log-foot">${footBits.join('')}</div>`;
  }

  async function loadHistory() {
    try {
      const h = await api('/cleaner/history');
      if (disposed) return;
      history = h;
      renderHistory();
    } catch {
      /* the log is a nice-to-have; never break the page for it */
    }
  }

  /* ---------------------------------------------------------------- scan / clean */

  async function scan({ silent = false } = {}) {
    if (scanning || cleaning) return;
    scanning = true;
    scanningLabel = '';
    closeInspect();
    stack.setMode('scanning');
    renderHero();
    const t0 = performance.now();
    if (!silent) snd(() => sfx.scanStart());
    logActivity('Scan started', '');
    try {
      const job0 = await api('/cleaner/scan', { method: 'POST', body: { keep: keepTerms, min_age_days: ageDays } });
      const job = await pollJob(job0.id, {
        signal: ctx.signal(),
        onProgress: (j) => {
          if (disposed) return;
          const cur = j.progress && j.progress.current;
          if (cur && cur !== scanningLabel) {
            scanningLabel = cur;
            scanDone = j.progress.done || 0;
            scanTotal = j.progress.total || 0;
            const el = $('#clean-progress-label');
            if (el) el.textContent = `Checking ${cur}…`;
          }
        },
      });
      if (disposed) return;
      if (job.state === 'error') throw new Error(job.error || 'Scan failed');
      const map = {};
      for (const r of job.result.categories) map[r.id] = r;
      sizes = map;
      const prevDisk = disk;
      disk = job.result.disk || null;
      tempDir = job.result.temp || '';
      lastScanAt = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      lastScanMs = Math.round(performance.now() - t0);
      lastScanTotal = job.result.categories.reduce((s, r) => s + (r.bytes || 0), 0);
      lastScanTs = job.result.ts || Math.round(Date.now() / 1000);
      // snapshot diff: compare against the previous saved scan, then remember this one
      const newBytes = {};
      for (const r of job.result.categories) newBytes[r.id] = r.bytes || 0;
      if (prevSnap && prevSnap.bytes) {
        const byCat = {};
        let total = 0;
        for (const c of cats) {
          const was = prevSnap.bytes[c.id];
          if (typeof was !== 'number') continue;
          const diff = (newBytes[c.id] || 0) - was;
          byCat[c.id] = diff;
          total += diff;
        }
        const prevAt = prevSnap.ts
          ? new Date(prevSnap.ts * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
          : '';
        snapDelta = { prevTs: prevSnap.ts, prevAt, byCat, total };
      } else {
        snapDelta = null;
      }
      prevSnap = { ts: lastScanTs, bytes: newBytes };
      try { localStorage.setItem(SNAP_KEY, JSON.stringify(prevSnap)); } catch { /* private mode */ }
      // Sahri Agent handoff: when the Agent page sends us here for "smart" or "leftovers", act once the scan is in.
      try {
        const handoff = localStorage.getItem('sahri.cleaner.handoff');
        if (handoff) {
          localStorage.removeItem('sahri.cleaner.handoff');
          setTimeout(() => {
            if (disposed) return;
            if (handoff === 'leftovers') focusLeftovers();
            else smartSweep();
          }, 0);
        }
      } catch { /* private mode */ }
      excluded = Array.isArray(job.result.excluded) ? job.result.excluded : [];
      paintWlLabel();
      scanDone = 0;
      scanTotal = 0;
      const had = lastHadScan;
      lastHadScan = true;
      scanned = true;
      cleanScan += 1;
      keepDirty = false;
      renderKeepHint();
      if (keepInput && keepInput.value.trim() !== keepTerms.join(', ')) {
        /* the recount used the saved list; leave whatever is typed */
      }
      const prev = selected;
      const next = new Set();
      for (const c of cats) {
        const info = sizes[c.id];
        if (!canUse(c) || !info || info.bytes <= 0) continue;
        if (!had || cleanScan === 1 || prev.has(c.id)) next.add(c.id);
      }
      selected = next;
      if (!prevDisk || prevDisk.total !== (disk && disk.total)) renderProjection(true);
      const guardTotal = job.result.categories.reduce((s, r) => s + (r.guarded || 0), 0);
      snd(() => { sfx.scanStop(); sfx.stamp(); });
      logActivity(`Scan ${String(cleanScan).padStart(2, '0')} done in ${(lastScanMs / 1000).toFixed(1)} s: ${fmtBytes(lastScanTotal)} in ${cats.filter(canUse).length} categories${guardTotal ? `, ${guardTotal} shielded` : ''}${ageDays ? `, files ${ageLabel(ageDays)} only` : ''}`, 'good');
      buildList();
      if (leftovers.state === 'idle' || leftovers.state === 'error') loadLeftovers();
    } catch (err) {
      if (err.name === 'AbortError') return;
      toast(`Cleaner scan failed: ${err.message}`, 'bad');
      logActivity(`Scan failed: ${err.message}`, 'bad');
    } finally {
      scanning = false;
      scanningLabel = '';
      if (!disposed) {
        stack.setMode('idle');
        if (cats.length) buildList();
        else renderHero();
        tickSecond();
      }
    }
  }

  async function clean() {
    if (!armed || cleaning || scanning || dryRunning) return;
    const ids = [...selected].filter((id) => {
      const c = cats.find((x) => x.id === id);
      return c && canUse(c) && (sizes[id]?.bytes || 0) > 0;
    });
    if (!ids.length) return;
    const bytes = selectedBytes();
    const guardLine = keepTerms.length
      ? ` Names matching your guard (${keepTerms.map(esc).join(', ')}) stay untouched.`
      : '';
    const ageLine = ageDays > 0 ? ` Only files ${esc(ageLabel(ageDays))} are removed; newer ones stay.` : '';
    const exLine = excluded.length ? ` ${excluded.length} ${excluded.length === 1 ? 'location is' : 'locations are'} left alone by your exclusions.` : '';
    const ok = await confirmDialog({
      title: `Clean ${ids.length} ${ids.length === 1 ? 'category' : 'categories'}?`,
      text: `This permanently removes up to <b class="accent">${fmtBytes(bytes)}</b> from the listed junk locations. Files in use are skipped.${guardLine}${ageLine}${exLine} It cannot be undone.`,
      confirmLabel: `Clean ${fmtBytes(bytes)}`,
      danger: true,
    });
    if (!ok) return;
    cleaning = true;
    arm(false, true);
    stack.setMode('cleaning');
    $('#clean-banner').classList.add('hidden');
    snd(() => sfx.startShred());
    logActivity(`Cleaning ${ids.length} categories…`, 'warn');
    renderHero();
    const cleanStart = performance.now();
    try {
      const res = await api('/cleaner/clean', { method: 'POST', body: { ids, keep: keepTerms, min_age_days: ageDays } });
      const r = res.result;
      // let the cleaning sweep show for a beat even when the disk answers instantly
      const spent = performance.now() - cleanStart;
      if (spent < 900) await new Promise((res2) => setTimeout(res2, 900 - spent));
      if (disposed) return;
      snd(() => { sfx.stopShred(); sfx.stamp(); sfx.coin(); });
      const notes = [];
      if (r.kept > 0) notes.push(`${fmtNum(r.kept)} ${r.kept === 1 ? 'entry' : 'entries'} matched your name guard and stayed`);
      if (r.skipped > 0) notes.push(`${fmtNum(r.skipped)} files were in use or protected and left alone`);
      const banner = $('#clean-banner');
      banner.className = 'result-banner cl-banner';
      banner.innerHTML = `${icon('check-circle', 18)}<div><b>${fmtBytes(r.freed)}</b> freed · ${fmtNum(r.deleted)} ${r.deleted === 1 ? 'item' : 'items'} removed${notes.length ? ` · ${esc(notes.join(' · '))}` : ''}</div>`;
      toast(`Freed ${fmtBytes(r.freed)}`, r.freed > 0 ? 'good' : 'info');
      logActivity(`Cleaned ${ids.length} categories: ${fmtBytes(r.freed)} freed, ${fmtNum(r.deleted)} items removed`, 'good');
      await loadHistory();
      stack.setMode('idle');
      stack.ripple(1.5);
      cleaning = false;
      await scan({ silent: true });
    } catch (err) {
      snd(() => sfx.stopShred());
      toast(`Cleaning failed: ${err.message}`, 'bad');
      logActivity(`Cleaning failed: ${err.message}`, 'bad');
    } finally {
      snd(() => sfx.stopShred());
      cleaning = false;
      if (!disposed) {
        stack.setMode('idle');
        renderHero();
      }
    }
  }

  /* ---------------------------------------------------------------- simulate (dry run) */

  async function runSimulate() {
    if (dryRunning || scanning || cleaning) return;
    const ids = [...selected].filter((id) => {
      const c = cats.find((x) => x.id === id);
      return c && canUse(c) && (sizes[id]?.bytes || 0) > 0;
    });
    if (!ids.length) {
      snd(() => sfx.denied());
      toast('Pick at least one category first', 'info');
      return;
    }
    dryRunning = true;
    dryResult = null;
    simProgress = null;
    simJob = null;
    snd(() => sfx.switch());
    logActivity(`Simulating ${ids.length} categories (nothing is deleted)`, '');
    renderHero();
    renderSim();
    const box = $('#cl-sim');
    if (box && box.scrollIntoView) { try { box.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* ignore */ } }
    try {
      const job0 = await api('/cleaner/dryrun', { method: 'POST', body: { ids, keep: keepTerms, min_age_days: ageDays } });
      if (disposed) return;
      simJob = job0.id;
      const job = await pollJob(job0.id, {
        signal: ctx.signal(),
        interval: 220,
        onProgress: (j) => {
          if (disposed || !dryRunning) return;
          simProgress = j.progress || {};
          renderSim();
        },
      });
      if (disposed) return;
      if (job.state === 'error') throw new Error(job.error || 'Simulation failed');
      if (job.state === 'cancelled') {
        logActivity('Simulation cancelled', 'warn');
        return;
      }
      dryResult = job.result;
      snd(() => sfx.coin());
      logActivity(`Simulated ${ids.length} categories in ${dryResult.secs}s: ${fmtNum(dryResult.would)} removable, ${fmtNum(dryResult.locked)} in use, ${fmtNum(dryResult.guarded)} shielded`, 'good');
    } catch (err) {
      if (err.name !== 'AbortError') {
        toast(`Simulation failed: ${err.message}`, 'bad');
        logActivity(`Simulation failed: ${err.message}`, 'bad');
      }
    } finally {
      dryRunning = false;
      simProgress = null;
      simJob = null;
      if (!disposed) {
        renderHero();
        renderSim();
      }
    }
  }

  async function cancelSimulate() {
    if (!simJob) return;
    try { await api(`/jobs/${simJob}/cancel`, { method: 'POST', body: {} }); } catch { /* job may have finished */ }
  }

  function renderSim() {
    const box = $('#cl-sim');
    if (!box) return;
    if (dryRunning) {
      const p = simProgress || {};
      const checked = p.checked || 0;
      box.innerHTML = `<div class="cl-sim-head"><span class="cl-sim-title">${icon('play', 13)}Dry run · testing locks</span><button type="button" class="btn ghost xs" id="sim-cancel">Cancel</button></div>
        <div class="progress-track indeterminate"></div>
        <p class="cl-sim-line"><b class="mono">${fmtNum(checked)}</b> files opened and closed so far${p.bytes ? ` · <b class="mono">${fmtBytes(p.bytes)}</b> would go` : ''}${p.current ? ` · in <span class="mono">${esc(String(p.current).slice(0, 28))}</span>` : ''}</p>
        <p class="cl-sim-note">Nothing is deleted. Each file is opened asking only for delete access, then closed at once.</p>`;
      return;
    }
    if (!dryResult) {
      box.innerHTML = `<div class="cl-sim-head"><span class="cl-sim-title">${icon('play', 13)}Dry run</span><span class="cl-sim-idle">idle</span></div>
        <p class="cl-sim-note">Simulate opens every file in the selected categories for delete access and closes it again. Nothing is removed. You see what a clean would really free and what other programs are holding open right now.</p>`;
      return;
    }
    const r = dryResult;
    const rows = (r.cats || []).map((c) => `<li class="cl-sim-row">
        <span class="cl-sim-cat">${esc(SHORT[c.id] || c.name)}</span>
        <span class="cl-sim-val mono">${c.would ? `${fmtBytes(c.bytes)} · ${fmtNum(c.would)}` : '—'}</span>
        <span class="cl-sim-flags">${c.locked ? `<i class="warn" title="Held open by another program right now">${fmtNum(c.locked)} locked</i>` : ''}${c.guarded ? `<i class="ok" title="Shielded by the name guard">${fmtNum(c.guarded)} guarded</i>` : ''}${c.denied ? `<i class="bad" title="Windows refused access">${fmtNum(c.denied)} denied</i>` : ''}</span>
      </li>`).join('');
    const notes = (r.cats || []).filter((c) => c.note).map((c) => `<p class="cl-sim-note">${icon('info', 12)}<span>${esc(c.note)}</span></p>`).join('');
    box.innerHTML = `<div class="cl-sim-head"><span class="cl-sim-title">${icon('play', 13)}Dry run result</span><span class="cl-sim-time mono">${fmtNum(r.checked)} files · ${esc(String(r.secs))} s${r.cancelled ? ' · cancelled' : ''}</span><button type="button" class="btn ghost xs" id="sim-close" aria-label="Dismiss dry run result">${icon('x', 13)}</button></div>
      <div class="cl-sim-stats">
        <div class="cl-sim-stat ok"><span>Would be removed</span><b>${fmtBytes(r.bytes)}</b><em>${fmtNum(r.would)} ${r.would === 1 ? 'item' : 'items'}</em></div>
        <div class="cl-sim-stat warn"><span>In use right now</span><b>${fmtNum(r.locked)}</b><em>held open, would be skipped</em></div>
        <div class="cl-sim-stat"><span>Shielded by guard</span><b>${fmtNum(r.guarded)}</b><em>left alone on purpose</em></div>
        <div class="cl-sim-stat"><span>Access denied</span><b>${fmtNum(r.denied)}</b><em>Windows said no</em></div>
      </div>
      <ul class="cl-sim-list">${rows}</ul>
      ${notes}
      <p class="cl-sim-note strong">${icon('shield-check', 12)}<span>Nothing was deleted. This was a lock test only.</span></p>`;
  }

  /* ---------------------------------------------------------------- watch / ticker / alert */

  function persistAuto() {
    try { localStorage.setItem(AUTO_KEY, JSON.stringify(auto)); } catch { /* private mode */ }
  }

  function paintWatch() {
    const sw = $('#watch-switch');
    if (!sw) return;
    sw.classList.toggle('on', auto.on);
    sw.setAttribute('aria-checked', auto.on ? 'true' : 'false');
    const sel = $('#watch-every');
    if (sel) sel.value = String(auto.minutes);
    paintWatchNext();
    paintLeds();
  }

  function paintWatchNext() {
    const el = $('#watch-next');
    if (!el) return;
    if (!auto.on) {
      el.textContent = 'off';
      el.classList.remove('soon');
      return;
    }
    if (scanning) {
      el.textContent = 'scanning…';
      return;
    }
    const left = Math.max(0, Math.round((autoNext - Date.now()) / 1000));
    const m = Math.floor(left / 60);
    const s = left % 60;
    el.textContent = `next in ${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    el.classList.toggle('soon', left <= 10);
  }

  function setWatch(on) {
    auto.on = Boolean(on);
    persistAuto();
    snd(() => sfx.switch());
    if (auto.on) {
      autoNext = Date.now() + auto.minutes * 60000;
      logActivity(`Auto-scan watch on: every ${auto.minutes} min`, 'good');
      toast(`Auto-scan watch on: rescans every ${auto.minutes} minutes while this page is open`, 'info');
    } else {
      autoNext = 0;
      logActivity('Auto-scan watch off');
    }
    paintWatch();
  }

  function paintAlert() {
    const box = $('#cl-alert');
    if (!box) return;
    if (!disk || !disk.total) {
      box.innerHTML = '';
      return;
    }
    const full = 1 - disk.free / disk.total;
    if (full < 0.85) {
      box.innerHTML = '';
      return;
    }
    const pct = Math.round(full * 100);
    const mountName = (disk.mount || 'C:\\').replace(/\\+$/, '');
    const top3 = [...allSelectable()].sort((a, b) => (sizes[b.id]?.bytes || 0) - (sizes[a.id]?.bytes || 0)).slice(0, 3);
    const top3Bytes = top3.reduce((s, c) => s + (sizes[c.id]?.bytes || 0), 0);
    box.innerHTML = `<div class="cl-alert" role="status">
      <span class="cl-alert-icon">${icon('triangle-alert', 18)}</span>
      <span class="cl-alert-text"><b>Drive ${esc(mountName)} is ${pct}% full.</b><span>Only ${fmtBytes(disk.free)} free out of ${fmtBytes(disk.total)}${top3.length ? `. The three biggest categories hold ${fmtBytes(top3Bytes)}.` : '.'}</span></span>
      <button type="button" class="btn sm" data-preset="top3">${icon('focus', 14)}Pick top 3</button>
    </div>`;
  }

  function scanTotals() {
    const total = Object.values(sizes).reduce((s, v) => s + (v.bytes || 0), 0);
    const count = Object.values(sizes).filter((v) => (v.bytes || 0) > 0).length;
    return { total, count };
  }

  function tickSecond() {
    paintWatchNext();
    if (scanned && !scanning) paintHealth();
    const el = $('#cl-ticker-text');
    if (!el) return;
    if (scanning) {
      el.textContent = scanningLabel ? `Checking ${scanningLabel}${scanTotal ? ` · ${scanDone}/${scanTotal}` : ''}…` : 'Scanning the usual hiding places…';
      return;
    }
    if (cleaning) {
      el.textContent = 'Cleaning the picked categories…';
      return;
    }
    if (dryRunning) {
      el.textContent = `Testing file locks${simProgress && simProgress.checked ? ` · ${fmtNum(simProgress.checked)} checked` : ''}…`;
      return;
    }
    if (!scanned || !lastScanTs) {
      el.textContent = 'Waiting for the first scan.';
      return;
    }
    const { total, count } = scanTotals();
    const age = Math.floor(Date.now() / 1000 - lastScanTs);
    el.textContent = `Scanned ${sinceLabel(lastScanTs)} ago · ${fmtBytes(total)} recoverable in ${count} ${count === 1 ? 'category' : 'categories'} · ${selected.size} picked${ageDays > 0 ? ` · files ${ageLabel(ageDays)} only` : ''}${age > 300 ? ' · run Rescan when you are ready' : ''}`;
    el.parentElement.classList.toggle('stale', age > 300);
  }

  function wake() {
    if (ambient) {
      ambient = false;
      root.classList.remove('cl-ambient');
      paintLeds();
    }
    clearTimeout(ambientTimer);
    ambientTimer = setTimeout(checkAmbient, AMBIENT_MS);
  }

  function checkAmbient() {
    if (disposed) return;
    if (scanning || cleaning || dryRunning || overlayEl || inspecting) {
      ambientTimer = setTimeout(checkAmbient, 5000);
      return;
    }
    const ae = document.activeElement;
    if (ae && root.contains(ae) && /INPUT|TEXTAREA|SELECT/.test(ae.tagName)) {
      ambientTimer = setTimeout(checkAmbient, 5000);
      return;
    }
    ambient = true;
    root.classList.add('cl-ambient');
    paintLeds();
  }

  /* ---------------------------------------------------------------- age guard */

  function paintAge() {
    root.querySelectorAll('[data-age]').forEach((b) => {
      const on = Number(b.dataset.age) === ageDays;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    renderKeepHint();
  }

  function setAge(days) {
    const d = AGE_CHOICES.includes(Number(days)) ? Number(days) : 0;
    if (d === ageDays) return;
    ageDays = d;
    try { localStorage.setItem(AGE_KEY, String(ageDays)); } catch { /* private mode */ }
    paintAge();
    paintStamp();
    snd(() => sfx.switch());
    logActivity(ageDays ? `Age guard on: only files ${ageLabel(ageDays)} are counted and cleaned` : 'Age guard off: files of any age count', '');
    toast(ageDays ? `Age guard on: only files ${ageLabel(ageDays)} are counted and cleaned` : 'Age guard off: files of any age', 'info');
    if (!scanning && !cleaning && scanned) scan({ silent: true });
    else if (!scanned && !scanning && cats.length) scan();
  }

  function cycleAge() {
    const i = AGE_CHOICES.indexOf(ageDays);
    setAge(AGE_CHOICES[(i + 1) % AGE_CHOICES.length]);
  }

  /* ---------------------------------------------------------------- beyond the whitelist */

  function leftoversHtml() {
    if (leftovers.state === 'loading') {
      return '<div class="det-loading cl-lo-loading"><div class="progress-track indeterminate"></div><span>Looking at the big Windows files outside the whitelist…</span></div>';
    }
    if (leftovers.state === 'error') {
      return `<div class="cl-lo-msg bad">${icon('triangle-alert', 16)}<span>${esc(leftovers.error || 'Could not read these files right now.')}</span></div>`;
    }
    if (!leftovers.items.length) {
      return `<div class="cl-lo-msg">${icon('info', 16)}<span>Nothing checked yet. This runs by itself after the first scan.</span></div>`;
    }
    const present = leftovers.items.filter((i) => i.exists);
    const partial = present.some((i) => !i.complete);
    const foundBytes = present.reduce((s, i) => s + (i.bytes || 0), 0);
    const rows = leftovers.items.map((it) => {
      const sizeText = !it.exists ? 'Not here' : `${it.complete ? '' : '≥ '}${fmtBytes(it.bytes || 0)}`;
      const state = it.exists ? (it.complete ? 'On disk' : 'On disk · at least') : 'Not on this PC';
      const tool = it.tool
        ? `<button type="button" class="btn ghost xs cl-lo-tool" data-wintool="${esc(it.tool)}" title="Opens the real Windows tool in its own window">${icon('external-link', 12)}${esc(WIN_TOOL_LABEL[it.tool] || it.tool)}</button>`
        : '<span class="cl-lo-notool">Leave it alone</span>';
      return `<div class="cl-lo-row ${it.exists ? '' : 'is-absent'} ${it.complete ? '' : 'is-partial'}" data-leftover="${esc(it.id)}">
        <span class="cl-lo-icon">${icon(LEFTOVER_ICONS[it.id] || 'file', 16)}</span>
        <span class="cl-lo-main">
          <span class="cl-lo-title"><b>${esc(it.name)}</b><span class="cl-lo-state">${state}</span></span>
          <span class="cl-lo-path mono" title="${esc(it.path)}">${esc(it.path)}</span>
          <span class="cl-lo-note">${esc(it.note || '')}</span>
        </span>
        <span class="cl-lo-side">
          <span class="cl-lo-size mono">${sizeText}</span>
          ${tool}
        </span>
      </div>`;
    }).join('');
    return `<p class="cl-lo-sum">${icon('info', 13)}<span><b>${present.length} of ${leftovers.items.length}</b> found on this PC, about <b>${fmtBytes(foundBytes)}</b>${partial ? ' at least (marked estimates were too big to count completely in the time budget)' : ''}. Read-only: Sahri can never delete anything on this list.</span></p>
      <div class="cl-lo-list">${rows}</div>`;
  }

  function paintLeftovers() {
    const body = $('#cl-leftovers-body');
    if (body) body.innerHTML = leftoversHtml();
    const stamp = $('#cl-leftovers-stamp');
    if (stamp) {
      stamp.textContent = leftovers.state === 'loading'
        ? 'checking…'
        : leftovers.state === 'done' && leftovers.ts
          ? `checked at ${new Date(leftovers.ts * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`
          : '';
    }
    const btn = $('#cl-leftovers-run');
    if (btn) btn.disabled = leftovers.state === 'loading';
  }

  async function loadLeftovers() {
    if (leftovers.state === 'loading') return;
    leftovers = { ...leftovers, state: 'loading', error: null };
    paintLeftovers();
    try {
      const job0 = await api('/jobs/leftovers', { method: 'POST', body: {} });
      leftoverJob = job0.id;
      const job = await pollJob(job0.id, { signal: ctx.signal(), interval: 250 });
      if (disposed) return;
      if (job.state === 'error') throw new Error(job.error || 'Could not check these files');
      if (job.state === 'cancelled') {
        leftovers = { ...leftovers, state: 'idle' };
        paintLeftovers();
        return;
      }
      const r = job.result || {};
      leftovers = {
        state: 'done',
        items: Array.isArray(r.items) ? r.items : [],
        ts: r.ts || Date.now() / 1000,
        secs: r.secs || 0,
        error: null,
      };
      paintLeftovers();
      const present = leftovers.items.filter((i) => i.exists);
      logActivity(`Beyond the whitelist: ${present.length} big Windows files or folders found, read-only`, '');
    } catch (err) {
      if (err.name === 'AbortError') return;
      leftovers = { ...leftovers, state: 'error', error: err.message };
      paintLeftovers();
    } finally {
      leftoverJob = null;
    }
  }

  async function openWinTool(id) {
    if (!WIN_TOOL_LABEL[id]) return;
    snd(() => sfx.click());
    try {
      const res = await api('/tools/win', { method: 'POST', body: { id } });
      if (res.ok) {
        toast(res.message || `Opened ${WIN_TOOL_LABEL[id]}`, 'good');
        logActivity(`Opened ${WIN_TOOL_LABEL[id]}`, 'good');
      } else {
        toast(`Could not open ${WIN_TOOL_LABEL[id]}: ${res.message || 'unknown error'}`, 'bad');
        logActivity(`Could not open ${WIN_TOOL_LABEL[id]}`, 'bad');
      }
    } catch (err) {
      toast(`Could not open ${WIN_TOOL_LABEL[id]}: ${err.message}`, 'bad');
      logActivity(`Could not open ${WIN_TOOL_LABEL[id]}: ${err.message}`, 'bad');
    }
  }

  function focusLeftovers() {
    const el = $('#cl-leftovers');
    if (!el) return;
    if (leftovers.state === 'idle' || leftovers.state === 'error') loadLeftovers();
    if (el.scrollIntoView) { try { el.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' }); } catch { /* ignore */ } }
  }

  function focusWinbox() {
    const el = $('#cl-winbox');
    if (!el) return;
    if (el.scrollIntoView) { try { el.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' }); } catch { /* ignore */ } }
    const first = el.querySelector('.cl-win-tool');
    if (first) { try { first.focus({ preventScroll: true }); } catch { /* ignore */ } }
  }

  /* ---------------------------------------------------------------- export */

  function csvCell(v) {
    const s = String(v == null ? '' : v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function exportStamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  function download(name, text, mime) {
    try {
      const blob = new Blob([text], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }, 4000);
      return true;
    } catch {
      return false;
    }
  }

  function buildExport() {
    const lt = history.lifetime || { freed: 0, deleted: 0, sessions: 0 };
    const h = healthState();
    const catsOut = cats.map((c) => {
      const info = sizes[c.id] || { bytes: 0, files: 0, guarded: 0 };
      const d = snapDelta && snapDelta.byCat && typeof snapDelta.byCat[c.id] === 'number' ? snapDelta.byCat[c.id] : null;
      return {
        id: c.id,
        name: c.name,
        group: c.group,
        risk: c.risk,
        admin: Boolean(c.admin),
        usable: canUse(c),
        bytes: info.bytes || 0,
        files: info.files || 0,
        guarded: info.guarded || 0,
        selected: selected.has(c.id),
        delta_since_previous_scan: d,
      };
    });
    return {
      app: 'Sahri',
      version: '1.3.0',
      exported_at: new Date().toISOString(),
      disk: disk ? { mount: disk.mount, total: disk.total, free: disk.free, used: disk.used } : null,
      age_guard_days: ageDays,
      keep: keepTerms.slice(),
      exclusions: excluded.slice(),
      totals: {
        junk_bytes: catsOut.reduce((s, c) => s + c.bytes, 0),
        selected_bytes: selectedBytes(),
        selected_count: selected.size,
      },
      health: h ? { score: h.score, grade: h.grade, reasons: h.reasons } : null,
      previous_scan_at: snapDelta ? snapDelta.prevTs : null,
      delta_since_previous_scan: snapDelta ? snapDelta.total : null,
      categories: catsOut,
      history: { sessions: history.sessions || [], lifetime: lt, by_cat: history.by_cat || {} },
    };
  }

  function exportJson() {
    if (!scanned) {
      snd(() => sfx.denied());
      toast('Run a scan first so the report has numbers.', 'info');
      return;
    }
    const name = `sahri-report-${exportStamp()}.json`;
    const ok = download(name, JSON.stringify(buildExport(), null, 2), 'application/json');
    if (ok) {
      snd(() => sfx.coin());
      toast(`Saved ${name}`, 'good');
      logActivity(`Exported JSON report: ${name}`, 'good');
    } else {
      snd(() => sfx.denied());
      toast('Could not create the download in this window', 'bad');
    }
  }

  function exportCsv() {
    if (!scanned) {
      snd(() => sfx.denied());
      toast('Run a scan first so the report has numbers.', 'info');
      return;
    }
    const lines = [];
    lines.push(csvCell(`Sahri report - drive ${disk && disk.mount ? disk.mount : ''} - age guard: ${ageLabel(ageDays)} - name guard: ${keepTerms.length ? keepTerms.join(' ') : 'none'} - exclusions: ${excluded.length} - v1.3.0`));
    lines.push('Category,Name,Bytes,Files,Selected,Risk,Admin');
    for (const c of cats) {
      const info = sizes[c.id] || { bytes: 0, files: 0 };
      lines.push([c.id, c.name, info.bytes || 0, info.files || 0, selected.has(c.id) ? 'yes' : 'no', c.risk, c.admin ? 'yes' : 'no'].map(csvCell).join(','));
    }
    lines.push('');
    lines.push('When,Freed bytes,Deleted,Skipped,Kept,Categories');
    for (const s of history.sessions || []) {
      lines.push([
        new Date((s.ts || 0) * 1000).toISOString(),
        s.freed || 0,
        s.deleted || 0,
        s.skipped || 0,
        s.kept || 0,
        Object.keys(s.by_cat || {}).join(' '),
      ].map(csvCell).join(','));
    }
    const name = `sahri-report-${exportStamp()}.csv`;
    const ok = download(name, `\uFEFF${lines.join('\r\n')}\r\n`, 'text/csv;charset=utf-8');
    if (ok) {
      snd(() => sfx.coin());
      toast(`Saved ${name}`, 'good');
      logActivity(`Exported CSV report: ${name}`, 'good');
    } else {
      snd(() => sfx.denied());
      toast('Could not create the download in this window', 'bad');
    }
  }

  /* ---------------------------------------------------------------- overlays */

  function openOverlay(html, cls = '') {
    if (overlayEl) { overlayEl.remove(); overlayEl = null; }
    const wrap = document.createElement('div');
    wrap.className = `cl-overlay ${cls}`;
    wrap.innerHTML = html;
    // Mounted on <body>: a fixed overlay nested inside a page that animates transform
    // would otherwise be positioned against the page and scroll away with it.
    document.body.appendChild(wrap);
    const host = $('#cl-overlay-root');
    if (host) host.dataset.open = '1';
    overlayEl = wrap;
    paletteOpen = cls.includes('is-palette');
    wrap.addEventListener('pointerdown', (e) => {
      if (e.target === wrap) closeOverlay();
    });
    wrap.addEventListener('click', (e) => {
      if (e.target.closest('[data-ov-close]')) closeOverlay();
    });
    return wrap;
  }

  function closeOverlay(quiet = false) {
    if (!overlayEl) return;
    overlayEl.remove();
    overlayEl = null;
    const host = $('#cl-overlay-root');
    if (host) delete host.dataset.open;
    paletteOpen = false;
    if (!quiet) snd(() => sfx.close());
  }

  function fuzzyScore(q, text) {
    if (!q) return 1;
    const t = String(text).toLowerCase();
    const s = String(q).toLowerCase();
    const direct = t.indexOf(s);
    if (direct >= 0) return 200 - direct;
    let i = 0;
    let last = -1;
    let score = 0;
    for (let k = 0; k < s.length; k += 1) {
      const idx = t.indexOf(s[k], i);
      if (idx < 0) return -1;
      score += idx === last + 1 ? 6 : 2;
      last = idx;
      i = idx + 1;
    }
    return score;
  }

  function buildPaletteItems() {
    const items = [];
    for (const c of sortCats(cats)) {
      const info = sizes[c.id] || { bytes: 0, files: 0 };
      items.push({
        kind: 'cat',
        badge: 'Category',
        label: c.name,
        hint: `${fmtBytes(info.bytes)} · ${selected.has(c.id) ? 'picked, drops it' : canUse(c) && info.bytes > 0 ? 'picks it' : c.admin && !admin ? 'needs administrator' : 'nothing to clean'}`,
        keys: `${c.name} ${SHORT[c.id] || ''} ${c.group}`,
        run: () => toggleCat(c.id),
      });
    }
    const cmd = (badge, label, hint, keys, run) => items.push({ kind: 'cmd', badge, label, hint, keys: `${label} ${keys || ''}`, run });
    cmd('Run', 'Rescan everything', 'R', 'rescan scan refresh', () => scan());
    cmd('Pick', 'Everything', 'pick all categories', 'select all everything', () => setSelection(allSelectable().map((c) => c.id)));
    cmd('Pick', 'Caches only', 'temp and cache folders', 'caches only temp', () => setSelection(cacheSelectable().map((c) => c.id)));
    cmd('Pick', 'Top 3', 'the three biggest categories', 'top three focus biggest', () => pickTop3());
    cmd('Pick', 'Nothing', 'clear the selection', 'none nothing clear', () => setSelection([]));
    cmd('Run', 'Smart sweep', 'H · picks the safest categories automatically, never arms', 'smart sweep health safe auto automatic', () => smartSweep());
    cmd('Run', 'Reach free-space target', 'picks enough categories to hit the slider target', 'reach target free space slider goal', () => reachTarget());
    for (const d of AGE_CHOICES) {
      cmd('Guard', d === 0 ? 'Age guard: any age' : `Age guard: files ${ageLabel(d)}`, d === ageDays ? 'on right now' : 'counts and cleans only these files', `age guard ${d === 0 ? 'off any age' : `older than ${d} days`}`, () => setAge(d));
    }
    cmd('Show', 'Beyond the whitelist', 'L · read-only look at big Windows files Sahri never deletes', 'leftovers beyond whitelist windows old hiberfil pagefile winsxs', () => focusLeftovers());
    cmd('Show', 'Windows toolbox', 'Disk Cleanup, Storage, Defrag, Task Manager and more', 'windows toolbox disk cleanup defrag storage task manager update startup power', () => focusWinbox());
    cmd('Run', 'Simulate selected', 'dry run, deletes nothing', 'simulate dry run test locks', () => runSimulate());
    cmd('Run', 'Export report as JSON', 'X · full report download', 'export json download report save backup', () => exportJson());
    cmd('Run', 'Export report as CSV', 'manifest and recovery log for a spreadsheet', 'export csv download report save excel', () => exportCsv());
    cmd('Run', armed ? 'Disarm cleaning' : 'Arm cleaning', 'A · unlocks the clean button for 8 s', 'arm disarm unlock', () => { if (scanning || cleaning || !selected.size) { snd(() => sfx.denied()); toast('Pick a category first', 'info'); } else arm(!armed); });
    cmd('Run', explode ? 'Collapse chamber' : 'Explode chamber', 'E · gaps the 3D scene apart', 'explode collapse spread', () => toggleExplode());
    cmd('View', 'Stacked discs', '1', 'stack discs view', () => setView('stack'));
    cmd('View', 'Isometric blocks', '2', 'blocks bars isometric view', () => setView('blocks'));
    cmd('View', 'Orbiting slabs', '3', 'ring orbit slabs view', () => setView('ring'));
    cmd('Show', 'Cleaner whitelist', 'every place Sahri is allowed to touch', 'whitelist allowed roots', () => { closeOverlay(true); openWhitelist(); });
    cmd('Show', 'Keyboard shortcuts', '?', 'keyboard keys shortcuts help', () => { closeOverlay(true); openHelp(); });
    cmd('Run', sfx.enabled ? 'Mute sound' : 'Unmute sound', 'S', 'sound audio mute', () => toggleSound());
    cmd('Run', workshop ? 'Normal contrast' : 'Workshop contrast', 'C', 'contrast light high visibility', () => toggleContrast());
    cmd('Open', 'Temp folder in Explorer', '', 'temp explorer open folder', () => openTemp());
    if ((history.sessions || []).length) cmd('Run', 'Clear recovery log', `${history.sessions.length} recorded runs`, 'clear log history forget', () => clearLog());
    return items;
  }

  function paintPalActive() {
    if (!overlayEl) return;
    overlayEl.querySelectorAll('.cl-pal-item').forEach((n, k) => {
      const on = k === palIdx;
      n.classList.toggle('active', on);
      n.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on && n.scrollIntoView) n.scrollIntoView({ block: 'nearest' });
    });
  }

  function renderPalette() {
    if (!overlayEl) return;
    const input = overlayEl.querySelector('#cl-pal-q');
    const list = overlayEl.querySelector('#cl-pal-list');
    const q = input.value.trim();
    const scored = palItems
      .map((it) => ({ it, s: fuzzyScore(q, it.keys) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 40);
    palShown = scored.map((x) => x.it);
    if (palIdx >= palShown.length) palIdx = Math.max(0, palShown.length - 1);
    list.innerHTML = palShown.length
      ? palShown.map((it, i) => `<li class="cl-pal-item ${i === palIdx ? 'active' : ''}" data-pal="${i}" role="option" aria-selected="${i === palIdx ? 'true' : 'false'}"><span class="cl-pal-kind ${it.kind}">${esc(it.badge)}</span><span class="cl-pal-label">${esc(it.label)}</span><span class="cl-pal-hint">${esc(it.hint || '')}</span></li>`).join('')
      : '<li class="cl-pal-none">Nothing matches that.</li>';
    const act = list.querySelector('.cl-pal-item.active');
    if (act && act.scrollIntoView) act.scrollIntoView({ block: 'nearest' });
  }

  function runPalette(i) {
    const it = palShown[i];
    if (!it) return;
    closeOverlay(true);
    snd(() => sfx.click());
    try { it.run(); } catch (err) { console.error(err); }
  }

  function openPalette() {
    if (overlayEl) return;
    snd(() => sfx.open());
    openOverlay(`<div class="cl-pal" role="dialog" aria-modal="true" aria-label="Command palette">
        <div class="cl-pal-input">${icon('search', 16)}<input id="cl-pal-q" type="text" placeholder="Jump to a category or run a command…" autocomplete="off" spellcheck="false" aria-label="Search categories and commands"><kbd>Esc</kbd></div>
        <ul class="cl-pal-list" id="cl-pal-list" role="listbox" aria-label="Results"></ul>
        <div class="cl-pal-foot"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>Enter</kbd> run</span><span><kbd>Esc</kbd> close</span><span class="cl-pal-count" id="cl-pal-count"></span></div>
      </div>`, 'is-palette');
    palIdx = 0;
    palItems = buildPaletteItems();
    renderPalette();
    const input = overlayEl.querySelector('#cl-pal-q');
    input.focus();
    input.addEventListener('input', () => {
      palIdx = 0;
      renderPalette();
      snd(() => sfx.tick());
    });
    const list = overlayEl.querySelector('#cl-pal-list');
    list.addEventListener('pointermove', (e) => {
      const li = e.target.closest('[data-pal]');
      if (!li) return;
      const i = Number(li.dataset.pal);
      if (i !== palIdx) { palIdx = i; paintPalActive(); }
    });
    list.addEventListener('click', (e) => {
      const li = e.target.closest('[data-pal]');
      if (li) runPalette(Number(li.dataset.pal));
    });
  }

  function openHelp() {
    if (overlayEl) return;
    snd(() => sfx.open());
    const rows = [
      ['Ctrl K', 'Open the command palette'],
      ['/', 'Open the command palette'],
      ['?', 'This shortcuts sheet'],
      ['↑ ↓', 'Move through the manifest rows (once a row has focus)'],
      ['Space', 'Tick or untick the focused category'],
      ['Enter', 'Tick or untick the focused category'],
      ['I', 'Inspect the focused category'],
      ['1 2 3', 'Stack, blocks or ring view of the chamber'],
      ['E', 'Explode or collapse the chamber'],
      ['A', 'Arm or disarm cleaning'],
      ['R', 'Rescan'],
      ['H', 'Smart sweep: pick the safest categories automatically (never arms)'],
      ['G', 'Cycle the age guard: any age, 1, 7 or 30 days'],
      ['L', 'Jump to what is beyond the whitelist'],
      ['X', 'Export the report as JSON'],
      ['S', 'Mute or unmute sound'],
      ['C', 'Workshop contrast (darker, harsher highlights)'],
      ['W', 'Show the whitelist and choose what Sahri leaves alone'],
      ['Esc', 'Close this sheet or any overlay'],
    ];
    openOverlay(`<div class="cl-sheet" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts">
        <div class="cl-sheet-head"><div><span class="kicker">Keyboard first</span><h3>Shortcuts</h3></div><button type="button" class="btn ghost sm" data-ov-close>${icon('x', 14)}Close</button></div>
        <dl class="cl-keys">${rows.map(([k, v]) => `<div class="cl-key-row"><dt>${k.split(' ').map((p) => `<kbd>${esc(p)}</kbd>`).join('')}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
        <p class="cl-sheet-note">${icon('info', 13)}<span>The chamber also takes the mouse: drag to turn, click a shape to toggle it. On phones, tap a shape.</span></p>
      </div>`, 'is-sheet');
  }

  function wlKey(p) {
    return String(p || '').replace(/[\\/]+$/, '').toLowerCase();
  }

  function isExcluded(p) {
    const k = wlKey(p);
    return excluded.some((x) => wlKey(x) === k);
  }

  function paintWlLabel() {
    const el = $('#cl-wl-btn-label');
    if (el) el.textContent = excluded.length ? `Whitelist · ${excluded.length} left alone` : 'Whitelist';
  }

  function wlRowHtml(p, loose = false) {
    const left = isExcluded(p);
    const label = left ? 'Left alone' : 'Allowed';
    return `<li class="cl-wl-root ${left ? 'is-excluded' : ''} ${loose ? 'is-file' : ''}">
      <span class="cl-wl-path mono" title="${esc(p)}">${esc(p)}</span>
      <button type="button" class="cl-wl-toggle" data-exclude="${esc(p)}" aria-pressed="${left ? 'true' : 'false'}" title="${left ? 'Left alone by your exclusions. Click to allow cleaning again.' : 'Click to leave this location alone in every scan and clean.'}">${label}</button>
    </li>`;
  }

  async function openWhitelist() {
    if (overlayEl) return;
    snd(() => sfx.open());
    openOverlay(`<div class="cl-sheet" role="dialog" aria-modal="true" aria-label="Cleaner whitelist">
        <div class="cl-sheet-head"><div><span class="kicker">The only places Sahri ever touches</span><h3>Cleaner whitelist</h3></div><button type="button" class="btn ghost sm" data-ov-close>${icon('x', 14)}Close</button></div>
        <div class="cl-wl" id="cl-wl"><div class="det-loading"><div class="progress-track indeterminate"></div><span>Reading the whitelist…</span></div></div>
      </div>`, 'is-sheet');
    overlayEl.addEventListener('click', onWlClick);
    try {
      // always refetch so the overlay shows what the server has right now
      whitelist = await api('/cleaner/whitelist');
      if (Array.isArray(whitelist.excluded)) excluded = whitelist.excluded;
      paintWlLabel();
      if (!overlayEl || disposed) return;
      renderWhitelist();
    } catch (err) {
      const box = overlayEl && overlayEl.querySelector('#cl-wl');
      if (box) box.innerHTML = `<div class="det-note bad">${icon('triangle-alert', 16)}<span>${esc(err.message)}</span></div>`;
    }
  }

  function onWlClick(e) {
    const btn = e.target.closest('[data-exclude]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    toggleExclusion(btn.dataset.exclude);
  }

  async function toggleExclusion(path) {
    if (wlBusy) return;
    const key = wlKey(path);
    const has = excluded.some((p) => wlKey(p) === key);
    const next = has ? excluded.filter((p) => wlKey(p) !== key) : excluded.concat([path]);
    wlBusy = true;
    snd(() => sfx.tick());
    try {
      const res = await api('/cleaner/exclusions', { method: 'POST', body: { paths: next } });
      excluded = Array.isArray(res.exclusions) ? res.exclusions : [];
      if (whitelist) whitelist.excluded = excluded.slice();
      paintWlLabel();
      if (overlayEl) {
        const wl = overlayEl.querySelector('#cl-wl');
        const top = wl ? wl.scrollTop : 0;
        renderWhitelist();
        const wl2 = overlayEl.querySelector('#cl-wl');
        if (wl2) wl2.scrollTop = top;
      }
      logActivity(has ? `Allowed again: ${path}` : `Left alone from now on: ${path}`, has ? '' : 'warn');
      toast(has ? 'Allowed again. The next scan counts this location.' : 'Left alone. Sahri skips this location in every scan and clean.', has ? 'info' : 'good');
      paintStamp();
      if (!scanning && !cleaning && scanned) scan({ silent: true });
    } catch (err) {
      toast(`Could not save the exclusion: ${err.message}`, 'bad');
    } finally {
      wlBusy = false;
    }
  }

  function renderWhitelist() {
    const box = overlayEl && overlayEl.querySelector('#cl-wl');
    if (!box || !whitelist) return;
    const catsW = whitelist.categories || [];
    const rootCount = catsW.reduce((s, c) => s + (c.roots || []).length + (c.files || []).length, 0);
    const exNote = excluded.length
      ? ` <b>${excluded.length} ${excluded.length === 1 ? 'location is' : 'locations are'} left alone</b> by your exclusions and skipped in every scan and clean.`
      : ' Click <b>Allowed</b> on any location to leave it alone from now on.';
    box.innerHTML = `<p class="cl-wl-intro">${icon('shield-check', 14)}<span><b>${catsW.length} categories, ${rootCount} locations</b> resolved on this PC right now. Cleaning only ever removes contents of these folders; files in use and anything matching your name guard are skipped.${exNote}</span></p>
      ${catsW.map((c, i) => `<div class="cl-wl-cat">
        <div class="cl-wl-head">
          <span class="cat-idx mono">${String(i + 1).padStart(2, '0')}</span>
          <span class="cl-wl-icon">${icon(ICONS[c.id] || 'eraser', 15)}</span>
          <b class="cl-wl-name">${esc(c.name)}</b>
          <span class="cat-risk tone-${RISK_TONE[c.risk] || 'ok'} is-static">${esc(c.risk)}</span>
          ${c.admin ? `<span class="badge ${admin ? 'admin' : ''}">${admin ? 'Administrator' : 'Needs administrator'}</span>` : ''}
          <span class="cl-wl-count mono">${(c.roots || []).length} ${(c.roots || []).length === 1 ? 'folder' : 'folders'}${(c.files || []).length ? ` · ${c.files.length} files` : ''}</span>
        </div>
        <p class="cl-wl-desc">${esc(c.tip || c.desc)}</p>
        <ul class="cl-wl-roots">${(c.roots || []).map((p) => wlRowHtml(p)).join('')}${(c.files || []).slice(0, 4).map((p) => wlRowHtml(p, true)).join('')}${(c.files || []).length > 4 ? `<li class="dim">and ${c.files.length - 4} more loose files</li>` : ''}${!(c.roots || []).length && !(c.files || []).length ? '<li class="dim">Nothing on disk right now.</li>' : ''}</ul>
      </div>`).join('')}`;
  }

  /* ---------------------------------------------------------------- view / sound / contrast / explode */

  function setView(v) {
    if (!['stack', 'blocks', 'ring'].includes(v)) return;
    stack.setView(v);
    viewMode = v;
    snd(() => sfx.switch());
    root.querySelectorAll('button[data-view]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.view === viewMode ? 'true' : 'false'));
    const stage = $('#cl-stage');
    if (stage) stage.dataset.view = viewMode;
  }

  function toggleExplode() {
    explode = !explode;
    stack.setExplode(explode);
    snd(() => sfx.tock ? sfx.tock() : sfx.thunk());
    const btn = $('#cl-explode');
    if (btn) {
      btn.setAttribute('aria-pressed', explode ? 'true' : 'false');
      btn.classList.toggle('active', explode);
    }
    root.querySelectorAll('button[data-view]').forEach((b) => b.classList.toggle('glow', explode && b.dataset.view === viewMode));
    logActivity(explode ? 'Chamber exploded' : 'Chamber collapsed');
  }

  function toggleSound() {
    sfx.resume();
    sfx.setEnabled(!sfx.enabled);
    paintSound();
    if (sfx.enabled) snd(() => sfx.coin());
    logActivity(sfx.enabled ? 'Sound on' : 'Sound off');
  }

  function toggleContrast() {
    workshop = !workshop;
    root.classList.toggle('cl-workshop', workshop);
    const btn = $('#cl-contrast');
    if (btn) btn.setAttribute('aria-pressed', workshop ? 'true' : 'false');
    snd(() => sfx.switch());
    logActivity(workshop ? 'Workshop contrast on' : 'Normal contrast');
  }

  function pickTop3() {
    const top3 = [...allSelectable()].sort((a, b) => (sizes[b.id]?.bytes || 0) - (sizes[a.id]?.bytes || 0)).slice(0, 3);
    setSelection(top3.map((c) => c.id));
    if (top3.length) toast(`Picked the top 3: ${top3.map((c) => SHORT[c.id] || c.name).join(', ')}`, 'info');
  }

  async function openTemp() {
    if (!tempDir) {
      toast('Temp folder path is not known yet. Rescan once.', 'info');
      return;
    }
    try {
      const res = await api('/files/reveal', { method: 'POST', body: { path: tempDir } });
      if (!res.ok) toast('Could not open the temp folder', 'bad');
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  /* ---------------------------------------------------------------- keyboard */

  function onKeyDown(e) {
    if (document.querySelector('.modal-backdrop')) return;
    const key = e.key;
    if (overlayEl) {
      if (key === 'Escape') {
        e.preventDefault();
        closeOverlay();
        return;
      }
      if (overlayEl.classList.contains('is-palette')) {
        if (key === 'ArrowDown') {
          e.preventDefault();
          if (palShown.length) { palIdx = (palIdx + 1) % palShown.length; paintPalActive(); snd(() => sfx.tick()); }
        } else if (key === 'ArrowUp') {
          e.preventDefault();
          if (palShown.length) { palIdx = (palIdx - 1 + palShown.length) % palShown.length; paintPalActive(); snd(() => sfx.tick()); }
        } else if (key === 'Enter') {
          e.preventDefault();
          runPalette(palIdx);
        }
      }
      return;
    }
    const t = e.target;
    // manifest checkboxes are inputs too, but they take arrow keys, Enter and I as row navigation
    const onCheckbox = Boolean(t && t.matches && t.matches('#clean-list input[data-check]'));
    const typing = Boolean(t) && !onCheckbox && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
    if ((e.ctrlKey || e.metaKey) && key.toLowerCase() === 'k') {
      e.preventDefault();
      openPalette();
      return;
    }
    if (typing) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (key === '?') { e.preventDefault(); openHelp(); return; }
    if (key === '/') { e.preventDefault(); openPalette(); return; }
    if (key === 'Escape') return;
    const low = key.toLowerCase();
    if (onCheckbox && (key === 'ArrowDown' || key === 'ArrowUp')) {
      const cbs = [...root.querySelectorAll('#clean-list input[data-check]')];
      const i = cbs.indexOf(t);
      const ni = key === 'ArrowDown' ? Math.min(cbs.length - 1, i + 1) : Math.max(0, i - 1);
      if (ni >= 0 && ni !== i) {
        e.preventDefault();
        cbs[ni].focus();
        snd(() => sfx.tick());
      }
      return;
    }
    if (onCheckbox && key === 'Enter') {
      e.preventDefault();
      toggleCat(t.dataset.check);
      return;
    }
    if (onCheckbox && low === 'i') {
      e.preventDefault();
      toggleInspect(t.dataset.check);
      return;
    }
    if (low === '1') { setView('stack'); return; }
    if (low === '2') { setView('blocks'); return; }
    if (low === '3') { setView('ring'); return; }
    if (low === 'e') { toggleExplode(); return; }
    if (low === 's') { toggleSound(); return; }
    if (low === 'c') { toggleContrast(); return; }
    if (low === 'w') { openWhitelist(); return; }
    if (low === 'h') { smartSweep(); return; }
    if (low === 'g') { cycleAge(); return; }
    if (low === 'l') { focusLeftovers(); return; }
    if (low === 'x') { exportJson(); return; }
    if (low === 'r') { if (!scanning && !cleaning) scan(); return; }
    if (low === 'a') {
      if (scanning || cleaning || !selected.size) snd(() => sfx.denied());
      else arm(!armed);
    }
  }

  /* ---------------------------------------------------------------- events */

  root.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'clean-all') {
      setSelection(t.checked ? allSelectable().map((c) => c.id) : []);
      return;
    }
    if (t.id === 'watch-every') {
      auto.minutes = [5, 15, 30, 60].includes(Number(t.value)) ? Number(t.value) : 15;
      persistAuto();
      if (auto.on) autoNext = Date.now() + auto.minutes * 60000;
      logActivity(`Auto-scan interval: every ${auto.minutes} min`);
      snd(() => sfx.tick());
      paintWatch();
      return;
    }
    if (t.dataset && t.dataset.check) {
      if (scanning || cleaning) return;
      const id = t.dataset.check;
      if (t.checked) selected.add(id);
      else selected.delete(id);
      snd(() => sfx.toggle(t.checked));
      syncSelection({ focusId: id });
      stack.ripple(0.5);
    }
  });

  root.addEventListener('click', (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    const inspectBtn = target.closest('[data-inspect]');
    if (inspectBtn) {
      e.preventDefault();
      e.stopPropagation();
      toggleInspect(inspectBtn.dataset.inspect);
      return;
    }
    if (target.closest('[data-close-detail]')) {
      closeInspect();
      snd(() => sfx.close());
      return;
    }
    const tabBtn = target.closest('[data-tab]');
    if (tabBtn && inspecting) {
      toggleInspect(inspecting.id, tabBtn.dataset.tab);
      return;
    }
    if (target.closest('[data-copy-report]')) {
      if (inspecting) copyReport(inspecting.id);
      return;
    }
    const tipBtn = target.closest('[data-tip]');
    if (tipBtn) {
      e.preventDefault();
      e.stopPropagation();
      const id = tipBtn.dataset.tip;
      const open = !tipsOpen.has(id);
      if (open) tipsOpen.add(id); else tipsOpen.delete(id);
      tipBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      const row = tipBtn.closest('.cat-row');
      const tip = row && row.querySelector('.cat-tip');
      if (tip) tip.classList.toggle('open', open);
      snd(() => sfx.tick());
      return;
    }
    const filterBtn = target.closest('[data-filter]');
    if (filterBtn) {
      filterMode = filterBtn.dataset.filter;
      snd(() => sfx.tick());
      buildList();
      return;
    }
    const preset = target.closest('[data-preset]');
    if (preset) {
      if (scanning || cleaning) return;
      const p = preset.dataset.preset;
      if (p === 'all') setSelection(allSelectable().map((c) => c.id));
      else if (p === 'caches') setSelection(cacheSelectable().map((c) => c.id));
      else if (p === 'top3') pickTop3();
      else setSelection([]);
      return;
    }
    const unsel = target.closest('[data-unsel]');
    if (unsel) {
      e.preventDefault();
      toggleCat(unsel.dataset.unsel);
      return;
    }
    if (target.closest('#cl-sort')) {
      sortMode = sortMode === 'size' ? 'name' : sortMode === 'name' ? 'risk' : 'size';
      snd(() => sfx.tick());
      logActivity(`Manifest sorted by ${sortMode}`);
      buildList();
      return;
    }
    if (target.closest('#cl-simulate')) {
      runSimulate();
      return;
    }
    if (target.closest('#sim-cancel')) {
      snd(() => sfx.click());
      cancelSimulate();
      return;
    }
    if (target.closest('#sim-close')) {
      dryResult = null;
      snd(() => sfx.tick());
      renderSim();
      return;
    }
    if (target.closest('#cl-explode')) {
      toggleExplode();
      return;
    }
    const viewBtn = target.closest('button[data-view]');
    if (viewBtn) {
      setView(viewBtn.dataset.view);
      return;
    }
    if (target.closest('#cl-sound')) {
      toggleSound();
      return;
    }
    if (target.closest('#cl-keys')) {
      openHelp();
      return;
    }
    if (target.closest('#cl-contrast')) {
      toggleContrast();
      return;
    }
    if (target.closest('#cl-whitelist')) {
      openWhitelist();
      return;
    }
    if (target.closest('#watch-switch')) {
      setWatch(!auto.on);
      return;
    }
    if (target.closest('#keep-recount')) {
      if (!scanning && !cleaning) scan({ silent: true });
      return;
    }
    const rev = target.closest('[data-reveal]');
    if (rev) {
      api('/files/reveal', { method: 'POST', body: { path: rev.dataset.reveal } })
        .then((res) => { if (!res.ok) toast('Could not open that folder', 'bad'); })
        .catch((err) => toast(err.message, 'bad'));
      return;
    }
    if (target.closest('#log-more')) {
      showAllHistory = !showAllHistory;
      snd(() => sfx.tick());
      renderHistory();
      return;
    }
    if (target.closest('#log-clear')) {
      clearLog();
      return;
    }
    if (target.closest('#cl-smart')) {
      smartSweep();
      return;
    }
    if (target.closest('#cl-reach')) {
      reachTarget();
      return;
    }
    const ageBtn = target.closest('[data-age]');
    if (ageBtn) {
      setAge(Number(ageBtn.dataset.age));
      return;
    }
    if (target.closest('#cl-leftovers-run')) {
      loadLeftovers();
      return;
    }
    const winTool = target.closest('[data-wintool]');
    if (winTool) {
      openWinTool(winTool.dataset.wintool);
      return;
    }
    if (target.closest('#export-csv')) {
      exportCsv();
      return;
    }
    if (target.closest('#export-json')) {
      exportJson();
      return;
    }
    const armBtn = target.closest('#arm-switch');
    if (armBtn) {
      if (scanning || cleaning || selected.size === 0) {
        snd(() => sfx.denied());
        return;
      }
      arm(!armed);
    }
  });

  root.addEventListener('input', (e) => {
    const t = e.target;
    if (t && t.id === 'target-slider') onTargetInput(t.value);
  });

  snd(() => sfx.tick());

  $('#clean-run').addEventListener('click', clean);
  $('#clean-rescan').addEventListener('click', () => scan());

  const keepInput = $('#keep-input');
  keepInput.value = keepTerms.join(', ');
  const recountBtn = $('#keep-recount');
  function renderKeepHint() {
    const raw = keepInput.value.trim();
    recountBtn.classList.toggle('hidden', !(keepDirty && scanned));
    const extra = `${ageDays > 0 ? ` · age guard: files ${ageLabel(ageDays)} only` : ''}${excluded.length ? ` · ${excluded.length} location${excluded.length === 1 ? '' : 's'} left alone` : ''}`;
    if (!raw) {
      $('#keep-hint').textContent = `Matching names are skipped, never deleted${extra}`;
      return;
    }
    const parts = raw.split(',').map((t) => t.trim()).filter(Boolean);
    const short = parts.filter((t) => t.length < 2).length;
    $('#keep-hint').textContent = `${keepTerms.length} ${keepTerms.length === 1 ? 'name' : 'names'} guarded${short ? ` · ${short} too short, ignored` : ''}${keepDirty && scanned ? ' · hit Recount to refresh the chips' : ''}${extra}`;
  }
  const saveKeep = debounce(() => {
    try { localStorage.setItem(KEEP_KEY, JSON.stringify(keepTerms)); } catch { /* private mode */ }
    if (inspecting && inspecting.state === 'done') renderDetail();
  }, 350);
  keepInput.addEventListener('input', () => {
    keepTerms = parseKeep(keepInput.value);
    keepDirty = true;
    renderKeepHint();
    paintLeds();
    saveKeep();
  });
  keepInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      keepInput.blur();
      if (keepDirty && !scanning && !cleaning) scan({ silent: true });
      else if (scanning || cleaning) return;
      else { keepDirty = false; renderKeepHint(); }
    }
  });
  renderKeepHint();

  $('#flush-dns').addEventListener('click', async () => {
    const btn = $('#flush-dns');
    btn.disabled = true;
    snd(() => sfx.click());
    try {
      const res = await api('/tools/flushdns', { method: 'POST', body: {} });
      const msg = String(res.message || '');
      const needsAdmin = /elevation|access is denied|administrator/i.test(msg);
      toast(
        res.ok ? 'DNS cache flushed' : needsAdmin ? 'Flush needs administrator — start Sahri as administrator to use it' : `Flush failed: ${msg}`,
        res.ok ? 'good' : 'bad',
      );
      logActivity(res.ok ? 'DNS cache flushed' : `Flush DNS failed${needsAdmin ? ' (needs administrator)' : ''}`, res.ok ? 'good' : 'warn');
    } catch (err) {
      toast(err.message, 'bad');
      logActivity(`Flush DNS failed: ${err.message}`, 'bad');
    } finally {
      btn.disabled = false;
    }
  });
  $('#restart-explorer').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Restart Explorer?',
      text: 'Open File Explorer windows close and the taskbar disappears for a second or two. Nothing is deleted.',
      confirmLabel: 'Restart Explorer',
    });
    if (!ok) return;
    const btn = $('#restart-explorer');
    btn.disabled = true;
    try {
      const res = await api('/tools/restart-explorer', { method: 'POST', body: {} });
      toast(res.ok ? 'Explorer restarted' : `Could not restart Explorer: ${res.message}`, res.ok ? 'good' : 'bad');
      logActivity(res.ok ? 'Explorer restarted' : `Restart Explorer failed: ${res.message}`, res.ok ? 'good' : 'bad');
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      btn.disabled = false;
    }
  });
  $('#open-temp').addEventListener('click', () => { snd(() => sfx.click()); openTemp(); });
  $('#open-recycle').addEventListener('click', async () => {
    snd(() => sfx.click());
    try {
      const res = await api('/tools/open-recycle', { method: 'POST', body: {} });
      toast(res.ok ? 'Opened the Recycle Bin in Explorer' : `Could not open the Recycle Bin: ${res.message}`, res.ok ? 'good' : 'bad');
      logActivity(res.ok ? 'Opened Recycle Bin in Explorer' : `Open Recycle Bin failed: ${res.message}`, res.ok ? 'good' : 'bad');
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  /* ---------------------------------------------------------------- timers */

  const resumeAudio = () => { sfx.resume(); snd(() => sfx.tick()); };
  root.addEventListener('pointerdown', resumeAudio, { once: true });
  const wakeThrottled = () => wake();
  ['pointerdown', 'pointermove', 'keydown', 'wheel'].forEach((ev) => root.addEventListener(ev, wakeThrottled, { passive: true }));
  document.addEventListener('keydown', onKeyDown);
  timers.push(setInterval(() => { if (!disposed) tickSecond(); }, 1000));

  /* ---------------------------------------------------------------- boot */

  (async () => {
    try {
      const data = await api('/cleaner/categories');
      if (disposed) return;
      cats = data.categories;
      paintAge();
      buildList();
      loadHistory();
      paintWatch();
      renderSim();
      paintActivity();
      paintLeftovers();
      paintWlLabel();
      tickSecond();
      api('/cleaner/exclusions')
        .then((r) => {
          if (disposed || !r || !Array.isArray(r.exclusions)) return;
          excluded = r.exclusions;
          paintWlLabel();
          renderKeepHint();
          paintStamp();
        })
        .catch(() => { /* exclusions are optional */ });
      await scan();
      paintAlert();
    } catch (err) {
      toast(err.message, 'bad');
    }
  })();

  async function clearLog() {
    const n = (history.sessions || []).length;
    if (!n) return;
    const ok = await confirmDialog({
      title: 'Clear the recovery log?',
      text: `This forgets the ${n} recorded ${n === 1 ? 'run' : 'runs'} on this PC. Nothing on disk is deleted; the list simply starts again from zero.`,
      confirmLabel: 'Clear log',
      danger: true,
    });
    if (!ok) return;
    try {
      const res = await api('/cleaner/history/clear', { method: 'POST', body: {} });
      snd(() => sfx.thunk());
      showAllHistory = false;
      await loadHistory();
      logActivity(res.cleared ? 'Recovery log cleared' : 'Recovery log was already empty', 'warn');
      toast(res.cleared ? 'Recovery log cleared' : 'The log was already empty', res.cleared ? 'good' : 'info');
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  return () => {
    disposed = true;
    timers.forEach((t) => { clearInterval(t); clearTimeout(t); });
    clearTimeout(armTimer);
    clearTimeout(ambientTimer);
    cancelAnimationFrame(armRaf);
    odo.destroy();
    stack.destroy();
    sfx.stopShred();
    document.removeEventListener('keydown', onKeyDown);
    closeInspect();
    if (overlayEl) { overlayEl.remove(); overlayEl = null; }
  };
}
