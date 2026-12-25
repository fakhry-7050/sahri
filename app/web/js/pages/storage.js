import { api, confirmDialog, debounce, esc, fmtBytes, fmtNum, fmtPct, pollJob, toast } from '../api.js';
import { Treemap } from '../charts.js';
import { icon } from '../icons.js';

export function mount(root, ctx) {
  let shortcutList = ctx.overview && ctx.overview.shortcuts ? ctx.overview.shortcuts : null;
  let trail = [];
  let lastResult = null;
  let jobAbort = null;
  let disposed = false;

  root.innerHTML = `
    <section class="panel">
      <div class="panel-body">
        <div class="scan-bar">
          <div class="field">${icon('search', 16)}<input id="st-path" placeholder="Folder to scan, for example C:\\ or C:\\Users\\You\\Downloads" spellcheck="false" autocomplete="off"></div>
          <button class="btn primary" id="st-scan" type="button">Scan folder</button>
        </div>
        <div class="quick-paths" id="st-quick" style="margin-top:12px"></div>
        <div id="st-progress" class="progress hidden" style="margin-top:16px"></div>
      </div>
    </section>

    <div id="st-result" class="hidden" style="display:flex;flex-direction:column;gap:24px">
      <section class="storage-grid">
        <article class="panel">
          <div class="panel-head">
            <div><h2 class="panel-title">Storage map</h2><p class="panel-sub" id="tm-sub">—</p></div>
            <button class="btn ghost sm" id="tm-up" type="button" hidden>${icon('rotate-ccw', 14)}One level up</button>
          </div>
          <div class="panel-body">
            <div class="treemap-wrap"><canvas id="tm-canvas" aria-label="Treemap of folder sizes"></canvas><div class="tm-tip hidden" id="tm-tip"></div></div>
            <div class="tm-crumbs" id="tm-crumbs"></div>
          </div>
        </article>
        <div class="stack">
          <article class="panel">
            <div class="panel-head"><div><h2 class="panel-title">Largest folders</h2><p class="panel-sub">Direct children of this folder</p></div></div>
            <div class="panel-body" id="st-folders"></div>
          </article>
          <article class="panel">
            <div class="panel-head"><div><h2 class="panel-title">By file type</h2></div></div>
            <div class="panel-body" id="st-ext"></div>
          </article>
        </div>
      </section>
      <section class="panel">
        <div class="panel-head"><div><h2 class="panel-title">Largest files</h2><p class="panel-sub">System files like pagefile.sys are left out</p></div></div>
        <div class="panel-body flush" id="st-files"></div>
      </section>
    </div>`;

  const $ = (sel) => root.querySelector(sel);
  const pathInput = $('#st-path');
  const treemap = new Treemap($('#tm-canvas'), $('#tm-tip'), {
    formatBytes: fmtBytes,
    onPick: (node) => {
      if (node.path) startScan(node.path, { keepTrail: true });
    },
  });

  function renderQuick() {
    const box = $('#st-quick');
    if (!shortcutList) { box.innerHTML = ''; return; }
    const entries = Object.entries(shortcutList).slice(0, 9);
    box.innerHTML = entries.map(([name, p]) => `<button type="button" class="chip ${pathInput.value === p ? 'active' : ''}" data-path="${esc(p)}" title="${esc(p)}">${icon('folder-open', 13)}${esc(name)}</button>`).join('');
  }

  box_click();
  function box_click() {
    $('#st-quick').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-path]');
      if (!chip) return;
      startScan(chip.dataset.path, { keepTrail: false, fromChip: true });
    });
  }

  function renderCrumbs() {
    const el = $('#tm-crumbs');
    if (!trail.length) { el.innerHTML = ''; return; }
    el.innerHTML = trail.map((p, i) => `${i > 0 ? icon('chevron-right', 12) : ''}<button type="button" data-crumb="${i}" title="${esc(p)}">${esc(p === '\\' ? p : p.replace(/\\$/, '') || p)}</button>`).join('');
    $('#tm-up').hidden = trail.length <= 1;
  }

  $('#tm-crumbs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-crumb]');
    if (!btn) return;
    const idx = Number(btn.dataset.crumb);
    const target = trail[idx];
    if (idx === trail.length - 1) return;
    trail = trail.slice(0, idx + 1);
    startScan(target, { keepTrail: true });
  });

  $('#tm-up').addEventListener('click', () => {
    if (trail.length <= 1) return;
    trail = trail.slice(0, -1);
    startScan(trail[trail.length - 1], { keepTrail: true });
  });

  function setProgress(job) {
    const box = $('#st-progress');
    box.classList.remove('hidden');
    const p = job.progress || {};
    const cur = p.current || '';
    box.innerHTML = `
      <div class="progress-top">
        <span id="st-prog-text" class="ellipsis">Scanning <b class="dim">${esc(pathInput.value.trim())}</b>${cur ? ` · <span class="mono muted">${esc(cur)}</span>` : ''}</span>
        <span class="mono nowrap">${fmtNum(p.files || 0)} files · ${fmtBytes(p.bytes || 0)}</span>
      </div>
      <div class="progress-track indeterminate"></div>`;
    const text = box.querySelector('#st-prog-text');
    if (text) text.setAttribute('title', cur);
  }

  async function startScan(rawPath, { keepTrail = false, fromChip = false } = {}) {
    const path = (rawPath || pathInput.value || '').trim();
    if (!path) { pathInput.focus(); return; }
    if (jobAbort) jobAbort.abort();
    jobAbort = new AbortController();
    pathInput.value = path;
    if (!keepTrail) trail = [path];
    else if (trail[trail.length - 1] !== path) trail.push(path);
    renderCrumbs();
    renderQuick();
    $('#st-scan').disabled = true;
    $('#st-result').classList.add('hidden');
    const box = $('#st-progress');
    box.classList.remove('hidden');
    box.innerHTML = `<div class="progress-top"><span>Starting scan of <b class="dim">${esc(path)}</b></span><span class="mono nowrap">—</span></div><div class="progress-track indeterminate"></div>`;
    try {
      const job0 = await api('/jobs/storage', { method: 'POST', body: { path } });
      const job = await pollJob(job0.id, { signal: jobAbort.signal, onProgress: (j) => { if (!disposed && j.state === 'running') setProgress(j); } });
      if (disposed) return;
      if (job.state === 'error') throw new Error(job.error || 'Scan failed');
      lastResult = job.result;
      renderResult(job.result, job);
    } catch (err) {
      if (err.name === 'AbortError') return;
      box.classList.add('hidden');
      toast(err.message, 'bad');
    } finally {
      if (!disposed) $('#st-scan').disabled = false;
    }
  }

  function renderResult(r, job) {
    $('#st-progress').classList.add('hidden');
    const res = $('#st-result');
    res.classList.remove('hidden');
    const secs = (job.elapsed || 0).toFixed(1);
    const cancelled = r.cancelled || job.state === 'cancelled';
    $('#tm-sub').textContent = `${fmtBytes(r.total_bytes)} in ${fmtNum(r.total_files)} files and ${fmtNum(r.total_dirs)} folders · ${secs} s${cancelled ? ' · stopped early, showing partial result' : ''}`;
    treemap.setRoot(r.tree);

    // folders
    const dirs = (r.tree.children || []).filter((c) => c.kind === 'dir');
    const maxDir = Math.max(1, ...dirs.map((d) => d.size));
    const topDirs = dirs.slice(0, 8);
    $('#st-folders').innerHTML = topDirs.length ? `<div class="list-rows">${topDirs.map((d) => `
      <div class="list-row" style="cursor:pointer" data-drill="${esc(d.path)}" title="Scan ${esc(d.path)}">
        <div><div class="l-title ellipsis">${esc(d.name)}</div><div class="l-sub">${fmtNum(d.files)} files · ${((d.size / (r.total_bytes || 1)) * 100).toFixed(1)}% of this folder</div></div>
        <div class="l-val">${fmtBytes(d.size)}</div>
        <div class="l-bar"><i class="${d.size === maxDir ? 'lead' : ''}" style="width:${Math.max(2, (d.size / maxDir) * 100)}%"></i></div>
      </div>`).join('')}</div>
      <div class="spec-note">Click a folder to scan it.</div>` : `<div class="empty"><div class="empty-title">Only files here</div><div class="empty-text">This folder has no subfolders worth listing.</div></div>`;

    // extensions
    const exts = r.extensions || [];
    const maxExt = Math.max(1, ...exts.map((e) => e.bytes));
    const swatch = (i) => {
      const steps = ['#ffb24a', 'rgba(255,178,74,0.62)', 'rgba(255,178,74,0.36)', '#55585a', '#45484a', '#3a3d3f'];
      return steps[Math.min(i, steps.length - 1)];
    };
    $('#st-ext').innerHTML = exts.length ? `<div class="list-rows">${exts.slice(0, 9).map((e, i) => `
      <div class="list-row">
        <div><div class="l-title ellipsis"><span class="ext-swatch" style="background:${swatch(i)}"></span>${esc(e.ext === '(none)' ? 'No extension' : e.ext)}</div><div class="l-sub">${fmtNum(e.files)} files · ${((e.bytes / (r.total_bytes || 1)) * 100).toFixed(1)}%</div></div>
        <div class="l-val">${fmtBytes(e.bytes)}</div>
        <div class="l-bar"><i class="${i === 0 ? 'lead' : ''}" style="width:${Math.max(2, (e.bytes / maxExt) * 100)}%"></i></div>
      </div>`).join('')}</div>` : `<div class="empty"><div class="empty-title">No files found</div></div>`;

    // largest files
    const files = r.largest_files || [];
    $('#st-files').innerHTML = files.length ? `<table class="table">
      <thead><tr><th style="width:40px">#</th><th>File</th><th class="r">Size</th><th class="r" style="width:56px"></th></tr></thead>
      <tbody>${files.slice(0, 40).map((f, i) => {
        const idx = f.path.lastIndexOf('\\');
        const name = idx >= 0 ? f.path.slice(idx + 1) : f.path;
        const dir = idx >= 0 ? f.path.slice(0, idx) : '';
        return `<tr>
          <td class="mono muted">${i + 1}</td>
          <td><div class="proc-title">${esc(name)}</div><div class="proc-sub" title="${esc(dir)}">${esc(dir)}</div></td>
          <td class="r mono">${fmtBytes(f.size)}</td>
          <td class="r"><button class="icon-btn" type="button" data-reveal="${esc(f.path)}" title="Show in File Explorer" aria-label="Show ${esc(name)} in File Explorer">${icon('folder-open', 16)}</button></td>
        </tr>`;
      }).join('')}</tbody></table>` : `<div class="empty">${icon('search', 24)}<div class="empty-title">No files above 1 MB</div><div class="empty-text">This folder holds only small files.</div></div>`;
  }

  root.addEventListener('click', async (e) => {
    const drill = e.target.closest('[data-drill]');
    if (drill) { startScan(drill.dataset.drill, { keepTrail: true }); return; }
    const reveal = e.target.closest('[data-reveal]');
    if (reveal) {
      const res = await api('/files/reveal', { method: 'POST', body: { path: reveal.dataset.reveal } });
      if (!res.ok) toast('Could not open File Explorer for that path', 'bad');
    }
  });

  $('#st-scan').addEventListener('click', () => startScan(pathInput.value, { keepTrail: false }));
  pathInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') startScan(pathInput.value, { keepTrail: false }); });

  // first load
  (async () => {
    if (!shortcutList) {
      try {
        const data = await api('/drives');
        if (disposed) return;
        shortcutList = data.shortcuts;
      } catch { shortcutList = {}; }
    }
    const entries = Object.entries(shortcutList || {});
    const rootDrive = entries.find(([k]) => /^[A-Z]:\\$/.test(k));
    const initial = rootDrive ? rootDrive[0] : (entries[0] ? entries[0][1] : 'C:\\');
    pathInput.value = initial;
    renderQuick();
    startScan(initial, { keepTrail: false });
  })();

  return () => {
    disposed = true;
    if (jobAbort) jobAbort.abort();
    treemap.destroy();
  };
}
