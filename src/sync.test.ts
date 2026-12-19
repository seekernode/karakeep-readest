import { beforeEach, describe, expect, test } from "bun:test";
import type { KarakeepBookmark } from "./article";
import type { Karakeep, NewHighlight } from "./karakeep";
import { karakeepText } from "./locate";
import type { RNote } from "./planner";
import type { Readest, ReadestBook } from "./readest";
import { State } from "./state";
import { MAX_ATTEMPTS, runSync, type SyncDeps } from "./sync";

const ARTICLE =
  "<div><p>The first paragraph sets the scene.</p>" +
  "<p>A <em>memorable</em> line worth keeping.</p>" +
  "<p>The closing paragraph wraps up.</p></div>";

class FakeKarakeep implements Karakeep {
  bookmarks = new Map<string, KarakeepBookmark>();
  highlights = new Map<string, NewHighlight>();
  failArchive = false;
  private nextId = 1;

  async ping() {}
  async listHighlights(bookmarkId: string) {
    return [...this.highlights.entries()]
      .filter(([, h]) => h.bookmarkId === bookmarkId)
      .map(([id, h]) => ({ ...h, id }));
  }

  add(id: string, html = ARTICLE) {
    this.bookmarks.set(id, {
      id,
      title: `Article ${id}`,
      archived: false,
      content: { type: "link", url: `https://example.com/${id}`, htmlContent: html },
    });
  }
  async listUnarchived() {
    return [...this.bookmarks.values()].filter((b) => !b.archived).map((b) => structuredClone(b));
  }
  async getBookmark(id: string) {
    const b = this.bookmarks.get(id);
    return b ? structuredClone(b) : null;
  }
  async getAssetText(): Promise<string> {
    throw new Error("no assets in this fake");
  }
  async setArchived(id: string, archived: boolean) {
    if (this.failArchive) throw new Error("karakeep unavailable");
    const b = this.bookmarks.get(id);
    if (!b) throw new Error("404");
    b.archived = archived;
  }
  async createHighlight(h: NewHighlight) {
    const id = `h${this.nextId++}`;
    this.highlights.set(id, h);
    return { id };
  }
  async deleteHighlight(id: string) {
    this.highlights.delete(id);
  }
}

/** Stores pushed records whole, as the real server does (absent fields become null). */
class FakeReadest implements Readest {
  books = new Map<string, ReadestBook>();
  files = new Map<string, Uint8Array>();
  notes = new Map<string, RNote>();
  failUpload = false;
  async ping() {}
  async pullBooks() {
    return [...this.books.values()].map((b) => structuredClone(b));
  }
  async pullNotes() {
    return [...this.notes.values()].map((n) => structuredClone(n));
  }
  async pushBooks(books: ReadestBook[]) {
    for (const b of books) this.books.set(b.hash, structuredClone(b));
  }
  async uploadBook(hash: string, ext: string, bytes: Uint8Array) {
    if (this.failUpload) throw new Error("storage unavailable");
    this.files.set(`${hash}.${ext}`, bytes);
  }
  addNote(id: string, bookHash: string, text: string, over: Partial<RNote> = {}) {
    this.notes.set(id, {
      id,
      bookHash,
      type: "annotation",
      text,
      note: "",
      color: "yellow",
      deletedAt: null,
      ...over,
    });
  }
}

let k: FakeKarakeep;
let r: FakeReadest;
let state: State;
let clock: number;
let deps: SyncDeps;

beforeEach(() => {
  k = new FakeKarakeep();
  r = new FakeReadest();
  state = new State(":memory:");
  clock = 1_000_000;
  deps = {
    karakeep: k,
    readest: r,
    state,
    now: () => ++clock,
    log: () => {},
    groupName: "Karakeep",
    maxUploads: 10,
  };
});

const sync = (opts?: { dryRun?: boolean }) => runSync(deps, opts);
const hashOf = (bookmarkId: string) =>
  state.links().find((l) => l.bookmarkId === bookmarkId)?.bookHash as string;
const bookOf = (bookmarkId: string) => r.books.get(hashOf(bookmarkId)) as ReadestBook;

describe("sync: books", () => {
  test("an unarchived article becomes an unread book in the folder, once", async () => {
    k.add("a");
    const first = await sync();
    expect(first.planned.map((a) => a.kind)).toEqual(["upload"]);
    const book = bookOf("a");
    expect(book).toMatchObject({
      format: "HTML",
      title: "Article a",
      groupName: "Karakeep",
      readingStatus: "unread",
      deletedAt: null,
    });
    expect(book.metadata).toMatchObject({ karakeepId: "a" });
    expect(r.files.has(`${book.hash}.html`)).toBe(true);
    expect((await sync()).planned).toEqual([]);
  });

  test("finishing a book archives the bookmark and removes the book, once", async () => {
    k.add("a");
    await sync();
    const hash = hashOf("a");
    (r.books.get(hash) as ReadestBook).readingStatus = "finished";
    await sync();
    expect(k.bookmarks.get("a")?.archived).toBe(true);
    expect(r.books.get(hash)?.deletedAt).not.toBeNull();
    expect((await sync()).planned).toEqual([]);
  });

  test("un-archiving a finished article brings its book back as unread", async () => {
    k.add("a");
    await sync();
    (bookOf("a") as ReadestBook).readingStatus = "finished";
    await sync();
    (k.bookmarks.get("a") as KarakeepBookmark).archived = false;
    await sync();
    expect(bookOf("a")).toMatchObject({ deletedAt: null, readingStatus: "unread" });
    expect(k.bookmarks.get("a")?.archived).toBe(false);
    expect((await sync()).planned).toEqual([]);
  });

  test("deleting a book in Readest archives the bookmark", async () => {
    k.add("a");
    await sync();
    bookOf("a").deletedAt = clock;
    await sync();
    expect(k.bookmarks.get("a")?.archived).toBe(true);
    expect((await sync()).planned).toEqual([]);
  });

  test("archiving in Karakeep removes the book", async () => {
    k.add("a");
    await sync();
    (k.bookmarks.get("a") as KarakeepBookmark).archived = true;
    await sync();
    expect(bookOf("a").deletedAt).not.toBeNull();
    expect((await sync()).planned).toEqual([]);
  });

  test("a re-pushed book keeps the fields the app set (the server nulls absent ones)", async () => {
    k.add("a");
    await sync();
    Object.assign(bookOf("a"), { progress: [3, 10], readingStatus: "finished", tags: ["x"] });
    await sync();
    expect(bookOf("a")).toMatchObject({ progress: [3, 10], tags: ["x"] });
  });

  test("a failed archive leaves the book in place and is retried", async () => {
    k.add("a");
    await sync();
    bookOf("a").readingStatus = "finished";
    k.failArchive = true;
    const failed = await sync();
    expect(failed.failed).toHaveLength(1);
    expect(bookOf("a").deletedAt).toBeNull();
    expect(state.errors()[0]).toMatchObject({ key: "bookmark:a", action: "archive" });
    k.failArchive = false;
    await sync();
    expect(k.bookmarks.get("a")?.archived).toBe(true);
    expect(bookOf("a").deletedAt).not.toBeNull();
    expect(state.errors()).toEqual([]);
  });

  test("uploads past the per-run cap wait for the next pass", async () => {
    for (const id of ["a", "b", "c"]) k.add(id);
    deps.maxUploads = 2;
    const first = await sync();
    expect(first.deferred).toBe(1);
    expect(r.books.size).toBe(2);
    await sync();
    expect(r.books.size).toBe(3);
  });

  test("an upload that keeps failing is held until resync", async () => {
    k.add("a");
    r.failUpload = true;
    for (let i = 0; i < MAX_ATTEMPTS; i++) await sync();
    r.failUpload = false;
    const held = await sync();
    expect(held.held).toBe(1);
    expect(r.books.size).toBe(0);
    state.clearFailures("a");
    await sync();
    expect(r.books.size).toBe(1);
  });

  test("a re-crawled, never-highlighted article replaces its book", async () => {
    k.add("a");
    await sync();
    const oldHash = hashOf("a");
    (k.bookmarks.get("a") as KarakeepBookmark).content.htmlContent =
      "<div><p>Rewritten text.</p></div>";
    await sync();
    expect(hashOf("a")).not.toBe(oldHash);
    expect(r.books.get(oldHash)?.deletedAt).not.toBeNull();
    expect(bookOf("a").deletedAt).toBeNull();
    expect((await sync()).planned).toEqual([]);
  });

  test("a dry run changes nothing", async () => {
    k.add("a");
    const report = await sync({ dryRun: true });
    expect(report.planned).toHaveLength(1);
    expect(r.books.size).toBe(0);
    expect(state.links()).toEqual([]);
  });
});

describe("sync: highlights", () => {
  test("a Readest highlight becomes a Karakeep highlight at Karakeep's offsets, once", async () => {
    k.add("a");
    await sync();
    r.addNote("n1", hashOf("a"), "A memorable line\nworth keeping.", {
      note: "my thought",
      color: "green",
    });
    await sync();
    const [h] = [...k.highlights.values()];
    const text = karakeepText(ARTICLE);
    expect(h).toMatchObject({ bookmarkId: "a", note: "my thought", color: "green" });
    expect(text.slice(h?.startOffset, h?.endOffset)).toBe("A memorable line worth keeping.");
    expect((await sync()).planned).toEqual([]);
  });

  test("an unknown colour falls back to yellow and an empty note to none", async () => {
    k.add("a");
    await sync();
    r.addNote("n1", hashOf("a"), "The closing paragraph", { color: "violet", note: "" });
    await sync();
    expect([...k.highlights.values()][0]).toMatchObject({ color: "yellow", note: null });
  });

  test("a quote that is not in Karakeep's text is recorded, not guessed, until resync", async () => {
    k.add("a");
    await sync();
    r.addNote("n1", hashOf("a"), "text that is nowhere in the article");
    await sync();
    expect(k.highlights.size).toBe(0);
    expect(state.noteFailures()).toEqual([
      expect.objectContaining({ noteId: "n1", reason: "not-found" }),
    ]);
    expect((await sync()).planned).toEqual([]);
    state.clearFailures("a");
    expect((await sync()).planned.map((a) => a.kind)).toEqual(["create-highlight"]);
  });

  test("removing the highlight in Readest removes the one the bridge made", async () => {
    k.add("a");
    await sync();
    r.addNote("n1", hashOf("a"), "The closing paragraph");
    await sync();
    (r.notes.get("n1") as RNote).deletedAt = clock;
    await sync();
    expect(k.highlights.size).toBe(0);
    expect(state.highlights()).toEqual([]);
  });

  test("a highlighted article is not replaced on re-crawl", async () => {
    k.add("a");
    await sync();
    r.addNote("n1", hashOf("a"), "The closing paragraph");
    await sync();
    const hash = hashOf("a");
    (k.bookmarks.get("a") as KarakeepBookmark).content.htmlContent =
      "<div><p>The closing paragraph, rewritten.</p></div>";
    await sync();
    expect(hashOf("a")).toBe(hash);
  });
});

describe("rebuild", () => {
  test("recovers links and highlight mappings, so the next sync does nothing", async () => {
    const { rebuild } = await import("./rebuild");
    for (const id of ["a", "b"]) k.add(id);
    await sync();
    r.addNote("n1", hashOf("a"), "The closing paragraph");
    await sync();
    bookOf("b").readingStatus = "finished";
    await sync();
    const before = { links: state.links(), highlights: state.highlights() };

    state.resetLinks();
    await rebuild(deps);
    expect(state.links().sort((x, y) => x.bookmarkId.localeCompare(y.bookmarkId))).toEqual(
      before.links.sort((x, y) => x.bookmarkId.localeCompare(y.bookmarkId)),
    );
    expect(state.highlights()).toEqual(before.highlights);
    expect((await sync()).planned).toEqual([]);
  });
});
