import { api, confirmDialog, fmtDuration, fmtPct, toast } from './api.js';
import { PulseChart } from './charts.js';
import { icon } from './icons.js';
import * as overviewPage from './pages/overview.js';
import * as processesPage from './pages/processes.js';
import * as agentPage from './pages/agent.js';
import * as cleanerPage from './pages/cleaner.js';
import * as storagePage from './pages/storage.js';
import * as filesPage from './pages/files.js';
import * as startupPage from './pages/startup.js';
import * as systemPage from './pages/system.js';

const ROUTES = [
  { id: 'overview', label: 'Overview', icon: 'gauge', group: 'Monitor', title: 'Overview', sub: 'Live vitals from this PC', page: overviewPage },
  { id: 'processes', label: 'Processes', icon: 'cpu', group: 'Monitor', title: 'Processes', sub: 'Everything running right now', page: processesPage },
  { id: 'agent', label: 'Agent', icon: 'orbit', group: 'Monitor', title: 'Agent', sub: 'Ask what is missing, extra or slow on this PC', page: agentPage },
  { id: 'cleaner', label: 'Cleaner', icon: 'eraser', group: 'Machine', title: 'Cleaner', sub: 'Clear temp files, caches and leftovers', page: cleanerPage },
  { id: 'storage', label: 'Storage', icon: 'hard-drive', group: 'Machine', title: 'Storage', sub: 'See which folders take up your disk', page: storagePage },
  { id: 'files', label: 'Large files', icon: 'copy', group: 'Machine', title: 'Large files and duplicates', sub: 'Find heavy files and identical copies', page: filesPage },
  { id: 'startup', label: 'Startup', icon: 'zap', group: 'Machine', title: 'Startup', sub: 'Choose what opens with Windows', page: startupPage },
  { id: 'system', label: 'System info', icon: 'monitor', group: 'System', title: 'System info', sub: 'Hardware and Windows details', page: systemPage },
];

const state = {
  overview: null,
  lastVitals: null,
  cleanup: null,
  pageAbort: null,
  current: null,
};

/* ------------------------------------------------------------------ vitals stream */

const vitalSubs = new Set();
const pulseChart = new PulseChart(document.getElementById('pulse-chart'));
let serverDown = false;

function onVitals(fn) {
  vitalSubs.add(fn);
  if (state.lastVitals) {
    try { fn(state.lastVitals); } catch (err) { console.error(err); }
  }
  return () => vitalSubs.delete(fn);
}

function setSidebar(v) {
  const cpu = document.getElementById('pulse-cpu');
  const mem = document.getElementById('pulse-mem');
  const gpu = document.getElementById('pulse-gpu');
  if (!v || !v.cpu) return;
  cpu.textContent = fmtPct(v.cpu.percent);
  mem.textContent = fmtPct(v.mem.percent);
  gpu.textContent = v.gpu && v.gpu.available && v.gpu.util !== null && v.gpu.util !== undefined ? fmtPct(v.gpu.util) : '—';
  pulseChart.setData((v.history.cpu || []).slice(-72));
}

async function vitalsLoop() {
  try {
    const v = await api('/vitals');
    serverDown = false;
    state.lastVitals = v;
    setSidebar(v);
    vitalSubs.forEach((fn) => {
      try { fn(v); } catch (err) { console.error(err); }
    });
  } catch (err) {
    if (!serverDown) {
      serverDown = true;
      toast('Lost contact with the Sahri server. Restart Sahri (Sahri.exe or Sahri.bat) if this keeps happening.', 'bad', 6000);
    }
  }
  setTimeout(vitalsLoop, document.hidden ? 2500 : 1000);
}

/* ------------------------------------------------------------------ clock */

const clockEl = document.getElementById('clock');
function tickClock() {
  const now = new Date();
  const date = now.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const time = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  clockEl.textContent = `${date} · ${time}`;
}

/* ------------------------------------------------------------------ nav & routing */

const navEl = document.getElementById('nav');

function renderNav() {
  const groups = [];
  for (const r of ROUTES) {
    let g = groups.find((x) => x.name === r.group);
    if (!g) { g = { name: r.group, items: [] }; groups.push(g); }
    g.items.push(r);
  }
  navEl.innerHTML = groups.map((g) => `
    <div class="nav-group">
      <div class="nav-label">${g.name}</div>
      <div class="nav-items">
        ${g.items.map((r) => `<button type="button" class="nav-item" data-route="${r.id}">${icon(r.icon, 18)}<span>${r.label}</span></button>`).join('')}
      </div>
    </div>`).join('');
}

navEl.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-route]');
  if (!btn) return;
  const target = `#/${btn.dataset.route}`;
  if (location.hash === target) renderRoute();
  else location.hash = target;
});

function routeId() {
  const id = (location.hash || '').replace(/^#\/?/, '').split('?')[0] || 'overview';
  return ROUTES.some((r) => r.id === id) ? id : 'overview';
}

const ctx = {
  onVitals,
  get lastVitals() { return state.lastVitals; },
  get overview() { return state.overview; },
  setHost(data) {
    state.overview = data;
    const hostEl = document.getElementById('host-name');
    const roleEl = document.getElementById('role-badge');
    if (hostEl) hostEl.textContent = data.hostname || '—';
    if (roleEl) {
      roleEl.textContent = data.admin ? 'Administrator' : 'Standard user';
      roleEl.classList.toggle('admin', Boolean(data.admin));
    }
  },
  signal() { return state.pageAbort.signal; },
};

function renderRoute() {
  const id = routeId();
  const route = ROUTES.find((r) => r.id === id);
  if (state.current === id) return;

  if (state.pageAbort) state.pageAbort.abort();
  if (state.cleanup) { try { state.cleanup(); } catch { /* ignore */ } }
  state.pageAbort = new AbortController();
  state.cleanup = null;
  state.current = id;

  document.title = `Sahri — ${route.title}`;
  document.getElementById('page-title').textContent = route.title;
  document.getElementById('page-sub').textContent = route.sub;
  document.querySelectorAll('.nav-item').forEach((el) => {
    const active = el.dataset.route === id;
    el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  });

  const page = document.getElementById('page');
  page.innerHTML = '';
  page.classList.remove('page-enter');
  // restart the entrance animation
  void page.offsetWidth;
  page.classList.add('page-enter');
  window.scrollTo({ top: 0 });
  try {
    state.cleanup = route.page.mount(page, ctx) || null;
  } catch (err) {
    console.error(err);
    page.innerHTML = `<div class="empty"><div class="empty-title">This page failed to open</div><div class="empty-text">${String(err.message || err)}</div></div>`;
  }
}

/* ------------------------------------------------------------------ boot */

document.getElementById('quit-btn').addEventListener('click', async () => {
  const ok = await confirmDialog({
    title: 'Quit Sahri?',
    text: 'The live monitor and the local server stop. You can start it again any time with Sahri.exe or Sahri.bat.',
    confirmLabel: 'Quit Sahri',
    danger: true,
  });
  if (!ok) return;
  try { await api('/shutdown', { method: 'POST', body: {} }); } catch { /* server may already be gone */ }
  document.body.innerHTML = `<div style="min-height:100vh;display:grid;place-items:center;text-align:center;padding:24px"><div><div style="font-family:var(--font-display);font-size:28px;letter-spacing:.14em;text-transform:uppercase">Sahri</div><p style="color:var(--text-2);margin-top:8px">Stopped. You can close this window.</p></div></div>`;
  setTimeout(() => window.close(), 300);
});

const footerTop = document.getElementById('footer-top');
if (footerTop) {
  footerTop.addEventListener('click', () => {
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: calm ? 'auto' : 'smooth' });
    const page = document.getElementById('page');
    if (page) page.focus({ preventScroll: true });
  });
}

window.addEventListener('hashchange', renderRoute);

(function boot() {
  renderNav();
  tickClock();
  setInterval(tickClock, 1000);
  // Draw the shell and the page immediately; host details arrive in the background.
  renderRoute();
  vitalsLoop();
  api('/overview')
    .then((data) => ctx.setHost(data))
    .catch((err) => toast(err.message, 'bad', 7000));
})();
