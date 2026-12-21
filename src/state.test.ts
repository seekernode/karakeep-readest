import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  s.recordError("cover:a", "cover", "boom", 3);
  s.putNoteFailure({ noteId: "n1", bookmarkId: "a", reason: "not-found", at: 4 });
  expect(s.errors().find((e) => e.key === "bookmark:a")?.attempts).toBe(2);
  s.clearFailures("a");
  expect(s.errors().map((e) => e.key)).toEqual(["bookmark:b"]);
  expect(s.noteFailures()).toEqual([]);
});

test("a database from before covers and folders keeps its links and gains empty columns", () => {
  const dir = mkdtempSync(join(tmpdir(), "kr-state-"));
  try {
    const path = join(dir, "state.db");
    const old = new Database(path, { create: true });
    old.exec(`CREATE TABLE links (
      bookmark_id TEXT PRIMARY KEY, book_hash TEXT NOT NULL, content_key TEXT NOT NULL,
      tombstoned INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
      INSERT INTO links VALUES ('a', 'h', 'k', 0, 1);`);
    old.close();

    const s = new State(path);
    expect(s.links()).toEqual([
      {
        bookmarkId: "a",
        bookHash: "h",
        contentKey: "k",
        tombstoned: false,
        coverKey: null,
        folder: null,
        tags: null,
        filtered: false,
        layout: 1,
      },
    ]);
    expect(s.listChoices().size).toBe(0);
    s.setCoverKey("a", "banner:1", 2);
    s.close();
    expect(new State(path).links()[0]?.coverKey).toBe("banner:1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("re-linking a bookmark to a new book clears a cover it did not bring", () => {
  const s = new State(":memory:");
  s.putLink(
    { bookmarkId: "a", bookHash: "h1", contentKey: "k", tombstoned: false, coverKey: "c" },
    1,
  );
  s.putLink({ bookmarkId: "a", bookHash: "h2", contentKey: "k2", tombstoned: false }, 2);
  expect(s.links()[0]?.coverKey).toBeNull();
});

test("a list choice survives re-linking the bookmark to a new book", () => {
  const s = new State(":memory:");
  s.setListChoice("a", { listId: "l", known: ["l"] }, 1);
  expect(s.listChoices().size).toBe(0);
  s.putLink({ bookmarkId: "a", bookHash: "h1", contentKey: "k", tombstoned: false }, 1);
  s.setListChoice("a", { listId: "l", known: ["l", "m"] }, 2);
  s.putLink({ bookmarkId: "a", bookHash: "h2", contentKey: "k2", tombstoned: false }, 3);
  expect(s.listChoices().get("a")).toEqual({ listId: "l", known: ["l", "m"] });
});

test("clearing one failure by key leaves the bookmark's other failures", () => {
  const s = new State(":memory:");
  s.recordError("bookmark:a", "upload", "boom", 1);
  s.recordError("tags:a", "tags", "boom", 1);
  s.putNoteFailure({ noteId: "n1", bookmarkId: "a", reason: "not-found", at: 2 });
  expect(s.clearFailure("note:n1")).toBe(true);
  expect(s.clearFailure("tags:a")).toBe(true);
  expect(s.clearFailure("tags:a")).toBe(false);
  expect(s.noteFailures()).toEqual([]);
  expect(s.errors().map((e) => e.key)).toEqual(["bookmark:a"]);
});

test("the last change is the latest pass that did something, not the latest pass", () => {
  const s = new State(":memory:");
  const pass = (at: number, actions: number, dryRun = false) =>
    s.finishRun(s.startRun(at, dryRun), at + 1, actions, 0, "");
  pass(10, 2);
  pass(20, 0);
  pass(30, 5, true);
  expect(s.lastRun()?.startedAt).toBe(20);
  expect(s.lastRun(true)?.startedAt).toBe(10);
});
