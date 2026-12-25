// API client, formatters and small shared UI helpers.
import { icon } from './icons.js';

export async function api(path, options = {}) {
  const init = { method: options.method || 'GET', headers: {} };
  if (options.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  let res;
  try {
    res = await fetch('/api' + path, init);
  } catch (err) {
    throw new Error('Sahri server is not responding. Restart Sahri with Sahri.exe or Sahri.bat.');
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok || (data && data.error && !('ok' in data))) {
    throw new Error((data && data.error) || `Request failed (${res.status})`);
  }
  return data;
}

export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/* ------------------------------------------------------------------ formatters */

export function fmtBytes(n, digits = 1) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  n = Number(n);
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  const d = v >= 100 ? 0 : digits;
  return `${v.toFixed(d)} ${units[i]}`;
}

export function fmtRate(bps) {
  if (bps === null || bps === undefined) return '—';
  return `${fmtBytes(bps, 1)}/s`;
}

export function fmtNum(n, digits = 0) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  return Number(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function fmtPct(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  return `${Math.round(Number(n))}%`;
}

export function fmtDuration(seconds) {
  if (seconds === null || seconds === undefined) return '—';
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function fmtClockTime(ts) {
  const d = new Date(ts * 1000);
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function fmtDate(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

export function dirName(path) {
  const parts = String(path || '').split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

export function baseName(path) {
  return dirName(path);
}

export function initialOf(name) {
  const c = String(name || '?').trim().charAt(0).toUpperCase();
  return /[A-Z0-9]/.test(c) ? c : '#';
}

export function meterClass(pct) {
  if (pct >= 92) return 'full';
  if (pct >= 78) return 'warn';
  return '';
}

/* ------------------------------------------------------------------ toasts & modal */

export function toast(message, kind = 'info', ms = 4200) {
  const root = document.getElementById('toast-root');
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  const ic = kind === 'good' ? 'check-circle' : kind === 'bad' ? 'triangle-alert' : 'info';
  node.innerHTML = `${icon(ic, 16)}<div>${esc(message)}</div>`;
  root.appendChild(node);
  setTimeout(() => {
    node.classList.add('out');
    setTimeout(() => node.remove(), 200);
  }, ms);
  return () => node.remove();
}

export function confirmDialog({ title, text, confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const root = document.getElementById('modal-root');
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <h3 id="modal-title">${esc(title)}</h3>
        <p>${text}</p>
        <div class="modal-actions">
          <button class="btn ghost" data-act="cancel" type="button">Cancel</button>
          <button class="btn ${danger ? 'danger' : 'primary'}" data-act="ok" type="button">${esc(confirmLabel)}</button>
        </div>
      </div>`;
    const close = (value) => {
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close(false);
      if (e.key === 'Enter') close(true);
    };
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close(false);
      const act = e.target.closest('[data-act]');
      if (act) close(act.dataset.act === 'ok');
    });
    document.addEventListener('keydown', onKey);
    root.appendChild(backdrop);
    backdrop.querySelector('[data-act="ok"]').focus();
  });
}

/* ------------------------------------------------------------------ job polling */

export async function pollJob(jobId, { onProgress, interval = 300, signal } = {}) {
  for (;;) {
    if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const job = await api(`/jobs/${jobId}`);
    if (onProgress) onProgress(job);
    if (job.state !== 'running') return job;
    await new Promise((r) => setTimeout(r, interval));
  }
}

export function debounce(fn, ms = 200) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}
