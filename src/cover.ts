import { md5 } from "js-md5";
import type { KarakeepBookmark } from "./article";
import { errorMessage } from "./redact";
import { renderTitleCover } from "./render";

/**
 * A book's cover: the article's preview image (Karakeep's `bannerImage` asset,
 * taken from the page's og:image), or a rendered title-and-site cover when
 * there is none or it cannot be used. Banner bytes are untrusted, so they are
 * size-capped, sniffed, and never allowed to fail the book.
 */

// Readest stores the cover as `cover.png` whatever its format: every client
// decodes it by its header, not its name (readest-app's own Audiobookshelf
// import writes the server's JPEGs there).
export const MAX_COVER_BYTES = 2 * 1024 * 1024;
// Bump to redraw every title cover after a change to how they look.
const TITLE_COVER_VERSION = 1;

export type ImageType = "jpeg" | "png" | "webp" | "gif";

/** Fetches an asset's bytes, failing past `maxBytes` or on a slow server. */
export type FetchAsset = (assetId: string, maxBytes: number) => Promise<Uint8Array>;

export interface Cover {
  bytes: Uint8Array;
  source: "banner" | "title";
  /** Why a banner was not used, when there was one. */
  reason?: string;
}

const startsWith = (b: Uint8Array, sig: number[], at = 0) =>
  b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** The raster format of `bytes` by its signature, or null for anything else (SVG included). */
export function imageType(b: Uint8Array): ImageType | null {
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWith(b, [137, 80, 78, 71, 13, 10, 26, 10])) return "png";
  if (startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8)) return "webp";
  if (startsWith(b, ascii("GIF87a")) || startsWith(b, ascii("GIF89a"))) return "gif";
  return null;
}

/** The publisher Karakeep found, else the link's host without `www.`. */
export function siteName(b: KarakeepBookmark): string {
  const publisher = b.content.publisher?.trim();
  if (publisher) return publisher;
  try {
    return new URL(b.content.url ?? "").hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function bannerAsset(b: KarakeepBookmark): { id: string; size?: number } | null {
  return b.assets?.find((a) => a.assetType === "bannerImage") ?? null;
}

/**
 * Identifies the cover a bookmark should have, so the bridge can tell a book
 * whose cover is current from one that needs a (new) cover without fetching it.
 */
export function coverKey(b: KarakeepBookmark, title: string): string {
  const banner = bannerAsset(b);
  if (banner) return `banner:${banner.id}`;
  return `title:${md5(`${TITLE_COVER_VERSION}\n${title}\n${siteName(b)}`)}`;
}

/** The cover for a bookmark. Never throws for a bad banner; it falls back instead. */
export async function makeCover(
  b: KarakeepBookmark,
  title: string,
  fetchAsset: FetchAsset,
): Promise<Cover> {
  const banner = bannerAsset(b);
  let reason: string | undefined;
  if (banner) {
    if ((banner.size ?? 0) > MAX_COVER_BYTES) {
      reason = `banner too big (${banner.size} bytes)`;
    } else {
      try {
        const bytes = await fetchAsset(banner.id, MAX_COVER_BYTES);
        if (imageType(bytes)) return { bytes, source: "banner" };
        reason = "banner is not an image Readest can show";
      } catch (e) {
        reason = `banner unavailable: ${errorMessage(e)}`;
      }
    }
  }
  return {
    bytes: renderTitleCover({ title, site: siteName(b) }),
    source: "title",
    ...(reason ? { reason } : {}),
  };
}
