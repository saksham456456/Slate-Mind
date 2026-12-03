/* ═══════════════════════════════════════════════════════════════
   whiteboard.js — SlateMind v2.3
   Vector-replay resize/fullscreen, pre-draw height expansion,
   wrapped headings/equations/emphasize, theme-safe diagrams, HiDPI PNG
   ═══════════════════════════════════════════════════════════════ */
'use strict';

const CHALK = {
  white:'#f0ece0', yellow:'#f4d03f', green:'#58d68d',
  pink:'#f1948a',  blue:'#85c1e9',   orange:'#f0a500',
  red:'#ef4444',
};

function getChalk(colorKey) {
  const isLight = window.STATE?.boardTheme === 'whiteboard';
  if (isLight) {
    const lightMap = {
      white: '#0f172a',
      yellow: '#b45309',
      green: '#047857',
      pink: '#be123c',
      blue: '#0369a1',
      orange: '#c2410c',
      red: '#b91c1c',
    };
    return lightMap[colorKey] || colorKey;
  }
  return CHALK[colorKey] || colorKey;
}
const SPEED = {
  slow:   {char:40, line:26},
  normal: {char:18, line:12},
  fast:   {char:4,  line:2 },
  instant:{char:0,  line:0 },
};
const FC = '"Caveat", cursive';
const FM = '"Share Tech Mono", monospace';
const FS = { heading:36, text:21, bullet:20, equation:23, emphasize:23, label:15, checkpoint:19 };

class Whiteboard {
  constructor(id) {
    this.canvas = document.getElementById(id);
    this.ctx    = this.canvas.getContext('2d');
    this.wrap   = document.getElementById('canvasScrollWrap');

    this._speed   = 'normal';
    this._paused  = false;
    this._writing = false;
    this._abort   = false;
    this._blockAbort = false;
    this._silent  = false;
    this._renderId = 0;
    this._committedBlocks = [];
    this._lastCssW = 0;
    this._resizeRaf = 0;
    this._replayId = 0;
    this._replayQueue = Promise.resolve();

    // Virtual coordinate space
    this.VW     = 880;
    this.margin = 44;
    this.maxW   = this.VW - this.margin * 2;
    this.lineH  = 36;

    // Drawing cursor — persists across lesson + follow-ups
    this.cx = this.margin;
    this.cy = 52;

    this._onBlockDone = null;
    this._onAllDone   = null;

    this._resize();
    const onViewportChange = () => this._resize();
    window.addEventListener('resize', onViewportChange);
    document.addEventListener('fullscreenchange', onViewportChange);
    if (typeof ResizeObserver !== 'undefined' && this.wrap) {
      this._ro = new ResizeObserver(() => setTimeout(onViewportChange, 0));
      this._ro.observe(this.wrap);
    }
  }

  /* ── Public API ─────────────────────────────────────────── */

  setSpeed(s)  { this._speed  = SPEED[s] ? s : 'normal'; }
  setPaused(v) { this._paused = v; }
  isWriting()  { return this._writing; }
  redraw()     { if (!this._writing && this._committedBlocks.length) this._replayBlocksSync(this._committedBlocks); }

  /** Resolves chalk color dynamically based on active board theme */
  _chalk(name) {
    if (!name) return getChalk('white');
    if (CHALK[name]) return getChalk(name);
    for (const [key, val] of Object.entries(CHALK)) {
      if (val.toLowerCase() === String(name).toLowerCase()) return getChalk(key);
    }
    return name;
  }

  /** Full clear — resets cursor and committed block history */
  clear() {
    this._renderId++;
    this._abort      = true;
    this._blockAbort = true;
    this._writing    = false;
    this._committedBlocks = [];
    this.cx = this.margin;
    this.cy = 52;
    this._setCanvasVH(580, true);
    this._clearCanvas();
    if (this.wrap) this.wrap.scrollTop = 0;
  }

  /** Render a new lesson from the top */
  async renderLesson(blocks, opts = {}) {
    this._renderId++;
    const currentId   = this._renderId;
    this._abort       = false;
    this._blockAbort  = false;
    this._writing     = true;
    this._committedBlocks = [];
    this._onBlockDone = opts.onBlockDone || null;
    this._onAllDone   = opts.onAllDone   || null;

    // Ensure canvas has valid dimensions even if constructed while hidden
    this._resize(true);
    this.cx = this.margin;
    this.cy = 52;
    this._ensureHeight(160);

    await this._runBlocks(blocks || [], currentId);

    if (this._renderId === currentId) {
      this._writing = false;
      if (!this._abort && this._onAllDone) this._onAllDone();
    }
  }

  /**
   * Append follow-up blocks BELOW existing lesson content.
   * cy is intentionally NOT reset — continues where lesson ended.
   */
  async appendBlocks(blocks, opts = {}) {
    const currentId   = this._renderId;
    this._abort       = false;
    this._blockAbort  = false;
    this._writing     = true;
    this._onBlockDone = opts.onBlockDone || null;
    this._onAllDone   = opts.onAllDone   || null;

    this._resize(true);
    const sep = { type: '__separator' };
    await this._drawBlockResilient(sep, currentId, false);
    if (!this._abort && this._renderId === currentId) {
      this._committedBlocks.push(sep);
    }

    await this._runBlocks(blocks || [], currentId);

    if (this._renderId === currentId) {
      this._writing = false;
      if (!this._abort && this._onAllDone) this._onAllDone();
    }
  }

  async _runBlocks(blocks, currentId) {
    for (let i = 0; i < blocks.length; i++) {
      if (this._abort || this._renderId !== currentId) break;
      await this._waitResume();
      if (this._abort || this._renderId !== currentId) break;

      await this._drawBlockResilient(blocks[i], currentId, true);
      if (this._abort || this._renderId !== currentId) break;

      this._committedBlocks.push(blocks[i]);
      this._ensureHeight(140);
      if (this._onBlockDone) this._onBlockDone(i, blocks[i]);
    }
  }

  /**
   * Draws a single block; if a viewport resize/fullscreen interrupts it mid-animation,
   * waits for the vector replay of prior blocks to settle and restarts this block cleanly.
   */
  async _drawBlockResilient(block, currentId) {
    while (!this._abort && this._renderId === currentId) {
      const replayAtStart = this._replayId;
      this._blockAbort = false;
      await this._block(block);
      if (this._abort || this._renderId !== currentId) return;
      if (!this._blockAbort && this._replayId === replayAtStart) return;
      // Interrupted by resize/fullscreen — loop and re-draw cleanly at the new scale
    }
  }

  /* ── Canvas height management ───────────────────────────── */

  /** Expand canvas if cy + extraVirtualH is approaching the bottom, then scroll */
  _ensureHeight(extraVirtualH = 140) {
    const s           = this._scale();
    const dpr         = window.devicePixelRatio || 1;
    const currentCssH = parseFloat(this.canvas.style.height) || (this.canvas.height / dpr);
    const needPx      = (this.cy + extraVirtualH) * s;
    if (needPx > currentCssH) {
      this._setCanvasVH(this.cy + Math.max(320, extraVirtualH + 120));
    }
    if (!this._silent) this._scrollFollow();
  }

  /** Set canvas to virtualH virtual units tall, preserving drawn content */
  _setCanvasVH(virtualH, allowShrink = false) {
    const dpr    = window.devicePixelRatio || 1;
    const s      = this._scale();
    const cssH   = Math.ceil(virtualH * s);
    const physH  = Math.ceil(cssH * dpr);
    if (!allowShrink && physH <= this.canvas.height) return;

    const tmp = document.createElement('canvas');
    tmp.width  = this.canvas.width;
    tmp.height = this.canvas.height;
    if (this.canvas.width && this.canvas.height && !allowShrink) {
      tmp.getContext('2d').drawImage(this.canvas, 0, 0);
    }

    this.canvas.height       = physH;
    this.canvas.style.height = cssH + 'px';

    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (tmp.width && tmp.height && !allowShrink) {
      this.ctx.drawImage(tmp, 0, 0);
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /** Smoothly scroll so the current writing position stays visible */
  _scrollFollow() {
    if (!this.wrap || window.STATE?.autoScroll === false) return;
    const s = this._scale();
    const targetPx = Math.max(0, (this.cy - 100) * s);
    this.wrap.scrollTo({ top: targetPx, behavior: 'smooth' });
  }

  /* ── Block dispatcher ───────────────────────────────────── */

  async _block(b) {
    if (!b || !b.type) return;
    switch (b.type) {
      case '__separator':
        this.cy += 20;
        this._ensureHeight(80);
        this._drawSeparator();
        this.cy += 28;
        return;
      case 'heading':    return this._heading(b);
      case 'text':       return this._text(b);
      case 'bullet':     return this._bullet(b);
      case 'equation':   return this._equation(b);
      case 'emphasize':  return this._emphasize(b);
      case 'diagram':    return this._diagram(b);
      case 'checkpoint': return this._checkpoint(b);
      case 'erase':      return this._eraseArea(b);
    }
  }

  /* ── Erase Block (Module 1: visible chalk eraser wipe) ── */
  async _eraseArea(b) {
    if (!this._silent && window.playEraserSound) window.playEraserSound();
    const s = this._scale(), ctx = this.ctx;
    const wipeH = Math.max(40, (b.height || 100)) * s;
    const targetY = (b.y !== undefined ? b.y : Math.max(0, this.cy - wipeH / s)) * s;
    const steps = (this._silent || SPEED[this._speed].char === 0) ? 1 : 14;
    for (let i = 0; i < steps; i++) {
      if (this._abort || this._blockAbort) return;
      if (!this._silent) await this._waitResume();
      const currentY = targetY + (i / steps) * wipeH;
      ctx.save();
      ctx.clearRect(0, currentY, this.canvas.width, (wipeH / steps) + 4 * s);
      ctx.restore();
      if (!this._silent) await this._delay(18);
    }
    if (b.resetCursor !== false) {
      this.cy = targetY / s;
    }
  }

  /* ── Heading ─────────────────────────────────────────────── */
  async _heading(b) {
    this.cy += 10;
    const lines = this._wrap(b.text, FS.heading, this.maxW, FC, true);
    const stepY = FS.heading + 10;
    this._ensureHeight(lines.length * stepY + 40);

    for (const line of lines) {
      if (this._abort || this._blockAbort) return;
      if (!this._silent) await this._waitResume();
      const p = this._write(line, this.cx, this.cy, {
        font: `bold ${FS.heading}px ${FC}`, size: FS.heading, color: this._chalk('yellow'), glow: true,
      });
      if (!this._silent) await p;
      this.cy += stepY;
    }

    if (this._abort || this._blockAbort) return;
    const s = this._scale(), ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = this._chalk('yellow');
    ctx.lineWidth   = 2 * s;
    ctx.globalAlpha = 0.25;
    ctx.beginPath();
    ctx.moveTo(this.cx * s, (this.cy - 2) * s);
    ctx.lineTo((this.cx + this.maxW) * s, (this.cy - 2) * s);
    ctx.stroke();
    ctx.restore();
    this.cy += 10;
  }

  /* ── Text ─────────────────────────────────────────────────── */
  async _text(b) {
    this.cy += 6;
    const lines = this._wrap(b.text, FS.text, this.maxW, FC, false);
    this._ensureHeight(lines.length * this.lineH + 40);
    for (const line of lines) {
      if (this._abort || this._blockAbort) return;
      if (!this._silent) await this._waitResume();
      const p = this._write(line, this.cx, this.cy, {
        font: `${FS.text}px ${FC}`, size: FS.text, color: this._chalk('white'),
      });
      if (!this._silent) await p;
      this.cy += this.lineH;
    }
    this.cy += 8;
  }

  /* ── Bullet ─────────────────────────────────────────────── */
  async _bullet(b) {
    this.cy += 6;
    for (const item of (b.items || [])) {
      if (this._abort || this._blockAbort) return;
      if (!this._silent) await this._waitResume();
      const lines = this._wrap(item, FS.bullet, this.maxW - 22, FC, false);
      this._ensureHeight(lines.length * this.lineH + 40);

      const s = this._scale(), ctx = this.ctx;
      ctx.save();
      ctx.fillStyle   = this._chalk('green');
      ctx.globalAlpha = 0.88;
      ctx.beginPath();
      ctx.arc((this.cx + 5) * s, (this.cy + 10) * s, 5 * s, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      for (let li = 0; li < lines.length; li++) {
        if (this._abort || this._blockAbort) return;
        const p = this._write(lines[li], this.cx + 21, this.cy, {
          font: `${FS.bullet}px ${FC}`, size: FS.bullet, color: this._chalk('white'),
        });
        if (!this._silent) await p;
        if (li < lines.length - 1) this.cy += this.lineH - 4;
      }
      this.cy += this.lineH + 2;
    }
    this.cy += 6;
  }

  /* ── Equation ────────────────────────────────────────────── */
  async _equation(b) {
    this.cy += 12;
    const lines = this._wrap(b.text, FS.equation, this.maxW - 24, FM, false);
    const lineStep = FS.equation + 10;
    const boxH = Math.max(52, lines.length * lineStep + 18);
    this._ensureHeight(boxH + 40);

    const s = this._scale(), ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = this._chalk('green');
    ctx.lineWidth   = 1.5 * s;
    ctx.globalAlpha = 0.38;
    ctx.setLineDash([5 * s, 5 * s]);
    ctx.beginPath();
    if (ctx.roundRect) {
      ctx.roundRect((this.cx - 12) * s, (this.cy - 10) * s, (this.maxW + 24) * s, boxH * s, 7 * s);
    } else {
      ctx.rect((this.cx - 12) * s, (this.cy - 10) * s, (this.maxW + 24) * s, boxH * s);
    }
    ctx.stroke();
    ctx.restore();

    for (let i = 0; i < lines.length; i++) {
      if (this._abort || this._blockAbort) return;
      const p = this._write(lines[i], this.cx + 12, this.cy + 8 + i * lineStep, {
        font: `${FS.equation}px ${FM}`, size: FS.equation, color: this._chalk('green'), glow: true,
      });
      if (!this._silent) await p;
    }
    this.cy += boxH + 10;
  }

  /* ── Emphasize ───────────────────────────────────────────── */
  async _emphasize(b) {
    this.cy += 10;
    const lines = this._wrap(b.text, FS.emphasize, this.maxW - 16, FC, true);
    const lineStep = FS.emphasize + 10;
    const totalH = lines.length * lineStep;
    this._ensureHeight(totalH + 44);

    const startY = this.cy;
    let maxLineW = 0;
    for (let i = 0; i < lines.length; i++) {
      if (this._abort || this._blockAbort) return;
      if (!this._silent) await this._waitResume();
      const p = this._write(lines[i], this.cx, this.cy, {
        font: `bold ${FS.emphasize}px ${FC}`, size: FS.emphasize, color: this._chalk('pink'), glow: true,
      });
      if (!this._silent) await p;
      maxLineW = Math.max(maxLineW, this._measure(lines[i], FS.emphasize, true));
      this.cy += lineStep;
    }

    if (this._abort || this._blockAbort) return;
    const s = this._scale(), ctx = this.ctx;
    const style = b.style || 'underline';
    if (!this._silent) await this._delay(70);

    ctx.save();
    ctx.strokeStyle = this._chalk('pink');
    ctx.lineWidth   = 2.5 * s;
    ctx.globalAlpha = 0.72;

    if (style === 'underline') {
      const uy = (this.cy - 4) * s;
      const p = this._strokePts(ctx, [
        [this.cx * s, uy],
        [Math.min(this.cx + maxLineW + 14, this.cx + this.maxW) * s, uy],
      ]);
      if (!this._silent) await p;
    } else if (style === 'circle') {
      const boxW = Math.min(maxLineW, this.maxW - 16) * s;
      const cx2 = this.cx * s + boxW / 2;
      const cy2 = (startY + totalH / 2 - 4) * s;
      const p = this._ellipse(ctx, cx2, cy2, boxW / 2 + 16 * s, (totalH / 2 + 8) * s);
      if (!this._silent) await p;
    } else if (style === 'box') {
      const boxW = Math.min(maxLineW + 16, this.maxW) * s;
      const p = this._rect(ctx, (this.cx - 8) * s, (startY - 4) * s, boxW, (totalH + 8) * s, 6 * s);
      if (!this._silent) await p;
    }
    ctx.restore();
    this.cy += 14;
  }

  /* ── Checkpoint ──────────────────────────────────────────── */
  async _checkpoint(b) {
    this.cy += 12;
    this._ensureHeight(80);
    const s = this._scale(), ctx = this.ctx;
    ctx.save();
    ctx.font      = `${24 * s}px serif`;
    ctx.fillStyle = this._chalk('orange');
    ctx.globalAlpha = 0.9;
    ctx.fillText('⚑', this.cx * s, (this.cy + 20) * s);
    ctx.restore();

    const p = this._write('Checkpoint — Think about it!', this.cx + 34, this.cy, {
      font: `bold ${FS.checkpoint}px ${FC}`, size: FS.checkpoint, color: this._chalk('orange'),
    });
    if (!this._silent) await p;
    this.cy += 30;
    if (!this._silent) {
      await this._delay(500);
      if (!this._abort && !this._blockAbort && b.question) {
        window.dispatchEvent(new CustomEvent('wb:checkpoint', {
          detail: { question: b.question, hint: b.hint || '' },
        }));
      }
    }
    this.cy += 8;
  }

  /* ── Diagram ─────────────────────────────────────────────── */
  async _diagram(b) {
    if (!b.shapes?.length) return;
    this.cy += 14;
    let maxY = 0;
    for (const sh of b.shapes) {
      maxY = Math.max(maxY, (sh.y || 0) + (sh.h || 60));
      if (Array.isArray(sh.from) && sh.from[1] != null) maxY = Math.max(maxY, sh.from[1] + 20);
      if (Array.isArray(sh.to) && sh.to[1] != null) maxY = Math.max(maxY, sh.to[1] + 20);
    }
    this._ensureHeight(maxY + 60);

    const s = this._scale(), ctx = this.ctx, oy = this.cy;
    for (const sh of b.shapes) {
      if (this._abort || this._blockAbort) return;
      if (!this._silent) await this._waitResume();
      const p = this._shape(ctx, sh, s, oy);
      if (!this._silent) await p;
    }

    this.cy = oy + maxY + 28;
  }

  async _shape(ctx, sh, s, oy) {
    const kind = sh.kind || 'box';
    const x = sh.x || 50, y = oy + (sh.y || 20), w = sh.w || 120, h = sh.h || 52;
    const label = sh.label || '';
    const isLight = window.STATE?.boardTheme === 'whiteboard';

    ctx.save();
    ctx.strokeStyle = this._chalk('blue');
    ctx.fillStyle   = isLight ? 'rgba(3,105,161,0.06)' : 'rgba(133,193,233,0.055)';
    ctx.lineWidth   = 2.2 * s;
    ctx.globalAlpha = 0.9;

    if (kind === 'box' || kind === 'rect') {
      const p = this._rect(ctx, x * s, y * s, w * s, h * s, 6 * s);
      if (!this._silent) await p;
      ctx.fill();
    } else if (kind === 'circle') {
      const p = this._ellipse(ctx, (x + w/2)*s, (y + h/2)*s, (w/2)*s, (h/2)*s);
      if (!this._silent) await p;
      ctx.fill();
    } else if (kind === 'triangle') {
      const p = this._strokePts(ctx, [[(x+w/2)*s,y*s],[(x+w)*s,(y+h)*s],[x*s,(y+h)*s],[(x+w/2)*s,y*s]]);
      if (!this._silent) await p;
    } else if (kind === 'arrow') {
      const fr = sh.from?.length >= 2 ? sh.from : [x, y + h/2];
      const to = sh.to?.length >= 2 ? sh.to : [x + w, y + h/2];
      const p = this._strokePts(ctx, [[fr[0]*s,(oy+fr[1])*s],[to[0]*s,(oy+to[1])*s]]);
      if (!this._silent) await p;
      this._arrowHead(ctx, fr[0]*s,(oy+fr[1])*s, to[0]*s,(oy+to[1])*s, 12*s);
    } else if (kind === 'line') {
      const fr = sh.from?.length >= 2 ? sh.from : [x, y];
      const to = sh.to?.length >= 2 ? sh.to : [x + w, y + h];
      const p = this._strokePts(ctx, [[fr[0]*s,(oy+fr[1])*s],[to[0]*s,(oy+to[1])*s]]);
      if (!this._silent) await p;
    } else if (kind === 'table') {
      const rows = sh.rows || 2, cols = sh.cols || 2;
      const rh = h / rows, cw = w / cols;
      const p = this._rect(ctx, x * s, y * s, w * s, h * s, 4 * s);
      if (!this._silent) await p;
      for (let r = 1; r < rows; r++) {
        const pr = this._strokePts(ctx, [[x * s, (y + r * rh) * s], [(x + w) * s, (y + r * rh) * s]]);
        if (!this._silent) await pr;
      }
      for (let c = 1; c < cols; c++) {
        const pc = this._strokePts(ctx, [[(x + c * cw) * s, y * s], [(x + c * cw) * s, (y + h) * s]]);
        if (!this._silent) await pc;
      }
    } else if (kind === 'numberline') {
      const midY = y + h / 2;
      const p = this._strokePts(ctx, [[x * s, midY * s], [(x + w) * s, midY * s]]);
      if (!this._silent) await p;
      this._arrowHead(ctx, (x + w - 10) * s, midY * s, (x + w) * s, midY * s, 8 * s);
      const ticks = sh.ticks || 5;
      for (let ti = 0; ti < ticks; ti++) {
        const tx = x + (ti / Math.max(1, ticks - 1)) * (w - 20) + 10;
        const pt = this._strokePts(ctx, [[tx * s, (midY - 8) * s], [tx * s, (midY + 8) * s]]);
        if (!this._silent) await pt;
      }
    }

    if (label && !this._abort && !this._blockAbort) {
      const lx = (kind==='arrow')
        ? ((sh.from?.[0] ?? x) + (sh.to?.[0] ?? (x + w))) / 2
        : x + w/2;
      const ly = (kind==='arrow')
        ? oy + ((sh.from?.[1] ?? y) + (sh.to?.[1] ?? y)) / 2 - 10
        : y + h/2;
      ctx.save();
      ctx.font        = `bold ${FS.label * s}px ${FC}`;
      ctx.fillStyle   = this._chalk('white');
      ctx.textAlign   = 'center';
      ctx.globalAlpha = 0.92;
      ctx.fillText(label, lx * s, (ly + 6) * s);
      ctx.restore();
    }
    ctx.restore();
    if (!this._silent) await this._delay(70);
  }

  /* ── Core text renderer ─────────────────────────────────── */
  async _write(text, x, y, opts = {}) {
    const str = String(text || '');
    if (!str) return;
    const ctx      = this.ctx;
    const s        = this._scale();
    const font     = opts.font  || `${FS.text}px ${FC}`;
    const fontSize = opts.size  || FS.text;
    const color    = opts.color || this._chalk('white');
    const delay    = this._silent ? 0 : SPEED[this._speed].char;
    const clearH   = Math.ceil(fontSize * 1.38) * s;

    ctx.save();
    ctx.font         = font;
    ctx.textBaseline = 'top';
    ctx.textAlign    = 'left';
    if (opts.glow) { ctx.shadowColor = color; ctx.shadowBlur = 3 * s; }

    if (delay > 0) {
      let drawn = '';
      for (let i = 0; i < str.length; i++) {
        if (this._abort || this._blockAbort) { ctx.restore(); return; }
        await this._waitResume();
        if (this._abort || this._blockAbort) { ctx.restore(); return; }
        drawn += str[i];

        if (i % 2 === 0 && str[i] !== ' ' && window.playChalkSound && !this._silent) {
          window.playChalkSound();
        }

        const mw = ctx.measureText(str).width + 6 * s;
        ctx.clearRect((x - 2) * s, (y - 2) * s, mw, clearH);
        ctx.globalAlpha = 0.88 + Math.random() * 0.12;
        ctx.fillStyle   = color;
        const jx = (Math.random() - 0.5) * 0.45;
        const jy = (Math.random() - 0.5) * 0.45;
        ctx.fillText(drawn, (x + jx) * s, (y + jy) * s);

        if (Math.random() < 0.28) {
          ctx.save();
          ctx.fillStyle = color;
          ctx.globalAlpha = 0.16 + Math.random() * 0.32;
          const curCharW = ctx.measureText(drawn).width;
          const px = (x * s) + curCharW + (Math.random() - 0.5) * 10 * s;
          const py = (y + fontSize * 0.45) * s + Math.random() * (fontSize * 0.55) * s;
          const pRadius = (0.5 + Math.random() * 1.2) * s;
          ctx.beginPath();
          ctx.arc(px, py, pRadius, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }

        await this._delay(delay + Math.random() * 6 - 3);
      }
    }

    if (this._abort || this._blockAbort) { ctx.restore(); return; }
    const mw = ctx.measureText(str).width + 6 * s;
    ctx.clearRect((x - 2) * s, (y - 2) * s, mw, clearH);
    ctx.globalAlpha = 0.92;
    ctx.fillStyle   = color;
    ctx.fillText(str, x * s, y * s);
    ctx.restore();

    if (delay > 0) await this._delay(SPEED[this._speed].line);
  }

  /* ── Stroke helpers ─────────────────────────────────────── */
  async _strokePts(ctx, pts) {
    if (pts.length < 2) return;
    const spd = this._silent ? SPEED.instant : SPEED[this._speed];
    ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) {
      const [x0,y0]=pts[i-1], [x1,y1]=pts[i];
      const dist  = Math.hypot(x1-x0, y1-y0);
      const steps = spd.char===0 ? 1 : Math.max(1, Math.floor(dist/3));
      for (let j = 1; j <= steps; j++) {
        if (this._abort || this._blockAbort) return;
        if (spd.char > 0) await this._waitResume();
        if (this._abort || this._blockAbort) return;
        const t = j/steps;
        ctx.lineTo(x0+(x1-x0)*t, y0+(y1-y0)*t);
        ctx.stroke();
        if (j % 6 === 0 && window.playChalkSound && spd.char > 0 && !this._silent) {
          window.playChalkSound();
        }
        if (spd.char > 0) await this._delay(spd.char/5);
      }
    }
  }

  async _rect(ctx, x, y, w, h, r=0) {
    const pts = r > 0
      ? this._roundPts(x,y,w,h,r)
      : [[x,y],[x+w,y],[x+w,y+h],[x,y+h],[x,y]];
    const p = this._strokePts(ctx, pts);
    if (!this._silent) await p;
  }

  async _ellipse(ctx, cx, cy, rx, ry) {
    const spd = this._silent ? SPEED.instant : SPEED[this._speed];
    const steps = spd.char===0 ? 1 : 64;
    ctx.beginPath();
    for (let i = 0; i <= steps; i++) {
      if (this._abort || this._blockAbort) return;
      if (spd.char > 0) await this._waitResume();
      if (this._abort || this._blockAbort) return;
      const a = (i/steps)*Math.PI*2;
      const px = cx+rx*Math.cos(a), py = cy+ry*Math.sin(a);
      i===0 ? ctx.moveTo(px,py) : ctx.lineTo(px,py);
      ctx.stroke();
      if (spd.char>0) await this._delay(spd.char/4);
    }
  }

  _roundPts(x,y,w,h,r) {
    const pts=[], steps=8;
    [[x+r,y+r,Math.PI,Math.PI*1.5],[x+w-r,y+r,Math.PI*1.5,Math.PI*2],
     [x+w-r,y+h-r,0,Math.PI*.5],[x+r,y+h-r,Math.PI*.5,Math.PI]]
    .forEach(([cx,cy,a0,a1])=>{
      for(let i=0;i<=steps;i++){const a=a0+(a1-a0)*(i/steps);pts.push([cx+r*Math.cos(a),cy+r*Math.sin(a)]);}
    });
    pts.push(pts[0]); return pts;
  }

  _arrowHead(ctx, x1, y1, x2, y2, size) {
    const a = Math.atan2(y2-y1, x2-x1);
    ctx.save(); ctx.fillStyle=this._chalk('blue'); ctx.globalAlpha=0.85;
    ctx.beginPath(); ctx.moveTo(x2,y2);
    ctx.lineTo(x2-size*Math.cos(a-Math.PI/6), y2-size*Math.sin(a-Math.PI/6));
    ctx.lineTo(x2-size*Math.cos(a+Math.PI/6), y2-size*Math.sin(a+Math.PI/6));
    ctx.closePath(); ctx.fill(); ctx.restore();
  }

  /* ── Separator ──────────────────────────────────────────── */
  _drawSeparator() {
    const ctx=this.ctx, s=this._scale();
    const isLight = window.STATE?.boardTheme === 'whiteboard';
    ctx.save();
    ctx.strokeStyle = isLight ? 'rgba(15,23,42,0.16)' : 'rgba(240,236,224,0.16)';
    ctx.lineWidth=1*s; ctx.setLineDash([7*s,9*s]);
    ctx.beginPath();
    ctx.moveTo(this.cx*s, this.cy*s);
    ctx.lineTo((this.cx+this.maxW)*s, this.cy*s);
    ctx.stroke(); ctx.restore();
  }

  /* ── Canvas / resize / fullscreen vector replay ─────────── */
  _scheduleResize() {
    this._resize();
  }

  _resize(syncOnly = false) {
    const canvas = this.canvas;
    const wrap   = this.wrap || canvas.parentElement;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const dpr  = window.devicePixelRatio || 1;
    const w    = Math.floor(rect.width);
    if (!w) return;
    const visH = Math.max(400, Math.floor(rect.height));

    const newPhysW = Math.round(w * dpr);
    const widthChanged = canvas.width > 0 && canvas.width !== newPhysW;
    const currentCssH = parseFloat(canvas.style.height) || visH;
    const newCssH = widthChanged ? visH : Math.max(currentCssH, visH);
    const newPhysH = Math.round(newCssH * dpr);
    this._lastCssW = w;

    if (canvas.width === newPhysW && canvas.height === newPhysH) return;

    if (syncOnly || (!widthChanged && !this._committedBlocks.length && !this._writing)) {
      canvas.width       = newPhysW;
      canvas.height      = newPhysH;
      canvas.style.width  = w + 'px';
      canvas.style.height = newCssH + 'px';
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return;
    }

    // Width changed (or resize during active render): interrupt active block and replay cleanly
    this._replayId++;
    if (this._writing) this._blockAbort = true;

    canvas.width       = newPhysW;
    canvas.height      = newPhysH;
    canvas.style.width  = w + 'px';
    canvas.style.height = newCssH + 'px';
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const snapshot = this._committedBlocks.slice();
    this._replayBlocksSync(snapshot);
  }

  _replayBlocksSync(blocks) {
    if (this._abort) return;
    const prevSilent = this._silent;
    const prevBlockAbort = this._blockAbort;
    this._silent = true;
    this._blockAbort = false;
    this.cx = this.margin;
    this.cy = 52;
    this._clearCanvas();
    this._ensureHeight(160);

    for (const blk of blocks) {
      if (this._abort) break;
      this._block(blk);
    }

    this._blockAbort = prevBlockAbort;
    this._silent = prevSilent;
  }

  _scale() {
    const dpr = window.devicePixelRatio || 1;
    if (this.canvas.width > 0 && this._lastCssW > 0) {
      return Math.max(0.3, (this.canvas.width / dpr) / this.VW);
    }
    const wrap = this.wrap || this.canvas.parentElement;
    const w = wrap ? wrap.getBoundingClientRect().width : (this.canvas.clientWidth || this.VW);
    return Math.max(0.3, (w || this.VW) / this.VW);
  }

  _clearCanvas() {
    const dpr = window.devicePixelRatio || 1;
    this.ctx.save();
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.restore();
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /* ── Text helpers ───────────────────────────────────────── */
  _measure(text, size, bold = false, fontFamily = FC) {
    const ctx=this.ctx; ctx.save();
    ctx.font=`${bold?'bold ':''}${size}px ${fontFamily}`;
    const w=ctx.measureText(text).width/this._scale();
    ctx.restore(); return w;
  }

  _wrap(text, size, maxW, fontFamily = FC, bold = false) {
    const ctx = this.ctx, s = this._scale();
    ctx.save(); ctx.font = `${bold?'bold ':''}${size}px ${fontFamily}`;
    const paragraphs = String(text || '').split(/\r?\n/);
    const lines = [];
    for (const para of paragraphs) {
      if (!para.trim()) {
        lines.push('');
        continue;
      }
      const words = para.split(/\s+/);
      let line = '';
      for (const word of words) {
        const test = line ? line + ' ' + word : word;
        if (ctx.measureText(test).width / s > maxW && line) {
          lines.push(line);
          line = word;
        } else {
          line = test;
        }
      }
      if (line) lines.push(line);
    }
    ctx.restore();
    return lines.length ? lines : [''];
  }

  /* ── Save image — full blackboard (background + chalk) ─── */

  /** Row (physical px) just below the lowest drawn chalk pixel; 0 if board is empty */
  _contentBottom() {
    const c = this.canvas;
    if (!c.width || !c.height) return 0;
    let data;
    try { data = this.ctx.getImageData(0, 0, c.width, c.height).data; }
    catch { return c.height; }
    const w = c.width;
    for (let y = c.height - 1; y >= 0; y--) {
      const row = y * w * 4;
      for (let x = 0; x < w; x++) {
        if (data[row + x * 4 + 3] > 12) return Math.min(c.height, y + 1);
      }
    }
    return 0;
  }

  /** Build the finished picture: blackboard + chalk + wooden frame + tray */
  _composeImage() {
    const src = this.canvas;
    const physPerVirtual = src.width / this.VW; // physical px per virtual unit (includes DPR)
    const px  = v => Math.round(v * physPerVirtual);

    const frame = px(10);
    const trayH = px(27);
    const boardW = src.width;

    const bottom = this._contentBottom();
    const minH   = Math.round(boardW * 0.5);
    const boardH = Math.min(src.height, Math.max(minH, bottom + px(40)));

    const out = document.createElement('canvas');
    out.width  = boardW + frame * 2;
    out.height = boardH + trayH + frame * 2;
    const ctx = out.getContext('2d');

    const bx = frame, by = frame;

    // 1. Wooden frame
    ctx.fillStyle = '#3d2b1f';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.strokeStyle = '#2a1f14';
    ctx.lineWidth = px(3);
    ctx.strokeRect(px(1.5), px(1.5), out.width - px(3), out.height - px(3));

    // 2. Board surface + soft light patches (matches current board theme)
    const themeBgMap = {
      classic: '#1a3a2a',
      slate: '#111418',
      whiteboard: '#f8fafc',
      neon: '#050f1a',
      sunset: '#1a0f00'
    };
    ctx.fillStyle = themeBgMap[window.STATE?.boardTheme] || '#1a3a2a';
    ctx.fillRect(bx, by, boardW, boardH);
    const patch = (cx, cy, a) => {
      const g = ctx.createRadialGradient(bx + boardW*cx, by + boardH*cy, 0,
                                         bx + boardW*cx, by + boardH*cy, boardW*0.5);
      g.addColorStop(0, `rgba(255,255,255,${a})`);
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g; ctx.fillRect(bx, by, boardW, boardH);
    };
    patch(0.2, 0.2, 0.03);
    patch(0.8, 0.8, 0.02);

    // 3. Inner vignette
    const vg = ctx.createRadialGradient(
      bx + boardW/2, by + boardH/2, Math.min(boardW, boardH) * 0.35,
      bx + boardW/2, by + boardH/2, Math.max(boardW, boardH) * 0.75);
    vg.addColorStop(0, 'rgba(0,0,0,0)');
    vg.addColorStop(1, 'rgba(0,0,0,0.38)');
    ctx.fillStyle = vg;
    ctx.fillRect(bx, by, boardW, boardH);

    // 4. Chalk content
    ctx.drawImage(src, 0, 0, boardW, boardH, bx, by, boardW, boardH);

    // 5. Chalk tray
    const ty = by + boardH;
    const tg = ctx.createLinearGradient(0, ty, 0, ty + trayH);
    tg.addColorStop(0, '#3d2b1f'); tg.addColorStop(1, '#2d1f12');
    ctx.fillStyle = tg;
    ctx.fillRect(bx, ty, boardW, trayH);
    ctx.fillStyle = '#4a3520';
    ctx.fillRect(bx, ty, boardW, px(2));

    // 6. Chalk sticks in the tray
    const sticks = [['#f0ece0','#d4cfbe'],['#f4d03f','#d4aa20'],['#58d68d','#27ae60'],
                    ['#f1948a','#c0392b'],['#85c1e9','#2980b9']];
    const sw = px(30), sh = px(9), sy = ty + Math.round((trayH - sh) / 2);
    ctx.save(); ctx.globalAlpha = 0.7;
    sticks.forEach(([c1, c2], i) => {
      const x = bx + px(14) + i * (sw + px(7));
      const g = ctx.createLinearGradient(x, 0, x + sw, 0);
      g.addColorStop(0, c1); g.addColorStop(1, c2);
      ctx.fillStyle = g;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, sy, sw, sh, px(5));
      else ctx.rect(x, sy, sw, sh);
      ctx.fill();
    });
    ctx.restore();

    // 7. Brand mark in the tray
    ctx.save();
    ctx.font = `${px(15)}px ${FC}`;
    ctx.fillStyle = 'rgba(240,236,224,0.55)';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText('SlateMind', bx + boardW - px(14), ty + trayH / 2);
    ctx.restore();

    return out;
  }

  saveAsImage(title) {
    let out;
    try { out = this._composeImage(); }
    catch (e) { console.error('[saveAsImage] compose failed, saving raw canvas', e); out = this.canvas; }

    const slug = String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
                   .replace(/^-+|-+$/g, '').slice(0, 30) || 'lesson';
    const name = `slatemind-${slug}-${Date.now()}.png`;

    const download = (href, revoke) => {
      const a = document.createElement('a');
      a.href = href; a.download = name;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      if (revoke) setTimeout(() => URL.revokeObjectURL(href), 1500);
    };
    if (out.toBlob) {
      out.toBlob(blob => {
        if (blob) download(URL.createObjectURL(blob), true);
        else download(out.toDataURL('image/png'), false);
      }, 'image/png');
    } else {
      download(out.toDataURL('image/png'), false);
    }
  }

  /* ── Async helpers ──────────────────────────────────────── */
  _delay(ms) {
    if (ms<=0) return Promise.resolve();
    return new Promise(resolve=>{
      const start=performance.now();
      const tick=()=>{
        if(this._abort||this._blockAbort||performance.now()-start>=ms){resolve();return;}
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }

  async _waitResume() {
    while(this._paused&&!this._abort&&!this._blockAbort) await this._delay(80);
  }
}

window.Whiteboard = Whiteboard;
