import { expect, test } from "bun:test";
import { State } from "./state";

test("run lock: held by a live process, taken over when stale or its holder is gone", () => {
  const s = new State(":memory:");
  const alive = new Set([1, 2]);
  const isAlive = (pid: number) => alive.has(pid);
  expect(s.tryLock(1, 0, 60_000, isAlive)).toBe(true);
  expect(s.tryLock(2, 1_000, 60_000, isAlive)).toBe(false);
  expect(s.tryLock(2, 61_000, 60_000, isAlive)).toBe(true);
  alive.delete(2);
  expect(s.tryLock(1, 62_000, 60_000, isAlive)).toBe(true);
  s.unlock(1);
  alive.add(2);
  expect(s.tryLock(2, 63_000, 60_000, isAlive)).toBe(true);
});

test("errors count attempts and resync clears one bookmark's failures only", () => {
  const s = new State(":memory:");
  s.recordError("bookmark:a", "upload", "boom", 1);
  s.recordError("bookmark:a", "upload", "boom", 2);
  s.recordError("bookmark:b", "upload", "boom", 3);
  s.putNoteFailure({ noteId: "n1", bookmarkId: "a", reason: "not-found", at: 4 });
  expect(s.errors().find((e) => e.key === "bookmark:a")?.attempts).toBe(2);
  s.clearFailures("a");
  expect(s.errors().map((e) => e.key)).toEqual(["bookmark:b"]);
  expect(s.noteFailures()).toEqual([]);
});
