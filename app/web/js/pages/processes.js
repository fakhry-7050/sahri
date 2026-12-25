import { api, confirmDialog, debounce, esc, fmtBytes, fmtNum, initialOf, toast } from '../api.js';
import { icon } from '../icons.js';

const SORTS = [
  { key: 'cpu', label: 'CPU' },
  { key: 'memory', label: 'Memory' },
  { key: 'name', label: 'Name' },
  { key: 'pid', label: 'PID' },
];

// Core Windows processes the server refuses to end; shown as protected instead of a dead button.
const PROTECTED = new Set([
  'system', 'system idle process', 'registry', 'memory compression', 'secure system', 'system interrupts',
  'smss.exe', 'csrss.exe', 'wininit.exe', 'services.exe', 'lsass.exe', 'winlogon.exe', 'fontdrvhost.exe',
]);
const isProtected = (p) => p.pid <= 4 || PROTECTED.has(String(p.name).toLowerCase());

export function mount(root, ctx) {
  let sort = 'cpu';
  let query = '';
  let data = { processes: [], total: 0 };
  let tickTimer = null;
  let inFlight = false;
  let disposed = false;

  root.innerHTML = `
    <section class="panel">
      <div class="panel-body" style="padding-bottom:16px">
        <div class="toolbar">
          <div class="field" style="flex:1;min-width:240px">${icon('search', 16)}<input id="pr-search" placeholder="Filter by name, user or PID" spellcheck="false" autocomplete="off"></div>
          <div class="seg" id="pr-sort" role="group" aria-label="Sort processes">
            ${SORTS.map((s) => `<button type="button" data-sort="${s.key}" class="${s.key === sort ? 'active' : ''}">${s.label}</button>`).join('')}
          </div>
        </div>
      </div>
    </section>
    <section class="panel">
      <div class="panel-head" style="align-items:center;padding-bottom:14px">
        <div><h2 class="panel-title">Running processes</h2><p class="panel-sub" id="pr-sub">—</p></div>
        <span class="live"><span class="live-dot"></span>Every 2 s</span>
      </div>
      <div class="panel-body flush" id="pr-list"></div>
    </section>`;

  const $ = (sel) => root.querySelector(sel);

  function visibleRows() {
    const q = query.trim().toLowerCase();
    let rows = data.processes;
    if (q) {
      rows = rows.filter((p) => String(p.name).toLowerCase().includes(q) || String(p.user).toLowerCase().includes(q) || String(p.pid) === q);
    }
    return rows;
  }

  function render() {
    const rows = visibleRows();
    const shown = rows.slice(0, 120);
    $('#pr-sub').textContent = `${fmtNum(data.total)} running · showing ${fmtNum(shown.length)}${query ? ` matching “${query.trim()}”` : ''} · sorted by ${SORTS.find((s) => s.key === sort).label.toLowerCase()}`;
    const list = $('#pr-list');
    if (!shown.length) {
      list.innerHTML = `<div class="empty">${icon('search', 24)}<div class="empty-title">No process matches</div><div class="empty-text">Try another name, user or PID.</div></div>`;
      return;
    }
    const maxCpu = Math.max(1, ...shown.map((p) => p.cpu));
    list.innerHTML = `<table class="table">
      <thead><tr><th>Process</th><th class="r">CPU</th><th class="r">Memory</th><th class="r">Threads</th><th class="r" style="width:96px"></th></tr></thead>
      <tbody>${shown.map((p) => `
        <tr>
          <td><div class="proc-name"><div class="proc-icon">${esc(initialOf(p.name))}</div><div class="proc-meta"><div class="proc-title">${esc(p.name)}</div><div class="proc-sub">PID ${esc(p.pid)}${p.user ? ` · ${esc(p.user)}` : ''}</div></div></div></td>
          <td class="r mono">${p.cpu.toFixed(1)}%<div class="l-bar" style="width:64px;margin-left:auto;margin-top:4px"><i class="${p.cpu >= maxCpu * 0.5 && p.cpu > 1 ? 'lead' : ''}" style="width:${Math.min(100, (p.cpu / maxCpu) * 100)}%"></i></div></td>
          <td class="r mono">${fmtBytes(p.memory, 0)}<div class="proc-sub mono" style="text-align:right">${p.mem_percent.toFixed(1)}% of RAM</div></td>
          <td class="r mono muted">${p.threads || '—'}</td>
          <td class="r">${isProtected(p) ? '<span class="proc-sub" title="Core Windows process. Sahri will not end it.">Protected</span>' : `<button class="btn danger xs" type="button" data-kill="${esc(p.pid)}" data-name="${esc(p.name)}">End task</button>`}</td>
        </tr>`).join('')}
      </tbody></table>${rows.length > shown.length ? `<div class="panel-foot"><span>Showing the top ${shown.length} of ${fmtNum(rows.length)} matching processes. Narrow the search to see others.</span></div>` : ''}`;
  }

  async function refresh() {
    if (inFlight || disposed) return;
    inFlight = true;
    try {
      const res = await api(`/processes?sort=${encodeURIComponent(sort)}`);
      if (disposed) return;
      data = res;
      render();
    } catch (err) {
      // keep the last table on transient failures
    } finally {
      inFlight = false;
    }
  }

  function schedule() {
    clearInterval(tickTimer);
    tickTimer = setInterval(() => { if (!document.hidden) refresh(); }, 2000);
  }

  root.addEventListener('click', async (e) => {
    const sortBtn = e.target.closest('#pr-sort [data-sort]');
    if (sortBtn) {
      sort = sortBtn.dataset.sort;
      root.querySelectorAll('#pr-sort [data-sort]').forEach((b) => b.classList.toggle('active', b.dataset.sort === sort));
      refresh();
      return;
    }
    const killBtn = e.target.closest('[data-kill]');
    if (killBtn) {
      const pid = Number(killBtn.dataset.kill);
      const name = killBtn.dataset.name;
      const ok = await confirmDialog({
        title: `End ${name}?`,
        text: `Process <b class="mono">${esc(name)}</b> (PID ${pid}) will be terminated now. Unsaved work in that app is lost.`,
        confirmLabel: 'End task',
        danger: true,
      });
      if (!ok) return;
      try {
        const res = await api('/processes/kill', { method: 'POST', body: { pid } });
        if (res.ok) toast(`Ended ${name}`, 'good', 2600);
        else toast(res.error || 'Could not end that process', 'bad');
      } catch (err) {
        toast(err.message, 'bad');
      }
      refresh();
    }
  });

  const onSearch = debounce(() => {
    query = $('#pr-search').value;
    render();
  }, 120);
  $('#pr-search').addEventListener('input', onSearch);

  refresh();
  schedule();

  return () => {
    disposed = true;
    clearInterval(tickTimer);
  };
}
