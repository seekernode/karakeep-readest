import { ARTICLE_LAYOUT, bookTitle, contentKey } from "./article";
import { coverKey } from "./cover";
import type { Karakeep } from "./karakeep";
import type { BookLink, HighlightLink } from "./planner";
import type { Readest, ReadestBook } from "./readest";
import type { State } from "./state";

export interface RebuildDeps {
  karakeep: Karakeep;
  readest: Readest;
  state: State;
  now: () => number;
  log: (line: string) => void;
}

const squash = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, "");

/**
 * Recreates the state DB's links from both servers: books by the `karakeepId`
 * the bridge writes into their metadata, highlights by matching quote text.
 * A book with a `coverHash` counts as having its current cover; one without
 * gets a cover on the next passes.
 * A deleted book is recorded as already handled, so a rebuild never archives
 * anything in Karakeep on its own.
 */
export async function rebuild(
  deps: RebuildDeps,
  opts: { dryRun?: boolean } = {},
): Promise<{ links: BookLink[]; highlights: HighlightLink[] }> {
  const { karakeep, readest, state, now, log } = deps;
  const [books, notes] = await Promise.all([readest.pullBooks(), readest.pullNotes()]);

  const byBookmark = new Map<string, ReadestBook>();
  for (const b of books) {
    const id = b.metadata?.karakeepId;
    if (typeof id !== "string" || !id) continue;
    const prev = byBookmark.get(id);
    if (!prev || preferred(b, prev)) byBookmark.set(id, b);
  }

  const links: BookLink[] = [];
  const highlights: HighlightLink[] = [];
  for (const [bookmarkId, book] of [...byBookmark].sort(([a], [b]) => a.localeCompare(b))) {
    const bm = await karakeep.getBookmark(bookmarkId);
    links.push({
      bookmarkId,
      bookHash: book.hash,
      contentKey: (bm && contentKey(bm)) ?? "",
      tombstoned: book.deletedAt != null,
      // A book that advertises a cover is taken to have the current one.
      coverKey: bm && book.coverHash ? coverKey(bm, bookTitle(bm)) : null,
      // Where the book is now counts as where the bridge filed it.
      folder: book.groupName ?? null,
      // Which layout it was built in is not recorded in Readest; leave the file alone.
      layout: ARTICLE_LAYOUT,
    });
    const live = notes.filter((n) => n.bookHash === book.hash && !n.deletedAt && n.text);
    if (!bm || live.length === 0) continue;
    const unmatched = await karakeep.listHighlights(bookmarkId);
    for (const n of live) {
      const i = unmatched.findIndex((h) => squash(h.text) === squash(n.text));
      if (i === -1) continue;
      const [h] = unmatched.splice(i, 1);
      if (h) highlights.push({ noteId: n.id, highlightId: h.id, bookmarkId });
    }
  }

  log(`rebuild: ${links.length} books, ${highlights.length} highlights`);
  if (!opts.dryRun) {
    state.db.transaction(() => {
      state.resetLinks();
      for (const l of links) state.putLink(l, now());
      for (const h of highlights) state.putHighlight(h);
    })();
  }
  return { links, highlights };
}

/** A live book beats a deleted one; otherwise the most recently updated wins. */
function preferred(a: ReadestBook, b: ReadestBook): boolean {
  const aLive = a.deletedAt == null;
  const bLive = b.deletedAt == null;
  if (aLive !== bLive) return aLive;
  return a.updatedAt > b.updatedAt;
}
