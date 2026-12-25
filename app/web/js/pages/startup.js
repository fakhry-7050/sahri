import { api, esc, toast } from '../api.js';
import { icon } from '../icons.js';

export function mount(root, ctx) {
  let items = [];
  let pending = new Set();
  let disposed = false;

  root.innerHTML = `
    <section class="panel">
      <div class="panel-head">
        <div>
          <h2 class="panel-title">Startup apps</h2>
          <p class="panel-sub" id="su-sub">Loading…</p>
        </div>
        <button class="btn ghost sm" id="su-refresh" type="button">${icon('refresh-cw', 14)}Refresh</button>
      </div>
      <div class="panel-body flush" id="su-list"><div class="empty"><div class="skeleton" style="width:60%;height:14px"></div></div></div>
      <div class="panel-foot"><span>Sahri flips the same Windows switch Task Manager uses. Apps stay installed and can be turned back on any time.</span></div>
    </section>`;

  const $ = (sel) => root.querySelector(sel);
  const admin = Boolean(ctx.overview && ctx.overview.admin);

  function render() {
    const list = $('#su-list');
    const enabledCount = items.filter((i) => i.enabled).length;
    $('#su-sub').textContent = `${enabledCount} of ${items.length} enabled · switched off items stay installed`;
    if (!items.length) {
      list.innerHTML = `<div class="empty">${icon('zap', 24)}<div class="empty-title">Nothing starts with Windows</div><div class="empty-text">No apps were found in the registry Run keys or in either Startup folder.</div></div>`;
      return;
    }
    const sorted = [...items].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
    list.innerHTML = sorted.map((it) => {
      const blocked = it.admin_required && !admin;
      const busy = pending.has(it.id);
      return `<div class="startup-row ${it.enabled ? '' : 'paused'}">
        <div class="cat-icon">${icon(it.kind === 'Run' ? 'zap' : 'folder-open', 16)}</div>
        <div style="min-width:0">
          <div class="s-name">${esc(it.name)} ${it.admin_required ? '<span class="badge admin">All users</span>' : ''} ${it.enabled ? '' : '<span class="badge">Off</span>'}</div>
          <div class="s-cmd" title="${esc(it.command)}">${esc(it.command)}</div>
        </div>
        <div class="s-loc">${esc(it.location)}</div>
        <input type="checkbox" class="switch" data-toggle="${esc(it.id)}" ${it.enabled ? 'checked' : ''} ${blocked || busy ? 'disabled' : ''}
          title="${blocked ? 'Run Sahri as administrator to change this item' : it.enabled ? 'Turn off at startup' : 'Turn on at startup'}"
          aria-label="${esc(it.name)} starts with Windows">
      </div>`;
    }).join('');
  }

  async function load({ silent = false } = {}) {
    try {
      const data = await api('/startup');
      if (disposed) return;
      items = data.items || [];
      render();
    } catch (err) {
      if (!silent) toast(`Could not read startup items: ${err.message}`, 'bad');
    }
  }

  root.addEventListener('change', async (e) => {
    const cb = e.target.closest('[data-toggle]');
    if (!cb) return;
    const id = cb.dataset.toggle;
    const want = cb.checked;
    pending.add(id);
    render();
    try {
      const res = await api('/startup/toggle', { method: 'POST', body: { id, enabled: want } });
      if (!res.ok) {
        toast(res.error || 'Could not change that item', 'bad');
      } else {
        const it = items.find((i) => i.id === id);
        if (it) it.enabled = want;
        toast(`${it ? it.name : 'Item'} ${want ? 'will start' : 'will not start'} with Windows`, 'good', 2600);
      }
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      pending.delete(id);
      if (!disposed) render();
    }
  });

  $('#su-refresh').addEventListener('click', () => load());
  render();
  load();

  return () => { disposed = true; };
}
