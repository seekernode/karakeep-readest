import { describe, expect, test } from "bun:test";
import type { KarakeepBookmark } from "./article";
import { coverKey, imageType, MAX_COVER_BYTES, makeCover, siteName } from "./cover";

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const WEBP = new Uint8Array([
  ...new TextEncoder().encode("RIFF"),
  1,
  2,
  3,
  4,
  ...new TextEncoder().encode("WEBPVP8 "),
]);
const GIF = new TextEncoder().encode("GIF89a......");
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

const bm = (
  over: Partial<KarakeepBookmark["content"]> = {},
  assets: KarakeepBookmark["assets"] = [],
): KarakeepBookmark => ({
  id: "b1",
  title: null,
  archived: false,
  content: { type: "link", url: "https://www.example.com/post/1", title: "A Post", ...over },
  assets,
});

const banner = (size?: number) => [
  { id: "html1", assetType: "linkHtmlContent" },
  { id: "img1", assetType: "bannerImage", ...(size === undefined ? {} : { size }) },
];

describe("imageType", () => {
  test("recognises the raster formats every Readest client decodes", () => {
    expect(imageType(PNG)).toBe("png");
    expect(imageType(JPEG)).toBe("jpeg");
    expect(imageType(WEBP)).toBe("webp");
    expect(imageType(GIF)).toBe("gif");
  });
  test("rejects anything else, SVG and empty input included", () => {
    expect(imageType(SVG)).toBeNull();
    expect(imageType(new Uint8Array())).toBeNull();
    expect(imageType(new TextEncoder().encode("<html>"))).toBeNull();
  });
});

describe("siteName", () => {
  test("prefers the publisher, else the URL's host without www", () => {
    expect(siteName(bm({ publisher: "The Paper" }))).toBe("The Paper");
    expect(siteName(bm())).toBe("example.com");
    expect(siteName(bm({ publisher: "  ", url: "not a url" }))).toBe("");
  });
});

describe("coverKey", () => {
  test("names the banner asset when there is one", () => {
    expect(coverKey(bm({}, banner()), "A Post")).toBe("banner:img1");
  });
  test("names a title cover by its text, so a renamed bookmark gets a new one", () => {
    const a = coverKey(bm(), "A Post");
    expect(a.startsWith("title:")).toBe(true);
    expect(coverKey(bm(), "A Post")).toBe(a);
    expect(coverKey(bm(), "Another Post")).not.toBe(a);
    expect(coverKey(bm({ publisher: "Elsewhere" }), "A Post")).not.toBe(a);
  });
});

describe("makeCover", () => {
  const fetchOk =
    (bytes: Uint8Array) =>
    async (_id: string, _max: number): Promise<Uint8Array> =>
      bytes;

  test("uses the banner's bytes as they are", async () => {
    const c = await makeCover(bm({}, banner(100)), "A Post", fetchOk(JPEG));
    expect(c.source).toBe("banner");
    expect(c.bytes).toEqual(JPEG);
  });

  test("falls back to a title cover when there is no banner", async () => {
    let fetched = false;
    const c = await makeCover(bm(), "A Post", async () => {
      fetched = true;
      return JPEG;
    });
    expect(fetched).toBe(false);
    expect(c.source).toBe("title");
    expect(imageType(c.bytes)).toBe("png");
  });

  test("never downloads a banner Karakeep lists as too big", async () => {
    let fetched = false;
    const c = await makeCover(bm({}, banner(MAX_COVER_BYTES + 1)), "A Post", async () => {
      fetched = true;
      return JPEG;
    });
    expect(fetched).toBe(false);
    expect(c.source).toBe("title");
    expect(c.reason).toContain("too big");
  });

  test("caps the download at the size limit", async () => {
    let cap = 0;
    await makeCover(bm({}, banner()), "A Post", async (_id, max) => {
      cap = max;
      return PNG;
    });
    expect(cap).toBe(MAX_COVER_BYTES);
  });

  test("a failed, slow or non-image banner falls back instead of failing", async () => {
    const failing = async () => {
      throw new Error("timed out");
    };
    const a = await makeCover(bm({}, banner()), "A Post", failing);
    expect(a.source).toBe("title");
    expect(a.reason).toContain("timed out");
    const b = await makeCover(bm({}, banner()), "A Post", fetchOk(SVG));
    expect(b.source).toBe("title");
    expect(b.reason).toContain("not an image");
  });
});
