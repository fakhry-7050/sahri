import { api, esc, fmtBytes, fmtDate, fmtNum, meterClass, toast } from '../api.js';
import { icon } from '../icons.js';

function cimDate(value) {
  if (!value) return null;
  const m = /\/Date\((-?\d+)/.exec(String(value));
  if (m) return Number(m[1]);
  const n = Date.parse(String(value));
  return Number.isNaN(n) ? null : n;
}

function rows(pairs) {
  return `<dl class="spec-list">${pairs.filter(([, v]) => v !== null && v !== undefined && v !== '' && v !== '—').map(([k, v]) => `<div class="spec-row"><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>`;
}

export function mount(root, ctx) {
  let disposed = false;

  root.innerHTML = `<div class="empty"><div class="skeleton" style="width:220px;height:18px"></div></div>`;

  async function load() {
    try {
      const s = await api('/system');
      if (disposed) return;
      render(s);
    } catch (err) {
      if (disposed) return;
      root.innerHTML = `<div class="empty">${icon('triangle-alert', 24)}<div class="empty-title">Could not read system details</div><div class="empty-text">${esc(err.message)}</div></div>`;
    }
  }

  function render(s) {
    const os = s.os || {};
    const comp = s.computer || {};
    const board = s.board || {};
    const bios = s.bios || {};
    const cpus = s.cpus || [];
    const modules = s.memory_modules || [];
    const gpus = s.gpus || [];
    const disks = s.disks || [];
    const nets = s.networks || [];
    const drives = s.drives || [];
    const live = ctx.lastVitals && ctx.lastVitals.gpu && ctx.lastVitals.gpu.available ? ctx.lastVitals.gpu : null;
    const totalMem = (s.memory && s.memory.total) || comp.total_memory || 0;
    const admin = Boolean(s.admin);
    const model = `${comp.manufacturer || ''} ${comp.model || ''}`.trim() || os.hostname || 'This PC';
    const install = cimDate(os.install_date);

    const cpu = cpus[0] || {};
    const cpuRows = [
      ['Model', esc(cpu.name || '—')],
      ['Cores', cpu.cores ? `${cpu.cores} physical · ${cpu.threads} logical` : null],
      ['Max clock', cpu.max_clock_mhz ? `${fmtNum(cpu.max_clock_mhz / 1000, 2)} GHz` : null],
      ['Cache', [cpu.l2_kb ? `L2 ${(cpu.l2_kb / 1024).toFixed(1)} MB` : null, cpu.l3_kb ? `L3 ${(cpu.l3_kb / 1024).toFixed(0)} MB` : null].filter(Boolean).join(' · ') || null],
      ['Socket', esc(cpu.socket || '')],
    ];
    const memRows = [
      ['Installed', fmtBytes(totalMem, 1)],
      ['Modules', modules.length ? `${modules.length} of ${modules.length} slots listed` : null],
      ...modules.map((m, i) => [esc(m.slot || `Slot ${i + 1}`), `${fmtBytes(m.capacity, 0)} ${esc(m.type || '')}${m.speed ? ` · ${fmtNum(m.speed)} MT/s` : ''}${m.manufacturer ? ` · ${esc(m.manufacturer)}` : ''}`]),
    ];
    const gpuRows = [];
    gpus.forEach((g) => {
      const bits = [];
      const isLive = live && live.name && g.name && (live.name.includes(g.name) || g.name.includes(live.name.split(' Laptop')[0]));
      if (isLive && live.mem_total_mb) bits.push(`${fmtNum(live.mem_total_mb / 1024, 0)} GB VRAM`);
      else if (g.memory > 0) bits.push(`${fmtBytes(g.memory, 0)} VRAM`);
      if (g.resolution) bits.push(`${esc(g.resolution)} @ ${fmtNum(g.refresh_hz)} Hz`);
      gpuRows.push([`Adapter ${gpuRows.length + 1}`, `${esc(g.name)}${bits.length ? `<div class="stat-meta">${esc(bits.join(' · '))}</div>` : ''}${g.driver ? `<div class="stat-meta">Driver ${esc(g.driver)}</div>` : ''}`]);
    });

    const storageHtml = `
      <div class="spec-list">
        ${drives.map((d) => {
          const letter = d.mount.replace(/\\$/, '');
          return `<div class="drive" style="border-bottom:1px solid var(--line);padding:12px 0">
            <div class="drive-top"><div class="drive-name">${esc(d.label)}<span>${esc(letter)} · ${esc(d.fstype)}</span></div><div class="drive-free">${fmtBytes(d.free, 1)} free</div></div>
            <div class="meter"><i class="${meterClass(d.percent)}" style="width:${d.percent}%"></i></div>
            <div class="drive-nums"><span>${fmtBytes(d.used, 1)} used</span><span>${fmtBytes(d.total, 0)} total</span></div>
          </div>`;
        }).join('')}
      </div>
      ${disks.length ? `<div style="margin-top:8px">${rows(disks.map((d, i) => [`Disk ${i + 1}`, `${esc(d.model)}${d.size ? ` · ${fmtBytes(d.size, 0)}` : ''}${d.interface ? ` · ${esc(d.interface)}` : ''}`]))}</div>` : ''}`;

    const boardRows = [
      ['Motherboard', [board.manufacturer, board.product].filter(Boolean).map(esc).join(' ') || null],
      ['BIOS', [bios.vendor, bios.version].filter(Boolean).map(esc).join(' ') || null],
      ['BIOS date', bios.date ? fmtDate(cimDate(bios.date)) : null],
      ['Windows', `${esc(os.caption || 'Windows')}${os.build ? ` · build ${esc(os.build)}` : ''}${os.arch ? ` · ${esc(os.arch)}` : ''}`],
      ['Installed on', install ? fmtDate(install) : null],
    ];
    const netRows = nets.slice(0, 6).map((n) => [
      n.connection || n.name || 'Adapter',
      `${esc(n.name || '')}${n.speed_mbps ? ` · ${fmtNum(n.speed_mbps)} Mbps` : ''}<div class="stat-meta mono">${esc(n.mac || '')}</div>`,
    ]);

    root.innerHTML = `
      <section class="panel">
        <div class="panel-body" style="display:flex;align-items:flex-start;justify-content:space-between;gap:24px;flex-wrap:wrap">
          <div style="min-width:0">
            <div class="kicker">This computer</div>
            <div class="hero-line" style="margin-top:4px"><span class="h-name">${esc(model)}</span><span class="h-meta">${esc(os.caption || 'Windows')}${os.build ? ` · build ${esc(os.build)}` : ''} · ${esc(os.hostname || '')}</span></div>
            <div class="stat-meta" style="margin-top:8px">${esc((cpu.name || 'CPU').replace('(R)', '').replace('(TM)', ''))} · ${fmtBytes(totalMem, 1)} RAM · ${gpus.length ? esc(gpus.map((g) => g.name).join(' + ')) : 'GPU unknown'}</div>
          </div>
          <div class="toolbar">
            <span class="badge ${admin ? 'admin' : ''}">${icon('shield', 12)}${admin ? 'Administrator' : 'Standard user'}</span>
            <button class="btn ghost sm" id="sy-refresh" type="button">${icon('refresh-cw', 14)}Refresh</button>
          </div>
        </div>
      </section>

      <section class="spec-grid">
        <article class="panel"><div class="panel-head"><div><h2 class="panel-title">Processor</h2><p class="panel-sub">${cpus.length > 1 ? `${cpus.length} sockets` : 'One socket'}</p></div></div><div class="panel-body">${rows(cpuRows)}</div></article>
        <article class="panel"><div class="panel-head"><div><h2 class="panel-title">Memory</h2><p class="panel-sub">${fmtBytes(totalMem, 1)} installed</p></div></div><div class="panel-body">${rows(memRows)}</div></article>
        <article class="panel"><div class="panel-head"><div><h2 class="panel-title">Graphics</h2><p class="panel-sub">${gpus.length} ${gpus.length === 1 ? 'adapter' : 'adapters'}</p></div></div><div class="panel-body">${gpuRows.length ? rows(gpuRows) : '<div class="spec-note">No graphics adapters reported.</div>'}</div></article>
        <article class="panel"><div class="panel-head"><div><h2 class="panel-title">Storage</h2><p class="panel-sub">Volumes and physical disks</p></div></div><div class="panel-body">${storageHtml}</div></article>
        <article class="panel"><div class="panel-head"><div><h2 class="panel-title">Motherboard and BIOS</h2></div></div><div class="panel-body">${rows(boardRows)}</div></article>
        <article class="panel"><div class="panel-head"><div><h2 class="panel-title">Network adapters</h2><p class="panel-sub">Ethernet and wireless adapters</p></div></div><div class="panel-body">${netRows.length ? rows(netRows) : '<div class="spec-note">No physical adapters reported.</div>'}</div></article>
      </section>`;

    const refreshBtn = root.querySelector('#sy-refresh');
    if (refreshBtn) refreshBtn.addEventListener('click', load);
  }

  load();
  return () => { disposed = true; };
}
