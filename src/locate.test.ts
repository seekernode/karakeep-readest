import { describe, expect, test } from "bun:test";
import { karakeepText, locate } from "./locate";

describe("karakeepText", () => {
  test("concatenates every text node, whitespace-only ones included", () => {
    const html = "<div><p>One <em>two</em></p>\n<p>three</p></div>";
    expect(karakeepText(html)).toBe("One two\nthree");
  });

  test("decodes entities the way a DOM does", () => {
    expect(karakeepText("<p>a&nbsp;&amp;&#8217;b</p>")).toBe("a &’b");
  });
});

describe("locate", () => {
  const full = "Alpha beta gamma.\nDelta epsilon zeta. Eta theta iota.";

  test("returns Karakeep's offsets, end exclusive, for an exact quote", () => {
    const r = locate(full, "Delta epsilon");
    expect(r).toMatchObject({ ok: true, startOffset: 18, endOffset: 31, text: "Delta epsilon" });
  });

  test("tolerates whitespace the reader added or dropped across blocks", () => {
    const r = locate("first para ends.Second para", "ends.\n\nSecond");
    expect(r).toMatchObject({ ok: true, startOffset: 11, endOffset: 22 });
    if (r.ok) expect(r.text).toBe("ends.Second");
  });

  test("ignores soft hyphens and zero-width characters on either side", () => {
    const r = locate("an extra­ordinary claim", "extraordinary​ claim");
    expect(r).toMatchObject({ ok: true, startOffset: 3, endOffset: 23 });
  });

  test("trims surrounding whitespace off the match", () => {
    const r = locate(full, "  gamma.  ");
    expect(r).toMatchObject({ ok: true, startOffset: 11, endOffset: 17 });
  });

  test("returns 32 characters of context either side, as Karakeep stores", () => {
    const long = `${"x".repeat(40)}TARGET${"y".repeat(40)}`;
    const r = locate(long, "TARGET");
    expect(r).toMatchObject({ ok: true, prefix: "x".repeat(32), suffix: "y".repeat(32) });
  });

  test("reports a quote that is not in the text instead of guessing", () => {
    expect(locate(full, "omega")).toEqual({ ok: false, reason: "not-found", candidates: 0 });
  });

  test("reports an empty quote", () => {
    expect(locate(full, " \n ")).toEqual({ ok: false, reason: "empty", candidates: 0 });
  });

  describe("repeated quotes", () => {
    const rep = `the end. ${"filler ".repeat(200)}the end. ${"filler ".repeat(200)}the end.`;

    test("are ambiguous without a position hint", () => {
      expect(locate(rep, "the end.")).toEqual({ ok: false, reason: "ambiguous", candidates: 3 });
    });

    test("resolve to the occurrence nearest the hint", () => {
      const r = locate(rep, "the end.", { fraction: 0.55 });
      expect(r.ok && r.startOffset).toBe(rep.indexOf("the end.", 10));
    });

    test("stay ambiguous when the hint cannot tell two occurrences apart", () => {
      const close = "the end. x the end.".padEnd(2000, ".");
      expect(locate(close, "the end.", { fraction: 0.004 })).toMatchObject({
        ok: false,
        reason: "ambiguous",
      });
    });
  });
});
