import { describe, expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { COVER_HEIGHT, COVER_WIDTH, layoutLines, renderTitleCover } from "./render";

/** Width, height and raw RGB rows (filter bytes stripped) of a PNG this module wrote. */
function decode(png: Uint8Array): { width: number; height: number; rgb: Uint8Array } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  let width = 0;
  let height = 0;
  const idat: Uint8Array[] = [];
  for (let at = 8; at < png.length; ) {
    const len = view.getUint32(at);
    const type = new TextDecoder().decode(png.subarray(at + 4, at + 8));
    const data = png.subarray(at + 8, at + 8 + len);
    if (type === "IHDR") {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      expect(data[8]).toBe(8); // bit depth
      expect(data[9]).toBe(2); // truecolour RGB
    }
    if (type === "IDAT") idat.push(data);
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    expect(raw[y * (width * 3 + 1)]).toBe(0);
    rgb.set(raw.subarray(y * (width * 3 + 1) + 1, (y + 1) * (width * 3 + 1)), y * width * 3);
  }
  return { width, height, rgb };
}

const pixel = (img: { width: number; rgb: Uint8Array }, x: number, y: number) =>
  [...img.rgb.subarray((y * img.width + x) * 3, (y * img.width + x) * 3 + 3)].join(",");

/** Distinct colours in a horizontal band of rows, as a proxy for "something is drawn there". */
function coloursInRows(img: ReturnType<typeof decode>, y0: number, y1: number): number {
  const seen = new Set<string>();
  for (let y = y0; y < y1; y++) for (let x = 0; x < img.width; x++) seen.add(pixel(img, x, y));
  return seen.size;
}

describe("renderTitleCover", () => {
  test("writes a valid portrait PNG with the title near the top and the site at the bottom", () => {
    const img = decode(renderTitleCover({ title: "Notes on Slow Bread", site: "example.com" }));
    expect(img.width).toBe(COVER_WIDTH);
    expect(img.height).toBe(COVER_HEIGHT);
    expect(img.height).toBeGreaterThan(img.width);
    // Antialiased text leaves many shades; a blank band has one colour.
    expect(coloursInRows(img, 80, 260)).toBeGreaterThan(10);
    expect(coloursInRows(img, COVER_HEIGHT - 140, COVER_HEIGHT - 70)).toBeGreaterThan(10);
    expect(coloursInRows(img, 500, 560)).toBe(1);
  });

  test("the background colour follows the site, so one site's articles look alike", () => {
    const a = decode(renderTitleCover({ title: "One", site: "first.example" }));
    const b = decode(renderTitleCover({ title: "Two", site: "first.example" }));
    const c = decode(renderTitleCover({ title: "One", site: "second.example" }));
    expect(pixel(a, 2, 2)).toBe(pixel(b, 2, 2));
    expect(pixel(a, 2, 2)).not.toBe(pixel(c, 2, 2));
  });

  test("survives text the font cannot draw and an empty title", () => {
    for (const title of ["", "   ", "\u{1F600}\u{1F600}", "മലയാളം"]) {
      const img = decode(renderTitleCover({ title, site: "" }));
      expect(img.width).toBe(COVER_WIDTH);
    }
  });
});

describe("layoutLines", () => {
  // Every character is 10 units wide at size 10, so widths are easy to reason about.
  const measure = (s: string, size: number) => s.length * size;

  test("wraps on word boundaries within the width", () => {
    const lines = layoutLines("aaa bbb ccc ddd", measure, 10, 80, 5);
    expect(lines).toEqual(["aaa bbb", "ccc ddd"]);
  });

  test("breaks a word longer than a line", () => {
    const lines = layoutLines("abcdefghijkl", measure, 10, 50, 5);
    expect(lines).toEqual(["abcde", "fghij", "kl"]);
  });

  test("cuts overflow at the line limit and ends with an ellipsis that fits", () => {
    const lines = layoutLines("one two three four five six seven", measure, 10, 90, 2);
    expect(lines).toHaveLength(2);
    expect(lines[1]?.endsWith("…")).toBe(true);
    for (const l of lines) expect(measure(l, 10)).toBeLessThanOrEqual(90);
  });
});
