import { api, esc, fmtBytes, fmtDuration, fmtNum, fmtPct, fmtRate, initialOf, meterClass, toast } from '../api.js';
import { VitalChart } from '../charts.js';
import { icon } from '../icons.js';

const SERIES = [
  { key: 'cpu', label: 'CPU', color: '#ffb24a' },
  { key: 'gpu', label: 'GPU', color: '#86b7c9' },
  { key: 'ram', label: 'Memory', color: '#8f8b81' },
];

export function mount(root, ctx) {
  root.innerHTML = `
    <section class="vitals-grid">
      <article class="panel vitals">
        <div class="panel-head">
          <div>
            <h2 class="panel-title">Vitals</h2>
            <p class="panel-sub">Last 3 minutes, sampled every second</p>
          </div>
          <div class="legend" id="legend" role="group" aria-label="Toggle chart series">
            ${SERIES.map((s) => `<button type="button" class="legend-item" data-series="${s.key}" aria-pressed="true"><span class="legend-swatch" style="background:${s.color}"></span>${s.label}<span class="legend-value" data-value="${s.key}">—</span></button>`).join('')}
          </div>
        </div>
        <div class="panel-body">
          <div class="chart-wrap">
            <canvas id="vitals-canvas" aria-label="CPU, GPU and memory load over the last three minutes"></canvas>
            <div class="chart-tip hidden" id="vitals-tip"></div>
          </div>
          <div class="chart-foot">
            <div>
              <div class="kicker" id="core-title">Load per thread</div>
              <div class="cores" id="cores" aria-hidden="true"></div>
            </div>
            <div class="mono muted" id="chart-note"></div>
          </div>
        </div>
      </article>

      <div class="stack row-stack" id="stats">
        <article class="stat" id="stat-cpu">
          <div class="stat-label">Processor</div>
          <div class="stat-main"><span class="stat-value" data-v="cpu">—</span><span class="stat-unit">load</span></div>
          <div class="meter"><i data-bar="cpu"></i></div>
          <div class="stat-meta" data-meta="cpu">—</div>
        </article>
        <article class="stat" id="stat-mem">
          <div class="stat-label">Memory</div>
          <div class="stat-main"><span class="stat-value" data-v="mem">—</span><span class="stat-unit" data-unit="mem"></span></div>
          <div class="meter"><i data-bar="mem"></i></div>
          <div class="stat-meta" data-meta="mem">—</div>
        </article>
        <article class="stat" id="stat-gpu">
          <div class="stat-label">Graphics</div>
          <div class="stat-main"><span class="stat-value" data-v="gpu">—</span><span class="stat-unit">load</span></div>
          <div class="meter"><i data-bar="gpu"></i></div>
          <div class="stat-meta" data-meta="gpu">—</div>
        </article>
        <article class="stat" id="stat-last">
          <div class="stat-label" data-label="last">Uptime</div>
          <div class="stat-main"><span class="stat-value" data-v="last">—</span><span class="stat-unit" data-unit="last"></span></div>
          <div class="stat-meta" data-meta="last">—</div>
        </article>
      </div>
    </section>

    <section class="two-col">
      <article class="panel">
        <div class="panel-head">
          <div><h2 class="panel-title">Busiest processes</h2><p class="panel-sub">By CPU share right now</p></div>
          <a class="btn ghost sm" href="#/processes">All processes</a>
        </div>
        <div class="panel-body flush" id="top-procs"><div class="empty"><div class="skeleton" style="width:70%;height:14px"></div></div></div>
      </article>
      <div class="stack">
        <article class="panel">
          <div class="panel-head"><div><h2 class="panel-title">Drives</h2><p class="panel-sub">Space used on each volume</p></div></div>
          <div class="panel-body" id="drives"></div>
        </article>
        <article class="panel">
          <div class="panel-head"><div><h2 class="panel-title">Network</h2><p class="panel-sub">Live throughput</p></div></div>
          <div class="panel-body" id="net"></div>
        </article>
      </div>
    </section>`;

  const canvas = root.querySelector('#vitals-canvas');
  const tip = root.querySelector('#vitals-tip');
  const chart = new VitalChart(canvas, tip, 180);
  const coresEl = root.querySelector('#cores');
  let coreBars = [];
  let overview = null;
  let disposed = false;

  /* legend toggles */
  root.querySelector('#legend').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-series]');
    if (!btn) return;
    const key = btn.dataset.series;
    const on = btn.getAttribute('aria-pressed') !== 'true';
    btn.setAttribute('aria-pressed', String(on));
    btn.classList.toggle('off', !on);
    chart.setVisible(key, on);
  });

  function ensureCores(count) {
    if (coreBars.length === count) return;
    coresEl.innerHTML = '';
    coreBars = [];
    for (let i = 0; i < count; i += 1) {
      const c = document.createElement('div');
      c.className = 'core';
      c.innerHTML = '<i></i>';
      coresEl.appendChild(c);
      coreBars.push(c);
    }
  }

  function update(v) {
    if (!v || !v.cpu) return;
    chart.setData(v.history);

    // legend values
    root.querySelector('[data-value="cpu"]').textContent = fmtPct(v.cpu.percent);
    root.querySelector('[data-value="ram"]').textContent = fmtPct(v.mem.percent);
    root.querySelector('[data-value="gpu"]').textContent = v.gpu && v.gpu.available && v.gpu.util !== null ? fmtPct(v.gpu.util) : '—';

    // processor card
    const cpu = v.cpu;
    setVal('cpu', fmtPct(cpu.percent));
    setBar('cpu', cpu.percent);
    const threads = cpu.threads || coreBars.length || 0;
    root.querySelector('[data-meta="cpu"]').innerHTML = `${esc(overview ? overview.cpu_name : 'CPU')} · ${esc(String(cpu.cores))} cores, ${esc(String(cpu.threads))} threads${cpu.freq_mhz ? ` at ${fmtNum(cpu.freq_mhz / 1000, 1)} GHz` : ''}`;
    root.querySelector('#core-title').textContent = `Load per thread · ${threads} threads`;
    ensureCores(cpu.per_core ? cpu.per_core.length : 0);
    (cpu.per_core || []).forEach((val, i) => {
      const bar = coreBars[i].firstElementChild;
      bar.style.height = `${Math.max(4, Math.min(100, val))}%`;
      coreBars[i].classList.toggle('hot', val >= 85);
    });

    // memory card
    setVal('mem', fmtBytes(v.mem.used, 1));
    root.querySelector('[data-unit="mem"]').textContent = `of ${fmtBytes(v.mem.total, 1)}`;
    setBar('mem', v.mem.percent);
    root.querySelector('[data-meta="mem"]').innerHTML = `${fmtPct(v.mem.percent)} in use · <b>${fmtBytes(v.mem.available, 1)}</b> available`;

    // gpu card
    const gpu = v.gpu || { available: false };
    if (gpu.available) {
      const pct = gpu.util === null || gpu.util === undefined ? null : gpu.util;
      setVal('gpu', pct === null ? '—' : fmtPct(pct));
      const memPct = gpu.mem_total_mb ? (gpu.mem_used_mb / gpu.mem_total_mb) * 100 : 0;
      setBar('gpu', memPct);
      const bits = [gpu.name];
      if (gpu.mem_used_mb !== null) bits.push(`${fmtNum(gpu.mem_used_mb / 1024, 1)} of ${fmtNum(gpu.mem_total_mb / 1024, 0)} GB VRAM`);
      if (gpu.temp_c !== null && gpu.temp_c !== undefined) bits.push(`${Math.round(gpu.temp_c)} °C`);
      if (gpu.power_w !== null && gpu.power_w !== undefined) bits.push(`${gpu.power_w.toFixed(0)} W`);
      root.querySelector('[data-meta="gpu"]').textContent = bits.filter(Boolean).join(' · ');
    } else {
      setVal('gpu', '—');
      setBar('gpu', 0);
      const name = overview && overview.gpu_name ? overview.gpu_name : 'No live GPU sensor on this PC';
      root.querySelector('[data-meta="gpu"]').textContent = `${name} · live load is read from NVIDIA telemetry only`;
    }

    // last card: battery if present, otherwise uptime
    if (v.battery) {
      root.querySelector('[data-label="last"]').textContent = 'Battery';
      setVal('last', fmtPct(v.battery.percent));
      root.querySelector('[data-unit="last"]').textContent = v.battery.plugged ? 'plugged in' : 'on battery';
      root.querySelector('[data-meta="last"]').textContent = `System has been up for ${fmtDuration(v.uptime)}`;
    } else {
      root.querySelector('[data-label="last"]').textContent = 'Uptime';
      setVal('last', fmtDuration(v.uptime));
      root.querySelector('[data-unit="last"]').textContent = 'since boot';
      root.querySelector('[data-meta="last"]').textContent = `${esc(overview ? overview.os_name : 'Windows')} · ${esc(overview ? overview.hostname : '')}`;
    }

    // network
    const net = root.querySelector('#net');
    if (net) {
      const totals = overview && overview.net ? `Since boot: ${fmtBytes(overview.net.recv, 1)} down · ${fmtBytes(overview.net.sent, 1)} up` : '';
      net.innerHTML = `
        <div class="net-row">
          <div class="net-item"><div class="net-icon">${icon('arrow-down', 16)}</div><div><div class="net-val" id="net-down">${fmtRate(v.net.down_bps)}</div><div class="net-lab">Download</div></div></div>
          <div class="net-item"><div class="net-icon">${icon('arrow-up', 16)}</div><div><div class="net-val" id="net-up">${fmtRate(v.net.up_bps)}</div><div class="net-lab">Upload</div></div></div>
        </div>
        <div class="stat-meta" style="margin-top:14px">${esc(totals)}</div>`;
    }
  }

  function setVal(key, text) {
    const el = root.querySelector(`[data-v="${key}"]`);
    if (el) el.textContent = text;
  }
  function setBar(key, pct) {
    const el = root.querySelector(`[data-bar="${key}"]`);
    if (!el) return;
    el.style.width = `${Math.max(0, Math.min(100, pct || 0))}%`;
    el.className = meterClass(pct || 0);
  }

  async function loadOverview() {
    try {
      const data = await api('/overview');
      if (disposed) return;
      overview = data;
      renderTopProcs(data.top_cpu);
      renderDrives(data.drives);
      if (!data.top_cpu) return;
      ctx.setHost(data);
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  function renderTopProcs(list) {
    const box = root.querySelector('#top-procs');
    if (!list || !list.length) {
      box.innerHTML = `<div class="empty"><div class="empty-title">No processes reported</div></div>`;
      return;
    }
    const maxCpu = Math.max(1, ...list.map((p) => p.cpu));
    box.innerHTML = `<table class="table">
      <thead><tr><th>Process</th><th class="r">CPU</th><th class="r">Memory</th><th class="r">Threads</th></tr></thead>
      <tbody>${list.map((p) => `
        <tr>
          <td><div class="proc-name"><div class="proc-icon">${esc(initialOf(p.name))}</div><div class="proc-meta"><div class="proc-title">${esc(p.name)}</div><div class="proc-sub">PID ${esc(p.pid)}${p.user ? ` · ${esc(p.user)}` : ''}</div></div></div></td>
          <td class="r mono">${p.cpu.toFixed(1)}%<div class="l-bar" style="width:56px;margin-left:auto;margin-top:4px"><i class="${p.cpu >= maxCpu * 0.6 ? 'lead' : ''}" style="width:${Math.min(100, (p.cpu / maxCpu) * 100)}%"></i></div></td>
          <td class="r mono">${fmtBytes(p.memory, 0)}</td>
          <td class="r mono muted">${p.threads ?? '—'}</td>
        </tr>`).join('')}
      </tbody></table>`;
  }

  function renderDrives(drives) {
    const box = root.querySelector('#drives');
    if (!drives || !drives.length) {
      box.innerHTML = `<div class="empty"><div class="empty-title">No fixed drives found</div></div>`;
      return;
    }
    box.innerHTML = drives.map((d) => {
      const letter = d.mount.replace(/\\$/, '');
      return `<div class="drive">
        <div class="drive-top">
          <div class="drive-name">${esc(d.label)}<span>${esc(letter)}</span></div>
          <div class="drive-free">${fmtBytes(d.free, 1)} free</div>
        </div>
        <div class="meter"><i class="${meterClass(d.percent)}" style="width:${d.percent}%"></i></div>
        <div class="drive-nums"><span>${fmtBytes(d.used, 1)} used</span><span>${fmtPct(d.percent)} of ${fmtBytes(d.total, 0)}</span></div>
      </div>`;
    }).join('');
  }

  const unsubscribe = ctx.onVitals(update);
  loadOverview();
  const refresh = setInterval(loadOverview, 5000);

  return () => {
    disposed = true;
    unsubscribe();
    clearInterval(refresh);
    chart.destroy();
  };
}
