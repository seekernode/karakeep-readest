/**
 * The reconcile planner: from the current state of Karakeep, Readest and the
 * bridge's own links, the list of actions that brings them in step. Pure, so
 * every rule is testable without a server, and idempotent: applying its
 * actions and planning again yields nothing.
 */

import { inTree } from "./folders";
import { mergeTags, sameTags } from "./tags";

export type ReadingStatus = "unread" | "reading" | "finished" | "abandoned";

export interface KBookmark {
  id: string;
  /** `filtered`: unarchived, but outside the sync filter (see filter.ts). */
  state: "unarchived" | "archived" | "deleted" | "filtered";
  /** Version of the article (see `contentKey`); null when there is nothing to read. */
  contentKey: string | null;
  /** The cover the book should have (see `coverKey`); absent when not known this pass. */
  coverKey?: string | null;
  /** The folder the book belongs in (see folders.ts); absent when not known this pass. */
  folder?: string;
  /** The tags the bridge wants on the book (see tags.ts); absent when not known this pass. */
  tags?: string[];
}

export interface RBook {
  hash: string;
  readingStatus: ReadingStatus | null;
  deletedAt: number | null;
  groupName?: string | null;
  tags?: string[] | null;
  /** The reader has a saved position in it. */
  opened?: boolean;
}

export interface RNote {
  id: string;
  bookHash: string;
  type: string;
  text: string | null;
  note: string | null;
  color: string | null;
  deletedAt: number | null;
  xpointer0?: string | null;
  cfi?: string | null;
}

/** The bridge's record of which book holds which bookmark. */
export interface BookLink {
  bookmarkId: string;
  bookHash: string;
  contentKey: string;
  /** The book is deleted in Readest and the bridge has acted on it. */
  tombstoned: boolean;
  /** The cover last uploaded for the book; null when it has none yet. */
  coverKey?: string | null;
  /** The folder the bridge last filed the book in; null for books from before folders, which went to the root. */
  folder?: string | null;
  /** The tags the bridge last wrote on the book; null when it never has. */
  tags?: string[] | null;
  /** Tombstoned because the bookmark left the sync filter. */
  filtered?: boolean;
  /** The page layout the book was built in (see `ARTICLE_LAYOUT`). */
  layout?: number;
}

/** A Karakeep highlight the bridge created from a Readest note. */
export interface HighlightLink {
  noteId: string;
  highlightId: string;
  bookmarkId: string;
}

export interface PlanInput {
  /** Every unarchived bookmark, plus the current state of every linked one. */
  bookmarks: KBookmark[];
  books: RBook[];
  notes: RNote[];
  links: BookLink[];
  highlights: HighlightLink[];
  /** Notes whose quote could not be located; skipped until a resync clears them. */
  failedNotes: string[];
  /** Feature switches (see settings.ts); all on when absent. */
  modules?: Partial<Modules>;
  /** The Karakeep folder; folder actions are planned only when it is set. */
  folderRoot?: string;
  /** The current page layout; books in an older one are rebuilt while untouched. */
  layout?: number;
}

export type FolderMode = "off" | "one-way" | "two-way";
export type TagMode = "off" | "one-way";

/** The settings the planner reads; each one gates its own actions only. */
export interface Modules {
  articles: boolean;
  archiveOnFinish: boolean;
  highlightsToKarakeep: boolean;
  covers: boolean;
  folders: FolderMode;
  tags: TagMode;
}

const ALL_ON: Modules = {
  articles: true,
  archiveOnFinish: true,
  highlightsToKarakeep: true,
  covers: true,
  folders: "two-way",
  tags: "one-way",
};

export type Action =
  | { kind: "upload"; bookmarkId: string }
  | { kind: "replace"; bookmarkId: string; oldHash: string }
  /**
   * `pushDelete: false` when the book is already deleted and only the link
   * needs marking. `filtered` when the bookmark left the sync filter: Karakeep
   * is left alone, and the book comes back if the bookmark matches again.
   */
  | {
      kind: "tombstone";
      bookmarkId: string;
      bookHash: string;
      pushDelete: boolean;
      filtered?: true;
    }
  | { kind: "resurrect"; bookmarkId: string; bookHash: string; readingStatus: ReadingStatus }
  | { kind: "archive"; bookmarkId: string; reason: "finished" | "deleted-in-readest" }
  | { kind: "create-highlight"; bookmarkId: string; note: RNote }
  | { kind: "delete-highlight"; noteId: string; highlightId: string }
  | { kind: "cover"; bookmarkId: string; bookHash: string }
  /**
   * `push: false` when the book is already there and only the bridge's record
   * needs it. `conflict` is the reader's folder when both sides moved the book
   * since the last pass; Karakeep wins.
   */
  | {
      kind: "folder";
      bookmarkId: string;
      bookHash: string;
      groupName: string;
      push: boolean;
      conflict?: string;
    }
  /** Two-way: the reader moved the book to `groupName`; mirror it onto the bookmark's lists. */
  | { kind: "list-move"; bookmarkId: string; bookHash: string; groupName: string }
  /**
   * The book's tags become `tags`, and the bridge records `mirrored` as the
   * set it wrote. `push: false` when the book already has them.
   */
  | {
      kind: "tags";
      bookmarkId: string;
      bookHash: string;
      tags: string[];
      mirrored: string[];
      push: boolean;
    };

const byKey = <T>(items: T[], key: (t: T) => string) => new Map(items.map((t) => [key(t), t]));

export function plan(s: PlanInput): Action[] {
  const bookmarks = byKey(s.bookmarks, (b) => b.id);
  const books = byKey(s.books, (b) => b.hash);
  const links = byKey(s.links, (l) => l.bookmarkId);
  const linkByHash = byKey(s.links, (l) => l.bookHash);
  const highlights = byKey(s.highlights, (h) => h.noteId);
  const failed = new Set(s.failedNotes);
  const m: Modules = { ...ALL_ON, ...s.modules };

  const highlightNotes = s.notes.filter(
    (n) =>
      m.highlightsToKarakeep &&
      n.type === "annotation" &&
      (n.text ?? "").trim() !== "" &&
      linkByHash.has(n.bookHash),
  );
  // Every kind of note, whatever the switches: rebuilding the book would lose it.
  const annotated = new Set(s.notes.filter((n) => !n.deletedAt).map((n) => n.bookHash));
  const bookmarksWithHighlights = new Set(s.highlights.map((h) => h.bookmarkId));

  const highlightActions: Action[] = [];
  for (const n of [...highlightNotes].sort((a, b) => a.id.localeCompare(b.id))) {
    const bookmarkId = (linkByHash.get(n.bookHash) as BookLink).bookmarkId;
    const mapped = highlights.get(n.id);
    if (n.deletedAt) {
      if (mapped)
        highlightActions.push({
          kind: "delete-highlight",
          noteId: n.id,
          highlightId: mapped.highlightId,
        });
      continue;
    }
    const state = bookmarks.get(bookmarkId)?.state;
    if (mapped || failed.has(n.id) || !state || state === "deleted") continue;
    highlightActions.push({ kind: "create-highlight", bookmarkId, note: n });
  }

  const bookActions: Action[] = [];
  const coverActions: Action[] = [];
  const folderActions: Action[] = [];
  const tagActions: Action[] = [];
  const ids = [...new Set([...bookmarks.keys(), ...links.keys()])].sort();
  for (const id of ids) {
    const b = bookmarks.get(id);
    const l = links.get(id);
    if (!b) continue; // linked, but its Karakeep state is unknown this pass: do nothing
    if (!l) {
      if (m.articles && b.state === "unarchived" && b.contentKey)
        bookActions.push({ kind: "upload", bookmarkId: id });
      continue;
    }
    const book = books.get(l.bookHash);
    const tombstone = (pushDelete: boolean): Action => ({
      kind: "tombstone",
      bookmarkId: id,
      bookHash: l.bookHash,
      pushDelete,
      ...(b.state === "filtered" ? { filtered: true as const } : {}),
    });

    if (b.state !== "unarchived") {
      if (book && !book.deletedAt) {
        if (m.articles) bookActions.push(tombstone(true));
      } else if (book && !l.tombstoned) {
        // Bookkeeping only: the book is already gone from Readest.
        bookActions.push(tombstone(false));
      }
      continue;
    }
    if (!book) {
      if (m.articles && b.contentKey) bookActions.push({ kind: "upload", bookmarkId: id });
      continue;
    }
    if (book.deletedAt) {
      if (l.tombstoned) {
        if (!m.articles) continue;
        const status =
          book.readingStatus === "finished" ? "unread" : (book.readingStatus ?? "unread");
        bookActions.push({
          kind: "resurrect",
          bookmarkId: id,
          bookHash: l.bookHash,
          readingStatus: status,
        });
      } else if (m.archiveOnFinish) {
        bookActions.push(
          { kind: "archive", bookmarkId: id, reason: "deleted-in-readest" },
          tombstone(false),
        );
      }
      // With archive_on_finish off, a book deleted in Readest stays deleted and
      // its link untombstoned, so no resurrect brings it back.
      continue;
    }
    if (book.readingStatus === "finished") {
      if (m.archiveOnFinish)
        bookActions.push({ kind: "archive", bookmarkId: id, reason: "finished" }, tombstone(true));
      continue;
    }
    const recrawled = b.contentKey !== null && b.contentKey !== l.contentKey;
    const outdated =
      b.contentKey !== null &&
      (l.layout ?? 1) < (s.layout ?? 1) &&
      !book.opened &&
      book.readingStatus !== "reading";
    const marked = annotated.has(l.bookHash) || bookmarksWithHighlights.has(id);
    if (m.articles && (recrawled || outdated) && !marked) {
      bookActions.push({ kind: "replace", bookmarkId: id, oldHash: l.bookHash });
      continue;
    }
    if (m.covers && b.coverKey && b.coverKey !== (l.coverKey ?? null))
      coverActions.push({ kind: "cover", bookmarkId: id, bookHash: l.bookHash });
    if (m.folders !== "off" && s.folderRoot !== undefined && b.folder !== undefined) {
      const f = fileBook(b.folder, book.groupName ?? null, l.folder ?? s.folderRoot, {
        root: s.folderRoot,
        mode: m.folders,
      });
      if (f) folderActions.push({ bookmarkId: id, bookHash: l.bookHash, ...f });
    }
    if (m.tags !== "off" && b.tags !== undefined) {
      const current = book.tags ?? [];
      const tags = mergeTags(current, l.tags ?? [], b.tags);
      const push = !sameTags(tags, current);
      const recorded = l.tags != null && l.tags.join("\n") === b.tags.join("\n");
      if (push || !recorded)
        tagActions.push({
          kind: "tags",
          bookmarkId: id,
          bookHash: l.bookHash,
          tags,
          mirrored: b.tags,
          push,
        });
    }
  }

  return [...highlightActions, ...bookActions, ...coverActions, ...folderActions, ...tagActions];
}

/**
 * What to do about a live book's folder, given where Karakeep wants it
 * (`want`), where it is (`current`) and where the bridge last put it
 * (`filed`). A book taken out of the Karakeep tree is the reader's to keep
 * where it is. A move inside the tree is put back in one-way mode and sent to
 * Karakeep in two-way mode, unless Karakeep moved the book too: then Karakeep,
 * the master copy, wins.
 */
function fileBook(
  want: string,
  current: string | null,
  filed: string,
  o: { root: string; mode: FolderMode },
):
  | { kind: "folder"; groupName: string; push: boolean; conflict?: string }
  | { kind: "list-move"; groupName: string }
  | null {
  if (current === want)
    return filed === want ? null : { kind: "folder", groupName: want, push: false };
  if (!inTree(current, o.root)) return null;
  const push = { kind: "folder" as const, groupName: want, push: true };
  if (current === filed || o.mode === "one-way") return push;
  if (want !== filed) return { ...push, conflict: current as string };
  return { kind: "list-move", groupName: current as string };
}
