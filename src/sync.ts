import {
  type ArticleSource,
  articleSource,
  bookTitle,
  buildArticle,
  contentKey,
  type FetchImage,
  type KarakeepBookmark,
} from "./article";
import { coverKey, makeCover } from "./cover";
import { groupIdFor, partialMD5 } from "./fingerprint";
import type { HighlightColor, Karakeep } from "./karakeep";
import { karakeepText, locate } from "./locate";
import { type Action, type KBookmark, plan, type RNote } from "./planner";
import type { Readest, ReadestBook } from "./readest";
import { errorMessage } from "./redact";
import { DEFAULT_SETTINGS, type Settings } from "./settings";
import type { State } from "./state";

export interface SyncDeps {
  karakeep: Karakeep;
  readest: Readest;
  state: State;
  fetchImage?: FetchImage;
  now: () => number;
  log: (line: string) => void;
  groupName: string;
  maxUploads: number;
  /** Read once at the start of each pass; all modules on when absent. */
  settings?: () => Settings;
}

export interface SyncReport {
  planned: Action[];
  done: number;
  /** Uploads left for a later pass by `maxUploads`. */
  deferred: number;
  /** Actions on bookmarks that failed too often to retry without a `resync`. */
  held: number;
  failed: Array<{ key: string; message: string }>;
}

/** Upload attempts on one bookmark before the bridge stops retrying it on its own. */
export const MAX_ATTEMPTS = 5;

const COLORS: ReadonlySet<string> = new Set(["yellow", "red", "green", "blue"]);

const bookmarkKey = (id: string) => `bookmark:${id}`;
const noteKey = (id: string) => `note:${id}`;

function actionKey(a: Action): string {
  switch (a.kind) {
    case "delete-highlight":
      return noteKey(a.noteId);
    case "create-highlight":
      return noteKey(a.note.id);
    // Separate from the bookmark's key so a failing cover never holds back its book.
    case "cover":
      return `cover:${a.bookmarkId}`;
    default:
      return bookmarkKey(a.bookmarkId);
  }
}

const desiredCover = (b: KarakeepBookmark) =>
  contentKey(b) === null ? null : coverKey(b, bookTitle(b));

export function describe(a: Action): string {
  switch (a.kind) {
    case "create-highlight":
      return `create-highlight ${a.bookmarkId} note=${a.note.id}`;
    case "delete-highlight":
      return `delete-highlight note=${a.noteId} highlight=${a.highlightId}`;
    case "archive":
      return `archive ${a.bookmarkId} (${a.reason})`;
    default:
      return `${a.kind} ${a.bookmarkId}`;
  }
}

/** One reconcile pass: read both sides, plan, apply. Never throws for a single item. */
export async function runSync(
  deps: SyncDeps,
  opts: { dryRun?: boolean } = {},
): Promise<SyncReport> {
  const { karakeep, readest, state, now, log } = deps;
  const settings = deps.settings?.() ?? DEFAULT_SETTINGS;

  const unarchived = await karakeep.listUnarchived();
  const cache = new Map<string, KarakeepBookmark | null>(unarchived.map((b) => [b.id, b]));
  const [books, notes] = await Promise.all([readest.pullBooks(), readest.pullNotes()]);
  const links = state.links();

  const kbookmarks: KBookmark[] = unarchived.map((b) => ({
    id: b.id,
    state: "unarchived",
    contentKey: contentKey(b),
    coverKey: desiredCover(b),
  }));
  for (const l of links) {
    if (cache.has(l.bookmarkId)) continue;
    // A tombstoned link off the unarchived list needs no lookup: all the planner
    // asks of it is "not unarchived", and the list grows with every archive.
    if (l.tombstoned) {
      kbookmarks.push({ id: l.bookmarkId, state: "archived", contentKey: null });
      continue;
    }
    const b = await karakeep.getBookmark(l.bookmarkId);
    cache.set(l.bookmarkId, b);
    kbookmarks.push(
      b === null
        ? { id: l.bookmarkId, state: "deleted", contentKey: null }
        : {
            id: b.id,
            state: b.archived ? "archived" : "unarchived",
            contentKey: contentKey(b),
            coverKey: desiredCover(b),
          },
    );
  }

  const planned = plan({
    bookmarks: kbookmarks,
    books: books.map((b) => ({
      hash: b.hash,
      readingStatus: b.readingStatus ?? null,
      deletedAt: b.deletedAt ?? null,
    })),
    notes,
    links,
    highlights: state.highlights(),
    failedNotes: state.noteFailures().map((f) => f.noteId),
    modules: settings,
  });

  const attempts = new Map(state.errors().map((e) => [e.key, e.attempts]));
  const report: SyncReport = { planned, done: 0, deferred: 0, held: 0, failed: [] };
  const runnable: Action[] = [];
  let uploads = 0;
  for (const a of planned) {
    // A cover is a file upload too, so backfilling them shares the cap.
    if (a.kind === "upload" || a.kind === "replace" || a.kind === "cover") {
      if ((attempts.get(actionKey(a)) ?? 0) >= MAX_ATTEMPTS) {
        report.held++;
        continue;
      }
      if (uploads >= deps.maxUploads) {
        report.deferred++;
        continue;
      }
      uploads++;
    }
    runnable.push(a);
  }

  if (opts.dryRun) {
    for (const a of runnable) log(`would ${describe(a)}`);
    return report;
  }

  const booksByHash = new Map(books.map((b) => [b.hash, b]));
  const texts = new Map<string, string>();
  const ctx: Ctx = { deps, settings, cache, booksByHash, texts };
  // An archive that failed must not be followed by its tombstone: the book
  // would vanish from Readest while the bookmark stays unarchived, and the
  // next pass would bring it back as unread.
  const failedBookmarks = new Set<string>();

  for (const a of runnable) {
    if ("bookmarkId" in a && failedBookmarks.has(a.bookmarkId)) continue;
    const key = actionKey(a);
    try {
      await apply(ctx, a);
      state.clearError(key);
      report.done++;
      log(describe(a));
    } catch (e) {
      const message = errorMessage(e);
      state.recordError(key, a.kind, message, now());
      report.failed.push({ key, message });
      if ("bookmarkId" in a) failedBookmarks.add(a.bookmarkId);
      log(`FAILED ${describe(a)}: ${message}`);
    }
  }
  return report;
}

interface Ctx {
  deps: SyncDeps;
  settings: Settings;
  cache: Map<string, KarakeepBookmark | null>;
  booksByHash: Map<string, ReadestBook>;
  texts: Map<string, string>;
}

async function apply(ctx: Ctx, a: Action): Promise<void> {
  const { karakeep, state, now } = ctx.deps;
  switch (a.kind) {
    case "upload":
      await upload(ctx, a.bookmarkId, null);
      return;
    case "replace":
      await upload(ctx, a.bookmarkId, a.oldHash);
      return;
    case "tombstone":
      if (a.pushDelete) await pushBook(ctx, a.bookHash, { deletedAt: now() });
      state.setTombstoned(a.bookmarkId, true, now());
      return;
    case "resurrect":
      await pushBook(ctx, a.bookHash, {
        deletedAt: null,
        readingStatus: a.readingStatus,
        readingStatusUpdatedAt: now(),
      });
      state.setTombstoned(a.bookmarkId, false, now());
      return;
    case "archive":
      await karakeep.setArchived(a.bookmarkId, true);
      return;
    case "create-highlight":
      await createHighlight(ctx, a.bookmarkId, a.note);
      return;
    case "delete-highlight":
      await karakeep.deleteHighlight(a.highlightId);
      state.removeHighlight(a.noteId);
      return;
    case "cover": {
      const b = await bookmark(ctx, a.bookmarkId);
      const cover = await uploadCover(ctx, b, a.bookHash);
      await pushBook(ctx, a.bookHash, cover.fields);
      state.setCoverKey(a.bookmarkId, cover.key, now());
      return;
    }
  }
}

/**
 * Uploads the bookmark's cover for book `hash` and returns the book fields that
 * advertise it: apps that already hold the book re-fetch `cover.png` only when
 * `coverHash` changes with a newer `coverUpdatedAt`.
 */
async function uploadCover(
  ctx: Ctx,
  b: KarakeepBookmark,
  hash: string,
): Promise<{ key: string; fields: Partial<ReadestBook> }> {
  const { karakeep, readest, now, log } = ctx.deps;
  const title = bookTitle(b);
  const cover = await makeCover(b, title, (id, max) => karakeep.getAssetBytes(id, max));
  if (cover.reason) log(`cover ${b.id}: ${cover.reason}; using a title cover`);
  await readest.uploadCover(hash, cover.bytes);
  return {
    key: coverKey(b, title),
    fields: { coverHash: partialMD5(cover.bytes), coverUpdatedAt: now() },
  };
}

async function bookmark(ctx: Ctx, id: string): Promise<KarakeepBookmark> {
  let b = ctx.cache.get(id);
  if (b === undefined) {
    b = await ctx.deps.karakeep.getBookmark(id);
    ctx.cache.set(id, b);
  }
  if (!b) throw new Error(`bookmark ${id} no longer exists`);
  return b;
}

async function articleHtml(ctx: Ctx, b: KarakeepBookmark, src: ArticleSource): Promise<string> {
  if (src.kind === "inline") return src.html;
  if (src.kind === "asset") return ctx.deps.karakeep.getAssetText(src.assetId);
  throw new Error(`bookmark ${b.id} has no readable article (${src.reason})`);
}

async function upload(ctx: Ctx, bookmarkId: string, oldHash: string | null): Promise<void> {
  const { readest, state, now, groupName } = ctx.deps;
  const b = await bookmark(ctx, bookmarkId);
  const key = contentKey(b);
  if (!key) throw new Error(`bookmark ${b.id} has no readable article`);
  const html = await articleHtml(ctx, b, articleSource(b));
  const title = bookTitle(b);
  const author = (b.content.author ?? "").trim();
  const built = await buildArticle(
    { bookmarkId: b.id, title, url: b.content.url ?? "", html },
    { fetchImage: ctx.deps.fetchImage },
  );
  const hash = partialMD5(built.bytes);
  await readest.uploadBook(hash, "html", built.bytes);
  // A book without a cover is still a book: a failed cover is left for a later pass.
  let cover: { key: string; fields: Partial<ReadestBook> } | null = null;
  if (ctx.settings.covers) {
    try {
      cover = await uploadCover(ctx, b, hash);
    } catch (e) {
      ctx.deps.log(`cover ${b.id}: upload failed, retried on a later pass: ${errorMessage(e)}`);
    }
  }

  const t = now();
  const existing = ctx.booksByHash.get(hash);
  const record: ReadestBook = {
    ...existing,
    hash,
    format: "HTML",
    title,
    sourceTitle: title,
    author,
    groupId: groupIdFor(groupName),
    groupName,
    groupUpdatedAt: t,
    metadata: { ...existing?.metadata, title, author, karakeepId: b.id },
    metadataUpdatedAt: t,
    readingStatus: existing?.readingStatus ?? "unread",
    readingStatusUpdatedAt: existing?.readingStatusUpdatedAt ?? t,
    createdAt: existing?.createdAt ?? t,
    updatedAt: t,
    uploadedAt: t,
    deletedAt: null,
    ...cover?.fields,
  };
  await readest.pushBooks([record]);
  ctx.booksByHash.set(hash, record);

  if (oldHash && oldHash !== hash) await pushBook(ctx, oldHash, { deletedAt: t });
  state.putLink(
    { bookmarkId: b.id, bookHash: hash, contentKey: key, tombstoned: false, coverKey: cover?.key },
    t,
  );
}

/** Re-pushes a pulled book whole with `changes`; the server nulls any field left out. */
async function pushBook(ctx: Ctx, hash: string, changes: Partial<ReadestBook>): Promise<void> {
  const book = ctx.booksByHash.get(hash);
  if (!book) throw new Error(`book ${hash} is not in Readest`);
  const record: ReadestBook = { ...book, ...changes, updatedAt: ctx.deps.now() };
  await ctx.deps.readest.pushBooks([record]);
  ctx.booksByHash.set(hash, record);
}

async function createHighlight(ctx: Ctx, bookmarkId: string, note: RNote): Promise<void> {
  const { karakeep, state, now } = ctx.deps;
  let text = ctx.texts.get(bookmarkId);
  if (text === undefined) {
    const b = await bookmark(ctx, bookmarkId);
    text = karakeepText(await articleHtml(ctx, b, articleSource(b)));
    ctx.texts.set(bookmarkId, text);
  }
  const found = locate(text, note.text ?? "");
  if (!found.ok) {
    const detail = found.candidates > 1 ? ` (${found.candidates} matches)` : "";
    state.putNoteFailure({
      noteId: note.id,
      bookmarkId,
      reason: `${found.reason}${detail}`,
      at: now(),
    });
    return;
  }
  const created = await karakeep.createHighlight({
    bookmarkId,
    startOffset: found.startOffset,
    endOffset: found.endOffset,
    text: found.text,
    prefix: found.prefix,
    suffix: found.suffix,
    color: (COLORS.has(note.color ?? "") ? note.color : "yellow") as HighlightColor,
    note: note.note?.trim() ? note.note : null,
  });
  state.putHighlight({ noteId: note.id, highlightId: created.id, bookmarkId });
}
