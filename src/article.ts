import { md5 } from "js-md5";
import { parseHTML } from "linkedom";

/** The parts of a Karakeep bookmark the article builder reads. */
export interface KarakeepBookmark {
  id: string;
  title?: string | null;
  archived: boolean;
  content: {
    type: string;
    url?: string | null;
    title?: string | null;
    author?: string | null;
    publisher?: string | null;
    htmlContent?: string | null;
  };
  tags?: Array<{ id: string; name: string; attachedBy: "ai" | "human" }>;
  /** `size` is in bytes, as Karakeep stored the asset. */
  assets?: Array<{ id: string; assetType: string; size?: number }>;
}

export type ArticleSource =
  | { kind: "inline"; html: string }
  | { kind: "asset"; assetId: string }
  | { kind: "skip"; reason: "not-a-link" | "no-content" | "video-page" };

// Pages whose whole point is a player; as a book they are only page chrome.
const VIDEO_HOSTS = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com)$/i;

/** Where a bookmark's article HTML is, or why it has none worth reading. */
export function articleSource(b: KarakeepBookmark): ArticleSource {
  if (b.content.type !== "link") return { kind: "skip", reason: "not-a-link" };
  const host = safeHost(b.content.url ?? "");
  if (host && VIDEO_HOSTS.test(host)) return { kind: "skip", reason: "video-page" };
  if (b.content.htmlContent) return { kind: "inline", html: b.content.htmlContent };
  const asset = b.assets?.find((a) => a.assetType === "linkHtmlContent");
  if (asset) return { kind: "asset", assetId: asset.id };
  return { kind: "skip", reason: "no-content" };
}

/**
 * Identifies the version of a bookmark's article, so a re-crawl is noticed
 * without downloading anything; null when there is nothing to read.
 */
export function contentKey(b: KarakeepBookmark): string | null {
  const src = articleSource(b);
  if (src.kind === "inline") return `md5:${md5(src.html)}`;
  if (src.kind === "asset") return `asset:${src.assetId}`;
  return null;
}

/** The title a bookmark's book carries: the user's rename, else the page's, else its URL. */
export function bookTitle(b: KarakeepBookmark): string {
  return (b.title || b.content.title || b.content.url || "Untitled").trim();
}

export interface ArticleInput {
  bookmarkId: string;
  title: string;
  url: string;
  html: string;
}

export interface Image {
  bytes: Uint8Array;
  contentType: string;
}

/** Downloads an image; null on any failure. */
export type FetchImage = (url: string) => Promise<Image | null>;
/** Scales an image down to at most `maxWidth` pixels wide. */
export type ShrinkImage = (img: Image, maxWidth: number) => Promise<Image>;

export interface BuildOptions {
  fetchImage?: FetchImage;
  shrink?: ShrinkImage;
  /** Total bytes of inlined image data per article; past it images stay remote. */
  maxInlineBytes?: number;
  maxImageWidth?: number;
}

/** The slice of linkedom's DOM this module uses; its own typings are loose. */
interface El {
  tagName: string;
  isConnected: boolean;
  children: ArrayLike<El>;
  innerHTML: string;
  textContent: string | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  querySelectorAll(selector: string): ArrayLike<El>;
  appendChild(child: El): void;
  replaceWith(node: El): void;
  remove(): void;
}
interface Doc {
  createElement(tag: string): El;
  querySelector(selector: string): El | null;
}

export interface BuiltArticle {
  html: string;
  bytes: Uint8Array;
  images: { inlined: number; remote: number };
}

const DEFAULT_MAX_INLINE_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_IMAGE_WIDTH = 1200;

/**
 * Version of the page `buildArticle` lays out. Raising it rebuilds every book
 * the reader has not opened or marked yet (see planner.ts); books they have
 * started keep the file, and so the positions, they were read in.
 */
export const ARTICLE_LAYOUT = 2;

/**
 * Turns a Karakeep article fragment into a standalone HTML book for Readest:
 * a titled page that links to the original, video embeds as watch links
 * (Readest's sanitizer drops iframes silently), and images inlined as data
 * URIs so they work offline.
 */
export async function buildArticle(
  input: ArticleInput,
  opts: BuildOptions = {},
): Promise<BuiltArticle> {
  const document = parseHTML("<!doctype html><html><body><div></div></body></html>")
    .document as unknown as Doc;
  const root = document.querySelector("div");
  if (!root) throw new Error("linkedom produced no container");
  root.innerHTML = input.html;

  replaceVideoEmbeds(document, root);
  for (const s of Array.from(root.querySelectorAll("source"))) s.remove();
  const images = await inlineImages(root, input.url, opts);

  const body = mainContainer(root);
  body.innerHTML = pageHeader(input) + body.innerHTML;

  const html =
    "<!doctype html>\n<html><head>" +
    '<meta charset="utf-8">' +
    `<meta name="karakeep-bookmark" content="${escapeAttr(input.bookmarkId)}">` +
    `<title>${escapeHtml(input.title)}</title>` +
    "</head><body><article>" +
    root.innerHTML +
    "</article></body></html>\n";
  return { html, bytes: new TextEncoder().encode(html), images };
}

/**
 * The title and a link to the original. The title is an `h3` because Readest
 * runs the page through Readability, which removes an `h1` or `h2` that
 * repeats the page's `<title>`.
 */
function pageHeader({ title, url }: ArticleInput): string {
  const heading = `<h3>${escapeHtml(title)}</h3>`;
  const host = /^https?:/i.test(url) ? safeHost(url) : null;
  if (!host) return heading;
  return `${heading}<p><a href="${escapeAttr(url)}">Open the original on ${escapeHtml(host)}</a></p>`;
}

/**
 * The element holding most of the article's text. Readability keeps only the
 * best-scoring container and drops short neighbours, so the page header has to
 * go inside it to reach the reader.
 */
function mainContainer(root: El): El {
  let el = root;
  for (;;) {
    const half = textLength(el) / 2;
    const next = Array.from(el.children).find(
      (c) => /^(DIV|ARTICLE|SECTION|MAIN)$/.test(c.tagName) && textLength(c) > half,
    );
    if (!next) return el;
    el = next;
  }
}

const textLength = (el: El) => (el.textContent ?? "").replace(/\s+/g, "").length;

interface Video {
  provider: "YouTube" | "Vimeo";
  watchUrl: string;
}

function videoFromUrl(raw: string): Video | null {
  let u: URL;
  try {
    u = new URL(raw, "https://invalid.invalid");
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\./, "");
  const yt = /^\/embed\/([\w-]{6,})/.exec(u.pathname);
  if ((host === "youtube.com" || host === "youtube-nocookie.com") && yt) {
    return { provider: "YouTube", watchUrl: `https://www.youtube.com/watch?v=${yt[1]}` };
  }
  const vm = /^\/video\/(\d+)/.exec(u.pathname);
  if (host === "player.vimeo.com" && vm) {
    return { provider: "Vimeo", watchUrl: `https://vimeo.com/${vm[1]}` };
  }
  return null;
}

function videoFromSubstackAttrs(attrs: string | null): Video | null {
  if (!attrs) return null;
  try {
    const id = (JSON.parse(attrs) as { videoId?: unknown }).videoId;
    if (typeof id === "string" && /^[\w-]{6,}$/.test(id)) {
      return { provider: "YouTube", watchUrl: `https://www.youtube.com/watch?v=${id}` };
    }
  } catch {}
  return null;
}

function replaceVideoEmbeds(document: Doc, root: El): void {
  const candidates = root.querySelectorAll("iframe, [data-src], .youtube-wrap");
  for (const el of Array.from(candidates)) {
    if (!el.isConnected) continue;
    const video =
      videoFromUrl(el.getAttribute("src") ?? "") ??
      videoFromUrl(el.getAttribute("data-src") ?? "") ??
      videoFromSubstackAttrs(el.getAttribute("data-attrs"));
    if (!video) {
      if (el.tagName === "IFRAME") el.remove();
      continue;
    }
    const p = document.createElement("p");
    const a = document.createElement("a");
    a.setAttribute("href", video.watchUrl);
    a.textContent = `▶ Watch on ${video.provider}`;
    p.appendChild(a);
    el.replaceWith(p);
  }
}

async function inlineImages(root: El, baseUrl: string, opts: BuildOptions) {
  const budget = opts.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES;
  const maxWidth = opts.maxImageWidth ?? DEFAULT_MAX_IMAGE_WIDTH;
  const cache = new Map<string, string | null>();
  let used = 0;
  const count = { inlined: 0, remote: 0 };

  for (const img of Array.from(root.querySelectorAll("img"))) {
    const url = imageUrl(img, baseUrl);
    for (const attr of ["srcset", "sizes", "data-src", "data-srcset", "loading"]) {
      img.removeAttribute(attr);
    }
    if (!url) continue;
    if (url.startsWith("data:")) {
      img.setAttribute("src", url);
      used += url.length;
      continue;
    }
    img.setAttribute("src", url);

    let dataUri = cache.get(url);
    if (dataUri === undefined) {
      dataUri = null;
      const fetched = opts.fetchImage ? await opts.fetchImage(url) : null;
      if (fetched?.contentType.startsWith("image/")) {
        const small = opts.shrink ? await opts.shrink(fetched, maxWidth) : fetched;
        dataUri = `data:${small.contentType};base64,${Buffer.from(small.bytes).toString("base64")}`;
      }
      cache.set(url, dataUri);
    }
    if (dataUri && used + dataUri.length <= budget) {
      img.setAttribute("src", dataUri);
      used += dataUri.length;
      count.inlined++;
    } else {
      count.remote++;
    }
  }
  return count;
}

/** The image's real URL: `src` unless it is a lazy-load placeholder, then `data-src`, then srcset. */
function imageUrl(img: El, baseUrl: string): string | null {
  const src = img.getAttribute("src") ?? "";
  const lazy = img.getAttribute("data-src") ?? "";
  const set = img.getAttribute("srcset") ?? img.getAttribute("data-srcset") ?? "";
  const isPlaceholder = src === "" || (src.startsWith("data:") && lazy !== "");
  const pick = !isPlaceholder ? src : lazy || largestCandidate(set);
  if (!pick) return null;
  if (pick.startsWith("data:")) return pick;
  try {
    const u = new URL(pick, baseUrl);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

function largestCandidate(srcset: string): string {
  let best = "";
  let bestSize = -1;
  for (const part of srcset.split(",")) {
    const [url, descriptor = "1x"] = part.trim().split(/\s+/);
    if (!url) continue;
    const size = Number.parseFloat(descriptor) || 0;
    if (size > bestSize) {
      best = url;
      bestSize = size;
    }
  }
  return best;
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;");
}
