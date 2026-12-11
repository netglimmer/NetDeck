'use strict';

/* ANSI SGR parser for terminal output. Remote shells, `ls --color`, git and
   network devices emit colour escape sequences; the desktop UI shows them as
   styled spans instead of throwing the attributes away. Cursor movement and
   other control sequences are dropped because the renderer is line oriented. */

const BASIC = [
  '#2b3a42', '#ec8080', '#65d99b', '#ecc570',
  '#83b4ef', '#d7a0e8', '#5fd8ca', '#c4d4dd'
];
const BRIGHT = [
  '#65808e', '#ff9b9b', '#8af0b4', '#ffd88a',
  '#a8c8ff', '#e8b5ff', '#8ff0e5', '#f2f8fb'
];
const MAX_SEGMENTS = 400;
const MAX_TEXT = 12000;

function color256(index) {
  const n = Math.max(0, Math.min(255, Number(index) || 0));
  if (n < 8) return BASIC[n];
  if (n < 16) return BRIGHT[n - 8];
  if (n < 232) {
    const value = n - 16;
    const r = Math.floor(value / 36);
    const g = Math.floor((value % 36) / 6);
    const b = value % 6;
    const scale = v => (v === 0 ? 0 : 55 + v * 40);
    return '#' + [scale(r), scale(g), scale(b)].map(v => v.toString(16).padStart(2, '0')).join('');
  }
  const gray = 8 + (n - 232) * 10;
  const hex = gray.toString(16).padStart(2, '0');
  return '#' + hex + hex + hex;
}

function rgb(r, g, b) {
  const part = value => Math.max(0, Math.min(255, Number(value) || 0)).toString(16).padStart(2, '0');
  return '#' + part(r) + part(g) + part(b);
}

class AnsiStyle {
  constructor() {
    this.reset();
  }

  reset() {
    this.fg = null;
    this.bg = null;
    this.bold = false;
    this.dim = false;
    this.italic = false;
    this.underline = false;
    this.reverse = false;
  }

  clone() {
    return Object.assign(new AnsiStyle(), {
      fg: this.fg,
      bg: this.bg,
      bold: this.bold,
      dim: this.dim,
      italic: this.italic,
      underline: this.underline,
      reverse: this.reverse
    });
  }

  empty() {
    return !this.fg && !this.bg && !this.bold && !this.dim && !this.italic && !this.underline && !this.reverse;
  }

  apply(params) {
    const list = params.length ? params : [0];
    for (let i = 0; i < list.length; i += 1) {
      const raw = list[i];
      const code = Number.isFinite(raw) ? raw : 0;
      if (code === 0) { this.reset(); continue; }
      if (code === 1) { this.bold = true; continue; }
      if (code === 2) { this.dim = true; continue; }
      if (code === 3) { this.italic = true; continue; }
      if (code === 4) { this.underline = true; continue; }
      if (code === 7) { this.reverse = true; continue; }
      if (code === 21 || code === 22) { this.bold = false; this.dim = false; continue; }
      if (code === 23) { this.italic = false; continue; }
      if (code === 24) { this.underline = false; continue; }
      if (code === 27) { this.reverse = false; continue; }
      if (code >= 30 && code <= 37) { this.fg = BASIC[code - 30]; continue; }
      if (code >= 90 && code <= 97) { this.fg = BRIGHT[code - 90]; continue; }
      if (code >= 40 && code <= 47) { this.bg = BASIC[code - 40]; continue; }
      if (code >= 100 && code <= 107) { this.bg = BRIGHT[code - 100]; continue; }
      if (code === 39) { this.fg = null; continue; }
      if (code === 49) { this.bg = null; continue; }
      if (code === 38 || code === 48) {
        const target = code === 38 ? 'fg' : 'bg';
        const mode = list[i + 1];
        if (mode === 5 && Number.isFinite(list[i + 2])) {
          this[target] = color256(list[i + 2]);
          i += 2;
        } else if (mode === 2 && Number.isFinite(list[i + 2]) && Number.isFinite(list[i + 3]) && Number.isFinite(list[i + 4])) {
          this[target] = rgb(list[i + 2], list[i + 3], list[i + 4]);
          i += 4;
        }
      }
    }
  }
}

function styleFields(style) {
  if (!style || style.empty()) return null;
  const out = {};
  let fg = style.fg;
  let bg = style.bg;
  if (style.reverse) {
    const nextFg = bg || '#060b0f';
    bg = fg || '#c4d4dd';
    fg = nextFg;
  }
  if (fg) out.fg = fg;
  if (bg) out.bg = bg;
  if (style.bold) out.b = 1;
  if (style.dim) out.d = 1;
  if (style.italic) out.i = 1;
  if (style.underline) out.u = 1;
  return Object.keys(out).length ? out : null;
}

function sameStyle(a, b) {
  return a && b && a.fg === b.fg && a.bg === b.bg && a.b === b.b && a.d === b.d && a.i === b.i && a.u === b.u;
}

function appendSegment(segments, text, style) {
  if (!text) return;
  const fields = styleFields(style);
  const last = segments[segments.length - 1];
  if (last && sameStyle({
    fg: last.fg, bg: last.bg, b: last.b, d: last.d, i: last.i, u: last.u
  }, fields || {})) {
    last.t += text;
    return;
  }
  if (!fields) {
    segments.push({ t: text });
  } else {
    segments.push(Object.assign({ t: text }, fields));
  }
}

function dropLastChar(segments) {
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (!seg.t) continue;
    seg.t = seg.t.slice(0, -1);
    if (!seg.t) segments.splice(i, 1);
    return;
  }
}

/* Parses one visible line. `state` is reused between lines so a shell that
   sets a colour once keeps it for following lines, like a real terminal. */
function parseAnsiLine(input, state) {
  const style = state instanceof AnsiStyle ? state : new AnsiStyle();
  const raw = String(input == null ? '' : input);
  const segments = [];
  let text = '';
  let plain = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\u001b') {
      /* Flush the pending text even when it is the first segment; otherwise a
         line that starts with plain text and is followed by an escape (or a
         reset at the end) would silently lose that text. */
      appendSegment(segments, plain, style);
      plain = '';
      const next = raw[i + 1];
      if (next === '[') {
        let end = i + 2;
        while (end < raw.length && !/[@-~]/.test(raw[end])) end += 1;
        const final = raw[end] || '';
        const body = raw.slice(i + 2, end);
        if (final === 'm') {
          const params = body.split(';').map(part => {
            const n = parseInt(part, 10);
            return Number.isFinite(n) ? n : 0;
          });
          style.apply(params);
        }
        i = end + 1;
        continue;
      }
      if (next === ']') {
        let end = i + 2;
        while (end < raw.length) {
          if (raw[end] === '\u0007') { end += 1; break; }
          if (raw[end] === '\u001b' && raw[end + 1] === '\\') { end += 2; break; }
          end += 1;
        }
        i = end;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '\r') { i += 1; continue; }
    if (ch === '\b') {
      if (plain) plain = plain.slice(0, -1);
      else dropLastChar(segments);
      i += 1;
      continue;
    }
    if (ch === '\t') {
      plain += '    ';
      i += 1;
      continue;
    }
    const code = ch.codePointAt(0);
    if (code < 32 || code === 127) { i += 1; continue; }
    plain += ch;
    text += ch;
    if (text.length >= MAX_TEXT) break;
    i += 1;
  }
  if (plain) appendSegment(segments, plain, style);
  while (segments.length > MAX_SEGMENTS) segments.pop();
  return {
    text: segments.map(seg => seg.t).join(''),
    segs: segments.some(seg => Object.keys(seg).length > 1) ? segments : null
  };
}

function hasOpenEscape(input) {
  const text = String(input || '');
  const idx = text.lastIndexOf('\u001b');
  if (idx < 0) return false;
  if (idx === text.length - 1) return true;
  if (text[idx + 1] === '[') return !/[@-~]/.test(text.slice(idx + 2));
  if (text[idx + 1] === ']') return text.indexOf('\u0007', idx) < 0 && text.indexOf('\u001b\\', idx) < 0;
  return false;
}

module.exports = { AnsiStyle, parseAnsiLine, hasOpenEscape, color256 };
