// Sahri Agent page: chat with the local, rule-based PC assistant and watch what it is allowed to do.
import { api, esc, pollJob, toast } from '../api.js';
import { icon } from '../icons.js';
import { relTime } from '../fx.js';

const HANDOFF_KEY = 'sahri.cleaner.handoff';

function clockNow() {
  return new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function toneClass(t) {
  return t === 'good' || t === 'warn' || t === 'bad' ? t : '';
}

function fmtLeft(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/* ------------------------------------------------------------------ text blocks */

function richText(reply) {
  const lines = String(reply || '').split('\n');
  let html = '';
  let list = [];
  const flush = () => {
    if (!list.length) return;
    html += `<ul class="ag-list">${list.map((x) => `<li class="ag-li${x.sub ? ' sub' : ''}">${esc(x.text)}</li>`).join('')}</ul>`;
    list = [];
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) { flush(); continue; }
    const m = /^(\s*)[-•]\s+(.*)$/.exec(line);
    if (m) { list.push({ text: m[2], sub: m[1].length >= 2 }); continue; }
    flush();
    html += `<p class="ag-p">${esc(line.trim())}</p>`;
  }
  flush();
  return html;
}

function readoutHtml(rows) {
  if (!Array.isArray(rows) || !rows.length) return '';
  return `<div class="ag-readout">${rows.map((r) => `<div class="ag-readout-row"><span class="ag-readout-k">${esc(r.k ?? '')}</span><span class="ag-readout-v ${toneClass(r.tone)}">${esc(r.v ?? '')}</span></div>`).join('')}</div>`;
}

/* ------------------------------------------------------------------ plan card */

const PLAN_STATE = {
  pending: { label: 'Waiting for your answer', cls: 'plain', ico: 'clock' },
  approved: { label: 'Done', cls: 'good', ico: 'check-circle' },
  failed: { label: 'Windows refused it', cls: 'bad', ico: 'x' },
  declined: { label: 'Declined', cls: 'plain', ico: 'x' },
  expired: { label: 'Expired', cls: 'plain', ico: 'clock' },
  replaced: { label: 'Replaced by a newer plan', cls: 'plain', ico: 'rotate-ccw' },
  cancelled: { label: 'Cancelled when access changed to Observe', cls: 'plain', ico: 'eye' },
};

function riskLabel(risk) {
  if (risk === 'low') return 'Low risk';
  if (risk === 'medium') return 'Asks first';
  return 'High risk';
}

function resultsHtml(results) {
  if (!Array.isArray(results) || !results.length) return '';
  return `<ul class="ag-results">${results.map((r) => `<li class="ag-result ${r.ok ? 'good' : 'bad'}">${icon(r.ok ? 'check-circle' : 'x', 14)}<span>${esc(r.detail || r.label || '')}</span></li>`).join('')}</ul>`;
}

function planFootHtml(plan) {
  const state = plan.state || 'pending';
  if (state === 'pending') {
    const secs = plan.expires_in != null ? plan.expires_in : 0;
    return `<span class="ag-plan-exp" data-exp>Expires in ${fmtLeft(secs)}</span>
      <div class="ag-plan-btns">
        <button type="button" class="btn primary" data-plan-approve="${esc(plan.id)}">${icon('check', 14)} Approve</button>
        <button type="button" class="btn ghost" data-plan-decline="${esc(plan.id)}">No thanks</button>
      </div>`;
  }
  const info = PLAN_STATE[state] || { label: state, cls: 'plain', ico: 'info' };
  const via = plan.via === 'auto' ? '<span class="ag-plan-exp">ran in trusted mode</span>' : plan.via === 'approved' ? '<span class="ag-plan-exp">approved by you · used once</span>' : '';
  return `<span class="ag-plan-state ${info.cls}">${icon(info.ico, 15)}<span>${esc(info.label)}</span></span>${via}`;
}

function planAfterHtml(plan) {
  const state = plan.state || 'pending';
  if (state === 'pending') return '';
  const txt = plan.result_text ? `<div class="ag-plan-result">${esc(plan.result_text)}${resultsHtml(plan.results)}</div>` : resultsHtml(plan.results);
  return txt;
}

function planCardHtml(plan) {
  if (!plan || !plan.id) return '';
  const steps = (plan.steps || []).map((s, i) => `<li class="ag-plan-step"><span class="ag-plan-num">${i + 1}</span><span><div class="ag-plan-step-label">${esc(s.label || '')}</div>${s.detail ? `<div class="ag-plan-step-detail">${esc(s.detail)}</div>` : ''}</span></li>`).join('');
  const kind = plan.action === 'clean' ? 'Cleaning plan' : 'Change plan';
  return `<div class="ag-plan" data-plan-id="${esc(plan.id)}" data-state="${esc(plan.state || 'pending')}" data-expires="${Number(plan.expires || 0)}">
    <div class="ag-plan-head"><span class="ag-plan-kicker">${kind}</span><span class="ag-risk" data-risk="${esc(plan.risk || 'low')}">${esc(riskLabel(plan.risk))}</span></div>
    <div class="ag-plan-title">${esc(plan.title || 'Plan')}</div>
    ${plan.summary ? `<p class="ag-plan-summary">${esc(plan.summary)}</p>` : ''}
    ${steps ? `<ol class="ag-plan-steps">${steps}</ol>` : ''}
    <div class="ag-plan-foot">${planFootHtml(plan)}</div>
    ${planAfterHtml(plan)}
  </div>`;
}

function updatePlanCard(card, plan) {
  if (!card || !plan) return;
  card.dataset.state = plan.state || 'pending';
  const foot = card.querySelector('.ag-plan-foot');
  if (foot) foot.innerHTML = planFootHtml(plan);
  card.querySelectorAll('.ag-plan-result, .ag-results').forEach((el) => {
    if (!el.closest('.ag-plan-result') || el.classList.contains('ag-plan-result')) el.remove();
  });
  const after = planAfterHtml(plan);
  if (after) card.insertAdjacentHTML('beforeend', after);
}

/* ------------------------------------------------------------------ audit report */

function reportHtml(r) {
  const score = Math.max(0, Math.min(100, Math.round(Number(r.score) || 0)));
  const tone = ['good', 'ok', 'warn', 'bad'].includes(r.tone) ? r.tone : 'warn';
  const C = 2 * Math.PI * 30;
  const off = C * (1 - score / 100);
  const areas = (r.areas || []).map((a) => {
    const sc = Math.max(0, Math.min(100, Math.round(Number(a.score) || 0)));
    return `<div class="ag-area ${esc(a.tone || '')}"><div class="ag-area-top"><span class="ag-area-name">${esc(a.label || a.id || '')}</span><span class="ag-area-score">${sc}</span></div><div class="ag-area-bar"><div class="ag-area-fill" style="width:${sc}%"></div></div></div>`;
  }).join('');
  const findings = (r.findings || []).map((f) => {
    const t = ['good', 'warn', 'bad'].includes(f.tone) ? f.tone : 'warn';
    const ico = t === 'good' ? 'check-circle' : t === 'bad' ? 'triangle-alert' : 'info';
    const fix = f.fix && f.fix.send ? `<div class="ag-find-fix"><button type="button" class="ag-chip" data-send="${esc(f.fix.send)}">${icon('sparkles', 13)}<span>${esc(f.fix.label || 'Fix this')}</span></button></div>` : '';
    return `<div class="ag-find ${t}"><span class="ag-find-ico">${icon(ico, 15)}</span><span><div class="ag-find-title">${esc(f.title || '')}</div>${f.detail ? `<div class="ag-find-detail">${esc(f.detail)}</div>` : ''}${fix}</span></div>`;
  }).join('');
  const when = new Date((Number(r.ts) || Date.now() / 1000) * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const meta = `Checked ${when}${r.duration ? ` in ${Math.round(Number(r.duration))} s` : ''} · ${(r.areas || []).length} areas · local, rule-based`;
  const note = r.note || 'This score is a rule-based estimate from live Windows data on this PC. The checkup only reads; it changes nothing.';
  return `<div class="ag-report">
    <div class="ag-report-top">
      <div class="ag-ring ${tone}" role="img" aria-label="Score ${score} out of 100">
        <svg viewBox="0 0 74 74" aria-hidden="true"><circle class="ag-ring-track" cx="37" cy="37" r="30" fill="none" stroke-width="5"/><circle class="ag-ring-val" cx="37" cy="37" r="30" fill="none" stroke-width="5" stroke-linecap="round" stroke-dasharray="${C.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}" transform="rotate(-90 37 37)"/></svg>
        <span class="ag-ring-num">${score}</span>
      </div>
      <div class="ag-report-head">
        <div class="ag-grade ${tone}">${esc(r.grade || 'Checkup')}</div>
        <p class="ag-verdict">${esc(r.verdict || '')}</p>
        <div class="ag-report-meta">${esc(meta)}</div>
      </div>
    </div>
    ${areas ? `<div class="ag-areas">${areas}</div>` : ''}
    ${findings ? `<div class="ag-findings">${findings}</div>` : ''}
    <div class="ag-report-note">${esc(note)}</div>
  </div>`;
}

function runningAuditHtml(stage) {
  return `<div class="ag-audit"><div class="ag-audit-run"><span class="ag-spin">${icon('orbit', 16)}</span><span class="ag-audit-stage">${esc(stage || 'Reading this PC…')}</span></div></div>`;
}

/* ------------------------------------------------------------------ shell */

const SHELL = `
<div class="ag-layout">
  <section class="panel ag-chat" aria-label="Chat with Sahri Agent">
    <header class="ag-chat-head">
      <div class="ag-ident">
        <span class="ag-bot">${icon('orbit', 19)}</span>
        <div>
          <h2 class="ag-name">Sahri Agent</h2>
          <p class="ag-tag">Local engine · nothing leaves this PC</p>
        </div>
      </div>
      <div class="ag-head-right">
        <span class="ag-pill" id="ag-pill" data-level="ask">Ask me</span>
        <button type="button" class="btn ghost sm" id="ag-new">${icon('rotate-ccw', 14)} New chat</button>
      </div>
    </header>
    <div class="ag-log" id="ag-log" role="log" aria-live="polite" aria-label="Conversation"></div>
    <div class="ag-chips" id="ag-chips" aria-label="Suggestions"></div>
    <form class="ag-compose" id="ag-form" autocomplete="off">
      <input class="ag-input" id="ag-input" type="text" maxlength="600" placeholder="Ask about this PC, for example: what is extra?" aria-label="Message Sahri Agent">
      <button type="submit" class="btn primary" id="ag-send">${icon('arrow-up', 15)} Send</button>
    </form>
    <p class="ag-compose-hint">Type in English, French, Derja (arabizi) or Arabic script, typos are fine. Enter sends. Rule-based and local: no cloud AI, no API keys.</p>
  </section>

  <aside class="ag-side" aria-label="Agent console">
    <section class="panel ag-console" aria-labelledby="ag-access-title">
      <div class="panel-head">
        <div>
          <h2 class="panel-title" id="ag-access-title">Access</h2>
          <p class="panel-sub">How much the agent may do without asking</p>
        </div>
      </div>
      <div class="panel-body">
        <div class="ag-levels" id="ag-levels" role="radiogroup" aria-labelledby="ag-access-title"></div>
        <p class="hint" id="ag-access-note">Access resets to Ask me when Sahri restarts.</p>
        <ul class="ag-rules">
          <li>${icon('shield', 14)}<span>Cleaning stays inside Sahri's whitelist. The Recycle Bin is never in a plan.</span></li>
          <li>${icon('eye', 14)}<span>The keep-name guard and the age guard remain on the Cleaner page.</span></li>
          <li>${icon('check', 14)}<span>One plan at a time. Press Approve or type ey; it works once and expires in 10 minutes.</span></li>
          <li>${icon('info', 14)}<span>Reads real PC data from psutil, the registry and PowerShell. It cannot install or uninstall software.</span></li>
        </ul>
      </div>
    </section>

    <section class="panel ag-last-panel" aria-labelledby="ag-last-title">
      <div class="panel-head">
        <div>
          <h2 class="panel-title" id="ag-last-title">Last checkup</h2>
          <p class="panel-sub">Score across six areas of this PC</p>
        </div>
      </div>
      <div class="panel-body" id="ag-last"></div>
    </section>

    <section class="panel ag-journal-panel" aria-labelledby="ag-journal-title">
      <div class="panel-head">
        <div>
          <h2 class="panel-title" id="ag-journal-title">Journal</h2>
          <p class="panel-sub">Plans you approved or declined, newest first</p>
        </div>
      </div>
      <div class="panel-body" id="ag-journal-body"></div>
    </section>
  </aside>
</div>`;

const FALLBACK_LEVELS = [
  { id: 'observe', label: 'Observe', desc: 'Read-only. I look, measure and suggest. Change requests are refused.' },
  { id: 'ask', label: 'Ask me', desc: 'Every change becomes a plan. Nothing runs until you press Approve or type ey.' },
  { id: 'auto', label: 'Trusted', desc: 'Safe tidying runs as soon as you ask. Startup apps and deep cleans still ask first.' },
];

function cssId(id) {
  return window.CSS && CSS.escape ? CSS.escape(String(id)) : String(id).replace(/"/g, '');
}

export function mount(root, ctx) {
  const signal = ctx && typeof ctx.signal === 'function' ? ctx.signal() : undefined;
  root.innerHTML = SHELL;
  const $ = (sel) => root.querySelector(sel);
  const logEl = $('#ag-log');
  const chipsEl = $('#ag-chips');
  const formEl = $('#ag-form');
  const inputEl = $('#ag-input');
  const sendEl = $('#ag-send');

  const S = { access: 'ask', levels: [], pending: null, audit: null, journal: { entries: [], limit: 50 }, greeting: null, busy: false };
  let disposed = false;
  let booted = false;
  let switching = false;
  let auditRunning = 0;
  let tickTimer = null;

  function scrollLog() { logEl.scrollTop = logEl.scrollHeight; }
  function findPlanCard(id) { return logEl.querySelector(`.ag-plan[data-plan-id="${cssId(id)}"]`); }

  /* ---------------------------------------------------------------- console */
  function renderPill() {
    const pill = $('#ag-pill');
    if (!pill) return;
    const lvl = S.levels.find((l) => l.id === S.access);
    pill.dataset.level = S.access;
    pill.innerHTML = `${icon(S.access === 'observe' ? 'eye' : S.access === 'auto' ? 'shield-check' : 'shield', 13)}<span>${esc(lvl ? lvl.label : S.access)}</span>`;
  }

  function renderLevels() {
    const box = $('#ag-levels');
    if (!box) return;
    const levels = S.levels.length ? S.levels : FALLBACK_LEVELS;
    box.innerHTML = levels.map((l) => `<button type="button" class="ag-level" role="radio" aria-checked="${l.id === S.access}" data-level="${esc(l.id)}"${switching ? ' disabled' : ''}>
      <span class="ag-level-dot" aria-hidden="true"></span>
      <span><span class="ag-level-name">${esc(l.label)}${l.id === S.access ? '<span class="ag-level-now">Now</span>' : ''}</span><span class="ag-level-desc">${esc(l.desc || '')}</span></span>
    </button>`).join('');
  }

  function renderLast() {
    const box = $('#ag-last');
    if (!box) return;
    const a = S.audit;
    if (!a || !a.areas) {
      box.innerHTML = `<p class="ag-last-empty">No checkup in this session yet. It reads storage, speed, startup, security, installed software and the cleaner whitelist, and changes nothing by itself.</p>
        <button type="button" class="btn sm" data-run-audit>${icon('clipboard-list', 14)} Run checkup</button>`;
      return;
    }
    const tone = ['good', 'ok', 'warn', 'bad'].includes(a.tone) ? a.tone : 'warn';
    const areas = (a.areas || []).map((x) => `<span class="ag-last-area ${esc(x.tone || '')}">${esc(x.label || x.id || '')}<b>${Math.round(Number(x.score) || 0)}</b></span>`).join('');
    box.innerHTML = `<div class="ag-last">
      <div class="ag-last-score"><span class="ag-last-num ${tone}">${Math.round(Number(a.score) || 0)}</span><span class="ag-last-grade">${esc(a.grade || '')}</span></div>
      <div class="ag-last-when">${esc(relTime(a.ts || 0))} · ${a.purpose === 'clean' ? 'cleanup check' : 'full checkup'} · out of 100</div>
      <div class="ag-last-areas">${areas}</div>
      <button type="button" class="btn sm" data-run-audit>${icon('refresh-cw', 14)} Run checkup again</button>
    </div>`;
  }

  function journalTag(e) {
    if (e.action === 'plan_declined') return { label: 'Declined', cls: '' };
    const base = e.action === 'plan_auto' ? 'Trusted' : e.action === 'plan_approved' ? 'Approved' : e.action === 'clean' ? 'Cleaned' : e.action === 'audit' ? 'Checkup' : 'Done';
    return e.ok ? { label: base, cls: 'good' } : { label: `${base} · refused`, cls: 'bad' };
  }

  function renderJournal() {
    const box = $('#ag-journal-body');
    if (!box) return;
    const entries = (S.journal && S.journal.entries) || [];
    if (!entries.length) {
      box.innerHTML = '<p class="ag-journal-empty">Nothing yet. When you approve or decline a plan, or Trusted mode runs a safe action, it is listed here.</p>';
      return;
    }
    const items = entries.map((e) => {
      const t = journalTag(e);
      return `<li><div class="ag-j-head"><span class="ag-j-tag ${t.cls}">${esc(t.label)}</span><span>${esc(relTime(e.ts || 0))}</span></div><div class="ag-j-title">${esc(e.title || '')}</div>${e.result ? `<div class="ag-j-result">${esc(e.result)}</div>` : ''}</li>`;
    }).join('');
    box.innerHTML = `<ul class="ag-journal">${items}</ul>
      <div class="ag-journal-foot"><span class="hint">Last ${Number(S.journal.limit) || 50}, saved on this PC</span><button type="button" class="btn ghost sm" data-clear-journal>${icon('trash-2', 14)} Clear</button></div>`;
  }

  function applyState(st) {
    if (!st) return;
    if (st.access) S.access = st.access;
    if (Array.isArray(st.access_levels) && st.access_levels.length) S.levels = st.access_levels;
    S.pending = st.pending || null;
    S.audit = st.audit && st.audit.areas ? st.audit : null;
    if (st.journal) S.journal = st.journal;
    if (st.greeting) S.greeting = st.greeting;
    const note = $('#ag-access-note');
    if (note && st.access_note) note.textContent = st.access_note;
    if (st.cancelled && st.cancelled.id) {
      const card = findPlanCard(st.cancelled.id);
      if (card) updatePlanCard(card, st.cancelled);
    }
    renderPill();
    renderLevels();
    renderLast();
    renderJournal();
    // The first state fetch replaces the offline fallback greeting with the real one (live readout + chips).
    if (!booted && S.greeting) {
      booted = true;
      if (!logEl.querySelector('.ag-msg.user')) renderGreeting();
    }
  }

  async function refreshState() {
    try {
      const st = await api('/agent/state');
      if (!disposed) applyState(st);
    } catch { /* the page still works with what it has */ }
  }

  /* ---------------------------------------------------------------- chat */
  function appendUser(text) {
    const wrap = document.createElement('div');
    wrap.className = 'ag-msg user';
    wrap.innerHTML = `<div class="ag-bubble"><div class="ag-meta"><b>You</b><span>${clockNow()}</span></div><p class="ag-p">${esc(text)}</p></div>`;
    logEl.appendChild(wrap);
    scrollLog();
  }

  function appendTyping() {
    const wrap = document.createElement('div');
    wrap.className = 'ag-msg agent';
    wrap.innerHTML = `<span class="ag-avatar">${icon('orbit', 16)}</span><div class="ag-bubble"><span class="ag-typing">${icon('orbit', 15)} Checking…</span></div>`;
    logEl.appendChild(wrap);
    scrollLog();
    return wrap;
  }

  function appendAgentError(text) {
    const wrap = document.createElement('div');
    wrap.className = 'ag-msg agent';
    wrap.innerHTML = `<span class="ag-avatar">${icon('orbit', 16)}</span><div class="ag-bubble error"><div class="ag-meta"><b>Sahri Agent</b><span>${clockNow()}</span></div><p class="ag-p">${esc(text)}</p></div>`;
    logEl.appendChild(wrap);
    scrollLog();
  }

  function markReplaced(old, newId) {
    if (old.dataset.planId === newId) return;
    updatePlanCard(old, { id: old.dataset.planId, state: 'replaced', result_text: 'A newer plan replaced this one before you answered. Nothing was run.' });
  }

  function agentSay(msg) {
    const plan = msg.plan || null;
    const card = plan && plan.id ? findPlanCard(plan.id) : null;
    if (card) {
      updatePlanCard(card, plan);
    } else if (plan && plan.id && (plan.state || 'pending') === 'pending') {
      logEl.querySelectorAll('.ag-plan[data-state="pending"]').forEach((old) => markReplaced(old, plan.id));
    }
    const body = richText(msg.reply || '') + readoutHtml(msg.readout) + (plan && plan.id && !card ? planCardHtml(plan) : '');
    const wrap = document.createElement('div');
    wrap.className = 'ag-msg agent';
    wrap.innerHTML = `<span class="ag-avatar">${icon('orbit', 16)}</span><div class="ag-bubble"><div class="ag-meta"><b>Sahri Agent</b><span>${clockNow()}</span></div>${body}</div>`;
    logEl.appendChild(wrap);
    scrollLog();
    return wrap;
  }

  function setChips(chips) {
    const list = (chips || []).filter((c) => c && (c.send || c.action));
    chipsEl.innerHTML = list.map((c) => {
      let attr = '';
      let ico = 'sparkles';
      if (c.action === 'open_cleaner') { attr = `data-chip-action="open_cleaner" data-mode="${esc(c.mode || 'smart')}"`; ico = 'eraser'; }
      else if (c.action === 'route') { attr = `data-chip-action="route" data-route="${esc(c.route || 'overview')}"`; ico = 'chevron-right'; }
      else { attr = `data-send="${esc(c.send)}"`; }
      return `<button type="button" class="ag-chip" ${attr}${S.busy ? ' disabled' : ''}>${icon(ico, 13)}<span>${esc(c.label || c.send || '')}</span></button>`;
    }).join('');
  }

  function setBusy(on) {
    S.busy = on;
    inputEl.disabled = on;
    sendEl.disabled = on;
    chipsEl.querySelectorAll('button').forEach((b) => { b.disabled = on; });
  }

  function updateTicks() {
    if (disposed) return;
    const now = Date.now() / 1000;
    logEl.querySelectorAll('.ag-plan[data-state="pending"]').forEach((card) => {
      const exp = Number(card.dataset.expires) || 0;
      const left = exp - now;
      if (left <= 0) {
        updatePlanCard(card, { id: card.dataset.planId, state: 'expired', result_text: 'This plan expired before it was answered. Nothing was run. Ask me again for a fresh one.' });
        return;
      }
      const el = card.querySelector('[data-exp]');
      if (el) el.textContent = `Expires in ${fmtLeft(left)}`;
    });
  }

  /* ---------------------------------------------------------------- audit run */
  async function runAuditInto(wrap, jobId) {
    const bubble = wrap.querySelector('.ag-bubble');
    const holder = document.createElement('div');
    holder.innerHTML = runningAuditHtml('Reading this PC…');
    bubble.appendChild(holder);
    scrollLog();
    auditRunning += 1;
    try {
      let stage = 'Reading this PC…';
      const job = await pollJob(jobId, {
        interval: 350,
        signal,
        onProgress: (j) => {
          if (disposed) return;
          const next = j && j.progress && j.progress.stage ? String(j.progress.stage) : stage;
          const cur = j && j.progress && j.progress.current && j.progress.total ? ` (${j.progress.current} of ${j.progress.total})` : '';
          const text = next + cur;
          if (text !== stage) {
            stage = text;
            const el = holder.querySelector('.ag-audit-stage');
            if (el) el.textContent = text;
          }
        },
      });
      if (disposed) return;
      if (!job || job.state !== 'done' || !job.result) {
        holder.innerHTML = `<div class="ag-audit-run"><span>${icon('triangle-alert', 15)}</span><span class="ag-audit-stage">${esc((job && job.error) || 'The checkup did not finish. Try again in a moment.')}</span></div>`;
        return;
      }
      const result = job.result;
      holder.innerHTML = reportHtml(result);
      const plan = result.plan;
      if (plan && plan.id) {
        const existing = findPlanCard(plan.id);
        if (existing) {
          updatePlanCard(existing, plan);
        } else {
          if ((plan.state || 'pending') === 'pending') logEl.querySelectorAll('.ag-plan[data-state="pending"]').forEach((old) => markReplaced(old, plan.id));
          bubble.insertAdjacentHTML('beforeend', planCardHtml(plan));
        }
      }
      if (result.purpose === 'clean') {
        if (plan && plan.state === 'pending') setChips([{ label: 'No thanks', send: 'No thanks' }]);
        else setChips(S.access === 'observe' ? [{ label: 'Switch to Ask me', send: 'Switch to Ask me' }, { label: 'Run a full checkup', send: 'Run a full checkup' }] : [{ label: 'Run a full checkup', send: 'Run a full checkup' }, { label: 'What do you suggest?', send: 'What do you suggest?' }]);
      }
      scrollLog();
      S.pending = plan && plan.state === 'pending' ? plan : null;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      holder.innerHTML = `<div class="ag-audit-run"><span>${icon('triangle-alert', 15)}</span><span class="ag-audit-stage">${esc(err && err.message ? err.message : 'The checkup did not finish.')}</span></div>`;
    } finally {
      auditRunning -= 1;
      if (!disposed) refreshState();
    }
  }

  async function send(text) {
    const clean = String(text || '').trim();
    if (!clean || S.busy) return;
    setBusy(true);
    chipsEl.innerHTML = '';
    appendUser(clean);
    const typing = appendTyping();
    try {
      const res = await api('/agent/chat', { method: 'POST', body: { text: clean } });
      if (disposed) return;
      typing.remove();
      const wrap = agentSay(res);
      setChips(res.chips || []);
      if (res.plan && res.plan.id) {
        S.pending = res.plan.state === 'pending' ? res.plan : null;
        if (!res.plan.steps) refreshState();
      }
      if (res.audit && res.job && res.job.id) {
        setBusy(false); // let the user keep chatting while the checkup runs in the background
        runAuditInto(wrap, res.job.id);
      } else if (res.intent === 'plan_approved' || res.intent === 'plan_failed' || res.intent === 'plan_declined' || res.intent === 'access') {
        refreshState();
      }
    } catch (err) {
      typing.remove();
      if (!disposed) appendAgentError(err && err.message ? err.message : 'Sahri could not answer. Check that the server is still running and try again.');
    } finally {
      if (!disposed) setBusy(false);
    }
  }

  /* ---------------------------------------------------------------- plans */
  async function decidePlan(card, planId, approve) {
    if (card && card.dataset.busy === '1') return;
    if (card) { card.dataset.busy = '1'; card.querySelectorAll('.ag-plan-btns .btn').forEach((b) => { b.disabled = true; }); }
    try {
      const res = await api('/agent/decide', { method: 'POST', body: { id: planId, approve } });
      if (disposed) return;
      if (card) card.dataset.busy = '';
      if (res && res.plan) {
        if (card) updatePlanCard(card, res.plan);
      }
      if (!res.ok) {
        // stale plan: close the card and say why
        if (card && (!res.plan)) updatePlanCard(card, { id: planId, state: 'expired', result_text: res.error || 'That plan is no longer waiting for an answer.' });
        if (!card) agentSay({ reply: res.error || 'That plan is no longer waiting for an answer.' });
        if (approve) toast(res.error || 'That plan is no longer waiting for an answer.', 'bad');
      } else if (approve) {
        toast(res.executed ? 'Done' : (res.error || 'Windows refused it'), res.executed ? 'good' : 'bad');
      }
      S.pending = null;
      refreshState();
    } catch (err) {
      if (card) { card.dataset.busy = ''; card.querySelectorAll('.ag-plan-btns .btn').forEach((b) => { b.disabled = false; }); }
      toast(err && err.message ? err.message : 'Could not reach the server', 'bad');
    }
  }

  /* ---------------------------------------------------------------- starting views */
  function renderGreeting() {
    logEl.innerHTML = '';
    if (S.greeting) {
      const wrap = agentSay(S.greeting);
      setChips(S.greeting.chips || []);
      if (S.pending && S.pending.id) {
        const info = { reply: 'One plan is still waiting for your answer.', plan: S.pending };
        agentSay(info);
        setChips([{ label: 'No thanks', send: 'No thanks' }]);
      }
      return wrap;
    }
    agentSay({ reply: 'Aslema. I am Sahri Agent, your local PC assistant. Nothing leaves this PC.' });
    setChips([{ label: 'Run a full checkup', send: 'Run a full checkup' }, { label: "What's missing on this PC?", send: "What's missing on this PC?" }]);
    return null;
  }

  /* ---------------------------------------------------------------- events */
  // Every listener is tied to the route's AbortSignal, so remounting the page never stacks handlers.
  const onOpt = { signal };
  formEl.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = inputEl.value;
    if (!text.trim() || S.busy) return;
    inputEl.value = '';
    send(text);
  }, onOpt);

  chipsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || btn.disabled) return;
    const act = btn.dataset.chipAction;
    if (act === 'open_cleaner') {
      try { localStorage.setItem(HANDOFF_KEY, btn.dataset.mode || 'smart'); } catch { /* private mode */ }
      location.hash = '#/cleaner';
      return;
    }
    if (act === 'route') {
      location.hash = `#/${btn.dataset.route || 'overview'}`;
      return;
    }
    if (btn.dataset.send) send(btn.dataset.send);
  }, onOpt);

  logEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const card = btn.closest('.ag-plan');
    if (btn.dataset.planApprove) { decidePlan(card, btn.dataset.planApprove, true); return; }
    if (btn.dataset.planDecline) { decidePlan(card, btn.dataset.planDecline, false); return; }
    if (btn.dataset.send) { send(btn.dataset.send); return; }
  }, onOpt);

  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.level && btn.closest('#ag-levels')) {
      const level = btn.dataset.level;
      if (switching || level === S.access) return;
      switching = true;
      renderLevels();
      try {
        const res = await api('/agent/access', { method: 'POST', body: { level } });
        if (disposed) return;
        switching = false;
        applyState(res.state);
        toast(res.message || 'Access updated', 'info');
      } catch (err) {
        switching = false;
        renderLevels();
        toast(err && err.message ? err.message : 'Could not change access', 'bad');
      }
      return;
    }
    if (btn.dataset.runAudit !== undefined) {
      if (auditRunning > 0 || S.busy) { toast('A checkup is already running.', 'info'); return; }
      btn.disabled = true;
      try {
        const job = await api('/agent/audit', { method: 'POST', body: { purpose: 'full', mode: 'full' } });
        if (disposed) return;
        const wrap = agentSay({ reply: 'Running a full checkup now. It reads storage, speed, startup, security, installed software and the cleaner whitelist, and changes nothing.' });
        runAuditInto(wrap, job.id);
      } catch (err) {
        btn.disabled = false;
        toast(err && err.message ? err.message : 'Could not start the checkup', 'bad');
      }
      return;
    }
    if (btn.dataset.clearJournal !== undefined) {
      btn.disabled = true;
      try {
        const res = await api('/agent/journal/clear', { method: 'POST', body: {} });
        if (disposed) return;
        toast(res.cleared ? `Cleared ${res.cleared} journal ${res.cleared === 1 ? 'entry' : 'entries'}` : 'The journal was already empty', 'info');
        refreshState();
      } catch (err) {
        btn.disabled = false;
        toast(err && err.message ? err.message : 'Could not clear the journal', 'bad');
      }
      return;
    }
    if (btn.id === 'ag-new') {
      renderGreeting();
      inputEl.value = '';
      inputEl.focus();
    }
  }, onOpt);

  tickTimer = setInterval(updateTicks, 1000);

  /* ---------------------------------------------------------------- boot */
  renderGreeting();
  refreshState();
  inputEl.focus();

  return () => {
    disposed = true;
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = null;
  };
}
