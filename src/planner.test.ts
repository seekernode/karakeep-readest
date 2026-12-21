import { describe, expect, test } from "bun:test";
import {
  type Action,
  type BookLink,
  type HighlightLink,
  type KBookmark,
  type PlanInput,
  plan,
  type RBook,
  type RNote,
} from "./planner";

const bm = (id: string, over: Partial<KBookmark> = {}): KBookmark => ({
  id,
  state: "unarchived",
  contentKey: `k-${id}`,
  ...over,
});
const book = (hash: string, over: Partial<RBook> = {}): RBook => ({
  hash,
  readingStatus: "unread",
  deletedAt: null,
  ...over,
});
const link = (bookmarkId: string, bookHash: string, over: Partial<BookLink> = {}): BookLink => ({
  bookmarkId,
  bookHash,
  contentKey: `k-${bookmarkId}`,
  tombstoned: false,
  ...over,
});
const note = (id: string, bookHash: string, over: Partial<RNote> = {}): RNote => ({
  id,
  bookHash,
  type: "annotation",
  text: "a quoted line",
  note: "",
  color: "yellow",
  deletedAt: null,
  ...over,
});

function input(over: Partial<PlanInput>): PlanInput {
  return {
    bookmarks: [],
    books: [],
    notes: [],
    links: [],
    highlights: [],
    failedNotes: [],
    ...over,
  };
}

// One test per row of the reconcile table in the design.
describe("plan: the reconcile table", () => {
  test("unarchived in Karakeep, not in Readest: upload", () => {
    expect(plan(input({ bookmarks: [bm("a")] }))).toEqual([{ kind: "upload", bookmarkId: "a" }]);
  });

  test("archived in Karakeep: tombstone the book", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { state: "archived" })],
        books: [book("h")],
        links: [link("a", "h")],
      }),
    );
    expect(actions).toEqual([
      { kind: "tombstone", bookmarkId: "a", bookHash: "h", pushDelete: true },
    ]);
  });

  test("deleted in Karakeep: tombstone the book", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { state: "deleted" })],
        books: [book("h")],
        links: [link("a", "h")],
      }),
    );
    expect(actions).toEqual([
      { kind: "tombstone", bookmarkId: "a", bookHash: "h", pushDelete: true },
    ]);
  });

  test("unarchived again after the bridge tombstoned it: resurrect", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a")],
        books: [book("h", { deletedAt: 5, readingStatus: "reading" })],
        links: [link("a", "h", { tombstoned: true })],
      }),
    );
    expect(actions).toEqual([
      { kind: "resurrect", bookmarkId: "a", bookHash: "h", readingStatus: "reading" },
    ]);
  });

  test("finished in Readest: archive in Karakeep and tombstone the book", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a")],
        books: [book("h", { readingStatus: "finished" })],
        links: [link("a", "h")],
      }),
    );
    expect(actions).toEqual([
      { kind: "archive", bookmarkId: "a", reason: "finished" },
      { kind: "tombstone", bookmarkId: "a", bookHash: "h", pushDelete: true },
    ]);
  });

  test("deleted in Readest by the reader: archive in Karakeep", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a")],
        books: [book("h", { deletedAt: 5 })],
        links: [link("a", "h")],
      }),
    );
    expect(actions).toEqual([
      { kind: "archive", bookmarkId: "a", reason: "deleted-in-readest" },
      { kind: "tombstone", bookmarkId: "a", bookHash: "h", pushDelete: false },
    ]);
  });

  test("new highlight in Readest: create it in Karakeep", () => {
    const n = note("n1", "h");
    const actions = plan(
      input({ bookmarks: [bm("a")], books: [book("h")], links: [link("a", "h")], notes: [n] }),
    );
    expect(actions).toEqual([{ kind: "create-highlight", bookmarkId: "a", note: n }]);
  });

  test("highlight deleted in Readest: delete the one the bridge created", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a")],
        books: [book("h")],
        links: [link("a", "h")],
        notes: [note("n1", "h", { deletedAt: 9 })],
        highlights: [{ noteId: "n1", highlightId: "kh1", bookmarkId: "a" }],
      }),
    );
    expect(actions).toEqual([{ kind: "delete-highlight", noteId: "n1", highlightId: "kh1" }]);
  });

  test("highlight deleted in Karakeep: nothing", () => {
    // The bridge still maps the note to a highlight Karakeep no longer has; it does not recreate it.
    const actions = plan(
      input({
        bookmarks: [bm("a")],
        books: [book("h")],
        links: [link("a", "h")],
        notes: [note("n1", "h")],
        highlights: [{ noteId: "n1", highlightId: "gone", bookmarkId: "a" }],
      }),
    );
    expect(actions).toEqual([]);
  });

  test("re-crawled article with highlights: keep the old book", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { contentKey: "k-new" })],
        books: [book("h")],
        links: [link("a", "h")],
        notes: [note("n1", "h")],
        highlights: [{ noteId: "n1", highlightId: "kh1", bookmarkId: "a" }],
      }),
    );
    expect(actions).toEqual([]);
  });

  test("a book in an old page layout is rebuilt only while the reader has not touched it", () => {
    const at = (over: Partial<PlanInput>) =>
      plan(
        input({
          bookmarks: [bm("a")],
          books: [book("h")],
          links: [link("a", "h", { layout: 1 })],
          layout: 2,
          ...over,
        }),
      ).filter((a) => a.kind === "replace");
    const replace = [{ kind: "replace" as const, bookmarkId: "a", oldHash: "h" }];
    expect(at({})).toEqual(replace);
    expect(at({ notes: [note("n", "h", { deletedAt: 5 })] })).toEqual(replace);

    expect(at({ links: [link("a", "h", { layout: 2 })] })).toEqual([]);
    expect(at({ books: [book("h", { opened: true })] })).toEqual([]);
    expect(at({ books: [book("h", { readingStatus: "reading" })] })).toEqual([]);
    expect(at({ notes: [note("n", "h", { type: "bookmark", text: "" })] })).toEqual([]);
    expect(
      at({ highlights: [{ noteId: "n", highlightId: "k", bookmarkId: "a" } as HighlightLink] }),
    ).toEqual([]);
    expect(at({ modules: { articles: false } })).toEqual([]);
    expect(at({ bookmarks: [bm("a", { contentKey: null })] })).toEqual([]);
  });

  test("highlights_to_karakeep off: a re-crawl still keeps a highlighted book", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { contentKey: "new" })],
        books: [book("h")],
        links: [link("a", "h")],
        notes: [note("n", "h")],
        modules: { highlightsToKarakeep: false },
      }),
    );
    expect(actions).toEqual([]);
  });

  test("re-crawled article never highlighted: replace the book", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { contentKey: "k-new" })],
        books: [book("h")],
        links: [link("a", "h")],
      }),
    );
    expect(actions).toEqual([{ kind: "replace", bookmarkId: "a", oldHash: "h" }]);
  });
});

describe("plan: edges", () => {
  test("skips bookmarks with nothing to read", () => {
    expect(plan(input({ bookmarks: [bm("a", { contentKey: null })] }))).toEqual([]);
  });

  test("leaves a linked bookmark alone when its Karakeep state is unknown", () => {
    expect(
      plan(input({ books: [book("h", { readingStatus: "finished" })], links: [link("a", "h")] })),
    ).toEqual([]);
  });

  test("re-uploads a linked article whose book vanished from Readest", () => {
    expect(plan(input({ bookmarks: [bm("a")], links: [link("a", "h")] }))).toEqual([
      { kind: "upload", bookmarkId: "a" },
    ]);
  });

  test("resurrecting a finished book resets it to unread so it is not archived again", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a")],
        books: [book("h", { deletedAt: 5, readingStatus: "finished" })],
        links: [link("a", "h", { tombstoned: true })],
      }),
    );
    expect(actions).toEqual([
      { kind: "resurrect", bookmarkId: "a", bookHash: "h", readingStatus: "unread" },
    ]);
  });

  test("a book the reader deleted while already archived is only marked, so a later unarchive resurrects it", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { state: "archived" })],
        books: [book("h", { deletedAt: 5 })],
        links: [link("a", "h")],
      }),
    );
    expect(actions).toEqual([
      { kind: "tombstone", bookmarkId: "a", bookHash: "h", pushDelete: false },
    ]);
  });

  test("finishing wins over a re-crawl", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { contentKey: "k-new" })],
        books: [book("h", { readingStatus: "finished" })],
        links: [link("a", "h")],
      }),
    );
    expect(actions.map((a) => a.kind)).toEqual(["archive", "tombstone"]);
  });

  test("a re-crawl with an unsynced Readest highlight still keeps the old book", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { contentKey: "k-new" })],
        books: [book("h")],
        links: [link("a", "h")],
        notes: [note("n1", "h")],
      }),
    );
    expect(actions.map((a) => a.kind)).toEqual(["create-highlight"]);
  });

  test("highlights go to Karakeep before the article is archived", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a")],
        books: [book("h", { readingStatus: "finished" })],
        links: [link("a", "h")],
        notes: [note("n1", "h")],
      }),
    );
    expect(actions.map((a) => a.kind)).toEqual(["create-highlight", "archive", "tombstone"]);
  });

  test("ignores notes that are not highlights, are empty, failed before, or sit on unlinked books", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a")],
        books: [book("h")],
        links: [link("a", "h")],
        notes: [
          note("bm", "h", { type: "bookmark" }),
          note("empty", "h", { text: "  " }),
          note("failed", "h"),
          note("other", "someone-elses-book"),
        ],
        failedNotes: ["failed"],
      }),
    );
    expect(actions).toEqual([]);
  });

  test("does not create highlights on a bookmark deleted in Karakeep", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { state: "deleted" })],
        books: [book("h", { deletedAt: 3 })],
        links: [link("a", "h", { tombstoned: true })],
        notes: [note("n1", "h")],
      }),
    );
    expect(actions).toEqual([]);
  });

  test("a deleted note the bridge never mapped needs nothing", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a")],
        books: [book("h")],
        links: [link("a", "h")],
        notes: [note("n1", "h", { deletedAt: 4 })],
      }),
    );
    expect(actions).toEqual([]);
  });
});

describe("plan: covers", () => {
  const withCover = (over: Partial<KBookmark> = {}) => bm("a", { coverKey: "banner:1", ...over });

  test("a book on the shelf without a cover gets one", () => {
    const actions = plan(
      input({ bookmarks: [withCover()], books: [book("h")], links: [link("a", "h")] }),
    );
    expect(actions).toEqual([{ kind: "cover", bookmarkId: "a", bookHash: "h" }]);
  });

  test("a current cover is left alone; a new preview image replaces it", () => {
    const current = link("a", "h", { coverKey: "banner:1" });
    expect(plan(input({ bookmarks: [withCover()], books: [book("h")], links: [current] }))).toEqual(
      [],
    );
    expect(
      plan(
        input({
          bookmarks: [withCover({ coverKey: "banner:2" })],
          books: [book("h")],
          links: [current],
        }),
      ),
    ).toEqual([{ kind: "cover", bookmarkId: "a", bookHash: "h" }]);
  });

  test("a bookmark whose cover is not known this pass gets no cover action", () => {
    expect(
      plan(input({ bookmarks: [bm("a")], books: [book("h")], links: [link("a", "h")] })),
    ).toEqual([]);
  });

  test("books leaving the shelf or being replaced get no cover", () => {
    const cases: PlanInput[] = [
      input({
        bookmarks: [withCover({ state: "archived" })],
        books: [book("h")],
        links: [link("a", "h")],
      }),
      input({
        bookmarks: [withCover()],
        books: [book("h", { readingStatus: "finished" })],
        links: [link("a", "h")],
      }),
      input({
        bookmarks: [withCover()],
        books: [book("h", { deletedAt: 5 })],
        links: [link("a", "h")],
      }),
      input({
        bookmarks: [withCover({ contentKey: "k-new" })],
        books: [book("h")],
        links: [link("a", "h")],
      }),
    ];
    for (const c of cases) expect(plan(c).some((a) => a.kind === "cover")).toBe(false);
  });

  test("covers come after every book action, so the upload cap serves new books first", () => {
    const actions = plan(
      input({
        bookmarks: [withCover(), bm("b", { coverKey: "banner:2" })],
        books: [book("h")],
        links: [link("a", "h")],
      }),
    );
    expect(actions.map((a) => a.kind)).toEqual(["upload", "cover"]);
  });
});

/** Applies actions the way the executor will, so a second plan can be checked. */
function apply(s: PlanInput, actions: Action[]): PlanInput {
  const next = structuredClone(s);
  const byId = (id: string) => next.bookmarks.find((b) => b.id === id) as KBookmark;
  const linkOf = (id: string) => next.links.find((l) => l.bookmarkId === id);
  let n = 0;
  for (const a of actions) {
    switch (a.kind) {
      case "upload":
      case "replace": {
        const hash = `book-${a.bookmarkId}-${n++}`;
        if (a.kind === "replace") {
          const old = next.books.find((b) => b.hash === a.oldHash);
          if (old) old.deletedAt = 1;
        }
        next.books.push(book(hash));
        next.links = next.links.filter((l) => l.bookmarkId !== a.bookmarkId);
        next.links.push(
          link(a.bookmarkId, hash, {
            contentKey: byId(a.bookmarkId).contentKey ?? "",
            coverKey: byId(a.bookmarkId).coverKey ?? null,
          }),
        );
        break;
      }
      case "cover":
        (linkOf(a.bookmarkId) as BookLink).coverKey = byId(a.bookmarkId).coverKey ?? null;
        break;
      case "tombstone": {
        const b = next.books.find((x) => x.hash === a.bookHash);
        if (b && a.pushDelete) b.deletedAt = 1;
        (linkOf(a.bookmarkId) as BookLink).tombstoned = true;
        break;
      }
      case "resurrect": {
        const b = next.books.find((x) => x.hash === a.bookHash) as RBook;
        b.deletedAt = null;
        b.readingStatus = a.readingStatus;
        (linkOf(a.bookmarkId) as BookLink).tombstoned = false;
        break;
      }
      case "archive":
        byId(a.bookmarkId).state = "archived";
        break;
      case "create-highlight":
        next.highlights.push({
          noteId: a.note.id,
          highlightId: `kh-${a.note.id}`,
          bookmarkId: a.bookmarkId,
        });
        break;
      case "delete-highlight":
        next.highlights = next.highlights.filter((h: HighlightLink) => h.noteId !== a.noteId);
        break;
    }
  }
  return next;
}

describe("plan: idempotent", () => {
  const states: Record<string, PlanInput> = {
    "fresh library": input({ bookmarks: [bm("a"), bm("b"), bm("c", { contentKey: null })] }),
    "finished with a highlight": input({
      bookmarks: [bm("a")],
      books: [book("h", { readingStatus: "finished" })],
      links: [link("a", "h")],
      notes: [note("n1", "h"), note("n2", "h", { deletedAt: 3 })],
      highlights: [{ noteId: "n2", highlightId: "kh2", bookmarkId: "a" }],
    }),
    "archived, reader-deleted and re-crawled mix": input({
      bookmarks: [bm("a", { state: "archived" }), bm("b"), bm("c", { contentKey: "k-new" })],
      books: [book("ha"), book("hb", { deletedAt: 2 }), book("hc")],
      links: [link("a", "ha"), link("b", "hb"), link("c", "hc")],
    }),
    "cover backfill beside new uploads": input({
      bookmarks: [
        bm("a", { coverKey: "banner:1" }),
        bm("b", { coverKey: "title:x" }),
        bm("c", { coverKey: "banner:3" }),
      ],
      books: [book("ha"), book("hb")],
      links: [link("a", "ha"), link("b", "hb", { coverKey: "title:old" })],
    }),
  };
  for (const [name, s] of Object.entries(states)) {
    test(`a second pass after "${name}" plans nothing`, () => {
      const first = plan(s);
      expect(first.length).toBeGreaterThan(0);
      expect(plan(apply(s, first))).toEqual([]);
    });
  }
});

// Each switch silences its own actions and leaves every other row alone.
describe("plan: module switches", () => {
  test("articles off: nothing is uploaded, replaced, resurrected or removed", () => {
    const actions = plan(
      input({
        bookmarks: [
          bm("new"),
          bm("recrawled", { contentKey: "k2" }),
          bm("back"),
          bm("gone", { state: "archived" }),
        ],
        books: [book("h1"), book("h2", { deletedAt: 5 }), book("h3")],
        links: [
          link("recrawled", "h1"),
          link("back", "h2", { tombstoned: true }),
          link("gone", "h3"),
        ],
        modules: { articles: false },
      }),
    );
    expect(actions).toEqual([]);
  });

  test("articles off: finishing a book still archives it", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a")],
        books: [book("h", { readingStatus: "finished" })],
        links: [link("a", "h")],
        modules: { articles: false },
      }),
    );
    expect(actions.map((a) => a.kind)).toEqual(["archive", "tombstone"]);
  });

  test("archive_on_finish off: finished and deleted books leave Karakeep alone", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a"), bm("b")],
        books: [book("ha", { readingStatus: "finished" }), book("hb", { deletedAt: 5 })],
        links: [link("a", "ha"), link("b", "hb")],
        modules: { archiveOnFinish: false },
      }),
    );
    expect(actions).toEqual([]);
  });

  test("archive_on_finish off: archiving in Karakeep still removes the book", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { state: "archived" })],
        books: [book("h")],
        links: [link("a", "h")],
        modules: { archiveOnFinish: false },
      }),
    );
    expect(actions).toEqual([
      { kind: "tombstone", bookmarkId: "a", bookHash: "h", pushDelete: true },
    ]);
  });

  test("highlights_to_karakeep off: no highlight is created or deleted", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a")],
        books: [book("h")],
        links: [link("a", "h")],
        notes: [note("n1", "h"), note("n2", "h", { deletedAt: 5 })],
        highlights: [{ noteId: "n2", highlightId: "x", bookmarkId: "a" }],
        modules: { highlightsToKarakeep: false },
      }),
    );
    expect(actions).toEqual([]);
  });

  test("covers off: no cover is planned, the rest still is", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { coverKey: "c1" }), bm("b")],
        books: [book("h")],
        links: [link("a", "h")],
        modules: { covers: false },
      }),
    );
    expect(actions).toEqual([{ kind: "upload", bookmarkId: "b" }]);
  });
});

describe("plan: folders", () => {
  const R = "Karakeep";
  const filed = (over: Partial<PlanInput>) => input({ folderRoot: R, ...over });
  const move = (bookmarkId: string, bookHash: string, groupName: string, push = true): Action => ({
    kind: "folder",
    bookmarkId,
    bookHash,
    groupName,
    push,
  });

  test("a book from before folders moves from the root into its list's folder", () => {
    const actions = plan(
      filed({
        bookmarks: [bm("a", { folder: `${R}/Tech` })],
        books: [book("h", { groupName: R })],
        links: [link("a", "h")],
      }),
    );
    expect(actions).toEqual([move("a", "h", `${R}/Tech`)]);
  });

  test("a renamed list moves the book the bridge filed", () => {
    const actions = plan(
      filed({
        bookmarks: [bm("a", { folder: `${R}/Code` })],
        books: [book("h", { groupName: `${R}/Tech` })],
        links: [link("a", "h", { folder: `${R}/Tech` })],
      }),
    );
    expect(actions).toEqual([move("a", "h", `${R}/Code`)]);
  });

  test("a book already in place plans nothing, or only the bookkeeping", () => {
    expect(
      plan(
        filed({
          bookmarks: [bm("a", { folder: `${R}/Tech` })],
          books: [book("h", { groupName: `${R}/Tech` })],
          links: [link("a", "h", { folder: `${R}/Tech` })],
        }),
      ),
    ).toEqual([]);
    expect(
      plan(
        filed({
          bookmarks: [bm("a", { folder: `${R}/Tech` })],
          books: [book("h", { groupName: `${R}/Tech` })],
          links: [link("a", "h", { folder: R })],
        }),
      ),
    ).toEqual([move("a", "h", `${R}/Tech`, false)]);
  });

  test("a book moved out of the Karakeep tree is left where it is", () => {
    const actions = plan(
      filed({
        bookmarks: [bm("a", { folder: `${R}/Tech` })],
        books: [book("h", { groupName: "Novels" })],
        links: [link("a", "h", { folder: `${R}/Tech` })],
      }),
    );
    expect(actions).toEqual([]);
  });

  test("one-way: a move inside the tree is put back where Karakeep has it", () => {
    const actions = plan(
      filed({
        bookmarks: [bm("a", { folder: `${R}/Tech` })],
        books: [book("h", { groupName: `${R}/Cooking` })],
        links: [link("a", "h", { folder: `${R}/Tech` })],
        modules: { folders: "one-way" },
      }),
    );
    expect(actions).toEqual([move("a", "h", `${R}/Tech`)]);
  });

  const toKarakeep = (bookmarkId: string, bookHash: string, groupName: string): Action => ({
    kind: "list-move",
    bookmarkId,
    bookHash,
    groupName,
  });

  test("two-way: a move inside the tree is sent to Karakeep, not reverted", () => {
    for (const to of [`${R}/Cooking`, R, `${R}/Tech/New`])
      expect(
        plan(
          filed({
            bookmarks: [bm("a", { folder: `${R}/Tech` })],
            books: [book("h", { groupName: to })],
            links: [link("a", "h", { folder: `${R}/Tech` })],
            modules: { folders: "two-way" },
          }),
        ),
      ).toEqual([toKarakeep("a", "h", to)]);
  });

  test("two-way: when both sides moved the book, Karakeep wins and the conflict is named", () => {
    const actions = plan(
      filed({
        bookmarks: [bm("a", { folder: `${R}/Zines` })],
        books: [book("h", { groupName: `${R}/Cooking` })],
        links: [link("a", "h", { folder: `${R}/Tech` })],
      }),
    );
    expect(actions).toEqual([
      { ...move("a", "h", `${R}/Zines`), conflict: `${R}/Cooking` } as Action,
    ]);
  });

  test("two-way: both sides moving the book to the same folder is no conflict", () => {
    const actions = plan(
      filed({
        bookmarks: [bm("a", { folder: `${R}/Zines` })],
        books: [book("h", { groupName: `${R}/Zines` })],
        links: [link("a", "h", { folder: `${R}/Tech` })],
      }),
    );
    expect(actions).toEqual([move("a", "h", `${R}/Zines`, false)]);
  });

  test("folders off: no book is moved", () => {
    const actions = plan(
      filed({
        bookmarks: [bm("a", { folder: `${R}/Tech` })],
        books: [book("h", { groupName: R })],
        links: [link("a", "h")],
        modules: { folders: "off" },
      }),
    );
    expect(actions).toEqual([]);
  });

  test("removed, finished or re-uploaded books get no folder action", () => {
    const actions = plan(
      filed({
        bookmarks: [
          bm("a", { folder: `${R}/T` }),
          bm("b", { folder: `${R}/T` }),
          bm("c", { folder: `${R}/T`, contentKey: "new" }),
        ],
        books: [
          book("ha", { groupName: R, deletedAt: 5 }),
          book("hb", { groupName: R, readingStatus: "finished" }),
          book("hc", { groupName: R }),
        ],
        links: [link("a", "ha", { tombstoned: true }), link("b", "hb"), link("c", "hc")],
        modules: { archiveOnFinish: false },
      }),
    );
    expect(actions.filter((a) => a.kind === "folder")).toEqual([]);
  });
});

describe("plan: sync filter", () => {
  test("a bookmark outside the filter is never uploaded", () => {
    expect(plan(input({ bookmarks: [bm("a", { state: "filtered" })] }))).toEqual([]);
  });

  test("a book whose bookmark left the filter is removed from Readest only", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { state: "filtered" })],
        books: [book("h")],
        links: [link("a", "h")],
      }),
    );
    expect(actions).toEqual([
      { kind: "tombstone", bookmarkId: "a", bookHash: "h", pushDelete: true, filtered: true },
    ]);
  });

  test("a finished book outside the filter is removed, not archived", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { state: "filtered" })],
        books: [book("h", { readingStatus: "finished" })],
        links: [link("a", "h")],
      }),
    );
    expect(actions.map((a) => a.kind)).toEqual(["tombstone"]);
  });

  test("back in the filter, the same book comes back with its progress", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a")],
        books: [book("h", { deletedAt: 5, readingStatus: "reading" })],
        links: [link("a", "h", { tombstoned: true })],
      }),
    );
    expect(actions).toEqual([
      { kind: "resurrect", bookmarkId: "a", bookHash: "h", readingStatus: "reading" },
    ]);
  });

  test("a removed book stays removed while its bookmark is outside the filter", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { state: "filtered" })],
        books: [book("h", { deletedAt: 5 })],
        links: [link("a", "h", { tombstoned: true })],
      }),
    );
    expect(actions).toEqual([]);
  });

  test("with articles off, a book outside the filter stays", () => {
    const actions = plan(
      input({
        bookmarks: [bm("a", { state: "filtered" })],
        books: [book("h")],
        links: [link("a", "h")],
        modules: { articles: false },
      }),
    );
    expect(actions).toEqual([]);
  });
});
