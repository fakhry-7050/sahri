// Sound, odometer and small shared helpers for the cleaner page. No assets, no libraries.

const SOUND_KEY = 'sahri.cleaner.sound';

/* ------------------------------------------------------------------ sound engine */
// Every sound is synthesised on the fly with WebAudio: two oscillators, a noise buffer and a gain envelope.

export class Sfx {
  constructor() {
    this.enabled = true;
    try { this.enabled = localStorage.getItem(SOUND_KEY) !== '0'; } catch { /* private mode */ }
    this.ctx = null;
    this.master = null;
    this.noiseBuf = null;
    this.shredNodes = null;
    this.lastHover = 0;
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    try { localStorage.setItem(SOUND_KEY, this.enabled ? '1' : '0'); } catch { /* ignore */ }
    if (!this.enabled) this.stopShred();
  }

  /** Call from a user gesture: browsers only allow audio after one. */
  resume() {
    if (!this.enabled) return;
    if (!this.ctx) this._init();
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
  }

  _init() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      this.ctx = new AC();
      const comp = this.ctx.createDynamicsCompressor ? this.ctx.createDynamicsCompressor() : null;
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.5;
      if (comp) {
        comp.threshold.value = -18;
        comp.ratio.value = 6;
        this.master.connect(comp);
        comp.connect(this.ctx.destination);
      } else {
        this.master.connect(this.ctx.destination);
      }
      const len = Math.floor(this.ctx.sampleRate * 0.8);
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i += 1) data[i] = Math.random() * 2 - 1;
      this.noiseBuf = buf;
    } catch {
      this.ctx = null;
    }
  }

  _ready() {
    return this.enabled && this.ctx && this.ctx.state !== 'closed';
  }

  _tone({ f = 440, f2 = 0, type = 'sine', dur = 0.08, vol = 0.12, at = 0, attack = 0.004 }) {
    if (!this._ready()) return;
    try {
      const t0 = this.ctx.currentTime + at;
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(f, t0);
      if (f2) osc.frequency.exponentialRampToValueAtTime(Math.max(20, f2), t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t0 + attack);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g);
      g.connect(this.master);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    } catch { /* audio is a nicety, never a failure */ }
  }

  _noise({ dur = 0.05, vol = 0.1, at = 0, freq = 1800, q = 0.8, type = 'bandpass' }) {
    if (!this._ready() || !this.noiseBuf) return;
    try {
      const t0 = this.ctx.currentTime + at;
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuf;
      src.loop = true;
      const flt = this.ctx.createBiquadFilter();
      flt.type = type;
      flt.frequency.value = freq;
      flt.Q.value = q;
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(vol, t0);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      src.connect(flt);
      flt.connect(g);
      g.connect(this.master);
      src.start(t0, Math.random() * 0.5);
      src.stop(t0 + dur + 0.02);
    } catch { /* ignore */ }
  }

  /* ---- the vocabulary ---- */
  tick() { this._tone({ f: 1500, f2: 900, dur: 0.03, vol: 0.07 }); }
  hover() {
    const now = performance.now();
    if (now - this.lastHover < 55) return;
    this.lastHover = now;
    this._tone({ f: 1900, f2: 1700, dur: 0.018, vol: 0.022, type: 'triangle' });
  }
  toggle(on = true) {
    this._tone({ f: on ? 520 : 760, f2: on ? 780 : 520, dur: 0.07, vol: 0.11, type: 'triangle' });
    this._noise({ dur: 0.025, vol: 0.08, freq: 3200 });
  }
  click() {
    this._tone({ f: 2400, f2: 1300, dur: 0.028, vol: 0.1, type: 'square' });
    this._noise({ dur: 0.02, vol: 0.07, freq: 4200 });
  }
  denied() {
    this._tone({ f: 190, f2: 150, dur: 0.12, vol: 0.14, type: 'square' });
    this._tone({ f: 150, f2: 120, dur: 0.15, vol: 0.12, type: 'square', at: 0.12 });
  }
  arm(on = true) {
    if (on) {
      this._tone({ f: 300, f2: 620, dur: 0.16, vol: 0.13, type: 'sawtooth' });
      this._noise({ dur: 0.05, vol: 0.1, freq: 1400, q: 1.4 });
    } else {
      this._tone({ f: 520, f2: 220, dur: 0.14, vol: 0.11, type: 'sawtooth' });
    }
  }
  preset() {
    [440, 550, 660, 880].forEach((f, i) => this._tone({ f, f2: f * 1.02, dur: 0.05, vol: 0.09, type: 'triangle', at: i * 0.05 }));
  }
  scanStart() {
    this._tone({ f: 170, f2: 760, dur: 0.4, vol: 0.1, type: 'sine' });
    this._tone({ f: 340, f2: 1520, dur: 0.4, vol: 0.04, type: 'triangle' });
    this._noise({ dur: 0.35, vol: 0.05, freq: 900, q: 2, type: 'bandpass' });
  }
  scanStop() {
    this._tone({ f: 680, f2: 170, dur: 0.32, vol: 0.1, type: 'sine' });
  }
  stamp() {
    this._tone({ f: 110, f2: 48, dur: 0.16, vol: 0.26, type: 'sine' });
    this._noise({ dur: 0.07, vol: 0.14, freq: 700, q: 0.6, type: 'lowpass' });
  }
  drumroll() {
    for (let i = 0; i < 16; i += 1) {
      const at = 0.38 * (1 - Math.pow(1 - i / 16, 1.6));
      this._noise({ dur: 0.03, vol: 0.05 + i * 0.004, freq: 900 + i * 40, q: 0.7, at });
    }
  }
  coin() {
    this._tone({ f: 988, dur: 0.07, vol: 0.12, type: 'square' });
    this._tone({ f: 1319, dur: 0.22, vol: 0.12, type: 'square', at: 0.07 });
  }
  switch() {
    this._noise({ dur: 0.03, vol: 0.12, freq: 2600, q: 0.7 });
    this._tone({ f: 880, f2: 660, dur: 0.04, vol: 0.08, type: 'square', at: 0.01 });
  }
  open() {
    this._tone({ f: 280, f2: 520, dur: 0.11, vol: 0.09, type: 'sine' });
  }
  close() {
    this._tone({ f: 520, f2: 280, dur: 0.1, vol: 0.08, type: 'sine' });
  }
  thunk() {
    this._tone({ f: 78, f2: 42, dur: 0.18, vol: 0.24, type: 'sine' });
    this._noise({ dur: 0.04, vol: 0.09, freq: 500, q: 0.5, type: 'lowpass' });
  }

  /** Shredder: band-passed noise with a fast flutter, played while cleaning. */
  startShred() {
    if (!this._ready() || !this.noiseBuf || this.shredNodes) return;
    try {
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuf;
      src.loop = true;
      const flt = this.ctx.createBiquadFilter();
      flt.type = 'bandpass';
      flt.frequency.value = 1300;
      flt.Q.value = 0.7;
      const g = this.ctx.createGain();
      g.gain.value = 0.0001;
      g.gain.exponentialRampToValueAtTime(0.085, this.ctx.currentTime + 0.12);
      const lfo = this.ctx.createOscillator();
      lfo.frequency.value = 17;
      const lfoGain = this.ctx.createGain();
      lfoGain.gain.value = 0.03;
      lfo.connect(lfoGain);
      lfoGain.connect(g.gain);
      src.connect(flt);
      flt.connect(g);
      g.connect(this.master);
      src.start();
      lfo.start();
      this.shredNodes = { src, lfo, g };
    } catch { this.shredNodes = null; }
  }

  stopShred() {
    const n = this.shredNodes;
    this.shredNodes = null;
    if (!n || !this.ctx) return;
    try {
      const t = this.ctx.currentTime;
      n.g.gain.cancelScheduledValues(t);
      n.g.gain.setValueAtTime(Math.max(0.0001, n.g.gain.value), t);
      n.g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
      n.src.stop(t + 0.16);
      n.lfo.stop(t + 0.16);
    } catch { /* ignore */ }
  }
}

/* ------------------------------------------------------------------ odometer */

const UNIT_STEPS = [
  { unit: 'TB', mult: 1024 ** 4 },
  { unit: 'GB', mult: 1024 ** 3 },
  { unit: 'MB', mult: 1024 ** 2 },
  { unit: 'KB', mult: 1024 },
];

/**
 * Rolling digit reels. The unit is picked once from the scan total so reels only roll while the
 * value changes; a single continuous value drives every column like a mechanical counter.
 */
export class Odometer {
  constructor(el) {
    this.el = el;
    this.reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.unit = null;
    this.decimals = 2;
    this.intDigits = 2;
    this.cols = [];
    this.cur = 0;
    this.target = 0;
    this.raf = 0;
    this.mode = 'text';
    this.t0 = 0;
    this.tickBound = this._tick.bind(this);
  }

  /** Choose the unit from the total scan size so the reels keep the same width all session. */
  setUnit(bytes) {
    const total = Math.max(0, bytes || 0);
    const step = UNIT_STEPS.find((s) => total >= s.mult) || UNIT_STEPS[UNIT_STEPS.length - 1];
    const value = total / step.mult;
    let intDigits = 2;
    let decimals = 2;
    if (step.unit === 'GB' && value >= 100) { intDigits = 3; decimals = 1; }
    else if (step.unit === 'TB') { intDigits = 1; decimals = 2; }
    else if (value >= 100) { intDigits = 3; decimals = 1; }
    if (unitChanged(this, step.unit, intDigits, decimals)) {
      this.unit = step.unit;
      this.intDigits = intDigits;
      this.decimals = decimals;
      this._build();
    }
  }

  _build() {
    this.el.classList.remove('is-text');
    this.el.classList.add('is-reels');
    const html = [];
    for (let i = this.intDigits - 1; i >= 0; i -= 1) html.push(this._colHtml(i));
    if (this.decimals > 0) html.push('<span class="odo-sep" aria-hidden="true">.</span>');
    for (let i = 1; i <= this.decimals; i += 1) html.push(this._colHtml(-i));
    html.push(`<span class="odo-unit">${this.unit}</span>`);
    this.el.innerHTML = html.join('');
    this.cols = [...this.el.querySelectorAll('.odo-col')].map((node) => ({
      node,
      reel: node.querySelector('.odo-reel'),
      place: Number(node.dataset.place),
      last: -1,
    }));
    this.mode = 'reels';
  }

  _colHtml(place) {
    let cells = '';
    for (let d = 0; d < 11; d += 1) cells += `<span>${d % 10}</span>`;
    return `<span class="odo-col" data-place="${place}"><span class="odo-reel">${cells}</span></span>`;
  }

  /** Show plain text (for "Scanning…" and errors). */
  setText(text) {
    this.mode = 'text';
    cancelAnimationFrame(this.raf);
    this.el.classList.remove('is-reels');
    this.el.classList.add('is-text');
    this.el.innerHTML = `<span class="odo-text">${text}</span>`;
  }

  /** Roll to a byte value. */
  set(bytes, animate = true) {
    const next = Math.max(0, bytes || 0);
    if (!this.unit) this.setUnit(Math.max(next, 1));
    if (this.mode !== 'reels') this._build();
    const mult = (UNIT_STEPS.find((s) => s.unit === this.unit) || UNIT_STEPS[1]).mult;
    this.target = next / mult;
    cancelAnimationFrame(this.raf);
    if (!animate || this.reduced) {
      this.cur = this.target;
      this._apply(this.cur, true);
      return;
    }
    this.from = this.cur;
    this.t0 = performance.now();
    this.dur = 1050;
    this.raf = requestAnimationFrame(this.tickBound);
  }

  _tick(now) {
    const p = Math.min(1, (now - this.t0) / this.dur);
    const e = 1 - Math.pow(1 - p, 3);
    this.cur = this.from + (this.target - this.from) * e;
    // while rolling, reels sit at their mechanical position (e.g. 4.4 means halfway between 4 and 5);
    // on the last frame they snap so the counter always rests on crisp digits
    this._apply(this.cur, p >= 1);
    if (p < 1) this.raf = requestAnimationFrame(this.tickBound);
  }

  _apply(value, snap = false) {
    const max = 10 ** this.intDigits;
    const live = Math.max(0, value);
    // display value with the rounding of the least significant reel already baked in
    const v = Math.max(0, Math.round(live * 10 ** this.decimals) / 10 ** this.decimals);
    for (const c of this.cols) {
      const p = c.place;
      const pos = snap
        ? Math.floor(v * 10 ** -p + 1e-9) % 10
        : ((live * 10 ** -p) % 10 + 10) % 10;
      const r = Math.round(pos * 1000) / 1000;
      if (r !== c.last) {
        c.last = r;
        c.reel.style.transform = `translateY(${(-r).toFixed(3)}em)`;
      }
      if (p >= 1) {
        const leading = v < 10 ** p;
        c.node.classList.toggle('is-zero', leading);
      }
    }
    // keep aria in the loop cheap: only when the integer part changes
    const whole = Math.floor(value * 10 ** this.decimals);
    if (whole !== this._lastWhole) {
      this._lastWhole = whole;
      const fixed = value.toFixed(this.decimals);
      this.el.setAttribute('aria-label', `${fixed} ${this.unit}`);
      // clamp visual overflow past the widest value
      this.el.classList.toggle('is-over', value >= max);
    }
  }

  destroy() { cancelAnimationFrame(this.raf); }
}

function unitChanged(odo, unit, intDigits, decimals) {
  return odo.unit !== unit || odo.intDigits !== intDigits || odo.decimals !== decimals;
}

/* ------------------------------------------------------------------ time helpers */

export function relTime(tsSeconds) {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - tsSeconds));
  if (s < 45) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${Math.max(1, m)} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  if (d === 1) return 'yesterday';
  if (d < 30) return `${d} days ago`;
  const mo = Math.floor(d / 30);
  return mo < 12 ? `${mo} mo ago` : `${Math.floor(mo / 12)} y ago`;
}

export function sinceLabel(tsSeconds) {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - tsSeconds));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}
