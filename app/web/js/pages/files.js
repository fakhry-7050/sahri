import { api, confirmDialog, esc, fmtBytes, fmtNum, pollJob, toast } from '../api.js';
import { icon } from '../icons.js';

const MIN_OPTIONS = {
  large: [50, 100, 250, 500, 1024],
  dupes: [1, 5, 10, 25, 50],
};
const DEFAULT_MIN = { large: 100, dupes: 5 };

function targetLabel(tab, v) {
  if (tab === 'large') return v >= 1024 ? '1 GB' : `${v} MB`;
  return `${v} MB`;
}

export function mount(root, ctx) {
  let tab = 'large';
  let shortcutList = ctx.overview && ctx.overview.shortcuts ? ctx.overview.shortcuts : null;
  let result = null;
  let selected = new Set(); // paths chosen for recycling
  let running = false;
  let jobAbort = null;
  let disposed = false;
  let scannedLabel = '';

  root.innerHTML = `
    <section class="panel">
      <div class="panel-body">
        <div class="toolbar">
          <div class="seg" id="files-tab" role="tablist" aria-label="What to look for">
            <button type="button" data-tab="large" class="active" role="tab" aria-selected="true">Large files</button>
            <button type="button" data-tab="dupes" role="tab" aria-selected="false">Duplicates</button>
          </div>
          <div class="field" style="flex:1;min-width:240px">${icon('search', 16)}<input id="files-path" placeholder="Folder to search" spellcheck="false" autocomplete="off"></div>
          <select class="select" id="files-min" aria-label="Minimum size"></select>
          <button class="btn primary" id="files-scan" type="button">Find</button>
        </div>
        <div class="quick-paths" id="files-quick" style="margin-top:12px"></div>
        <div id="files-progress" class="progress hidden" style="margin-top:16px"></div>
      </div>
    </section>

    <div id="files-hero" class="clean-hero hidden"></div>

    <section class="panel hidden" id="files-panel">
      <div class="panel-head" style="align-items:center;padding-bottom:16px">
        <div><h2 class="panel-title" id="files-title">—</h2><p class="panel-sub" id="files-sub">—</p></div>
        <div class="clean-actions">
          <label class="row-split" style="gap:8px;cursor:pointer;font-size:13px;color:var(--text-2)"><input type="checkbox" class="check" id="files-all"> Select all</label>
          <button class="btn danger" id="files-recycle" type="button" disabled>${icon('trash-2', 16)}<span id="files-recycle-label">Move to Recycle Bin</span></button>
        </div>
      </div>
      <div class="panel-body flush" id="files-list"></div>
    </section>`;

  const $ = (sel) => root.querySelector(sel);

  function renderQuick() {
    const box = $('#files-quick');
    if (!shortcutList) { box.innerHTML = ''; return; }
    const entries = Object.entries(shortcutList).filter(([name]) => name !== 'Home').slice(0, 8);
    const cur = $('#files-path').value;
    box.innerHTML = entries.map(([name, p]) => `<button type="button" class="chip ${cur === p ? 'active' : ''}" data-path="${esc(p)}" title="${esc(p)}">${icon('folder-open', 13)}${esc(name)}</button>`).join('');
  }

  function renderMin() {
    const sel = $('#files-min');
    sel.innerHTML = MIN_OPTIONS[tab].map((v) => `<option value="${v}">at least ${targetLabel(tab, v)}</option>`).join('');
    sel.value = String(DEFAULT_MIN[tab]);
  }

  function selectedBytes() {
    if (!result) return 0;
    if (tab === 'large') return result.files.filter((f) => selected.has(f.path)).reduce((s, f) => s + f.size, 0);
    let total = 0;
    for (const g of result.groups) for (const p of g.files) if (selected.has(p)) total += g.size;
    return total;
  }

  function clearResult() {
    result = null;
    selected = new Set();
    $('#files-hero').classList.add('hidden');
    $('#files-panel').classList.add('hidden');
  }

  /* ---------------------------------------------------------------- scanning */

  function setProgress(job) {
    const box = $('#files-progress');
    box.classList.remove('hidden');
    const p = job.progress || {};
    let label = 'Indexing files';
    let right = `${fmtNum(p.files || 0)} files${p.matched !== undefined ? ` · ${fmtNum(p.matched)} matches` : ''}`;
    if (job.kind === 'dupes') {
      if (p.phase === 'hashing') label = 'Comparing file contents';
      else if (p.phase === 'verifying') label = 'Verifying full hashes';
      else if (p.phase === 'done') label = 'Finishing';
      right = p.candidates !== undefined ? `${fmtNum(p.done || 0)} of ${fmtNum(p.candidates)} candidates` : `${fmtNum(p.files || 0)} files`;
    }
    box.innerHTML = `
      <div class="progress-top">
        <span class="ellipsis"><b class="dim">${esc(label)}</b> · <span class="mono muted">${esc(p.current || $('#files-path').value.trim())}</span></span>
        <span class="mono nowrap">${esc(right)}</span>
      </div>
      <div class="progress-track indeterminate"></div>`;
  }

  async function startScan() {
    const path = ($('#files-path').value || '').trim() || (shortcutList && shortcutList.Home) || 'C:\\';
    $('#files-path').value = path;
    if (jobAbort) jobAbort.abort();
    jobAbort = new AbortController();
    running = true;
    scannedLabel = '';
    clearResult();
    renderQuick();
    const box = $('#files-progress');
    box.classList.remove('hidden');
    box.innerHTML = `<div class="progress-top"><span>Starting search in <b class="dim">${esc(path)}</b></span><span class="mono nowrap">—</span></div><div class="progress-track indeterminate"></div>`;
    $('#files-scan').disabled = true;
    const min = Number($('#files-min').value) || DEFAULT_MIN[tab];
    const endpoint = tab === 'large' ? '/jobs/large' : '/jobs/dupes';
    try {
      const job0 = await api(endpoint, { method: 'POST', body: { path, min_mb: min } });
      const job = await pollJob(job0.id, { signal: jobAbort.signal, onProgress: (j) => { if (!disposed && j.state === 'running') setProgress(j); } });
      if (disposed) return;
      if (job.state === 'error') throw new Error(job.error || 'Search failed');
      result = job.result;
      result.elapsed = job.elapsed;
      result.cancelled = result.cancelled || job.state === 'cancelled';
      selected = new Set();
      // duplicates: pre-select every copy except the first (shortest path is kept)
      if (tab === 'dupes') {
        for (const g of result.groups) g.files.slice(1).forEach((p) => selected.add(p));
      }
      box.classList.add('hidden');
      renderResult();
    } catch (err) {
      if (err.name === 'AbortError') return;
      box.classList.add('hidden');
      toast(err.message, 'bad');
    } finally {
      running = false;
      if (!disposed) $('#files-scan').disabled = false;
    }
  }

  /* ---------------------------------------------------------------- rendering */

  function renderResult() {
    if (!result) return;
    const hero = $('#files-hero');
    const panel = $('#files-panel');
    hero.classList.remove('hidden');
    panel.classList.remove('hidden');
    if (tab === 'large') {
      hero.innerHTML = `
        <div>
          <div class="kicker">Large files ${result.cancelled ? '(search stopped early)' : ''}</div>
          <div class="clean-total">
            <span class="big ${result.matched ? 'has' : ''}">${fmtNum(result.matched)}</span>
            <span class="dim">files of at least ${targetLabel('large', Math.round(result.min_bytes / 1048576))} · ${fmtBytes(result.total_bytes)} in the top ${fmtNum(result.files.length)} below</span>
          </div>
        </div>
        <div class="dim" style="font-size:13px">Searched ${fmtNum(result.scanned_files)} files · ${fmtBytes(result.scanned_bytes)} in ${(result.elapsed || 0).toFixed(1)} s</div>`;
      $('#files-title').textContent = 'Biggest files';
      $('#files-sub').textContent = 'Largest first · tick a row to send it to the Recycle Bin';
      renderLarge();
    } else {
      hero.innerHTML = `
        <div>
          <div class="kicker">Duplicate files ${result.cancelled ? '(search stopped early)' : ''}</div>
          <div class="clean-total">
            <span class="big ${result.wasted_bytes ? 'has' : ''}">${result.wasted_bytes ? fmtBytes(result.wasted_bytes) : '0.0'}</span>
            <span class="dim">${result.wasted_bytes ? 'could be freed by keeping one copy of each' : 'nothing duplicated above the size limit'} · ${fmtNum(result.group_count)} matching ${result.group_count === 1 ? 'set' : 'sets'} in ${fmtNum(result.scanned_files)} files</span>
          </div>
        </div>
        <div class="dim" style="font-size:13px">Compared byte for byte · ${(result.elapsed || 0).toFixed(1)} s</div>`;
      $('#files-title').textContent = 'Duplicate sets';
      $('#files-sub').textContent = 'First copy of each set is kept · the other copies are ticked for the Recycle Bin';
      renderDupes();
    }
    updateSelectionUi();
  }

  function renderLarge() {
    const list = $('#files-list');
    if (!result.files.length) {
      list.innerHTML = `<div class="empty">${icon('search', 24)}<div class="empty-title">No files that big</div><div class="empty-text">Nothing under ${esc(result.root)} is at least ${targetLabel('large', Math.round(result.min_bytes / 1048576))}. Try a lower limit or another folder.</div></div>`;
      return;
    }
    list.innerHTML = `<table class="table">
      <thead><tr><th style="width:44px"></th><th>File</th><th class="r">Size</th><th class="r" style="width:52px"></th></tr></thead>
      <tbody>${result.files.map((f) => {
        const idx = f.path.lastIndexOf('\\');
        const name = idx >= 0 ? f.path.slice(idx + 1) : f.path;
        const dir = idx >= 0 ? f.path.slice(0, idx) : '';
        return `<tr data-path="${esc(f.path)}" class="${selected.has(f.path) ? 'selected' : ''}">
          <td><input type="checkbox" class="check" data-pick="${esc(f.path)}" ${selected.has(f.path) ? 'checked' : ''} aria-label="Select ${esc(name)}"></td>
          <td><div class="proc-title">${esc(name)}</div><div class="proc-sub" title="${esc(dir)}">${esc(dir)}</div></td>
          <td class="r mono">${fmtBytes(f.size)}</td>
          <td class="r"><button class="icon-btn" type="button" data-reveal="${esc(f.path)}" title="Show in File Explorer" aria-label="Show ${esc(name)} in File Explorer">${icon('folder-open', 16)}</button></td>
        </tr>`;
      }).join('')}</tbody></table>`;
  }

  function groupState(g) {
    const sel = g.files.filter((p) => selected.has(p)).length;
    return { sel, all: sel === g.files.length && g.files.length > 0, some: sel > 0 };
  }

  function renderDupes() {
    const list = $('#files-list');
    if (!result.groups.length) {
      list.innerHTML = `<div class="empty">${icon('copy', 24)}<div class="empty-title">No duplicates found</div><div class="empty-text">Every file of at least ${targetLabel('dupes', Math.round(result.min_bytes / 1048576))} under ${esc(result.root)} is unique.</div></div>`;
      return;
    }
    list.innerHTML = result.groups.map((g, gi) => {
      const st = groupState(g);
      const idx = g.files[0].lastIndexOf('\\');
      const name = idx >= 0 ? g.files[0].slice(idx + 1) : g.files[0];
      const waste = g.size * (g.files.length - 1);
      return `<div class="file-group" data-group="${gi}">
        <div class="file-group-head">
          <input type="checkbox" class="check" data-group-check="${gi}" ${st.all ? 'checked' : ''} ${st.some && !st.all ? 'data-indet="1"' : ''} aria-label="Select extra copies of ${esc(name)}">
          <div style="min-width:0">
            <div class="proc-title">${esc(name)} <span class="muted">· ${g.files.length} copies</span></div>
            <div class="proc-sub">${fmtBytes(g.size)} each · ${g.files.length - 1} extra ${g.files.length - 1 === 1 ? 'copy' : 'copies'} · ${fmtBytes(waste)} wasted</div>
          </div>
          <div class="file-group-meta"><span class="mono muted" style="font-size:12px">${esc(g.hash)}</span></div>
        </div>
        <div class="file-group-list">
          ${g.files.map((p) => {
            const on = selected.has(p);
            return `<div class="file-line">
              <input type="checkbox" class="check" data-pick="${esc(p)}" ${on ? 'checked' : ''} aria-label="Select ${esc(p)}">
              <span class="path ellipsis" title="${esc(p)}">${esc(p)}</span>
              <button class="icon-btn" type="button" data-reveal="${esc(p)}" title="Show in File Explorer" aria-label="Show ${esc(p)} in File Explorer">${icon('folder-open', 15)}</button>
            </div>`;
          }).join('')}
        </div>
      </div>`;
    }).join('');
    // indeterminate boxes need JS
    list.querySelectorAll('[data-indet="1"]').forEach((el) => {
      el.removeAttribute('data-indet');
      el.indeterminate = true;
    });
  }

  function updateSelectionUi() {
    if (!result) return;
    const count = selected.size;
    const bytes = selectedBytes();
    const btn = $('#files-recycle');
    btn.disabled = count === 0 || running;
    $('#files-recycle-label').textContent = count ? `Move ${count} to Recycle Bin · ${fmtBytes(bytes)}` : 'Move to Recycle Bin';

    // select-all state
    const all = $('#files-all');
    const allPaths = allPathsOf(result);
    const totalSel = allPaths.filter((p) => selected.has(p)).length;
    all.disabled = allPaths.length === 0;
    all.checked = allPaths.length > 0 && totalSel === allPaths.length;
    all.indeterminate = totalSel > 0 && totalSel < allPaths.length;

    // in-place refresh of row styles / group checkboxes
    root.querySelectorAll('#files-list tbody tr[data-path]').forEach((tr) => {
      tr.classList.toggle('selected', selected.has(tr.dataset.path));
    });
    root.querySelectorAll('[data-group-check]').forEach((cb) => {
      const g = result.groups[Number(cb.dataset.groupCheck)];
      if (!g) return;
      const st = groupState(g);
      cb.checked = st.all;
      cb.indeterminate = st.some && !st.all;
    });
  }

  function allPathsOf(r) {
    if (tab === 'large') return r.files.map((f) => f.path);
    return r.groups.flatMap((g) => g.files);
  }

  /* ---------------------------------------------------------------- recycle */

  async function recycle() {
    if (!result || !selected.size || running) return;
    const paths = [...selected];
    const bytes = selectedBytes();
    const ok = await confirmDialog({
      title: `Move ${paths.length} ${paths.length === 1 ? 'file' : 'files'} to the Recycle Bin?`,
      text: `<b class="accent">${fmtBytes(bytes)}</b> will land in the Recycle Bin, so you can still restore it from there. Your disk frees up once the Recycle Bin is emptied.`,
      confirmLabel: 'Move to Recycle Bin',
      danger: false,
    });
    if (!ok) return;
    const btn = $('#files-recycle');
    btn.disabled = true;
    try {
      const res = await api('/files/recycle', { method: 'POST', body: { paths } });
      const r = res.result;
      const failed = new Set(r.failed || []);
      for (const p of paths) selected.delete(p);
      // drop recycled items from the model
      if (tab === 'large') {
        result.files = result.files.filter((f) => failed.has(f.path));
        result.matched = result.files.length;
        result.total_bytes = result.files.reduce((s, f) => s + f.size, 0);
      } else {
        result.groups = result.groups
          .map((g) => ({ ...g, files: g.files.filter((p) => failed.has(p) || selected.has(p) || !paths.includes(p)) }))
          .filter((g) => g.files.length > 1);
        result.group_count = result.groups.length;
        result.wasted_bytes = result.groups.reduce((s, g) => s + g.size * (g.files.length - 1), 0);
      }
      if (r.recycled > 0) toast(`Moved ${r.recycled} ${r.recycled === 1 ? 'file' : 'files'} (${fmtBytes(bytes - [...failed].reduce((s, p) => s + sizeOf(p), 0))}) to the Recycle Bin`, 'good');
      if (failed.size > 0) toast(`${failed.size} ${failed.size === 1 ? 'file was' : 'files were'} in use or protected and stayed put`, 'bad');
      renderResult();
    } catch (err) {
      toast(err.message, 'bad');
      updateSelectionUi();
    }
  }

  function sizeOf(path) {
    if (!result) return 0;
    if (tab === 'large') { const f = result.files.find((x) => x.path === path); return f ? f.size : 0; }
    for (const g of result.groups) if (g.files.includes(path)) return g.size;
    return 0;
  }

  /* ---------------------------------------------------------------- events */

  root.addEventListener('click', async (e) => {
    const tabBtn = e.target.closest('#files-tab [data-tab]');
    if (tabBtn) {
      if (running) return;
      tab = tabBtn.dataset.tab;
      root.querySelectorAll('#files-tab [data-tab]').forEach((b) => {
        const on = b.dataset.tab === tab;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      });
      renderMin();
      clearResult();
      $('#files-progress').classList.add('hidden');
      return;
    }
    const chip = e.target.closest('#files-quick [data-path]');
    if (chip) {
      $('#files-path').value = chip.dataset.path;
      renderQuick();
      return;
    }
    const reveal = e.target.closest('[data-reveal]');
    if (reveal) {
      const res = await api('/files/reveal', { method: 'POST', body: { path: reveal.dataset.reveal } });
      if (!res.ok) toast('Could not open File Explorer for that path', 'bad');
    }
    const row = e.target.closest('tr[data-path]');
    if (row && !e.target.closest('[data-reveal]') && !e.target.closest('input')) {
      toggle(row.dataset.path);
    }
  });

  function toggle(path) {
    if (selected.has(path)) selected.delete(path); else selected.add(path);
    updateSelectionUi();
  }

  root.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'files-all') {
      if (!result) return;
      if (t.checked) allPathsOf(result).forEach((p) => selected.add(p));
      else selected = new Set();
      if (tab === 'large') renderLarge(); else renderDupes();
      updateSelectionUi();
      return;
    }
    if (t.dataset.groupCheck !== undefined && result) {
      const g = result.groups[Number(t.dataset.groupCheck)];
      if (!g) return;
      if (t.checked) g.files.forEach((p) => selected.add(p));
      else g.files.forEach((p) => selected.delete(p));
      updateSelectionUi();
      return;
    }
    if (t.dataset.pick && result) {
      if (t.checked) selected.add(t.dataset.pick); else selected.delete(t.dataset.pick);
      updateSelectionUi();
    }
  });

  $('#files-scan').addEventListener('click', startScan);
  $('#files-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') startScan(); });
  $('#files-recycle').addEventListener('click', recycle);

  (async () => {
    if (!shortcutList) {
      try {
        const data = await api('/drives');
        if (disposed) return;
        shortcutList = data.shortcuts;
      } catch { shortcutList = {}; }
    }
    const entries = Object.entries(shortcutList || {});
    const home = shortcutList.Home || (entries[0] ? entries[0][1] : 'C:\\');
    $('#files-path').value = home;
    renderMin();
    renderQuick();
  })();

  return () => {
    disposed = true;
    if (jobAbort) jobAbort.abort();
  };
}
