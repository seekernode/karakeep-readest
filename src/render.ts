import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import opentype, { type Font, type PathCommand } from "opentype.js";
// `type: "file"` embeds the font in the `bun build --compile` binary and yields a
// path that `readFileSync` can open there as well as from source.
import fontPath from "../assets/fonts/DejaVuSans-Bold.ttf" with { type: "file" };

/**
 * The fallback cover for an article with no preview image: its title and site
 * name on a flat colour picked from the site, rendered to a PNG in plain
 * TypeScript (font outlines from opentype.js, a scanline rasteriser, zlib),
 * so the single-file binary needs no native image library.
 */

// Readest's library grid shows covers at 2:3.
export const COVER_WIDTH = 600;
export const COVER_HEIGHT = 900;
const MARGIN = 56;
const TITLE_TOP = 96;
const TITLE_BOTTOM = COVER_HEIGHT - 200;
const TITLE_SIZES = [72, 66, 60, 54, 48, 44, 40, 36];
const LINE_HEIGHT = 1.2;
const SITE_SIZE = 30;
const SITE_BASELINE = COVER_HEIGHT - 92;
const RULE_Y = COVER_HEIGHT - 158;
// Vertical samples per pixel row; horizontal coverage is computed exactly.
const SUBSAMPLES = 5;
const CURVE_STEPS = 10;
const ELLIPSIS = "…";

const TEXT: RGB = [247, 245, 238];

type RGB = [number, number, number];
type Measure = (text: string, size: number) => number;

let font: Font | null = null;
function loadFont(): Font {
  if (!font) {
    const buf = readFileSync(fontPath);
    font = opentype.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  }
  return font;
}

/**
 * Greedy word wrap into at most `maxLines` lines no wider than `width`. A word
 * wider than a line is broken by character; text past the last line is cut
 * and the last line ends in an ellipsis.
 */
export function layoutLines(
  text: string,
  measure: Measure,
  size: number,
  width: number,
  maxLines: number,
): string[] {
  const fits = (s: string) => measure(s, size) <= width;
  const lines: string[] = [];
  let line = "";
  for (let word of text.split(/\s+/).filter(Boolean)) {
    const candidate = line ? `${line} ${word}` : word;
    if (fits(candidate)) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    while (!fits(word)) {
      let n = 1;
      while (n < word.length && fits(word.slice(0, n + 1))) n++;
      lines.push(word.slice(0, n));
      word = word.slice(n);
    }
    line = word;
  }
  if (line) lines.push(line);
  if (lines.length <= maxLines) return lines;
  const out = lines.slice(0, maxLines);
  let last = (out[maxLines - 1] as string).trimEnd();
  while (last && !fits(`${last}${ELLIPSIS}`)) last = last.slice(0, -1).trimEnd();
  out[maxLines - 1] = `${last}${ELLIPSIS}`;
  return out;
}

/** Drops characters the font has no glyph for, so none render as empty boxes. */
function drawable(f: Font, text: string): string {
  let out = "";
  for (const ch of text) {
    if (/\s/.test(ch)) out += " ";
    else if (f.charToGlyphIndex(ch) > 0) out += ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

/** A muted, dark colour from the site name, so one site's articles share a cover colour. */
function backgroundFor(site: string): RGB {
  let h = 2166136261;
  for (let i = 0; i < site.length; i++) h = Math.imul(h ^ site.charCodeAt(i), 16777619);
  const hue = ((h >>> 0) % 360) / 360;
  return hslToRgb(hue, 0.42, 0.3);
}

function hslToRgb(h: number, s: number, l: number): RGB {
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (t: number) => {
    const u = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    const v =
      u < 1 / 6
        ? p + (q - p) * 6 * u
        : u < 1 / 2
          ? q
          : u < 2 / 3
            ? p + (q - p) * (2 / 3 - u) * 6
            : p;
    return Math.round(v * 255);
  };
  return [channel(h + 1 / 3), channel(h), channel(h - 1 / 3)];
}

type Edge = { x0: number; y0: number; x1: number; y1: number };

/** Font path commands as straight edges, curves flattened. */
function edgesOf(commands: PathCommand[]): Edge[] {
  const edges: Edge[] = [];
  let sx = 0;
  let sy = 0;
  let cx = 0;
  let cy = 0;
  const line = (x: number, y: number) => {
    if (y !== cy) edges.push({ x0: cx, y0: cy, x1: x, y1: y });
    cx = x;
    cy = y;
  };
  for (const c of commands) {
    switch (c.type) {
      case "M":
        if (cx !== sx || cy !== sy) line(sx, sy);
        sx = cx = c.x;
        sy = cy = c.y;
        break;
      case "L":
        line(c.x, c.y);
        break;
      case "Q": {
        const [ax, ay] = [cx, cy];
        for (let i = 1; i <= CURVE_STEPS; i++) {
          const t = i / CURVE_STEPS;
          const u = 1 - t;
          line(
            u * u * ax + 2 * u * t * c.x1 + t * t * c.x,
            u * u * ay + 2 * u * t * c.y1 + t * t * c.y,
          );
        }
        break;
      }
      case "C": {
        const [ax, ay] = [cx, cy];
        for (let i = 1; i <= CURVE_STEPS; i++) {
          const t = i / CURVE_STEPS;
          const u = 1 - t;
          line(
            u * u * u * ax + 3 * u * u * t * c.x1 + 3 * u * t * t * c.x2 + t * t * t * c.x,
            u * u * u * ay + 3 * u * u * t * c.y1 + 3 * u * t * t * c.y2 + t * t * t * c.y,
          );
        }
        break;
      }
      case "Z":
        line(sx, sy);
        break;
    }
  }
  if (cx !== sx || cy !== sy) line(sx, sy);
  return edges;
}

class Canvas {
  readonly rgb: Uint8Array;
  constructor(
    readonly width: number,
    readonly height: number,
    bg: RGB,
  ) {
    this.rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) this.rgb.set(bg, i * 3);
  }

  /** Fills edges with the non-zero winding rule, antialiased, blending `color` at `alpha`. */
  fill(edges: Edge[], color: RGB, alpha: number): void {
    if (edges.length === 0) return;
    let top = Number.POSITIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;
    for (const e of edges) {
      top = Math.min(top, e.y0, e.y1);
      bottom = Math.max(bottom, e.y0, e.y1);
    }
    const y0 = Math.max(0, Math.floor(top));
    const y1 = Math.min(this.height, Math.ceil(bottom));
    const row = new Float32Array(this.width + 1);
    const hits: Hit[] = [];
    for (let y = y0; y < y1; y++) {
      row.fill(0);
      for (let s = 0; s < SUBSAMPLES; s++) {
        const sy = y + (s + 0.5) / SUBSAMPLES;
        hits.length = 0;
        for (const e of edges) {
          const lo = Math.min(e.y0, e.y1);
          const hi = Math.max(e.y0, e.y1);
          if (sy < lo || sy >= hi) continue;
          hits.push({
            x: e.x0 + ((sy - e.y0) * (e.x1 - e.x0)) / (e.y1 - e.y0),
            dir: e.y1 > e.y0 ? 1 : -1,
          });
        }
        hits.sort((a, b) => a.x - b.x);
        let winding = 0;
        for (let i = 0; i < hits.length - 1; i++) {
          const [here, next] = [hits[i] as Hit, hits[i + 1] as Hit];
          winding += here.dir;
          if (winding !== 0) this.span(row, here.x, next.x);
        }
      }
      for (let x = 0; x < this.width; x++) {
        const a = Math.min(1, (row[x] as number) / SUBSAMPLES) * alpha;
        if (a <= 0) continue;
        const at = (y * this.width + x) * 3;
        for (let c = 0; c < 3; c++) {
          const bgc = this.rgb[at + c] as number;
          this.rgb[at + c] = Math.round(bgc + ((color[c] as number) - bgc) * a);
        }
      }
    }
  }

  /** Adds coverage for [xa, xb) on one sub-scanline, with fractional pixels at both ends. */
  private span(row: Float32Array, xa: number, xb: number): void {
    const a = Math.max(0, xa);
    const b = Math.min(this.width, xb);
    if (b <= a) return;
    const ia = Math.floor(a);
    const ib = Math.floor(b);
    if (ia === ib) {
      row[ia] = (row[ia] as number) + (b - a);
      return;
    }
    row[ia] = (row[ia] as number) + (ia + 1 - a);
    for (let i = ia + 1; i < ib; i++) row[i] = (row[i] as number) + 1;
    row[ib] = (row[ib] as number) + (b - ib);
  }
}

type Hit = { x: number; dir: number };

function rect(x: number, y: number, w: number, h: number): Edge[] {
  return [
    { x0: x, y0: y + h, x1: x, y1: y },
    { x0: x + w, y0: y, x1: x + w, y1: y + h },
  ];
}

export function renderTitleCover(input: { title: string; site: string }): Uint8Array {
  const f = loadFont();
  const measure: Measure = (s, size) => f.getAdvanceWidth(s, size);
  const width = COVER_WIDTH - 2 * MARGIN;
  const canvas = new Canvas(COVER_WIDTH, COVER_HEIGHT, backgroundFor(input.site));

  const title = drawable(f, input.title) || "Untitled";
  let size = TITLE_SIZES[TITLE_SIZES.length - 1] as number;
  let lines: string[] = [];
  for (const s of TITLE_SIZES) {
    const maxLines = Math.floor((TITLE_BOTTOM - TITLE_TOP) / (s * LINE_HEIGHT));
    size = s;
    lines = layoutLines(title, measure, s, width, Number.MAX_SAFE_INTEGER);
    if (lines.length <= maxLines) break;
    lines = layoutLines(title, measure, s, width, maxLines);
  }
  lines.forEach((line, i) => {
    const baseline = TITLE_TOP + size + i * size * LINE_HEIGHT;
    canvas.fill(edgesOf(f.getPath(line, MARGIN, baseline, size).commands), TEXT, 1);
  });

  canvas.fill(rect(MARGIN, RULE_Y, 64, 5), TEXT, 0.8);
  const site = drawable(f, input.site);
  if (site) {
    const [line] = layoutLines(site, measure, SITE_SIZE, width, 1);
    if (line)
      canvas.fill(edgesOf(f.getPath(line, MARGIN, SITE_BASELINE, SITE_SIZE).commands), TEXT, 0.78);
  }
  return encodePng(canvas.width, canvas.height, canvas.rgb);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** An 8-bit RGB PNG, every row unfiltered. */
export function encodePng(width: number, height: number, rgb: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const stride = width * 3;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++)
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(deflateSync(raw, { level: 9 }))),
    chunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
