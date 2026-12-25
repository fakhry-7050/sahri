// Hand-drawn canvas charts: the live vitals trace, the sidebar pulse and the storage treemap.

const CSS = getComputedStyle(document.documentElement);
const COLORS = {
  cpu: '#ffb24a',
  gpu: '#86b7c9',
  ram: '#8f8b81',
  grid: 'rgba(233,230,223,0.07)',
  axis: 'rgba(233,230,223,0.16)',
  label: '#77746c',
  labelBright: '#a8a49b',
  surface: '#151617',
};

function setupCanvas(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

/* Catmull-Rom through points, clamped to the plot area so the curve never overshoots the frame. */
function smoothPath(ctx, pts, top, bottom) {
  if (!pts.length) return;
  ctx.moveTo(pts[0][0], pts[0][1]);
  if (pts.length === 1) return;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const p0 = pts[i - 1] || pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] || p2;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    let c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    let c2y = p2[1] - (p3[1] - p1[1]) / 6;
    c1y = Math.max(top, Math.min(bottom, c1y));
    c2y = Math.max(top, Math.min(bottom, c2y));
    ctx.bezierCurveTo(c1x, c1y, c2x, c2y, p2[0], p2[1]);
  }
}

function segments(t, values, xOf, yOf) {
  const out = [];
  let cur = [];
  for (let i = 0; i < t.length; i += 1) {
    const v = values[i];
    if (v === null || v === undefined || Number.isNaN(v)) {
      if (cur.length > 1) out.push(cur);
      cur = [];
      continue;
    }
    cur.push([xOf(t[i]), yOf(v)]);
  }
  if (cur.length > 1) out.push(cur);
  return out;
}

/* ------------------------------------------------------------------ vitals line chart */

export class VitalChart {
  constructor(canvas, tipEl, windowSeconds = 180) {
    this.canvas = canvas;
    this.tip = tipEl;
    this.window = windowSeconds;
    this.data = { t: [], cpu: [], gpu: null, ram: [] };
    this.hoverX = null;
    this.visible = { cpu: true, gpu: true, ram: true };
    this.ro = new ResizeObserver(() => this.draw());
    this.ro.observe(canvas);
    canvas.addEventListener('mousemove', (e) => {
      const r = canvas.getBoundingClientRect();
      this.hoverX = e.clientX - r.left;
      this.draw();
    });
    canvas.addEventListener('mouseleave', () => {
      this.hoverX = null;
      this.tip.classList.add('hidden');
      this.draw();
    });
  }

  setVisible(key, on) {
    this.visible[key] = on;
    this.draw();
  }

  setData(history) {
    this.data = history;
    this.draw();
  }

  destroy() {
    this.ro.disconnect();
  }

  geometry() {
    const r = this.canvas.getBoundingClientRect();
    const pad = { l: 40, r: 14, t: 12, b: 28 };
    return { w: r.width, h: r.height, pad, pw: Math.max(10, r.width - pad.l - pad.r), ph: Math.max(10, r.height - pad.t - pad.b) };
  }

  draw() {
    const { ctx, w, h } = setupCanvas(this.canvas);
    const { pad, pw, ph } = this.geometry();
    const { t, cpu, gpu, ram } = this.data;
    ctx.clearRect(0, 0, w, h);

    const n = t.length;
    const tEnd = n ? t[n - 1] : 0;
    const tStart = tEnd - this.window;
    const xOf = (ts) => pad.l + ((ts - tStart) / this.window) * pw;
    const yOf = (v) => pad.t + ph - (Math.max(0, Math.min(100, v)) / 100) * ph;

    // horizontal grid + y labels
    ctx.font = '10px "Cascadia Mono", Consolas, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    for (const v of [0, 25, 50, 75, 100]) {
      const y = Math.round(yOf(v)) + 0.5;
      ctx.strokeStyle = v === 0 ? COLORS.axis : COLORS.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(pad.l + pw, y);
      ctx.stroke();
      ctx.fillStyle = COLORS.label;
      ctx.fillText(String(v), pad.l - 8, y);
    }

    // vertical grid every 30 s (60 s on narrow charts) + relative labels that never collide
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const step = pw < 420 ? 60 : 30;
    const lastTick = Math.floor(tEnd / step) * step;
    let lastLabelX = pad.l + pw + 1000;
    for (let tick = lastTick; tick >= tStart; tick -= step) {
      const x = Math.round(xOf(tick)) + 0.5;
      ctx.strokeStyle = COLORS.grid;
      ctx.beginPath();
      ctx.moveTo(x, pad.t);
      ctx.lineTo(x, pad.t + ph);
      ctx.stroke();
      const ago = Math.round((tick - tEnd) / 1);
      if (x > pad.l + 28 && x < pad.l + pw - 34 && lastLabelX - x >= 56) {
        ctx.fillStyle = COLORS.label;
        ctx.fillText(ago === 0 ? 'now' : `${Math.abs(ago)}s ago`, x, pad.t + ph + 8);
        lastLabelX = x;
      }
    }
    ctx.fillStyle = COLORS.label;
    ctx.textAlign = 'right';
    ctx.fillText('now', pad.l + pw, pad.t + ph + 8);

    // CPU area fill
    if (this.visible.cpu && n) {
      const segs = segments(t, cpu, xOf, yOf);
      for (const seg of segs) {
        ctx.beginPath();
        smoothPath(ctx, seg, pad.t, pad.t + ph);
        ctx.lineTo(Math.min(pad.l + pw, seg[seg.length - 1][0]), pad.t + ph);
        ctx.lineTo(Math.max(pad.l, seg[0][0]), pad.t + ph);
        ctx.closePath();
        const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + ph);
        grad.addColorStop(0, 'rgba(255,178,74,0.20)');
        grad.addColorStop(1, 'rgba(255,178,74,0.0)');
        ctx.fillStyle = grad;
        ctx.fill();
      }
    }

    const drawSeries = (values, color, width, visible) => {
      if (!visible || !n) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      for (const seg of segments(t, values, xOf, yOf)) {
        // skip points far left of the plot
        const clipped = seg.filter((p) => p[0] >= pad.l - 2);
        if (clipped.length < 2) continue;
        ctx.beginPath();
        smoothPath(ctx, clipped, pad.t, pad.t + ph);
        ctx.stroke();
      }
    };

    drawSeries(ram, COLORS.ram, 1.5, this.visible.ram);
    drawSeries(gpu, COLORS.gpu, 1.5, this.visible.gpu);
    drawSeries(cpu, COLORS.cpu, 2.25, this.visible.cpu);

    // live head on the CPU line
    if (n && this.visible.cpu) {
      const lastV = cpu[n - 1];
      if (lastV !== null && lastV !== undefined) {
        const x = xOf(t[n - 1]);
        const y = yOf(lastV);
        ctx.beginPath();
        ctx.arc(x, y, 6, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,178,74,0.18)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, 2.5, 0, Math.PI * 2);
        ctx.fillStyle = COLORS.cpu;
        ctx.fill();
      }
    }

    // hover crosshair + tooltip
    if (this.hoverX !== null && this.hoverX >= pad.l && this.hoverX <= pad.l + pw && n) {
      const ts = tStart + ((this.hoverX - pad.l) / pw) * this.window;
      let idx = 0;
      let best = Infinity;
      for (let i = 0; i < n; i += 1) {
        const d = Math.abs(t[i] - ts);
        if (d < best) { best = d; idx = i; }
      }
      const px = xOf(t[idx]);
      ctx.strokeStyle = 'rgba(233,230,223,0.28)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(px) + 0.5, pad.t);
      ctx.lineTo(Math.round(px) + 0.5, pad.t + ph);
      ctx.stroke();
      const dot = (v, color) => {
        if (v === null || v === undefined) return;
        ctx.beginPath();
        ctx.arc(px, yOf(v), 3, 0, Math.PI * 2);
        ctx.fillStyle = COLORS.surface;
        ctx.fill();
        ctx.lineWidth = 1.75;
        ctx.strokeStyle = color;
        ctx.stroke();
      };
      if (this.visible.ram) dot(ram[idx], COLORS.ram);
      if (this.visible.gpu) dot(gpu ? gpu[idx] : null, COLORS.gpu);
      if (this.visible.cpu) dot(cpu[idx], COLORS.cpu);

      const secs = Math.round(t[idx] - tEnd);
      const row = (label, color, v) => `<div class="tip-row"><span><i style="width:8px;height:3px;border-radius:2px;background:${color};display:inline-block"></i>${label}</span><span>${v === null || v === undefined ? '—' : `${v.toFixed(1)}%`}</span></div>`;
      this.tip.innerHTML = `<div class="tip-time">${secs === 0 ? 'now' : `${secs}s ago`} · ${new Date(t[idx] * 1000).toLocaleTimeString('en-GB')}</div>`
        + row('CPU', COLORS.cpu, cpu[idx]) + row('GPU', COLORS.gpu, gpu ? gpu[idx] : null) + row('Memory', COLORS.ram, ram[idx]);
      this.tip.classList.remove('hidden');
      const tipW = 150;
      const left = px + 14 + tipW > pad.l + pw ? px - 14 - tipW : px + 14;
      this.tip.style.left = `${Math.max(pad.l, left)}px`;
      this.tip.style.top = `${pad.t + 4}px`;
    }
  }
}

/* ------------------------------------------------------------------ sidebar pulse */

export class PulseChart {
  constructor(canvas) {
    this.canvas = canvas;
    this.values = [];
    this.ro = new ResizeObserver(() => this.draw());
    this.ro.observe(canvas);
  }

  setData(values) {
    this.values = values || [];
    this.draw();
  }

  draw() {
    const { ctx, w, h } = setupCanvas(this.canvas);
    ctx.clearRect(0, 0, w, h);
    const vals = this.values.filter((v) => v !== null && v !== undefined);
    if (vals.length < 2) return;
    const pad = 3;
    const stepX = (w - pad * 2) / (vals.length - 1);
    const pts = vals.map((v, i) => [pad + i * stepX, h - pad - (Math.max(0, Math.min(100, v)) / 100) * (h - pad * 2)]);
    ctx.beginPath();
    smoothPath(ctx, pts, pad, h - pad);
    ctx.lineTo(w - pad, h);
    ctx.lineTo(pad, h);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(255,178,74,0.22)');
    grad.addColorStop(1, 'rgba(255,178,74,0)');
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.beginPath();
    smoothPath(ctx, pts, pad, h - pad);
    ctx.strokeStyle = COLORS.cpu;
    ctx.lineWidth = 1.5;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
  }
}

/* ------------------------------------------------------------------ treemap */

function squarify(items, x, y, w, h) {
  // items: [{ value, ... }] sorted desc. Returns rects in input order.
  const total = items.reduce((s, it) => s + it.value, 0);
  const rects = [];
  if (!total || w <= 0 || h <= 0) return rects;
  const scale = (w * h) / total;
  const areas = items.map((it) => ({ it, area: it.value * scale }));
  let rx = x, ry = y, rw = w, rh = h;
  let i = 0;
  while (i < areas.length) {
    const side = Math.min(rw, rh);
    // grow a row while the worst aspect ratio improves
    let row = [areas[i]];
    let rowSum = areas[i].area;
    let best = worst(row, rowSum, side);
    let j = i + 1;
    while (j < areas.length) {
      const nextSum = rowSum + areas[j].area;
      const nextWorst = worst([...row, areas[j]], nextSum, side);
      if (nextWorst > best) break;
      row.push(areas[j]);
      rowSum = nextSum;
      best = nextWorst;
      j += 1;
    }
    const thickness = rowSum / side;
    if (rw >= rh) {
      // lay row in a column on the left
      let cy = ry;
      for (const a of row) {
        const ch = a.area / thickness;
        rects.push({ it: a.it, x: rx, y: cy, w: thickness, h: ch });
        cy += ch;
      }
      rx += thickness;
      rw -= thickness;
    } else {
      // lay row in a horizontal band on top
      let cx = rx;
      for (const a of row) {
        const cw = a.area / thickness;
        rects.push({ it: a.it, x: cx, y: ry, w: cw, h: thickness });
        cx += cw;
      }
      ry += thickness;
      rh -= thickness;
    }
    i = j;
  }
  return rects;
}

function worst(row, sum, side) {
  if (sum <= 0 || side <= 0) return Infinity;
  let max = 0;
  let min = Infinity;
  for (const a of row) {
    if (a.area > max) max = a.area;
    if (a.area < min) min = a.area;
  }
  const s2 = sum * sum;
  const w2 = side * side;
  return Math.max((w2 * max) / s2, s2 / (w2 * min));
}

function rgba(hex, alpha) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

function fitText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${text.slice(0, lo)}…` : '';
}

export class Treemap {
  constructor(canvas, tipEl, { onPick, formatBytes }) {
    this.canvas = canvas;
    this.tip = tipEl;
    this.onPick = onPick;
    this.fmt = formatBytes;
    this.root = null;
    this.rects = [];
    this.hover = null;
    this.ro = new ResizeObserver(() => this.draw());
    this.ro.observe(canvas);
    canvas.addEventListener('mousemove', (e) => this.onMove(e));
    canvas.addEventListener('mouseleave', () => { this.hover = null; this.tip.classList.add('hidden'); this.draw(); });
    canvas.addEventListener('click', () => {
      if (!this.hover) return;
      const it = this.hover;
      if (it.path && it.kind === 'dir' && this.onPick) this.onPick(it);
    });
  }

  setRoot(root) {
    this.root = root;
    this.hover = null;
    this.tip.classList.add('hidden');
    this.draw();
  }

  destroy() {
    this.ro.disconnect();
  }

  onMove(e) {
    const r = this.canvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const hit = this.rects.find((q) => x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h);
    if (!hit) {
      this.hover = null;
      this.tip.classList.add('hidden');
      this.draw();
      return;
    }
    this.hover = hit.it;
    const total = this.root ? this.root.size : 1;
    const share = total ? (hit.it.size / total) * 100 : 0;
    const canDrill = hit.it.kind === 'dir' && hit.it.path;
    this.tip.innerHTML = `<div class="tm-path">${escapeHtml(hit.it.path || hit.it.name)}</div>`
      + `<span class="tm-size">${this.fmt(hit.it.size)}</span><span class="tm-share">${share >= 0.1 ? share.toFixed(1) : '<0.1'}% of ${escapeHtml(this.root ? this.root.path : '')}</span>`
      + (canDrill ? '<div class="tm-hint">Click to scan this folder</div>' : '');
    this.tip.classList.remove('hidden');
    const tw = this.tip.offsetWidth;
    const th = this.tip.offsetHeight;
    const cw = r.width;
    const ch = r.height;
    this.tip.style.left = `${Math.min(cw - tw - 4, Math.max(4, x + 14))}px`;
    this.tip.style.top = `${Math.min(ch - th - 4, Math.max(4, y + 14))}px`;
    this.draw();
  }

  draw() {
    const { ctx, w, h } = setupCanvas(this.canvas);
    ctx.clearRect(0, 0, w, h);
    if (!this.root || !this.root.children || !this.root.children.length) { this.rects = []; return; }

    const kids = this.root.children.filter((c) => c.size > 0);
    const maxShare = Math.max(...kids.map((c) => c.size)) || 1;
    const rects = squarify(kids.map((c) => ({ value: c.size, ...c })), 0, 0, w, h);
    this.rects = rects;

    rects.forEach((r) => {
      const isHover = this.hover && this.hover.path === r.it.path && this.hover.name === r.it.name;
      const t = Math.sqrt(r.it.size / maxShare); // sqrt keeps small folders visible
      const alpha = 0.10 + 0.34 * t;
      const gap = 2;
      const x = r.x + gap / 2;
      const y = r.y + gap / 2;
      const rw = Math.max(0, r.w - gap);
      const rh = Math.max(0, r.h - gap);

      ctx.fillStyle = rgba('#ffb24a', isHover ? Math.min(0.62, alpha + 0.22) : alpha);
      roundRect(ctx, x, y, rw, rh, 4);
      ctx.fill();
      ctx.strokeStyle = isHover ? 'rgba(255,208,138,0.9)' : 'rgba(233,230,223,0.10)';
      ctx.lineWidth = 1;
      roundRect(ctx, x + 0.5, y + 0.5, Math.max(0, rw - 1), Math.max(0, rh - 1), 4);
      ctx.stroke();

      // second level as darker wells inside the block
      const inner = (r.it.children || []).filter((c) => c.size > 0);
      if (inner.length && rw > 44 && rh > 44) {
        const ir = squarify(inner.map((c) => ({ value: c.size, ...c })), x + 2, y + 2, rw - 4, rh - 4);
        for (const q of ir) {
          ctx.fillStyle = 'rgba(12,13,14,0.34)';
          roundRect(ctx, q.x + 1, q.y + 1, Math.max(0, q.w - 2), Math.max(0, q.h - 2), 3);
          ctx.fill();
          ctx.strokeStyle = 'rgba(12,13,14,0.55)';
          ctx.lineWidth = 1;
          roundRect(ctx, q.x + 1.5, q.y + 1.5, Math.max(0, q.w - 3), Math.max(0, q.h - 3), 3);
          ctx.stroke();
        }
      }

      // labels for blocks with room
      if (rw > 78 && rh > 40) {
        const px = x + 10;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.font = '500 13px "Bahnschrift", "Segoe UI", sans-serif';
        ctx.fillStyle = isHover ? '#fff6e6' : 'rgba(234,231,224,0.94)';
        const name = fitText(ctx, r.it.name, rw - 20);
        if (name && rh > 44) ctx.fillText(name, px, y + 9);
        if (rh > 58) {
          ctx.font = '11px "Cascadia Mono", Consolas, monospace';
          ctx.fillStyle = 'rgba(234,231,224,0.58)';
          ctx.fillText(this.fmt(r.it.size), px, y + 28);
        }
      }
    });
  }
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function escapeHtml(s) {
  return String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
