import { beforeEach, describe, expect, test } from "bun:test";
import type { KarakeepBookmark } from "./article";
import { imageType } from "./cover";
import { groupIdFor, partialMD5 } from "./fingerprint";
import type { KList } from "./folders";
import type { Karakeep, NewHighlight } from "./karakeep";
import { karakeepText } from "./locate";
import type { RNote } from "./planner";
import type { Readest, ReadestBook } from "./readest";
import { DEFAULT_SETTINGS, resolveSettings, type Settings } from "./settings";
import { State } from "./state";
import { FILTER_HOLD_KEY, MAX_ATTEMPTS, runSync, type SyncDeps } from "./sync";

const ARTICLE =
  "<div><p>The first paragraph sets the scene.</p>" +
  "<p>A <em>memorable</em> line worth keeping.</p>" +
  "<p>The closing paragraph wraps up.</p></div>";

class FakeKarakeep implements Karakeep {
  bookmarks = new Map<string, KarakeepBookmark>();
  highlights = new Map<string, NewHighlight>();
  assets = new Map<string, Uint8Array>();
  failArchive = false;
  failLists = false;
  failSearch = false;
  failTags = false;
  searches: string[] = [];
  lists = new Map<string, KList>();
  /** list id -> bookmark ids, in the order they were added. */
  members = new Map<string, string[]>();
  private nextId = 1;

  async listLists() {
    if (this.failLists) throw new Error("karakeep unavailable");
    return [...this.lists.values()].map((l) => ({ ...l }));
  }
  async listBookmarkIds(listId: string) {
    return [...(this.members.get(listId) ?? [])];
  }
  addList(id: string, name: string, over: Partial<KList> = {}) {
    this.lists.set(id, { id, name, parentId: null, type: "manual", ...over });
  }
  /** Lists made through the API, in order. */
  created: string[] = [];
  async createList(l: { name: string; parentId: string | null }) {
    const id = `l${this.nextId++}`;
    this.addList(id, l.name, { parentId: l.parentId });
    this.created.push(id);
    return { ...(this.lists.get(id) as KList) };
  }
  // Synchronous bodies, so a test can call them without awaiting.
  async addToList(listId: string, bookmarkId: string) {
    const l = this.lists.get(listId);
    if (!l) throw new Error("404");
    if (this.members.get(listId)?.includes(bookmarkId)) return;
    this.members.set(listId, [...(this.members.get(listId) ?? []), bookmarkId]);
  }
  async removeFromList(listId: string, bookmarkId: string) {
    this.members.set(
      listId,
      (this.members.get(listId) ?? []).filter((id) => id !== bookmarkId),
    );
  }

  /**
   * Understands only what the tests send: `(#a or #b) -is:archived`. The real
   * syntax is Karakeep's own, checked against a live server.
   */
  async searchIds(query: string) {
    this.searches.push(query);
    if (this.failSearch) throw new Error("search unavailable");
    const m = /^\((.*)\) -is:archived$/.exec(query);
    if (!m) throw new Error(`fake cannot parse ${query}`);
    const want = (m[1] as string).split(" or ").map((t) => t.trim().replace(/^#/, ""));
    const ids = [...this.bookmarks.values()]
      .filter((b) => !b.archived && (b.tags ?? []).some((t) => want.includes(t.name)))
      .map((b) => b.id);
    return new Set(ids);
  }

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
    throw new Error("no article assets in this fake");
  }
  async getAssetBytes(id: string, maxBytes: number) {
    const bytes = this.assets.get(id);
    if (!bytes) throw new Error("404");
    if (bytes.length > maxBytes) throw new Error("over the limit");
    return bytes;
  }
  /** Gives a bookmark a preview image, as Karakeep's crawler does. */
  addBanner(bookmarkId: string, assetId: string, bytes: Uint8Array) {
    const b = this.bookmarks.get(bookmarkId) as KarakeepBookmark;
    b.assets = [
      ...(b.assets ?? []).filter((a) => a.assetType !== "bannerImage"),
      { id: assetId, assetType: "bannerImage", size: bytes.length },
    ];
    this.assets.set(assetId, bytes);
  }
  /** Attaches a tag, as a person or Karakeep's AI would. */
  tag(bookmarkId: string, name: string, attachedBy: "ai" | "human" = "human") {
    const b = this.bookmarks.get(bookmarkId) as KarakeepBookmark;
    b.tags = [...(b.tags ?? []), { id: `t-${name}`, name, attachedBy }];
  }
  untag(bookmarkId: string, name: string) {
    const b = this.bookmarks.get(bookmarkId) as KarakeepBookmark;
    b.tags = (b.tags ?? []).filter((t) => t.name !== name);
  }
  async attachTags(bookmarkId: string, names: string[]) {
    if (this.failTags) throw new Error("karakeep unavailable");
    for (const n of names) {
      const has = this.bookmarks.get(bookmarkId)?.tags?.some((t) => t.name === n);
      if (!has) this.tag(bookmarkId, n);
    }
  }
  async detachTags(bookmarkId: string, tagIds: string[]) {
    const b = this.bookmarks.get(bookmarkId) as KarakeepBookmark;
    b.tags = (b.tags ?? []).filter((t) => !tagIds.includes(t.id));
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
  covers = new Map<string, Uint8Array>();
  failUpload = false;
  failCover = false;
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
  async uploadCover(hash: string, bytes: Uint8Array) {
    if (this.failCover) throw new Error("storage unavailable");
    this.covers.set(hash, bytes);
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
    settings: () => EVERYTHING,
  };
});

// Most tests are about other modules, so they sync every bookmark with every module on.
const EVERYTHING: Settings = {
  ...DEFAULT_SETTINGS,
  archiveOnFinish: true,
  syncQuery: "*",
  excludeDomains: [],
};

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

  /** Makes a bookmark's book look like one built in the first page layout. */
  function ageLayout(id: string, over: Partial<ReadestBook> = {}): string {
    const { hash, ...rest } = bookOf(id);
    const old = `old-${id}`;
    r.books.delete(hash);
    r.books.set(old, { ...rest, hash: old, ...over });
    const l = state.links().find((l) => l.bookmarkId === id);
    if (!l) throw new Error("no link");
    state.putLink({ ...l, bookHash: old, layout: 1 }, 1);
    return old;
  }

  test("untouched books from the old page layout are rebuilt once, in place", async () => {
    for (const id of ["a", "opened", "bookmarked"]) k.add(id);
    await sync();
    const old = ageLayout("a", { createdAt: 77, tags: ["mine"] });
    const opened = ageLayout("opened", { progress: [3, 9] });
    const bookmarked = ageLayout("bookmarked");
    r.addNote("n1", bookmarked, "", { type: "bookmark" });

    const kinds = (await sync()).planned.map((a) => a.kind);
    expect(kinds.filter((k) => k === "replace")).toHaveLength(1);
    expect(hashOf("a")).not.toBe(old);
    expect(r.books.get(old)?.deletedAt).not.toBeNull();
    expect(bookOf("a")).toMatchObject({ createdAt: 77, tags: ["mine"], deletedAt: null });
    expect(new TextDecoder().decode(r.files.get(`${hashOf("a")}.html`))).toContain(
      "Open the original on example.com",
    );

    expect(hashOf("opened")).toBe(opened);
    expect(hashOf("bookmarked")).toBe(bookmarked);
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

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

describe("sync: covers", () => {
  test("a new book gets the article's preview image as its cover, advertised on the book", async () => {
    k.add("a");
    k.addBanner("a", "img-a", JPEG);
    await sync();
    const hash = hashOf("a");
    expect(r.covers.get(hash)).toEqual(JPEG);
    expect(bookOf("a").coverHash).toBe(partialMD5(JPEG));
    expect(bookOf("a").coverUpdatedAt).toBeGreaterThan(0);
    expect((await sync()).planned).toEqual([]);
  });

  test("an article without a preview image gets a title cover", async () => {
    k.add("a");
    await sync();
    const cover = r.covers.get(hashOf("a")) as Uint8Array;
    expect(imageType(cover)).toBe("png");
    expect(bookOf("a").coverHash).toBe(partialMD5(cover));
  });

  test("a preview image that cannot be fetched still leaves the book with a cover", async () => {
    k.add("a");
    k.addBanner("a", "img-a", JPEG);
    k.assets.delete("img-a");
    const report = await sync();
    expect(report.failed).toEqual([]);
    expect(r.files.size).toBe(1);
    expect(imageType(r.covers.get(hashOf("a")) as Uint8Array)).toBe("png");
  });

  test("a failed cover upload never blocks the book and is retried on a later pass", async () => {
    k.add("a");
    r.failCover = true;
    const first = await sync();
    expect(first.failed).toEqual([]);
    expect(bookOf("a").uploadedAt).toBeGreaterThan(0);
    expect(bookOf("a").coverHash ?? null).toBeNull();
    r.failCover = false;
    const second = await sync();
    expect(second.planned.map((a) => a.kind)).toEqual(["cover"]);
    expect(r.covers.has(hashOf("a"))).toBe(true);
  });

  test("books from before covers get one without being re-uploaded", async () => {
    k.add("a");
    await sync();
    const hash = hashOf("a");
    // As a link from before covers: no cover recorded, none in Readest.
    state.putLink({ ...state.links()[0], coverKey: null } as never, 1);
    r.covers.clear();
    r.books.set(hash, { ...bookOf("a"), coverHash: null, coverUpdatedAt: null, progress: [3, 9] });
    const filesBefore = [...r.files.keys()];
    k.addBanner("a", "img-a", JPEG);

    const report = await sync();
    expect(report.planned.map((a) => a.kind)).toEqual(["cover"]);
    expect(hashOf("a")).toBe(hash);
    expect([...r.files.keys()]).toEqual(filesBefore);
    expect(r.covers.get(hash)).toEqual(JPEG);
    expect(r.books.get(hash)).toMatchObject({ coverHash: partialMD5(JPEG), progress: [3, 9] });
    expect((await sync()).planned).toEqual([]);
  });

  test("backfilled covers share the per-pass upload cap, after new books", async () => {
    for (const id of ["a", "b", "c"]) k.add(id);
    await sync();
    for (const l of state.links()) state.putLink({ ...l, coverKey: null }, 1);
    k.add("d");
    deps.maxUploads = 2;
    const report = await sync();
    expect(report.planned.map((a) => a.kind)).toEqual(["upload", "cover", "cover", "cover"]);
    expect(report.done).toBe(2);
    expect(report.deferred).toBe(2);
  });

  test("a new preview image replaces the cover on the same book", async () => {
    k.add("a");
    k.addBanner("a", "img-1", JPEG);
    await sync();
    const hash = hashOf("a");
    const next = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 9, 9]);
    k.addBanner("a", "img-2", next);
    await sync();
    expect(hashOf("a")).toBe(hash);
    expect(r.covers.get(hash)).toEqual(next);
    expect(bookOf("a").coverHash).toBe(partialMD5(next));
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
    // Which tags the bridge wrote is not recoverable; the next pass records them again.
    const noTags = (ls: ReturnType<typeof state.links>) =>
      ls
        .map((l) => ({ ...l, tags: null }))
        .sort((x, y) => x.bookmarkId.localeCompare(y.bookmarkId));
    expect(noTags(state.links())).toEqual(noTags(before.links));
    expect(state.highlights()).toEqual(before.highlights);
    const next = (await sync()).planned;
    expect(next.every((a) => a.kind === "tags" && !a.push)).toBe(true);
    expect((await sync()).planned).toEqual([]);
  });
});

describe("sync: settings", () => {
  beforeEach(() => {
    deps.settings = () => resolveSettings({ KR_SYNC_QUERY: "*" }, state.storedSettings()).settings;
  });

  test("covers off: a new book has no cover; switching on backfills it without re-upload", async () => {
    state.setSetting("covers", "off", 1);
    k.add("a");
    await sync();
    const hash = hashOf("a");
    expect(r.covers.size).toBe(0);
    expect(bookOf("a").coverHash ?? null).toBeNull();
    expect((await sync()).planned).toEqual([]);
    state.unsetSetting("covers");
    expect((await sync()).planned.map((a) => a.kind)).toEqual(["cover"]);
    expect(hashOf("a")).toBe(hash);
    expect(r.covers.has(hash)).toBe(true);
  });

  test("by default a finished book stays on the shelf and its bookmark unarchived", async () => {
    k.add("a");
    k.add("b");
    await sync();
    bookOf("a").readingStatus = "finished";
    bookOf("b").deletedAt = clock;
    await sync();
    expect(k.bookmarks.get("a")?.archived).toBe(false);
    expect(bookOf("a")).toMatchObject({ deletedAt: null, readingStatus: "finished" });
    expect(k.bookmarks.get("b")?.archived).toBe(false);
    expect(bookOf("b").deletedAt).not.toBeNull();
    expect((await sync()).planned).toEqual([]);
  });

  test("a stored change applies to the very next pass", async () => {
    k.add("a");
    await sync();
    bookOf("a").readingStatus = "finished";
    await sync();
    expect(k.bookmarks.get("a")?.archived).toBe(false);
    state.setSetting("archive_on_finish", "on", 1);
    await sync();
    expect(k.bookmarks.get("a")?.archived).toBe(true);
  });

  test("highlights_to_karakeep off: a highlight waits, and goes once switched on", async () => {
    k.add("a");
    await sync();
    state.setSetting("highlights_to_karakeep", "off", 1);
    r.addNote("n1", hashOf("a"), "The closing paragraph");
    await sync();
    expect(k.highlights.size).toBe(0);
    state.unsetSetting("highlights_to_karakeep");
    await sync();
    expect(k.highlights.size).toBe(1);
  });

  test("articles off: a new bookmark waits, and arrives once switched on", async () => {
    state.setSetting("articles", "off", 1);
    k.add("a");
    expect((await sync()).planned).toEqual([]);
    state.unsetSetting("articles");
    expect((await sync()).planned.map((a) => a.kind)).toEqual(["upload"]);
  });
});

describe("sync: folders", () => {
  beforeEach(() => {
    deps.settings = () => resolveSettings({ KR_SYNC_QUERY: "*" }, state.storedSettings()).settings;
  });

  const folderOf = (id: string) => bookOf(id).groupName;

  test("a bookmark is filed under its list's folder, nested lists nest, no list is the root", async () => {
    k.addList("t", "Tech");
    k.addList("r", "Rust", { parentId: "t" });
    k.add("a");
    k.add("b");
    k.add("c");
    k.addToList("t", "a");
    k.addToList("r", "b");
    await sync();
    expect(folderOf("a")).toBe("Karakeep/Tech");
    expect(bookOf("b")).toMatchObject({
      groupName: "Karakeep/Tech/Rust",
      groupId: groupIdFor("Karakeep/Tech/Rust"),
    });
    expect(folderOf("c")).toBe("Karakeep");
    expect((await sync()).planned).toEqual([]);
  });

  test("smart lists are skipped", async () => {
    k.addList("s", "Search", { type: "smart" });
    k.add("a");
    k.addToList("s", "a");
    await sync();
    expect(folderOf("a")).toBe("Karakeep");
  });

  test("a move or rename in Karakeep moves the book and nothing else about it", async () => {
    k.addList("t", "Tech");
    k.addList("c", "Cooking");
    k.add("a");
    k.addToList("t", "a");
    await sync();
    const hash = hashOf("a");
    r.addNote("n1", hash, "The closing paragraph");
    Object.assign(bookOf("a"), { progress: [3, 10], readingStatus: "reading" });
    await sync();
    const files = [...r.files.keys()];

    k.addToList("c", "a");
    k.removeFromList("t", "a");
    await sync();
    expect(folderOf("a")).toBe("Karakeep/Cooking");

    (k.lists.get("c") as KList).name = "Food";
    const moved = await sync();
    expect(moved.planned.map((a) => a.kind)).toEqual(["folder", "tags"]);
    expect(bookOf("a").tags).toEqual(["list:Food"]);
    expect(folderOf("a")).toBe("Karakeep/Food");

    expect(hashOf("a")).toBe(hash);
    expect(bookOf("a")).toMatchObject({ progress: [3, 10], readingStatus: "reading" });
    expect(r.notes.get("n1")?.deletedAt).toBeNull();
    expect([...r.files.keys()]).toEqual(files);
    expect((await sync()).planned).toEqual([]);
  });

  test("a bookmark in several lists stays put, and follows a list it newly joins", async () => {
    k.addList("t", "Tech");
    k.addList("c", "Cooking");
    k.addList("z", "Zines");
    k.add("a");
    k.addToList("t", "a");
    k.addToList("c", "a");
    await sync();
    expect(folderOf("a")).toBe("Karakeep/Cooking");
    expect((await sync()).planned).toEqual([]);
    k.addToList("z", "a");
    await sync();
    expect(folderOf("a")).toBe("Karakeep/Zines");
    expect((await sync()).planned).toEqual([]);
    k.removeFromList("z", "a");
    await sync();
    expect(folderOf("a")).toBe("Karakeep/Cooking");
  });

  test("books from before folders move from the root without being re-uploaded", async () => {
    state.setSetting("folders", "off", 1);
    k.addList("t", "Tech");
    k.add("a");
    k.addToList("t", "a");
    await sync();
    expect(folderOf("a")).toBe("Karakeep");
    const hash = hashOf("a");
    const files = r.files.size;
    expect((await sync()).planned).toEqual([]);
    state.unsetSetting("folders");
    await sync();
    expect(folderOf("a")).toBe("Karakeep/Tech");
    expect(hashOf("a")).toBe(hash);
    expect(r.files.size).toBe(files);
  });

  test("a book the reader moved out of the Karakeep tree, or another book, is never touched", async () => {
    k.addList("t", "Tech");
    k.add("a");
    await sync();
    await r.pushBooks([
      {
        hash: "other",
        format: "EPUB",
        title: "Novel",
        author: "",
        groupName: "Novels",
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    bookOf("a").groupName = "Novels";
    k.addToList("t", "a");
    expect((await sync()).planned.map((a) => a.kind)).toEqual(["tags"]);
    expect(folderOf("a")).toBe("Novels");
    expect(r.books.get("other")?.updatedAt).toBe(1);
  });

  test("a re-crawled book the reader moved out keeps its place", async () => {
    k.add("a");
    await sync();
    const old = hashOf("a");
    bookOf("a").groupName = "Novels";
    (k.bookmarks.get("a") as KarakeepBookmark).content.htmlContent = `${ARTICLE}<p>New ending.</p>`;
    await sync();
    expect(hashOf("a")).not.toBe(old);
    expect(folderOf("a")).toBe("Novels");
    expect((await sync()).planned).toEqual([]);
  });

  test("unreadable lists: articles still sync, to the root, and nothing moves", async () => {
    k.addList("t", "Tech");
    k.add("a");
    k.addToList("t", "a");
    await sync();
    k.failLists = true;
    k.add("b");
    k.addToList("t", "b");
    const lines: string[] = [];
    deps.log = (l) => lines.push(l);
    const report = await sync();
    expect(report.planned.map((a) => a.kind)).toEqual(["upload"]);
    expect(folderOf("a")).toBe("Karakeep/Tech");
    expect(folderOf("b")).toBe("Karakeep");
    expect(lines.some((l) => l.includes("could not read Karakeep lists"))).toBe(true);
    k.failLists = false;
    await sync();
    expect(folderOf("b")).toBe("Karakeep/Tech");
  });

  test("folders off: lists are not read at all", async () => {
    state.setSetting("folders", "off", 1);
    k.failLists = true;
    k.add("a");
    const report = await sync();
    expect(report.failed).toEqual([]);
    expect(folderOf("a")).toBe("Karakeep");
  });

  const twoWay = async () => {
    k.addList("t", "Tech");
    k.addList("c", "Cooking");
    k.addList("z", "Zines");
    k.add("a");
    k.addToList("t", "a");
    k.addToList("z", "a");
    await sync();
    expect(folderOf("a")).toBe("Karakeep/Tech");
    const hash = hashOf("a");
    r.addNote("n1", hash, "The closing paragraph");
    Object.assign(bookOf("a"), { progress: [3, 10], readingStatus: "reading" });
    await sync();
    return { hash, files: [...r.files.keys()] };
  };
  const untouched = (hash: string, files: string[]) => {
    expect(hashOf("a")).toBe(hash);
    expect(bookOf("a")).toMatchObject({ progress: [3, 10], readingStatus: "reading" });
    expect(r.notes.get("n1")?.deletedAt).toBeNull();
    expect([...r.files.keys()]).toEqual(files);
  };
  const lists = (id: string) =>
    [...k.members.entries()]
      .filter(([, m]) => m.includes(id))
      .map(([l]) => l)
      .sort();

  test("two-way: a reader's move changes only the list it was mirrored from", async () => {
    const { hash, files } = await twoWay();
    bookOf("a").groupName = "Karakeep/Cooking";
    await sync();
    expect(lists("a")).toEqual(["c", "z"]);
    expect(folderOf("a")).toBe("Karakeep/Cooking");
    expect((await sync()).planned).toEqual([]);
    untouched(hash, files);
  });

  test("two-way: a new folder in Readest creates its list, once for every book moved there", async () => {
    await twoWay();
    k.add("b");
    await sync();
    bookOf("a").groupName = "Karakeep/Tech/Go";
    bookOf("b").groupName = "Karakeep/Tech/Go";
    await sync();
    expect(k.created).toHaveLength(1);
    const go = k.lists.get(k.created[0] as string) as KList;
    expect(go).toMatchObject({ name: "Go", parentId: "t", type: "manual" });
    expect(lists("a")).toEqual([go.id, "z"]);
    expect(lists("b")).toEqual([go.id]);
    expect((await sync()).planned).toEqual([]);
    expect(folderOf("b")).toBe("Karakeep/Tech/Go");
  });

  test("two-way: moving a book to the root takes it out of its list, and it stays there", async () => {
    await twoWay();
    bookOf("a").groupName = "Karakeep";
    await sync();
    expect(lists("a")).toEqual(["z"]);
    expect((await sync()).planned).toEqual([]);
    expect(folderOf("a")).toBe("Karakeep");
  });

  test("two-way: when both sides moved a book, Karakeep wins and status can show it", async () => {
    const { hash, files } = await twoWay();
    bookOf("a").groupName = "Karakeep/Cooking";
    k.removeFromList("t", "a");
    k.addList("n", "News");
    k.addToList("n", "a");
    await sync();
    expect(folderOf("a")).toBe("Karakeep/News");
    expect(lists("a")).toEqual(["n", "z"]);
    expect(state.conflicts()).toEqual([
      {
        bookmarkId: "a",
        readest: "Karakeep/Cooking",
        karakeep: "Karakeep/News",
        at: expect.any(Number),
      },
    ]);
    expect((await sync()).planned).toEqual([]);
    untouched(hash, files);
  });

  test("two-way: a move into a smart list's folder fails visibly and changes nothing", async () => {
    await twoWay();
    k.addList("s", "Search", { type: "smart" });
    bookOf("a").groupName = "Karakeep/Search";
    const report = await sync();
    expect(report.failed.map((f) => f.message)).toEqual([expect.stringContaining("smart list")]);
    expect(lists("a")).toEqual(["t", "z"]);
    expect(k.created).toEqual([]);
    expect(folderOf("a")).toBe("Karakeep/Search");
  });

  test("one-way: a reader's move is put back and Karakeep is not touched", async () => {
    await twoWay();
    state.setSetting("folders", "one-way", 1);
    bookOf("a").groupName = "Karakeep/Cooking";
    await sync();
    expect(folderOf("a")).toBe("Karakeep/Tech");
    expect(lists("a")).toEqual(["t", "z"]);
  });

  test("a dry run records no list choice", async () => {
    k.addList("t", "Tech");
    k.add("a");
    await sync();
    k.addToList("t", "a");
    const before = state.listChoices();
    const links = state.links();
    const dry = await sync({ dryRun: true });
    expect(dry.planned.map((a) => a.kind)).toEqual(["folder", "tags"]);
    expect(state.listChoices()).toEqual(before);
    expect(state.links()).toEqual(links);
    expect(folderOf("a")).toBe("Karakeep");
  });
});

describe("sync: tags", () => {
  beforeEach(() => {
    deps.settings = () => resolveSettings({ KR_SYNC_QUERY: "*" }, state.storedSettings()).settings;
  });

  const tagsOf = (id: string) => bookOf(id).tags ?? [];

  test("a new book carries its human, AI and list tags", async () => {
    k.addList("t", "Tech");
    k.addList("r", "Rust", { parentId: "t" });
    k.add("a");
    k.tag("a", "systems");
    k.tag("a", "programming", "ai");
    k.addToList("r", "a");
    k.addToList("t", "a");
    await sync();
    expect(tagsOf("a")).toEqual(["list:Tech", "list:Tech/Rust", "programming", "systems"]);
    expect((await sync()).planned).toEqual([]);
  });

  test("tag changes in Karakeep follow, and the reader's own tags and everything else stay", async () => {
    k.add("a");
    k.tag("a", "old");
    await sync();
    const hash = hashOf("a");
    r.addNote("n1", hash, "The closing paragraph");
    Object.assign(bookOf("a"), {
      progress: [3, 10],
      readingStatus: "reading",
      tags: ["old", "mine"],
    });
    await sync();
    const files = [...r.files.keys()];

    k.untag("a", "old");
    k.tag("a", "new");
    const report = await sync();
    expect(report.planned.map((a) => a.kind)).toEqual(["tags"]);
    expect(tagsOf("a")).toEqual(["mine", "new"]);
    expect(bookOf("a").metadataUpdatedAt).toBeGreaterThan(0);
    expect(hashOf("a")).toBe(hash);
    expect(bookOf("a")).toMatchObject({ progress: [3, 10], readingStatus: "reading" });
    expect(r.notes.get("n1")?.deletedAt).toBeNull();
    expect([...r.files.keys()]).toEqual(files);
    expect((await sync()).planned).toEqual([]);
  });

  test("books from before tags gain them without losing the reader's own", async () => {
    state.setSetting("tags", "off", 1);
    k.add("a");
    k.tag("a", "k");
    await sync();
    bookOf("a").tags = ["mine"];
    state.unsetSetting("tags");
    await sync();
    expect(tagsOf("a")).toEqual(["mine", "k"]);
  });

  test("a re-crawled book keeps the reader's tags and gets Karakeep's", async () => {
    k.add("a");
    k.tag("a", "k");
    await sync();
    bookOf("a").tags = ["k", "mine"];
    (k.bookmarks.get("a") as KarakeepBookmark).content.htmlContent = `${ARTICLE}<p>More.</p>`;
    expect((await sync()).planned.map((a) => a.kind)).toEqual(["replace"]);
    expect(tagsOf("a")).toEqual(["k", "mine"]);
    expect((await sync()).planned).toEqual([]);
  });

  test("tags off: nothing is written, and books keep the tags they have", async () => {
    k.add("a");
    k.tag("a", "k");
    await sync();
    state.setSetting("tags", "off", 1);
    k.tag("a", "later");
    expect((await sync()).planned).toEqual([]);
    expect(tagsOf("a")).toEqual(["k"]);
  });

  test("tags_ai off removes only the AI tags the bridge wrote", async () => {
    k.add("a");
    k.tag("a", "human-pick");
    k.tag("a", "ai-pick", "ai");
    await sync();
    bookOf("a").tags = [...tagsOf("a"), "mine"];
    state.setSetting("tags_ai", "off", 1);
    await sync();
    expect(tagsOf("a")).toEqual(["human-pick", "mine"]);
  });

  test("tags_human off mirrors only AI tags", async () => {
    state.setSetting("tags_human", "off", 1);
    k.add("a");
    k.tag("a", "human-pick");
    k.tag("a", "ai-pick", "ai");
    await sync();
    expect(tagsOf("a")).toEqual(["ai-pick"]);
  });

  test("tags_lists off: no list tags, and with folders off the lists are not read", async () => {
    state.setSetting("tags_lists", "off", 1);
    state.setSetting("folders", "off", 1);
    k.failLists = true;
    k.addList("t", "Tech");
    k.add("a");
    k.tag("a", "k");
    const report = await sync();
    expect(report.failed).toEqual([]);
    expect(tagsOf("a")).toEqual(["k"]);
  });

  test("list tags with folders off still read the lists", async () => {
    state.setSetting("folders", "off", 1);
    k.addList("t", "Tech");
    k.add("a");
    k.addToList("t", "a");
    await sync();
    expect(bookOf("a").groupName).toBe("Karakeep");
    expect(tagsOf("a")).toEqual(["list:Tech"]);
  });

  test("unreadable lists hold every tag change, so list tags are never dropped", async () => {
    k.addList("t", "Tech");
    k.add("a");
    k.addToList("t", "a");
    await sync();
    k.failLists = true;
    k.tag("a", "k");
    expect((await sync()).planned).toEqual([]);
    expect(tagsOf("a")).toEqual(["list:Tech"]);
    k.failLists = false;
    await sync();
    expect(tagsOf("a")).toEqual(["list:Tech", "k"]);
  });

  test("two-way: a reader's folder move updates the list tags in the same pass", async () => {
    k.addList("t", "Tech");
    k.addList("c", "Cooking");
    k.add("a");
    k.addToList("t", "a");
    await sync();
    bookOf("a").groupName = "Karakeep/Cooking";
    await sync();
    expect(tagsOf("a")).toEqual(["list:Cooking"]);
    bookOf("a").groupName = "Karakeep/Cooking/Bread";
    await sync();
    expect(tagsOf("a")).toEqual(["list:Cooking/Bread"]);
    expect((await sync()).planned).toEqual([]);
  });
});

describe("sync: two-way tags", () => {
  beforeEach(() => {
    deps.settings = () =>
      resolveSettings({ KR_SYNC_QUERY: "*", KR_TAGS: "two-way" }, state.storedSettings()).settings;
  });

  const tagsOf = (id: string) => bookOf(id).tags ?? [];
  const inKarakeep = (id: string) => (k.bookmarks.get(id)?.tags ?? []).map((t) => t.name).sort();

  test("a tag added and one removed in Readest follow in Karakeep; the book is otherwise untouched", async () => {
    k.add("a");
    k.tag("a", "keep");
    k.tag("a", "drop", "ai");
    await sync();
    const hash = hashOf("a");
    r.addNote("n1", hash, "The closing paragraph");
    Object.assign(bookOf("a"), {
      progress: [3, 10],
      readingStatus: "reading",
      tags: ["keep", "mine"],
    });
    const report = await sync();
    expect(report.failed).toEqual([]);
    expect(inKarakeep("a")).toEqual(["keep", "mine"]);
    expect(tagsOf("a")).toEqual(["keep", "mine"]);
    expect(hashOf("a")).toBe(hash);
    expect(bookOf("a")).toMatchObject({ progress: [3, 10], readingStatus: "reading" });
    expect(r.notes.get("n1")?.deletedAt).toBeNull();
    expect((await sync()).planned).toEqual([]);

    k.untag("a", "mine");
    await sync();
    expect(tagsOf("a")).toEqual(["keep"]);
    expect((await sync()).planned).toEqual([]);
  });

  test("a failed call to Karakeep loses nothing: the next pass sends the change", async () => {
    k.add("a");
    await sync();
    bookOf("a").tags = ["mine"];
    k.failTags = true;
    expect((await sync()).failed).toHaveLength(1);
    expect(tagsOf("a")).toEqual(["mine"]);
    k.failTags = false;
    await sync();
    expect(inKarakeep("a")).toEqual(["mine"]);
    expect((await sync()).planned).toEqual([]);
  });

  test("a tag edit survives a folder move and a recrawl in the same pass", async () => {
    k.addList("t", "Tech");
    k.addList("c", "Cooking");
    k.add("a");
    k.tag("a", "old");
    k.addToList("t", "a");
    await sync();
    Object.assign(bookOf("a"), { groupName: "Karakeep/Cooking", tags: ["list:Tech", "moved"] });
    await sync();
    expect(inKarakeep("a")).toEqual(["moved"]);
    expect([...tagsOf("a")].sort()).toEqual(["list:Cooking", "moved"]);

    bookOf("a").tags = ["list:Cooking", "crawled"];
    (k.bookmarks.get("a") as KarakeepBookmark).content.htmlContent = `${ARTICLE}<p>More.</p>`;
    await sync();
    expect(inKarakeep("a")).toEqual(["crawled"]);
    expect([...tagsOf("a")].sort()).toEqual(["crawled", "list:Cooking"]);
    expect((await sync()).planned).toEqual([]);
  });

  test("a dry run plans the change and sends nothing", async () => {
    k.add("a");
    await sync();
    bookOf("a").tags = ["mine"];
    expect((await sync({ dryRun: true })).planned).toMatchObject([
      { kind: "tags", attach: ["mine"] },
    ]);
    expect(inKarakeep("a")).toEqual([]);
  });

  test("one-way: the reader's tag edits never reach Karakeep", async () => {
    state.setSetting("tags", "one-way", 1);
    k.add("a");
    k.tag("a", "keep");
    await sync();
    bookOf("a").tags = ["mine"];
    await sync();
    expect(inKarakeep("a")).toEqual(["keep"]);
    expect(tagsOf("a")).toEqual(["mine", "keep"]);
  });
});

describe("sync: filter", () => {
  const FILTER: Settings = { ...DEFAULT_SETTINGS, syncQuery: "#article or #keep-me" };
  beforeEach(() => {
    deps.settings = () => FILTER;
  });

  test("only matching bookmarks become books; Karakeep is searched for unarchived ones", async () => {
    k.add("a");
    k.tag("a", "article");
    k.add("b");
    await sync();
    expect(state.links().map((l) => l.bookmarkId)).toEqual(["a"]);
    expect(k.searches).toEqual(["(#article or #keep-me) -is:archived"]);
  });

  test("a match from an excluded host stays off unless it has the override tag", async () => {
    k.add("gh");
    k.tag("gh", "article");
    (k.bookmarks.get("gh") as KarakeepBookmark).content.url = "https://github.com/o/r";
    k.add("x");
    (k.bookmarks.get("x") as KarakeepBookmark).content.url = "https://x.com/p/1";
    k.tag("x", "to-readest");
    await sync();
    expect(state.links().map((l) => l.bookmarkId)).toEqual(["x"]);
  });

  test("leaving the filter removes the book without archiving; coming back restores it whole", async () => {
    for (const id of ["a", "b", "c"]) {
      k.add(id);
      k.tag(id, "article");
    }
    await sync();
    const hash = hashOf("a");
    r.addNote("n1", hash, "memorable line");
    Object.assign(r.books.get(hash) as ReadestBook, {
      progress: [3, 10],
      readingStatus: "reading",
    });
    await sync();

    k.untag("a", "article");
    const out = await sync();
    expect(out.filterHeld).toBeNull();
    expect(r.books.get(hash)?.deletedAt).toBeGreaterThan(0);
    expect(k.bookmarks.get("a")?.archived).toBe(false);
    expect(state.links().find((l) => l.bookmarkId === "a")).toMatchObject({
      tombstoned: true,
      filtered: true,
    });
    // Its highlight stays in Karakeep.
    expect(k.highlights.size).toBe(1);
    expect((await sync()).planned).toEqual([]);

    k.tag("a", "keep-me");
    await sync();
    const back = r.books.get(hash) as ReadestBook;
    expect(hashOf("a")).toBe(hash);
    expect(back.deletedAt).toBeNull();
    expect(back).toMatchObject({ progress: [3, 10], readingStatus: "reading" });
    expect(r.notes.get("n1")?.deletedAt).toBeNull();
    expect(state.links().find((l) => l.bookmarkId === "a")?.filtered).toBe(false);
  });

  test("a pass that would empty more than half the shelf is held until confirmed", async () => {
    for (const id of ["a", "b", "c"]) {
      k.add(id);
      k.tag(id, "article");
    }
    await sync();
    k.untag("a", "article");
    k.untag("b", "article");
    k.add("d");
    k.tag("d", "article");

    const held = await sync();
    expect(held.filterHeld).toMatchObject({ removals: 2, onShelf: 3 });
    expect(r.books.get(hashOf("a"))?.deletedAt).toBeNull();
    expect(hashOf("d")).toBeDefined();
    expect(JSON.parse(state.getMeta(FILTER_HOLD_KEY) ?? "null")).toMatchObject({ removals: 2 });

    const confirmed = await runSync(deps, { confirmFilter: true });
    expect(confirmed.filterHeld).toBeNull();
    expect(r.books.get(hashOf("a"))?.deletedAt).toBeGreaterThan(0);
    expect(r.books.get(hashOf("b"))?.deletedAt).toBeGreaterThan(0);
    expect(state.getMeta(FILTER_HOLD_KEY)).toBeNull();
  });

  test("a confirmation for one filter does not release another filter's removals", async () => {
    for (const id of ["a", "b"]) {
      k.add(id);
      k.tag(id, "article");
    }
    await sync();
    for (const id of ["a", "b"]) k.untag(id, "article");
    const query = deps.settings?.().syncQuery as string;

    const other = await runSync(deps, { confirmFilter: "#something-else" });
    expect(other.filterHeld).toMatchObject({ removals: 2 });
    expect(r.books.get(hashOf("a"))?.deletedAt).toBeNull();

    const same = await runSync(deps, { confirmFilter: query });
    expect(same.filterHeld).toBeNull();
    expect(r.books.get(hashOf("a"))?.deletedAt).toBeGreaterThan(0);
  });

  test("the report counts what the filter matches, and says so when it could not", async () => {
    k.add("a");
    k.add("b");
    k.add("empty", "");
    k.tag("a", "article");
    k.tag("empty", "article");
    const report = await sync({ dryRun: true });
    expect(report.filter).toMatchObject({ matched: 2, readable: 1 });
    expect(report.titles.get("a")).toBe("Article a");
    k.failSearch = true;
    expect((await sync({ dryRun: true })).filter).toMatchObject({ matched: null, readable: null });
  });

  test("when the search fails, nothing comes or goes", async () => {
    k.add("a");
    k.tag("a", "article");
    await sync();
    k.failSearch = true;
    k.untag("a", "article");
    k.add("b");
    k.tag("b", "article");
    const out = await sync();
    expect(out.planned.filter((a) => a.kind === "upload" || a.kind === "tombstone")).toEqual([]);
    expect(r.books.get(hashOf("a"))?.deletedAt).toBeNull();
  });
});
