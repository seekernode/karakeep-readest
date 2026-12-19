import type { FetchImage } from "./article";
import type { Fetch } from "./http";

const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

/** Downloads article images for inlining; any failure leaves the image remote. */
export function httpImageFetcher(fetchFn: Fetch = fetch): FetchImage {
  return async (url) => {
    try {
      const res = await fetchFn(url, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Accept: "image/*", "User-Agent": "karakeep-readest" },
      });
      if (!res.ok) return null;
      const contentType = (res.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
      if (!contentType.startsWith("image/")) return null;
      const declared = Number(res.headers.get("content-length") ?? "0");
      if (declared > MAX_IMAGE_BYTES) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return null;
      return { bytes, contentType };
    } catch {
      return null;
    }
  };
}
