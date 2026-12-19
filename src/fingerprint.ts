import { md5 } from "js-md5";

/**
 * Readest's book hash: md5 over 1 KiB windows at 0, 1 KiB, 4 KiB, 16 KiB, ...
 * (KOReader's partial MD5). Ported from readest-app `src/utils/md5.ts`
 * (`partialMD5Ranges`/`partialMD5`). The `i = -1` window relies on JS's
 * 32-bit shift wrapping `1024 << -2` to 0; keep the expression as is.
 */
export function partialMD5Ranges(fileSize: number): Array<[number, number]> {
  const step = 1024;
  const size = 1024;
  const ranges: Array<[number, number]> = [];
  for (let i = -1; i <= 10; i++) {
    const start = Math.min(fileSize, step << (2 * i));
    const end = Math.min(start + size, fileSize);
    if (start >= fileSize) break;
    ranges.push([start, end]);
  }
  return ranges;
}

export function partialMD5(bytes: Uint8Array): string {
  const hasher = md5.create();
  for (const [start, end] of partialMD5Ranges(bytes.length)) {
    hasher.update(bytes.subarray(start, end));
  }
  return hasher.hex();
}

/** Readest's short id for a library folder: `md5Fingerprint(name)`. */
export function groupIdFor(groupName: string): string {
  return md5(groupName).slice(0, 7);
}
