import { describe, expect, test } from "bun:test";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import {
  type ArticleInput,
  articleSource,
  buildArticle,
  contentKey,
  type FetchImage,
  type KarakeepBookmark,
} from "./article";

const input = (html: string, over: Partial<ArticleInput> = {}): ArticleInput => ({
  bookmarkId: "bm1",
  title: "A <Synthetic> Title",
  url: "https://blog.example.com/posts/one",
  html,
  ...over,
});

const png = (n: number) => ({ bytes: new Uint8Array(n).fill(7), contentType: "image/png" });

function fetcher(images: Record<string, ReturnType<typeof png> | null>) {
  const calls: string[] = [];
  const fetchImage: FetchImage = async (url) => {
    calls.push(url);
    return images[url] ?? null;
  };
  return { fetchImage, calls };
}

describe("buildArticle page", () => {
  test("wraps the fragment in a full page titled after the bookmark", async () => {
    const { html } = await buildArticle(input("<div><p>Body text.</p></div>"));
    expect(html).toStartWith("<!doctype html>");
    expect(html).toContain("<title>A &lt;Synthetic&gt; Title</title>");
    expect(html).toContain("<p>Body text.</p>");
  });

  test("names the bookmark in the head, so two articles never share a fingerprint", async () => {
    const a = await buildArticle(input("<p>same</p>", { bookmarkId: "a" }));
    const b = await buildArticle(input("<p>same</p>", { bookmarkId: "b" }));
    expect(a.html).toContain('<meta name="karakeep-bookmark" content="a">');
    expect(a.html).not.toBe(b.html);
  });

  test("is byte-identical for identical input", async () => {
    const a = await buildArticle(input("<p>x</p>"));
    const b = await buildArticle(input("<p>x</p>"));
    expect(a.bytes).toEqual(b.bytes);
  });
});

/** The book as the reader shows it: Readest runs every HTML book through Readability. */
function asRead(html: string) {
  const { document } = parseHTML(html);
  const content =
    new Readability(document as unknown as ConstructorParameters<typeof Readability>[0]).parse()
      ?.content ?? "";
  return parseHTML(`<!doctype html><html><body>${content}</body></html>`).document;
}

describe("buildArticle title and source link", () => {
  const para = (n: number) =>
    `<p>Paragraph ${n} has several clauses, enough commas, and plenty of plain words, so the reader's extractor scores it as real article text.</p>`;
  const body = [1, 2, 3, 4, 5, 6].map(para).join("");
  const shapes: Record<string, string> = {
    "one wrapper": `<div id="readability-page-1" class="page">${body}</div>`,
    "nested wrappers": `<div id="readability-page-1"><div><article><div>${body}</div></article></div></div>`,
    "a preamble beside the body": `<div id="readability-page-1"><div><div><p>By A. Writer</p></div><section>${body}</section><div><p>Tagged: lamps</p></div></div></div>`,
    "no wrapper": body,
  };
  for (const [name, html] of Object.entries(shapes)) {
    test(`both survive the reader's extraction: ${name}`, async () => {
      const doc = asRead((await buildArticle(input(html))).html);
      const titles = [...doc.querySelectorAll("h1, h2, h3")].filter(
        (h) => h.textContent === "A <Synthetic> Title",
      );
      expect(titles).toHaveLength(1);
      const links = [...doc.querySelectorAll('a[href="https://blog.example.com/posts/one"]')];
      expect(links.map((a) => a.textContent)).toEqual(["Open the original on blog.example.com"]);
      const text = doc.body.textContent ?? "";
      expect(text.indexOf("Open the original")).toBeLessThan(text.indexOf("Paragraph 1"));
      expect(text).toContain("Paragraph 6");
    });
  }

  test("no link when the address is not a web page", async () => {
    const { html } = await buildArticle(input(body, { url: "javascript:alert(1)" }));
    expect(html).not.toContain("<a ");
  });
});

describe("buildArticle video embeds", () => {
  test("turns a YouTube embed placeholder into a watch link", async () => {
    const { html } = await buildArticle(
      input('<div data-src="https://www.youtube.com/embed/abcDEF12345?feature=oembed"></div>'),
    );
    expect(html).toContain(
      '<p><a href="https://www.youtube.com/watch?v=abcDEF12345">▶ Watch on YouTube</a></p>',
    );
    expect(html).not.toContain("data-src");
  });

  test("turns iframes from youtube-nocookie and Vimeo into links", async () => {
    const { html } = await buildArticle(
      input(
        '<iframe src="https://www.youtube-nocookie.com/embed/abcDEF12345"></iframe>' +
          '<iframe src="https://player.vimeo.com/video/76979871?h=1"></iframe>',
      ),
    );
    expect(html).toContain('href="https://www.youtube.com/watch?v=abcDEF12345"');
    expect(html).toContain('<p><a href="https://vimeo.com/76979871">▶ Watch on Vimeo</a></p>');
    expect(html).not.toContain("<iframe");
  });

  test("turns a Substack YouTube wrapper into a link", async () => {
    const attrs = JSON.stringify({ videoId: "abcDEF12345", startTime: null }).replace(
      /"/g,
      "&quot;",
    );
    const { html } = await buildArticle(
      input(
        `<div class="youtube-wrap" data-attrs="${attrs}"><div class="youtube-inner"></div></div>`,
      ),
    );
    expect(html).toContain('href="https://www.youtube.com/watch?v=abcDEF12345"');
    expect(html).not.toContain("youtube-wrap");
  });

  test("leaves ordinary links to YouTube alone", async () => {
    const frag = '<p><a href="https://www.youtube.com/watch?v=abcDEF12345">a talk</a></p>';
    const { html } = await buildArticle(input(frag));
    expect(html).toContain(frag);
  });
});

describe("buildArticle images", () => {
  test("inlines fetched images as data URIs and drops srcset", async () => {
    const { fetchImage } = fetcher({ "https://cdn.example.com/a.png": png(3) });
    const { html, images } = await buildArticle(
      input('<img src="https://cdn.example.com/a.png" srcset="https://cdn.example.com/a.png 2x">'),
      { fetchImage },
    );
    expect(html).toContain('src="data:image/png;base64,BwcH"');
    expect(html).not.toContain("srcset");
    expect(images).toEqual({ inlined: 1, remote: 0 });
  });

  test("uses the real URL of a lazy-loaded image and resolves relative ones", async () => {
    const { fetchImage, calls } = fetcher({});
    const { html } = await buildArticle(
      input('<img src="data:image/gif;base64,R0lGOD" data-src="/img/b.jpg">'),
      { fetchImage },
    );
    expect(calls).toEqual(["https://blog.example.com/img/b.jpg"]);
    expect(html).toContain('src="https://blog.example.com/img/b.jpg"');
    expect(html).not.toContain("data-src");
  });

  test("falls back to the largest srcset candidate when there is no src", async () => {
    const { calls, fetchImage } = fetcher({});
    await buildArticle(
      input(
        '<img srcset="https://cdn.example.com/s.jpg 400w, https://cdn.example.com/l.jpg 1200w">',
      ),
      { fetchImage },
    );
    expect(calls).toEqual(["https://cdn.example.com/l.jpg"]);
  });

  test("keeps the remote src when a fetch fails or is not an image", async () => {
    const { fetchImage } = fetcher({
      "https://cdn.example.com/h.png": { bytes: new Uint8Array(4), contentType: "text/html" },
    });
    const { html, images } = await buildArticle(
      input('<img src="https://cdn.example.com/x.png"><img src="https://cdn.example.com/h.png">'),
      { fetchImage },
    );
    expect(html).toContain('src="https://cdn.example.com/x.png"');
    expect(html).toContain('src="https://cdn.example.com/h.png"');
    expect(images).toEqual({ inlined: 0, remote: 2 });
  });

  test("stops inlining past the size cap and keeps the rest remote", async () => {
    const { fetchImage } = fetcher({
      "https://cdn.example.com/1.png": png(600),
      "https://cdn.example.com/2.png": png(600),
    });
    const { html, images } = await buildArticle(
      input('<img src="https://cdn.example.com/1.png"><img src="https://cdn.example.com/2.png">'),
      { fetchImage, maxInlineBytes: 1000 },
    );
    expect(images).toEqual({ inlined: 1, remote: 1 });
    expect(html).toContain('src="https://cdn.example.com/2.png"');
  });

  test("fetches a repeated image once", async () => {
    const { fetchImage, calls } = fetcher({ "https://cdn.example.com/a.png": png(3) });
    const { images } = await buildArticle(
      input('<img src="https://cdn.example.com/a.png"><img src="https://cdn.example.com/a.png">'),
      { fetchImage },
    );
    expect(calls).toHaveLength(1);
    expect(images.inlined).toBe(2);
  });

  test("passes images through the shrinker with the width limit", async () => {
    const { fetchImage } = fetcher({ "https://cdn.example.com/a.png": png(30) });
    const widths: number[] = [];
    const { html } = await buildArticle(input('<img src="https://cdn.example.com/a.png">'), {
      fetchImage,
      shrink: async (img, maxWidth) => {
        widths.push(maxWidth);
        return { bytes: img.bytes.subarray(0, 3), contentType: "image/jpeg" };
      },
    });
    expect(widths).toEqual([1200]);
    expect(html).toContain('src="data:image/jpeg;base64,BwcH"');
  });

  test("drops <source> elements, which the reader cannot use", async () => {
    const { html } = await buildArticle(
      input(
        '<picture><source srcset="https://cdn.example.com/a.webp"><img src="data:image/png;base64,AA=="></picture>',
      ),
    );
    expect(html).not.toContain("<source");
    expect(html).toContain('src="data:image/png;base64,AA=="');
  });
});

describe("articleSource", () => {
  const bm = (
    content: Partial<KarakeepBookmark["content"]>,
    assets: KarakeepBookmark["assets"] = [],
  ): KarakeepBookmark => ({
    id: "bm1",
    title: null,
    archived: false,
    content: { type: "link", url: "https://blog.example.com/p", ...content },
    assets,
  });

  test("uses inline article HTML", () => {
    expect(articleSource(bm({ htmlContent: "<p>x</p>" }))).toEqual({
      kind: "inline",
      html: "<p>x</p>",
    });
  });

  test("falls back to the stored HTML asset", () => {
    expect(
      articleSource(bm({ htmlContent: "" }, [{ id: "as1", assetType: "linkHtmlContent" }])),
    ).toEqual({ kind: "asset", assetId: "as1" });
  });

  test("skips non-links, failed crawls and video pages", () => {
    expect(articleSource({ ...bm({}), content: { type: "text" } }).kind).toBe("skip");
    expect(articleSource(bm({ htmlContent: null })).kind).toBe("skip");
    expect(
      articleSource(
        bm({ url: "https://www.youtube.com/watch?v=abcDEF12345", htmlContent: "<p>x</p>" }),
      ).kind,
    ).toBe("skip");
  });

  test("contentKey changes when the article changes and is null when unreadable", () => {
    const a = contentKey(bm({ htmlContent: "<p>x</p>" }));
    expect(a).toBe(contentKey(bm({ htmlContent: "<p>x</p>" })));
    expect(a).not.toBe(contentKey(bm({ htmlContent: "<p>y</p>" })));
    expect(contentKey(bm({ htmlContent: "" }, [{ id: "as1", assetType: "linkHtmlContent" }]))).toBe(
      "asset:as1",
    );
    expect(contentKey(bm({ htmlContent: null }))).toBeNull();
  });
});
