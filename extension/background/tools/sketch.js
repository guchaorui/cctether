// The picture that careful mode gives instead of a screenshot (SPEC §5.2): drawn anew from words that
// may be handed over and from boxes. No pixel of it comes from the page, so nothing can be in it that
// was overlooked, such as a picture with a key in it or text that shines through.

import { spans } from '../words.js';

const [PAPER, INK, HINT, BAR, FIELD, LINE, PALE, CROSS] = ['#ffffff', '#1c2430', '#6d7787', '#cfd6e0', '#f5f7fa', '#8a94a5', '#d3d9e2', '#e2e6ec'];
const FONTS = ['"Helvetica Neue", Arial, "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif', 'Menlo, "DejaVu Sans Mono", "PingFang SC", "Noto Sans CJK SC", monospace'];

/**
 * What to write where, and which places to cover: [{ t, x, y, w, h, size, look, hint, edge }], t being
 * null for a bar, and edge how far to the right it can be seen. blocks: see sketch() in page-scripts.js. widthOf(text, look): how wide it is, for a size of 1.
 */
export function layOut(blocks, show, widthOf) {
  const out = [];
  /** Side by side they are one bar: how many words there were is not told. */
  const cover = (bar) => {
    const last = out.at(-1);
    if (last?.t === null && last.block === bar.block && Math.abs(last.y - bar.y) < 1 && bar.x >= last.x) last.w = Math.max(last.w, bar.x + bar.w - last.x);
    else out.push({ t: null, ...bar });
  };
  for (const block of blocks) {
    const { text, at } = block;
    const parts = spans(text, show);
    let first = 0;
    for (const [from, to, x, y, w, h, size, look, how, edge] of at) {
      if (how === 3 || to <= from) {
        cover({ block, x, y, w, h });
        continue;
      }
      while (first < parts.length && parts[first].to <= from) first++;
      // This line's pieces, one after another; what is left out side by side is one.
      const pieces = [];
      for (let i = first, end = from; i < parts.length && parts[i].from < to; i++) {
        const { shown } = parts[i];
        const [a, b] = [Math.max(from, parts[i].from), Math.min(to, parts[i].to)];
        if (pieces.at(-1)?.shown === shown) pieces.at(-1).b = b;
        else pieces.push({ shown, a, b, gap: widthOf(text.slice(end, a), look) });
        end = b;
      }
      // How wide the letters of something hidden are depends on what they are, so they aren't measured.
      let all = 0;
      for (const p of pieces) {
        p.wide = p.shown ? widthOf(text.slice(p.a, p.b), look) : 0.55 * (how ? 8 : p.b - p.a);
        all += p.gap + p.wide;
      }
      // Where the page has it: that is as wide as it is there. The words in a field come without a measure.
      const k = how ? Math.min(size, w / (all || 1)) : w / (all || 1);
      const [top, high] = how ? [h > size * 3 ? y + size * 0.5 : y + (h - size * 1.2) / 2, size * 1.2] : [y, h];
      let left = how === 1 ? x + Math.max(0, (w - all * k) / 2) : how === 2 ? x + Math.min(10, w / 10) : x;
      for (const { shown, a, b, gap, wide } of pieces) {
        const place = { x: left + gap * k, y: top, w: wide * k, h: high };
        left = place.x + place.w;
        if (place.x >= edge) break;
        if (shown) out.push({ t: text.slice(a, b), ...place, size: Math.min(size, high), look, hint: how === 2, edge });
        else cover({ block, ...place, w: Math.min(place.w, edge - place.x) });
      }
    }
  }
  return out;
}

/** Draws it. sketch: what the page library measured. Resolves to a PNG blob. */
export function drawSketch(sketch, show, scale) {
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(sketch.w * scale)), Math.max(1, Math.round(sketch.h * scale)));
  const g = canvas.getContext('2d');
  g.fillStyle = PAPER;
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.scale(scale, scale);
  const shape = (x, y, w, h, kind) => {
    g.beginPath();
    const [l, t, r, b] = [Math.round(x) + 0.5, Math.round(y) + 0.5, Math.round(x + w) - 0.5, Math.round(y + h) - 0.5];
    if (kind === 'round') g.arc((l + r) / 2, (t + b) / 2, Math.min(r - l, b - t) / 2, 0, 7);
    else g.roundRect(l, t, r - l, b - t, kind === 'control' ? Math.min(6, (b - t) / 4) : kind === 'dialog' ? 8 : 2);
    return [l, t, r, b];
  };
  for (const [x, y, w, h, kind] of sketch.boxes) {
    const [l, t, r, b] = shape(x, y, w, h, kind);
    g.setLineDash(kind === 'frame' ? [5, 4] : []);
    g.lineWidth = 1;
    if (kind !== 'frame') {
      g.fillStyle = kind === 'control' || kind === 'picture' ? FIELD : PAPER;
      g.fill();
    }
    if (kind === 'picture') {
      g.save();
      g.clip();
      g.beginPath();
      g.moveTo(l, t); g.lineTo(r, b);
      g.moveTo(r, t); g.lineTo(l, b);
      g.strokeStyle = CROSS;
      g.stroke();
      g.restore();
      shape(x, y, w, h, kind);
    }
    g.strokeStyle = ['picture', 'frame'].includes(kind) ? PALE : LINE;
    g.stroke();
  }
  g.setLineDash([]);
  const font = (size, look) => `${look & 1 ? 700 : 400} ${size}px ${FONTS[look >> 1]}`;
  const widthOf = (t, look) => {
    g.font = font(100, look); // (measured large: small ones are rounded)
    return g.measureText(t).width / 100;
  };
  for (const { t, x, y, w, h, size, look, hint, edge } of layOut(sketch.blocks, show, widthOf)) {
    if (t === null) {
      g.fillStyle = BAR;
      g.beginPath();
      const high = Math.min(h * 0.62, 26);
      g.roundRect(x, y + (h - high) / 2, Math.max(2, w), high, 3);
      g.fill();
    } else {
      g.fillStyle = hint ? HINT : INK;
      g.font = font(size, look);
      const cut = x + w > edge + 1;
      if (cut) {
        g.save();
        g.beginPath();
        g.rect(x, y, edge - x, h);
        g.clip();
      }
      g.fillText(t, x, y + h / 2 + size * 0.36, Math.max(1, w));
      if (cut) g.restore();
    }
  }
  return canvas.convertToBlob({ type: 'image/png' });
}
