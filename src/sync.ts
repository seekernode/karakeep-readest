import {
  ARTICLE_LAYOUT,
  type ArticleSource,
  articleSource,
  bookTitle,
  buildArticle,
  contentKey,
  type FetchImage,
  type KarakeepBookmark,
} from "./article";
import { coverKey, makeCover } from "./cover";
import { type FilterRule, holdsFilter, inFilter, type Matches, searchQuery } from "./filter";
import { groupIdFor, partialMD5 } from "./fingerprint";
import { chooseList, folderTarget, type KList, type ListChoice, listFolders } from "./folders";
import type { HighlightColor, Karakeep } from "./karakeep";
import { karakeepText, locate } from "./locate";
import { type Action, type KBookmark, plan, type RNote } from "./planner";
import type { Readest, ReadestBook } from "./readest";
import { errorMessage } from "./redact";
import { DEFAULT_SETTINGS, type Settings } from "./settings";
import type { State } from "./state";
import { mergeTags, mirroredTags, reconcileTags, sameTags } from "./tags";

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
  /** Removals the sync filter planned but held back (see `holdsFilter`); null when none were. */
  filterHeld: FilterHold | null;
  filter: {
    query: string;
    /** Unarchived bookmarks inside the filter; null when Karakeep's search failed. */
    matched: number | null;
    /** Those of them with an article to read, so the shelf's size once every pass is done. */
    readable: number | null;
  };
  /** Books on the shelf when the pass started. */
  onShelf: number;
  /** Titles of every bookmark the pass read, by id. */
  titles: Map<string, string>;
}

/** A pass that would have taken more than half the shelf off; kept for `status`. */
export interface FilterHold {
  query: string;
  removals: number;
  onShelf: number;
  at: number;
}

export const FILTER_HOLD_KEY = "filter_hold";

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
    case "folder":
    case "list-move":
      return `folder:${a.bookmarkId}`;
    case "tags":
      return `tags:${a.bookmarkId}`;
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
    case "tombstone":
      return a.filtered
        ? `${a.pushDelete ? "remove" : "record removal of"} ${a.bookmarkId} (outside the sync filter)`
        : `tombstone ${a.bookmarkId}`;
    case "folder": {
      const what = `${a.push ? "move" : "record folder of"} ${a.bookmarkId} to ${a.groupName}`;
      return a.conflict ? `${what} (conflict: Readest had ${a.conflict}; Karakeep wins)` : what;
    }
    case "list-move":
      return `move ${a.bookmarkId} in Karakeep to the list of ${a.groupName}`;
    case "tags":
      return [
        `${a.push ? "tag" : "record tags of"} ${a.bookmarkId}: ${a.tags.join(", ") || "(none)"}`,
        ...(a.attach ? [`attach in Karakeep: ${a.attach.join(", ")}`] : []),
        ...(a.detach ? [`detach in Karakeep: ${a.detach.join(", ")}`] : []),
      ].join("; ");
    default:
      return `${a.kind} ${a.bookmarkId}`;
  }
}

/** One reconcile pass: read both sides, plan, apply. Never throws for a single item. */
export async function runSync(
  deps: SyncDeps,
  opts: {
    dryRun?: boolean;
    /** Apply a removal the filter would hold; a string applies it only while that is the query. */
    confirmFilter?: boolean | string;
  } = {},
): Promise<SyncReport> {
  const { karakeep, readest, state, now, log } = deps;
  const settings = deps.settings?.() ?? DEFAULT_SETTINGS;

  const unarchived = await karakeep.listUnarchived();
  const cache = new Map<string, KarakeepBookmark | null>(unarchived.map((b) => [b.id, b]));
  const [books, notes] = await Promise.all([readest.pullBooks(), readest.pullNotes()]);
  const links = state.links();

  const rule: FilterRule = {
    matches: await matchFilter(deps, settings.syncQuery),
    overrideTag: settings.overrideTag,
    excludeDomains: settings.excludeDomains,
  };
  const onShelf = new Set(links.filter((l) => !l.tombstoned).map((l) => l.bookmarkId));
  const kbookmarks: KBookmark[] = unarchived.map((b) => ({
    id: b.id,
    state: inFilter(b, rule, onShelf.has(b.id)) ? "unarchived" : "filtered",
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

  const wantLists = settings.folders !== "off" || (settings.tags !== "off" && settings.tagsLists);
  const lists = wantLists ? await readLists(deps) : null;
  const filing =
    settings.folders === "off" || !lists
      ? null
      : fileBookmarks(deps.groupName, lists, kbookmarks, state.listChoices());
  // Tags wait for a pass that can read the lists, or list tags would be dropped.
  const tags =
    settings.tags === "off" || (settings.tagsLists && !lists)
      ? null
      : desiredTags(deps.groupName, settings, lists, kbookmarks, cache);
  for (const kb of kbookmarks) {
    const f = filing?.folder.get(kb.id);
    if (f !== undefined) kb.folder = f;
    const t = tags?.get(kb.id);
    if (t !== undefined) {
      kb.tags = t;
      kb.attachedTags = attachedTags(cache.get(kb.id));
    }
  }

  const planned = plan({
    bookmarks: kbookmarks,
    books: books.map((b) => ({
      hash: b.hash,
      readingStatus: b.readingStatus ?? null,
      deletedAt: b.deletedAt ?? null,
      groupName: b.groupName ?? null,
      tags: b.tags ?? null,
      opened: b.progress != null,
    })),
    notes,
    links,
    highlights: state.highlights(),
    failedNotes: state.noteFailures().map((f) => f.noteId),
    modules: settings,
    folderRoot: filing ? deps.groupName : undefined,
    layout: ARTICLE_LAYOUT,
  });

  const attempts = new Map(state.errors().map((e) => [e.key, e.attempts]));
  const report: SyncReport = {
    planned,
    done: 0,
    deferred: 0,
    held: 0,
    failed: [],
    filterHeld: null,
    filter: { query: settings.syncQuery, matched: null, readable: null },
    onShelf: 0,
    titles: new Map(),
  };
  for (const [id, b] of cache) if (b) report.titles.set(id, bookTitle(b));
  if (rule.matches.kind !== "unknown") {
    const inside = kbookmarks.filter((b) => b.state === "unarchived");
    report.filter.matched = inside.length;
    report.filter.readable = inside.filter((b) => b.contentKey !== null).length;
  }
  const isFilterRemoval = (a: Action) => a.kind === "tombstone" && a.filtered && a.pushDelete;
  const removals = planned.filter(isFilterRemoval).length;
  const liveHashes = new Set(books.filter((b) => !b.deletedAt).map((b) => b.hash));
  const live = links.filter((l) => !l.tombstoned && liveHashes.has(l.bookHash)).length;
  report.onShelf = live;
  const confirmed =
    typeof opts.confirmFilter === "string"
      ? opts.confirmFilter === settings.syncQuery
      : opts.confirmFilter === true;
  if (holdsFilter(removals, live) && !confirmed) {
    report.filterHeld = { query: settings.syncQuery, removals, onShelf: live, at: now() };
    log(
      `sync filter would remove ${removals} of ${live} books; held until confirmed (sync --confirm-filter)`,
    );
  }
  if (!opts.dryRun)
    state.setMeta(
      FILTER_HOLD_KEY,
      report.filterHeld ? JSON.stringify(report.filterHeld) : null,
      now(),
    );
  const runnable: Action[] = [];
  let uploads = 0;
  for (const a of planned) {
    if (report.filterHeld && isFilterRemoval(a)) continue;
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
  const ctx: Ctx = {
    deps,
    settings,
    cache,
    booksByHash,
    texts,
    filing,
    lists,
    tags,
    retagged: new Set(),
  };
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
  if (filing) {
    // After the uploads, so a book uploaded this pass keeps the list it was filed under.
    const prev = state.listChoices();
    for (const [id, c] of filing.choice) {
      const p = prev.get(id);
      if (p && p.listId === c.listId && p.known.join() === c.known.join()) continue;
      state.setListChoice(id, c, now());
    }
  }
  return report;
}

/** The bookmarks the sync query matches; `unknown` when Karakeep's search fails. */
async function matchFilter(deps: SyncDeps, query: string): Promise<Matches> {
  const search = searchQuery(query);
  if (search === null) return { kind: "all" };
  try {
    return { kind: "ids", ids: await deps.karakeep.searchIds(search) };
  } catch (e) {
    deps.log(
      `could not run the sync filter search, the shelf stays as it is this pass: ${errorMessage(e)}`,
    );
    return { kind: "unknown" };
  }
}

interface Filing {
  /** The folder each unarchived bookmark's book belongs in. */
  folder: Map<string, string>;
  choice: Map<string, ListChoice>;
  /** Every Karakeep list, plus those made this pass. */
  lists: KList[];
}

interface ListData {
  lists: KList[];
  /** Folder path of every manual list. */
  folders: Map<string, string>;
  /** Bookmark id to the manual lists it is in. */
  member: Map<string, string[]>;
}

/** Every Karakeep list and its members; null when they cannot be read this pass. */
async function readLists(deps: SyncDeps): Promise<ListData | null> {
  const { karakeep, groupName: root, log } = deps;
  const member = new Map<string, string[]>();
  try {
    const lists = await karakeep.listLists();
    const folders = listFolders(lists, root);
    for (const listId of folders.keys())
      for (const id of await karakeep.listBookmarkIds(listId))
        member.set(id, [...(member.get(id) ?? []), listId]);
    return { lists, folders, member };
  } catch (e) {
    log(
      `could not read Karakeep lists, no folder moves or tag changes this pass: ${errorMessage(e)}`,
    );
    return null;
  }
}

/** Files every unarchived bookmark under one of its lists (see folders.ts `chooseList`). */
function fileBookmarks(
  root: string,
  data: ListData,
  kbookmarks: KBookmark[],
  prev: Map<string, ListChoice>,
): Filing {
  const out: Filing = { folder: new Map(), choice: new Map(), lists: data.lists };
  for (const kb of kbookmarks) {
    if (kb.state !== "unarchived") continue;
    const c = chooseList(data.member.get(kb.id) ?? [], prev.get(kb.id) ?? null, data.folders);
    out.choice.set(kb.id, c);
    out.folder.set(kb.id, c.listId ? (data.folders.get(c.listId) as string) : root);
  }
  return out;
}

/** The tags each unarchived bookmark's book should carry from Karakeep. */
function desiredTags(
  root: string,
  settings: Settings,
  data: ListData | null,
  kbookmarks: KBookmark[],
  cache: Map<string, KarakeepBookmark | null>,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const kb of kbookmarks) {
    const b = cache.get(kb.id);
    if (kb.state === "unarchived" && b) out.set(kb.id, tagsFor(root, settings, data, b));
  }
  return out;
}

const attachedTags = (b: KarakeepBookmark | null | undefined) =>
  (b?.tags ?? []).map((t) => t.name.trim());

function tagsFor(
  root: string,
  settings: Settings,
  data: ListData | null,
  b: KarakeepBookmark,
): string[] {
  const kinds = { human: settings.tagsHuman, ai: settings.tagsAi, lists: settings.tagsLists };
  const paths: string[] = [];
  for (const listId of data?.member.get(b.id) ?? []) {
    const path = data?.folders.get(listId);
    if (path) paths.push(path.slice(root.length + 1));
  }
  return mirroredTags(b.tags ?? [], paths, kinds);
}

interface Ctx {
  deps: SyncDeps;
  settings: Settings;
  cache: Map<string, KarakeepBookmark | null>;
  booksByHash: Map<string, ReadestBook>;
  texts: Map<string, string>;
  filing: Filing | null;
  lists: ListData | null;
  /** Tags each bookmark's book should carry; null when tags are off or unknown this pass. */
  tags: Map<string, string[]> | null;
  /** Bookmarks re-tagged after a list move this pass; their planned tag action is stale. */
  retagged: Set<string>;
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
      state.setTombstoned(a.bookmarkId, true, now(), a.filtered === true);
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
    case "folder":
      // Only the group fields change: the hash, file, notes and progress stay.
      if (a.push)
        await pushBook(ctx, a.bookHash, {
          groupId: groupIdFor(a.groupName),
          groupName: a.groupName,
          groupUpdatedAt: now(),
        });
      if (a.conflict)
        state.recordConflict({
          bookmarkId: a.bookmarkId,
          readest: a.conflict,
          karakeep: a.groupName,
          at: now(),
        });
      state.setFolder(a.bookmarkId, a.groupName, now());
      return;
    case "list-move":
      await moveInKarakeep(ctx, a.bookmarkId, a.bookHash, a.groupName);
      return;
    case "tags":
      if (ctx.retagged.has(a.bookmarkId)) return;
      await writeTags(ctx, a);
      return;
  }
}

/**
 * Mirrors a reader's move onto Karakeep: adds the bookmark to the folder's
 * list, making it (and any missing parents) when there is none, and takes it
 * out of the one list the bridge had filed it under. Its other lists are left
 * alone, and no list is ever deleted. The add comes first, so a failure part
 * way leaves the bookmark in both lists rather than in neither.
 */
async function moveInKarakeep(
  ctx: Ctx,
  bookmarkId: string,
  bookHash: string,
  groupName: string,
): Promise<void> {
  const { karakeep, state, now, groupName: root } = ctx.deps;
  const filing = ctx.filing;
  if (!filing) throw new Error("folders are not loaded this pass");
  let target: string | null = null;
  if (groupName !== root) {
    const t = folderTarget(filing.lists, root, groupName);
    if ("listId" in t) target = t.listId;
    else {
      let parentId = t.parentId;
      for (const name of t.create) {
        const made = await karakeep.createList({ name, parentId });
        filing.lists.push(made);
        parentId = made.id;
      }
      target = parentId;
    }
  }
  const prev = filing.choice.get(bookmarkId);
  const from = prev?.listId ?? null;
  if (target && target !== from) await karakeep.addToList(target, bookmarkId);
  if (from && from !== target) await karakeep.removeFromList(from, bookmarkId);
  const known = new Set(prev?.known ?? []);
  if (from) known.delete(from);
  if (target) known.add(target);
  filing.choice.set(bookmarkId, { listId: target, known: [...known].sort() });
  state.setFolder(bookmarkId, groupName, now());
  if (ctx.lists) {
    const member = new Set(ctx.lists.member.get(bookmarkId) ?? []);
    if (from) member.delete(from);
    if (target) {
      member.add(target);
      if (!ctx.lists.folders.has(target)) ctx.lists.folders.set(target, groupName);
    }
    ctx.lists.member.set(bookmarkId, [...member]);
  }
  await retag(ctx, bookmarkId, bookHash);
}

/** Re-plans a bookmark's tags after its lists changed, so its list tags follow in the same pass. */
async function retag(ctx: Ctx, bookmarkId: string, bookHash: string): Promise<void> {
  const { state, groupName: root } = ctx.deps;
  const b = ctx.cache.get(bookmarkId);
  const book = ctx.booksByHash.get(bookHash);
  const mode = ctx.settings.tags;
  if (!ctx.tags || !b || !book || mode === "off") return;
  const t = reconcileTags(
    {
      current: book.tags ?? null,
      previous: state.links().find((l) => l.bookmarkId === bookmarkId)?.tags ?? null,
      mirrored: tagsFor(root, ctx.settings, ctx.lists, b),
      attached: attachedTags(b),
    },
    { mode, human: ctx.settings.tagsHuman },
  );
  await writeTags(ctx, { bookmarkId, bookHash, ...t, push: !sameTags(t.tags, book.tags ?? []) });
  ctx.retagged.add(bookmarkId);
}

/**
 * Karakeep first, the bridge's record last: a failure part way leaves the
 * record as it was, and the next pass works out what is still missing.
 */
async function writeTags(
  ctx: Ctx,
  t: {
    bookmarkId: string;
    bookHash: string;
    tags: string[];
    mirrored: string[];
    push: boolean;
    attach?: string[];
    detach?: string[];
  },
): Promise<void> {
  const { karakeep, state, now } = ctx.deps;
  if (t.attach?.length) await karakeep.attachTags(t.bookmarkId, t.attach);
  if (t.detach?.length) {
    const ids = (ctx.cache.get(t.bookmarkId)?.tags ?? [])
      .filter((k) => t.detach?.includes(k.name.trim()))
      .map((k) => k.id);
    if (ids.length) await karakeep.detachTags(t.bookmarkId, ids);
  }
  // Tags sync on the metadata clock; the hash, file, notes and progress stay.
  if (t.push) await pushBook(ctx, t.bookHash, { tags: t.tags, metadataUpdatedAt: now() });
  state.setTags(t.bookmarkId, t.mirrored, now());
  ctx.tags?.set(t.bookmarkId, t.mirrored);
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
  const { readest, state, now } = ctx.deps;
  const b = await bookmark(ctx, bookmarkId);
  // A replaced book the reader has moved stays where they put it; its link
  // keeps the folder the bridge filed, so the planner still sees the move.
  const prevLink = oldHash ? state.links().find((l) => l.bookmarkId === b.id) : undefined;
  const filed = prevLink?.folder ?? undefined;
  const old = oldHash ? ctx.booksByHash.get(oldHash) : undefined;
  const kept =
    ctx.filing && old?.groupName && old.groupName !== (filed ?? ctx.deps.groupName)
      ? old.groupName
      : null;
  const groupName = kept ?? ctx.filing?.folder.get(b.id) ?? ctx.deps.groupName;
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
  // A replaced book keeps the reader's own tags from the book it replaces.
  const baseTags = existing?.tags ?? old?.tags ?? null;
  const mirrored = ctx.tags?.get(b.id);
  const tags = mirrored ? mergeTags(baseTags ?? [], prevLink?.tags ?? [], mirrored) : baseTags;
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
    tags,
    metadata: { ...existing?.metadata, title, author, karakeepId: b.id },
    metadataUpdatedAt: t,
    readingStatus: existing?.readingStatus ?? "unread",
    readingStatusUpdatedAt: existing?.readingStatusUpdatedAt ?? t,
    createdAt: existing?.createdAt ?? old?.createdAt ?? t,
    updatedAt: t,
    uploadedAt: t,
    deletedAt: null,
    ...cover?.fields,
  };
  await readest.pushBooks([record]);
  ctx.booksByHash.set(hash, record);

  if (oldHash && oldHash !== hash) await pushBook(ctx, oldHash, { deletedAt: t });
  state.putLink(
    {
      bookmarkId: b.id,
      bookHash: hash,
      contentKey: key,
      tombstoned: false,
      coverKey: cover?.key,
      folder: kept ? filed : groupName,
      tags: mirrored ?? prevLink?.tags ?? null,
      layout: ARTICLE_LAYOUT,
    },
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
