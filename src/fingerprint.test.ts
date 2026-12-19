import { describe, expect, test } from "bun:test";
import { groupIdFor, partialMD5 } from "./fingerprint";

// Expected values were produced by running Readest's own md5.ts over the same
// synthetic bytes, so a drift from upstream fails here.
const FIXTURES: Record<number, string> = {
  1: "89e74e640b8c46257a29de0616794d5d",
  255: "386e25b53c06ea1baeedfe1a98fad030",
  1024: "63b2177a7af739b5cc52ab1d1c714702",
  1025: "31d56d8e673d2856b7a4eee144ee8275",
  4096: "fbb2e3b38a23c7d820533df281b4b6ec",
  5000: "5ed57c7e8b80bdccb94703bbbbe792b7",
  70000: "7c495b34b24f561520622156e96f834d",
  300000: "3840df5dc77bb7f3d6d4b67e0979ed0b",
  2000000: "9176994efdf840ffd6a4fb8d1cd31fb1",
};

function synthetic(n: number): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + 7) & 255;
  return b;
}

describe("partialMD5", () => {
  for (const [size, hash] of Object.entries(FIXTURES)) {
    test(`matches Readest for ${size} bytes`, () => {
      expect(partialMD5(synthetic(Number(size)))).toBe(hash);
    });
  }

  test("ignores bytes outside the sampled windows", () => {
    const a = synthetic(70000);
    const b = synthetic(70000);
    b[3000] = (b[3000] ?? 0) ^ 0xff; // 3000 falls in the gap between the 1 KiB and 4 KiB windows
    expect(partialMD5(b)).toBe(partialMD5(a));
    b[4100] = (b[4100] ?? 0) ^ 0xff; // inside the 4 KiB window
    expect(partialMD5(b)).not.toBe(partialMD5(a));
  });
});

test("groupIdFor is Readest's 7-char folder id", () => {
  expect(groupIdFor("Karakeep")).toMatch(/^[0-9a-f]{7}$/);
  expect(groupIdFor("Karakeep")).not.toBe(groupIdFor("karakeep"));
});
