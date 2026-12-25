// The junk chamber: a hand-rolled 3D projection on a plain 2D canvas. No libraries, no images.
// The same real numbers, three ways to look at them:
//   stack  – turned discs, one per category, sized by what it holds
//   blocks – an isometric bar chart you can turn around
//   ring   – slabs orbiting a pedestal
// Every view supports drag-to-turn with inertia, hover lift, click to toggle, explode, labels and debris.

const AMBER = [255, 178, 74];
const AMBER_TOP = [255, 214, 150];
const GRAPHITE = [92, 98, 100];
const GRAPHITE_TOP = [128, 134, 136];
const TAU = Math.PI * 2;
const FACETS = 30;
const FOCAL = 1500;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const easeOut = (t) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
const rgba = (c, k = 1, a = 1) =>
  `rgba(${Math.round(clamp(c[0] * k, 0, 255))},${Math.round(clamp(c[1] * k, 0, 255))},${Math.round(clamp(c[2] * k, 0, 255))},${a})`;
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

// corner index bits: sx = +1, sy = +2, sz = +4
const FACE_DEFS = [
  { n: 'ax', idx: [1, 5, 7, 3] },   // +ax
  { n: 'nax', idx: [0, 2, 6, 4] },  // -ax
  { n: 'ay', idx: [2, 3, 7, 6] },   // top
  { n: 'az', idx: [4, 5, 7, 6] },   // +az
  { n: 'naz', idx: [0, 2, 3, 1] },  // -az
];

function pointInPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const xi = pts[i][0];
    const yi = pts[i][1];
    const xj = pts[j][0];
    const yj = pts[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export class JunkStack {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onHover = opts.onHover || (() => {});
    this.onSelect = opts.onSelect || (() => {});
    this.reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    this.layers = []; // drawing order list: live layers (sorted by bytes) then fading ones
    this.view = 'stack'; // stack | blocks | ring
    this.mode = 'idle'; // idle | scanning | cleaning
    this.explode = 0; // target 0..1
    this.ex = 0; // eased
    this.yaw = 0.55;
    this.vyaw = 0;
    this.pitchStack = 0.46;
    this.pitchOrbit = 0.62;
    this.pitch = this.pitchStack;
    this.dragging = false;
    this.dragMoved = 0;
    this.hoverId = null;
    this.mouse = null;
    this.ripples = [];
    this.particles = [];
    this.cleanT = 0;
    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this.geo = null;
    this.last = performance.now();
    this.t0 = this.last;

    this._tick = this._tick.bind(this);
    this._onDown = (e) => this._down(e);
    this._onMove = (e) => this._move(e);
    this._onUp = (e) => this._up(e);
    this._onLeave = () => {
      if (this.dragging) return;
      this.mouse = null;
      this._hoverAt(-1, -1, 0, 0, true);
    };

    this.ro = new ResizeObserver(() => this._resize());
    this.ro.observe(canvas);
    this._resize();

    canvas.addEventListener('pointerdown', this._onDown);
    canvas.addEventListener('pointermove', this._onMove);
    canvas.addEventListener('pointerup', this._onUp);
    canvas.addEventListener('pointercancel', this._onUp);
    canvas.addEventListener('pointerleave', this._onLeave);

    this.raf = requestAnimationFrame(this._tick);
  }

  /* ---------------------------------------------------------------- public */

  /** layers: [{ id, name, short, bytes, on, usable }] — any order. */
  setLayers(list) {
    const prev = new Map(this.layers.map((l) => [l.id, l]));
    const usable = list.filter((l) => l.usable && l.bytes > 0).sort((a, b) => b.bytes - a.bytes);
    const next = [];
    for (const src of usable) {
      const old = prev.get(src.id);
      if (old) {
        old.name = src.name;
        old.short = src.short || src.name;
        old.bytes = src.bytes;
        old.on = src.on;
        old.show = 1;
        next.push(old);
      } else {
        next.push({
          id: src.id, name: src.name, short: src.short || src.name, bytes: src.bytes, on: src.on, show: 0,
          val: 0, lift: 0, hover: 0, bright: 0, _px: null, _py: null, _rad: 0,
        });
      }
      prev.delete(src.id);
    }
    // layers that vanished on this scan fade out where they were, shedding debris
    for (const gone of prev.values()) {
      gone.show = 0;
      if (gone.val > 0.4 && gone._px !== null && !this.reduced) {
        this.debrisBurst(gone._px, gone._py, clamp(Math.round(10 + gone._rad * 0.16), 8, 34), gone.bright > 0.5);
      }
    }
    const fading = [...prev.values()];
    this.layers = [...next, ...fading];
    if (this.hoverId && !this.layers.some((l) => l.id === this.hoverId && l.show)) this._setHover(null);
  }

  setMode(mode) {
    this.mode = mode;
    if (mode === 'cleaning') this.cleanT = 0;
  }

  setView(view) {
    if (!['stack', 'blocks', 'ring'].includes(view) || view === this.view) return;
    this._savePitch();
    this.view = view;
    this.pitch = view === 'stack' ? this.pitchStack : this.pitchOrbit;
    this._setHover(null);
    this.vyaw += this.reduced ? 0 : 0.085; // a short kick so the new view swings into place
    this.ripple(0.7);
  }

  setExplode(on) { this.explode = on ? 1 : 0; }

  _savePitch() {
    if (this.view === 'stack') this.pitchStack = this.pitch;
    else this.pitchOrbit = this.pitch;
  }

  /** A soft ring that leaves the stack (after a clean or when a layer toggles). */
  ripple(strength = 1) {
    this.ripples.push({ t: 0, strength });
  }

  debrisBurst(x, y, count = 24, amber = true) {
    if (this.reduced) return;
    const base = amber ? AMBER : GRAPHITE_TOP;
    for (let i = 0; i < count; i += 1) {
      if (this.particles.length > 420) break;
      const a = Math.random() * TAU;
      const sp = 40 + Math.random() * 170;
      const life = 0.55 + Math.random() * 0.75;
      this.particles.push({
        x, y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp - 70 - Math.random() * 60,
        g: 380 + Math.random() * 160,
        life, max: life,
        size: 2 + Math.random() * 3.4,
        col: base,
        k: 0.75 + Math.random() * 0.5,
        rot: Math.random() * TAU,
        vr: (Math.random() - 0.5) * 12,
      });
    }
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.canvas.removeEventListener('pointerdown', this._onDown);
    this.canvas.removeEventListener('pointermove', this._onMove);
    this.canvas.removeEventListener('pointerup', this._onUp);
    this.canvas.removeEventListener('pointercancel', this._onUp);
    this.canvas.removeEventListener('pointerleave', this._onLeave);
  }

  /* ---------------------------------------------------------------- input */

  _pos(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  _down(e) {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    this.dragging = true;
    this.dragMoved = 0;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    this.canvas.classList.add('grabbing');
  }

  _move(e) {
    const p = this._pos(e);
    this.mouse = p;
    if (this.dragging) {
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.dragMoved += Math.abs(dx) + Math.abs(dy);
      this.yaw += dx * 0.011;
      this.vyaw = dx * 0.011;
      if (this.view === 'stack') this.pitch = clamp(this.pitch - dy * 0.0022, 0.28, 0.66);
      else this.pitch = clamp(this.pitch - dy * 0.0032, 0.3, 1.05);
      this._savePitch();
      return;
    }
    this._hoverAt(p.x, p.y, e.clientX, e.clientY);
  }

  _up(e) {
    if (this.dragging) {
      this.dragging = false;
      this.canvas.classList.remove('grabbing');
      try { this.canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      if (this.dragMoved < 5) {
        const p = this._pos(e);
        const hit = this._hit(p.x, p.y);
        if (hit && hit.show) this.onSelect(hit.id);
      }
    }
    if (e.pointerType !== 'mouse') {
      this.mouse = null;
      this._hoverAt(-1, -1, 0, 0, true);
    }
  }

  _setHover(id) {
    if (this.hoverId === id) return;
    this.hoverId = id;
    this.canvas.style.cursor = id ? 'pointer' : '';
  }

  _hoverAt(px, py, clientX, clientY, clear = false) {
    if (clear) {
      this._setHover(null);
      this.onHover(null, 0, 0);
      return;
    }
    const hit = this._hit(px, py);
    const id = hit && hit.show ? hit.id : null;
    this._setHover(id);
    const layer = id ? this.layers.find((l) => l.id === id) : null;
    this.onHover(layer, clientX, clientY);
  }

  _hit(x, y) {
    const g = this.geo;
    if (!g) return null;
    if (g.kind === 'stack') {
      for (let i = g.list.length - 1; i >= 0; i -= 1) {
        const s = g.list[i];
        if (s.layer.show < 0.4 || s.r < 2) continue;
        const cy = s.cyTop; // lift already applied in _layoutStack
        const nx = (x - g.cx) / s.r;
        const top = nx * nx + Math.pow((y - cy) / s.ry, 2) <= 1;
        const bottom = nx * nx + Math.pow((y - (cy + s.h)) / s.ry, 2) <= 1;
        const band = y >= cy && y <= cy + s.h && Math.abs(x - g.cx) <= s.r;
        if (top || bottom || band) return s.layer;
      }
      return null;
    }
    // boxes and ring: front-most first, test the visible face polygons
    const hits = g.hits || [];
    for (let i = hits.length - 1; i >= 0; i -= 1) {
      const h = hits[i];
      if (h.layer.show < 0.4) continue;
      for (const poly of h.polys) {
        if (pointInPoly(x, y, poly)) return h.layer;
      }
    }
    return null;
  }

  /* ---------------------------------------------------------------- frame */

  _resize() {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = Math.max(1, Math.round(r.width));
    this.h = Math.max(1, Math.round(r.height));
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
  }

  _tick(now) {
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const time = (now - this.t0) / 1000;

    // spin: auto when idle, coast with momentum after a drag
    if (!this.dragging) {
      this.yaw += this.vyaw;
      this.vyaw *= 0.94;
      if (Math.abs(this.vyaw) < 0.0004) this.vyaw = 0;
      if (!this.reduced && !this.mouse) this.yaw += dt * (this.view === 'stack' ? 0.16 : 0.13);
    }
    if (this.reduced) {
      this.pitch = this.view === 'stack' ? 0.46 : 0.62;
    }

    // ease explode
    this.ex += (this.explode - this.ex) * Math.min(1, dt * 6);

    // ease layer state
    for (const l of this.layers) {
      l.val += ((l.show ? 1 : 0) - l.val) * Math.min(1, dt * 7);
      const hovered = this.hoverId === l.id ? 1 : 0;
      l.hover += (hovered - l.hover) * Math.min(1, dt * 12);
      l.bright += ((l.on ? 1 : 0) - l.bright) * Math.min(1, dt * 8);
    }
    // drop layers that finished fading
    if (this.layers.some((l) => !l.show && l.val < 0.015)) {
      this.layers = this.layers.filter((l) => l.show || l.val >= 0.015);
    }
    for (const r of this.ripples) r.t += dt;
    this.ripples = this.ripples.filter((r) => r.t < 1.15);

    this._draw(time, dt);
    this.raf = requestAnimationFrame(this._tick);
  }

  _updateParticles(dt) {
    if (!this.particles.length) return;
    const alive = [];
    for (const p of this.particles) {
      p.life -= dt;
      if (p.life <= 0) continue;
      p.vy += p.g * dt;
      p.vx *= 1 - 1.2 * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.rot += p.vr * dt;
      alive.push(p);
    }
    this.particles = alive;
  }

  _drawParticles() {
    if (!this.particles.length) return;
    const { ctx } = this;
    for (const p of this.particles) {
      const a = clamp(p.life / p.max, 0, 1);
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = rgba(p.col, p.k, Math.min(1, a * 1.6));
      const s = p.size * (0.5 + a * 0.5);
      ctx.fillRect(-s / 2, -s / 2, s, s);
      ctx.restore();
    }
  }

  /* ---------------------------------------------------------------- stack view */

  _layoutStack() {
    const { w, h } = this;
    const cx = w * 0.5;
    const pitch = this.pitch;
    const sinP = Math.sin(pitch);
    const ex = this.ex;
    // the stack's front rim rests on a fixed floor line, clear of the caption strip;
    // tilting the view moves the pivot up/down so the rim stays put
    const maxR = Math.max(30, Math.min(w * 0.29, h * 0.32, 146));
    const baseY = h - 40 - maxR * sinP;
    const maxH = Math.max(60, baseY - 14);
    const shown = this.layers.filter((l) => l.show || l.val > 0.015);
    const maxBytes = Math.max(1, ...shown.map((l) => l.bytes));
    const gap = 15 * ex;
    // heights
    let sum = 0;
    for (const l of shown) {
      const share = Math.sqrt(l.bytes / maxBytes);
      l._raw = (11 + 26 * share) * easeOut(l.val);
      sum += l._raw;
    }
    const gaps = gap * Math.max(0, shown.length - 1);
    const k = sum > Math.max(10, maxH - gaps) ? Math.max(10, maxH - gaps) / sum : 1;
    const totalH = sum * k + gaps + maxR * sinP * 0.22;
    const bottom = baseY - Math.max(0, (maxH - totalH) * 0.3);
    const list = [];
    let y = bottom;
    shown.forEach((l, i) => {
      const share = Math.sqrt(l.bytes / maxBytes);
      // exploded view alternates wider and narrower discs so the gaps read clearly
      const widen = 1 + ex * (i % 2 ? 0.07 : -0.06);
      const r = maxR * (0.40 + 0.60 * share) * easeOut(l.val) * widen;
      const ry = r * sinP;
      const hh = l._raw * k;
      const lift = 9 * l.hover + 5 * ex * (i / Math.max(1, shown.length - 1));
      y -= hh;
      list.push({ layer: l, r, ry, h: hh, cyTop: y - lift, lift });
      y -= gap;
    });
    return { kind: 'stack', cx, baseY, pitch, sinP, maxR, maxH, list, bottom };
  }

  _drawStack(time, dt) {
    const { ctx, w, h } = this;
    if (w < 20 || h < 20) return;
    const g = this._layoutStack();
    this.geo = g;
    const { cx, baseY, sinP, maxR } = g;
    const scanning = this.mode === 'scanning';
    const cleaning = this.mode === 'cleaning';
    const dim = scanning ? 0.42 : 1;

    // pedestal shadow
    ctx.save();
    const ped = ctx.createRadialGradient(cx, baseY + 4, 4, cx, baseY + 4, maxR * 1.25);
    ped.addColorStop(0, 'rgba(0,0,0,0.55)');
    ped.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = ped;
    ctx.beginPath();
    ctx.ellipse(cx, baseY + 4, maxR * 1.25, maxR * 1.25 * sinP, 0, 0, TAU);
    ctx.fill();
    ctx.restore();

    // expanding rings (idle hint / scan sonar / clean ripple)
    if (scanning) this._drawSonar(time, cx, baseY, maxR, sinP);
    if (!scanning && !g.list.length) this._drawGhost(time, cx, baseY, maxR, sinP);
    for (const r of this.ripples) {
      const p = clamp(r.t / 1.15, 0, 1);
      const rad = maxR * (0.35 + 0.95 * easeOut(p));
      ctx.strokeStyle = rgba(AMBER, 1, (1 - p) * 0.55 * r.strength);
      ctx.lineWidth = 2 * (1 - p) + 0.5;
      ctx.beginPath();
      ctx.ellipse(cx, baseY - 6, rad, rad * sinP, 0, 0, TAU);
      ctx.stroke();
    }

    // sweeps while cleaning
    if (cleaning) {
      this.cleanT += dt;
      const hp = 0.5 - 0.5 * Math.cos(this.cleanT * 2.6);
      const topY = g.list.length ? g.list[g.list.length - 1].cyTop : g.bottom;
      const beamY = g.bottom - 20 - hp * (g.bottom - topY + 20);
      const bg = ctx.createLinearGradient(cx - maxR * 1.2, 0, cx + maxR * 1.2, 0);
      bg.addColorStop(0, 'rgba(255,178,74,0)');
      bg.addColorStop(0.5, 'rgba(255,196,110,0.22)');
      bg.addColorStop(1, 'rgba(255,178,74,0)');
      ctx.fillStyle = bg;
      ctx.fillRect(cx - maxR * 1.2, beamY - 5, maxR * 2.4, 10);
    }

    // the stack, bottom -> top
    ctx.save();
    ctx.globalAlpha = dim;
    for (const s of g.list) this._drawDisc(ctx, g, s, time, cleaning);
    ctx.restore();

    // scan wedge overlay
    if (scanning) this._drawSweep(time, cx, baseY, maxR, sinP);
  }

  _drawDisc(ctx, g, s, time, cleaning) {
    const { cx } = g;
    const l = s.layer;
    const { r, ry, h: hh } = s;
    if (r < 1.5) return;
    const cy = s.cyTop;
    const yaw = this.yaw;
    const on = l.bright; // 0 graphite -> 1 amber
    const sideBase = mix(GRAPHITE, AMBER, on);
    const topBase = mix(GRAPHITE_TOP, AMBER_TOP, on);
    const bright = 0.9 + 0.16 * l.hover;
    l._px = cx;
    l._py = cy + ry + hh * 0.5;
    l._rad = r;

    // ---- side band, faceted so the light travels round as the stack turns
    if (hh > 0.6) {
      const da = Math.PI / FACETS;
      const shimmer = cleaning && l.on ? (a) => Math.max(0, Math.sin(a * 3 + time * 7)) * 0.35 : null;
      for (let i = 0; i < FACETS; i += 1) {
        const a1 = i * da;
        const a2 = a1 + da;
        const am = (a1 + a2) / 2;
        const x1 = cx + r * Math.cos(a1);
        const y1 = cy + ry * Math.sin(a1);
        const x2 = cx + r * Math.cos(a2);
        const y2 = cy + ry * Math.sin(a2);
        // light sits to the upper left; the facet pattern is fixed to the disc, so yaw moves it
        let k = 0.50 + 0.46 * Math.cos(am + yaw - 2.25);
        k = clamp(k * bright, 0.22, 1.08);
        if (shimmer) k = clamp(k + shimmer(am + yaw), 0.2, 1.25);
        ctx.fillStyle = rgba(sideBase, k);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.lineTo(x2, y2 + hh);
        ctx.lineTo(x1, y1 + hh);
        ctx.closePath();
        ctx.fill();
        // hairline overlap hides anti-alias seams
        ctx.strokeStyle = ctx.fillStyle;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }

    // ---- top face
    ctx.fillStyle = rgba(topBase, bright);
    ctx.beginPath();
    ctx.ellipse(cx, cy, r, ry, 0, 0, TAU);
    ctx.fill();

    // groove rings
    ctx.strokeStyle = 'rgba(12,13,14,0.30)';
    ctx.lineWidth = 1;
    for (const rr of [0.58, 0.9]) {
      ctx.beginPath();
      ctx.ellipse(cx, cy, r * rr, ry * rr, 0, 0, TAU);
      ctx.stroke();
    }

    // tick marks fixed to the disc — the clearest sign that it is turning
    ctx.strokeStyle = on > 0.5 ? 'rgba(27,19,7,0.55)' : 'rgba(20,22,23,0.5)';
    ctx.lineWidth = 1.3;
    const ticks = 16;
    ctx.beginPath();
    for (let i = 0; i < ticks; i += 1) {
      const a = (i / ticks) * TAU + yaw;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      ctx.moveTo(cx + r * 0.72 * ca, cy + ry * 0.72 * sa);
      ctx.lineTo(cx + r * 0.86 * ca, cy + ry * 0.86 * sa);
    }
    ctx.stroke();

    // index notch
    const a = yaw;
    const nx = cx + r * 0.36 * Math.cos(a);
    const ny = cy + ry * 0.36 * Math.sin(a);
    ctx.fillStyle = on > 0.5 ? 'rgba(27,19,7,0.8)' : 'rgba(12,13,14,0.75)';
    ctx.beginPath();
    ctx.ellipse(nx, ny, Math.max(1.6, r * 0.055), Math.max(1.1, ry * 0.055), 0, 0, TAU);
    ctx.fill();

    // rim line on the top edge
    ctx.strokeStyle = on > 0.5 ? 'rgba(255,240,214,0.40)' : 'rgba(233,230,223,0.14)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.ellipse(cx, cy, r, ry, 0, 0, TAU);
    ctx.stroke();

    // ---- nameplate on the top face
    if (r > 46 && ry > 13 && l.val > 0.6) {
      const fs = clamp(r * 0.125, 8.5, 12);
      ctx.save();
      ctx.font = `600 ${fs.toFixed(1)}px Bahnschrift, "Segoe UI", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const label = shortLabel(l.short, Math.floor((r * 1.5) / (fs * 0.62)));
      const ty = cy + ry * 0.40;
      ctx.fillStyle = on > 0.5 ? 'rgba(27,19,7,0.84)' : 'rgba(12,13,14,0.7)';
      const tw = ctx.measureText(label).width;
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(cx - tw / 2 - 4, ty - fs * 0.72, tw + 8, fs * 1.44, 2) : ctx.rect(cx - tw / 2 - 4, ty - fs * 0.72, tw + 8, fs * 1.44);
      ctx.fill();
      ctx.fillStyle = on > 0.5 ? 'rgba(255,243,222,0.95)' : 'rgba(233,230,223,0.72)';
      ctx.fillText(label, cx, ty + 0.5);
      ctx.restore();
    }
  }

  _drawGhost(time, cx, baseY, maxR, sinP) {
    const { ctx } = this;
    ctx.save();
    ctx.strokeStyle = 'rgba(233,230,223,0.10)';
    ctx.setLineDash([4, 6]);
    ctx.lineWidth = 1;
    for (let i = 0; i < 4; i += 1) {
      const r = maxR * (0.92 - i * 0.16);
      const y = baseY - 6 - i * 14 - (this.reduced ? 0 : Math.sin(time * 1.2 + i * 0.6) * 1.5);
      ctx.beginPath();
      ctx.ellipse(cx, y, r, r * sinP, 0, 0, TAU);
      ctx.stroke();
    }
    ctx.restore();
  }

  _drawSonar(time, cx, baseY, maxR, sinP) {
    const { ctx } = this;
    ctx.save();
    for (let j = 0; j < 3; j += 1) {
      const p = ((time * 0.55 + j / 3) % 1 + 1) % 1;
      const r = maxR * (0.25 + 0.95 * p);
      ctx.strokeStyle = rgba(AMBER, 1, (1 - p) * 0.4);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.ellipse(cx, baseY - 6, r, r * sinP, 0, 0, TAU);
      ctx.stroke();
    }
    ctx.restore();
  }

  _drawSweep(time, cx, baseY, maxR, sinP) {
    const { ctx } = this;
    const cy = baseY - 6;
    const head = (time * 2.3) % TAU;
    ctx.save();
    for (let k = 0; k < 14; k += 1) {
      const a = head - k * 0.055;
      ctx.strokeStyle = rgba(AMBER, 1, (1 - k / 14) * 0.5);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + maxR * 1.18 * Math.cos(a), cy + maxR * 1.18 * sinP * Math.sin(a));
      ctx.stroke();
    }
    const hx = cx + maxR * 1.18 * Math.cos(head);
    const hy = cy + maxR * 1.18 * sinP * Math.sin(head);
    ctx.fillStyle = rgba(AMBER, 1, 0.9);
    ctx.beginPath();
    ctx.arc(hx, hy, 2.4, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  /* ---------------------------------------------------------------- blocks & ring views */

  _makeCam(yaw, pitch, cx, cy) {
    const cs = Math.cos(yaw);
    const sn = Math.sin(yaw);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    const project = (x, y, z) => {
      const x1 = x * cs - z * sn;
      const z1 = x * sn + z * cs;
      const d = z1 * cp + y * sp;
      const k = FOCAL / (FOCAL - d);
      return { x: cx + x1 * k, y: cy + (z1 * sp - y * cp) * k, d };
    };
    const normal = (n) => {
      const nx1 = n[0] * cs - n[2] * sn;
      const nz1 = n[0] * sn + n[2] * cs;
      return [nx1, n[1] * cp - nz1 * sp, nz1 * cp + n[1] * sp];
    };
    return { project, normal };
  }

  /** World-space boxes for the current view. Returns { boxes, foot } where foot is the floor radius. */
  _worldBoxes(k, cx, cy) {
    const shown = this.layers.filter((l) => l.show || l.val > 0.015);
    const n = shown.length;
    const maxBytes = Math.max(1, ...shown.map((l) => l.bytes));
    const ex = this.ex;
    const boxes = [];
    if (!n) return { boxes, foot: 150 * k };
    if (this.view === 'blocks') {
      const cols = n <= 4 ? n : n <= 6 ? 3 : n <= 9 ? 3 : 4;
      const rows = Math.ceil(n / cols);
      const sx = 94 * k * (1 + 0.34 * ex);
      const sz = 94 * k * (1 + 0.34 * ex);
      const bw = 46 * k;
      const foot = Math.hypot((cols * sx) / 2, (rows * sz) / 2) + bw * 0.5;
      shown.forEach((l, i) => {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const inRow = row === rows - 1 ? n - row * cols : cols;
        const x = (col - (inRow - 1) / 2) * sx;
        const z = (row - (rows - 1) / 2) * sz;
        const grow = easeOut(l.val);
        const bh = (24 + 150 * Math.pow(l.bytes / maxBytes, 0.6)) * k * grow;
        const y0 = 12 * k * ex + 7 * k * l.hover;
        boxes.push({
          layer: l, i,
          center: [x, y0 + bh / 2, z],
          ax: [bw / 2, 0, 0], ay: [0, bh / 2, 0], az: [0, 0, bw / 2],
        });
      });
      return { boxes, foot: foot * 1.16 };
    }
    // ring
    const R = (112 + 40 * ex) * k;
    const thick = 24 * k;
    const width = Math.max(16 * k, ((TAU * R) / n) * (0.6 - 0.08 * ex));
    const foot = R + thick / 2 + width * 0.45;
    shown.forEach((l, i) => {
      const a = (i / n) * TAU - Math.PI / 2 + 0.2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const grow = easeOut(l.val);
      const bh = (24 + 140 * Math.pow(l.bytes / maxBytes, 0.6)) * k * grow;
      const y0 = 12 * k * ex + 7 * k * l.hover;
      boxes.push({
        layer: l, i,
        center: [ca * R, y0 + bh / 2, sa * R],
        ax: [ca * thick / 2, 0, sa * thick / 2],   // radial thickness
        ay: [0, bh / 2, 0],                         // height
        az: [-sa * width / 2, 0, ca * width / 2],   // tangential width
      });
    });
    return { boxes, foot };
  }

  _layoutBoxes() {
    const { w, h } = this;
    const k0 = clamp(Math.min(w / 430, h / 340), 0.5, 1.12);
    let cx = w * 0.5;
    let cy = h * 0.6;
    let k = k0;
    const bounds = (cam, boxes, foot) => {
      let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
      const add = (x, y, z) => {
        const p = cam.project(x, y, z);
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      };
      for (const b of boxes) {
        for (let s = 0; s < 8; s += 1) {
          const sx = (s & 1) ? 1 : -1;
          const sy = (s & 2) ? 1 : -1;
          const sz = (s & 4) ? 1 : -1;
          add(
            b.center[0] + b.ax[0] * sx + b.ay[0] * sy + b.az[0] * sz,
            b.center[1] + b.ax[1] * sx + b.ay[1] * sy + b.az[1] * sz,
            b.center[2] + b.ax[2] * sx + b.ay[2] * sy + b.az[2] * sz,
          );
        }
      }
      for (let i = 0; i < 24; i += 1) {
        const a = (i / 24) * TAU;
        add(Math.cos(a) * foot, 0, Math.sin(a) * foot);
      }
      if (!isFinite(minX)) return null;
      return { minX, maxX, minY, maxY };
    };
    // pass 1: measure, shrink to fit
    let cam = this._makeCam(this.yaw, this.pitch, cx, cy);
    let world = this._worldBoxes(k, cx, cy);
    let bb = bounds(cam, world.boxes, world.foot);
    if (bb) {
      const bw = bb.maxX - bb.minX;
      const bh = bb.maxY - bb.minY;
      const fit = Math.min((w - 24) / Math.max(1, bw), (h - 48) / Math.max(1, bh), 1.25);
      if (Math.abs(fit - 1) > 0.02) {
        k *= clamp(fit * 0.97, 0.35, 1.25);
        cam = this._makeCam(this.yaw, this.pitch, cx, cy);
        world = this._worldBoxes(k, cx, cy);
        bb = bounds(cam, world.boxes, world.foot);
      }
      if (bb) {
        const dx = (w - (bb.maxX + bb.minX)) / 2;
        const dy = (h - 30 - (bb.maxY + bb.minY)) / 2;
        cx += dx;
        cy += clamp(dy, -h * 0.4, h * 0.4);
        cam = this._makeCam(this.yaw, this.pitch, cx, cy);
      }
    }
    return { kind: 'boxes', cam, cx, cy, k, boxes: world.boxes, foot: world.foot, hits: [] };
  }

  _drawBoxes(time, dt) {
    const { ctx, w, h } = this;
    if (w < 20 || h < 20) return;
    const g = this._layoutBoxes();
    this.geo = g;
    const { cam } = g;
    const scanning = this.mode === 'scanning';
    const cleaning = this.mode === 'cleaning';
    const shown = g.boxes;
    const lw = (v) => normalLight(cam, v);

    // ---- floor plate: a turned square grid that follows the camera
    ctx.save();
    const fy = 0;
    const R = g.foot * 1.08;
    // soft ground shadow
    const c0 = cam.project(0, fy, 0);
    const rg = ctx.createRadialGradient(c0.x, c0.y, 4, c0.x, c0.y, R * 1.15);
    rg.addColorStop(0, 'rgba(0,0,0,0.42)');
    rg.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = rg;
    ctx.beginPath();
    this._worldRing(cam, R * 1.12, fy, 0, Math.PI * 2, 48);
    ctx.fill();
    ctx.strokeStyle = 'rgba(233,230,223,0.09)';
    ctx.lineWidth = 1;
    const gs = clamp(Math.round(R / 3 / 12) * 12, 24, 64);
    ctx.beginPath();
    for (let v = -Math.ceil(R / gs) * gs; v <= R; v += gs) {
      const a = cam.project(v, fy, -R);
      const b = cam.project(v, fy, R);
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      const c = cam.project(-R, fy, v);
      const d = cam.project(R, fy, v);
      ctx.moveTo(c.x, c.y);
      ctx.lineTo(d.x, d.y);
    }
    ctx.stroke();
    // plate outline
    ctx.strokeStyle = 'rgba(233,230,223,0.16)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    this._worldRing(cam, R, fy, 0, Math.PI * 2, 56);
    ctx.stroke();
    // amber ticks on the plate rim
    ctx.strokeStyle = rgba(AMBER, 1, 0.38);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = 0; i < 36; i += 1) {
      const a = (i / 36) * TAU;
      const p1 = cam.project(Math.cos(a) * R * 1.02, fy, Math.sin(a) * R * 1.02);
      const p2 = cam.project(Math.cos(a) * R * 1.07, fy, Math.sin(a) * R * 1.07);
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
    }
    ctx.stroke();
    ctx.restore();

    // ripples run along the plate
    for (const r of this.ripples) {
      const p = clamp(r.t / 1.15, 0, 1);
      ctx.strokeStyle = rgba(AMBER, 1, (1 - p) * 0.55 * r.strength);
      ctx.lineWidth = 2 * (1 - p) + 0.5;
      ctx.beginPath();
      this._worldRing(cam, R * (0.3 + 0.9 * easeOut(p)), fy + 2, 0, Math.PI * 2, 48);
      ctx.stroke();
    }
    if (scanning) {
      for (let j = 0; j < 3; j += 1) {
        const p = ((time * 0.55 + j / 3) % 1 + 1) % 1;
        ctx.strokeStyle = rgba(AMBER, 1, (1 - p) * 0.4);
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        this._worldRing(cam, R * (0.2 + 0.9 * p), fy + 2, 0, Math.PI * 2, 48);
        ctx.stroke();
      }
    }
    if (cleaning) {
      ctx.fillStyle = rgba(AMBER, 1, 0.06 + 0.05 * Math.sin(time * 5));
      ctx.beginPath();
      this._worldRing(cam, R, fy + 2, 0, Math.PI * 2, 48);
      ctx.fill();
    }

    // ---- boxes: far to near
    const order = shown.map((b) => ({ b, d: cam.project(b.center[0], b.center[1], b.center[2]).d }))
      .sort((a, b2) => a.d - b2.d);
    g.hits = [];
    const labels = [];
    const dim = scanning ? 0.45 : 1;
    for (const { b } of order) {
      const l = b.layer;
      const on = l.bright;
      const sideBase = mix(GRAPHITE, AMBER, on);
      const topBase = mix(GRAPHITE_TOP, AMBER_TOP, on);
      let bright = (0.88 + 0.2 * l.hover) * dim;
      if (cleaning && l.on) bright += Math.max(0, Math.sin(time * 8 + b.i * 1.3)) * 0.14;
      const cs = [];
      for (let s = 0; s < 8; s += 1) {
        const sx = (s & 1) ? 1 : -1;
        const sy = (s & 2) ? 1 : -1;
        const sz = (s & 4) ? 1 : -1;
        cs.push(cam.project(
          b.center[0] + b.ax[0] * sx + b.ay[0] * sy + b.az[0] * sz,
          b.center[1] + b.ax[1] * sx + b.ay[1] * sy + b.az[1] * sz,
          b.center[2] + b.ax[2] * sx + b.ay[2] * sy + b.az[2] * sz,
        ));
      }
      const polys = [];
      let topPoly = null;
      for (const f of FACE_DEFS) {
        const nv = lw(f.n === 'ax' ? b.ax : f.n === 'nax' ? [-b.ax[0], -b.ax[1], -b.ax[2]]
          : f.n === 'ay' ? b.ay : f.n === 'az' ? b.az : [-b.az[0], -b.az[1], -b.az[2]]);
        if (nv[2] <= 0.0001) continue; // facing away
        const pts = f.idx.map((i) => [cs[i].x, cs[i].y]);
        const lum = clamp(0.42 + 0.64 * Math.max(0, nv[0] * -0.45 + nv[1] * 0.75 + nv[2] * 0.6), 0.18, 1.25);
        const base = f.n === 'ay' ? topBase : sideBase;
        ctx.fillStyle = rgba(base, lum * bright);
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i][0], pts[i][1]);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = ctx.fillStyle;
        ctx.lineWidth = 0.8;
        ctx.stroke();
        polys.push(pts);
        if (f.n === 'ay') topPoly = pts;
      }
      // amber edge along the top rim when the category is picked
      if (topPoly && on > 0.05) {
        ctx.strokeStyle = `rgba(255,236,205,${(0.55 * on * dim).toFixed(3)})`;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(topPoly[0][0], topPoly[0][1]);
        for (let i = 1; i < topPoly.length; i += 1) ctx.lineTo(topPoly[i][0], topPoly[i][1]);
        ctx.closePath();
        ctx.stroke();
      }
      g.hits.push({ layer: l, polys });
      // remember an anchor above the box for its label
      const topMid = cam.project(b.center[0], b.center[1] + b.ay[1], b.center[2]);
      const corners = cs.map((p) => p.y);
      const topY = Math.min(...corners);
      labels.push({ l, x: topMid.x, y: topY - 9, d: topMid.d, on: l.bright, hover: l.hover });
      l._px = topMid.x;
      l._py = topMid.y;
      l._rad = clamp(Math.abs(cs[1].x - cs[0].x), 10, 90);
    }

    // ---- labels, far to near so nearer plates sit on top
    labels.sort((a, b) => a.d - b.d);
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const t of labels) {
      if (t.l.val < 0.55 && t.l.show) continue;
      const fs = 9.5 + t.hover;
      ctx.font = `600 ${fs.toFixed(1)}px Bahnschrift, "Segoe UI", sans-serif`;
      const text = shortLabel(t.l.short, 10);
      const tw = ctx.measureText(text).width;
      const px = t.x;
      const py = clamp(t.y, 8, h - 20);
      ctx.fillStyle = t.on > 0.5 ? 'rgba(27,19,7,0.86)' : 'rgba(12,13,14,0.74)';
      ctx.beginPath();
      roundRect(ctx, px - tw / 2 - 4, py - fs * 0.74, tw + 8, fs * 1.48, 2);
      ctx.fill();
      ctx.fillStyle = t.on > 0.5 ? 'rgba(255,243,222,0.96)' : 'rgba(226,223,216,0.78)';
      ctx.fillText(text, px, py + 0.5);
    }
    ctx.restore();
  }

  _worldRing(cam, radius, y, a0, a1, seg) {
    const { ctx } = this;
    for (let i = 0; i <= seg; i += 1) {
      const a = a0 + ((a1 - a0) * i) / seg;
      const p = cam.project(Math.cos(a) * radius, y, Math.sin(a) * radius);
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    }
  }

  _draw(time, dt) {
    const { ctx, w, h, dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    this._updateParticles(dt);
    if (w >= 20 && h >= 20) {
      if (this.view === 'stack') this._drawStack(time, dt);
      else this._drawBoxes(time, dt);
    }
    this._drawParticles();
  }
}

/* ---------------------------------------------------------------- helpers */

function shortLabel(text, max) {
  const s = String(text || '').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(2, max - 1)).trimEnd()}…`;
}

function roundRect(ctx, x, y, w, h, r) {
  if (ctx.roundRect) { ctx.roundRect(x, y, w, h, r); return; }
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.lineTo(x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.lineTo(x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.lineTo(x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.closePath();
}

/** View-space normal for a world-space (half-extent) vector; +z means facing the viewer. */
function normalLight(cam, v) {
  const n = cam.normal(v);
  const len = Math.hypot(n[0], n[1], n[2]) || 1;
  return [n[0] / len, n[1] / len, n[2] / len];
}
