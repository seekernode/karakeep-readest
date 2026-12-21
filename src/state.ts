import { Database } from "bun:sqlite";
import type { ListChoice } from "./folders";
import type { BookLink, HighlightLink } from "./planner";

export interface NoteFailure {
  noteId: string;
  bookmarkId: string;
  reason: string;
  at: number;
}

export interface ItemError {
  /** `bookmark:<id>` or `note:<id>`. */
  key: string;
  action: string;
  message: string;
  attempts: number;
  at: number;
}

/** A book both sides moved between two passes; Karakeep's folder won. */
export interface FolderConflict {
  bookmarkId: string;
  /** The folder the reader had moved the book to. */
  readest: string;
  karakeep: string;
  at: number;
}

export interface RunRecord {
  id: number;
  startedAt: number;
  finishedAt: number | null;
  dryRun: boolean;
  actions: number;
  errors: number;
  summary: string;
}

/**
 * The bridge's own records: which book holds which bookmark, which Karakeep
 * highlight came from which Readest note, and what failed. SQLite, so a
 * `sync` from the scheduler and one from the webhook listener share it.
 */
export class State {
  readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS links (
        bookmark_id TEXT PRIMARY KEY,
        book_hash   TEXT NOT NULL,
        content_key TEXT NOT NULL,
        tombstoned  INTEGER NOT NULL DEFAULT 0,
        updated_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS links_hash ON links (book_hash);
      CREATE TABLE IF NOT EXISTS highlights (
        note_id      TEXT PRIMARY KEY,
        highlight_id TEXT NOT NULL,
        bookmark_id  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS note_failures (
        note_id     TEXT PRIMARY KEY,
        bookmark_id TEXT NOT NULL,
        reason      TEXT NOT NULL,
        at          INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS errors (
        key      TEXT PRIMARY KEY,
        action   TEXT NOT NULL,
        message  TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        at       INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conflicts (
        bookmark_id TEXT PRIMARY KEY,
        readest     TEXT NOT NULL,
        karakeep    TEXT NOT NULL,
        at          INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at  INTEGER NOT NULL,
        finished_at INTEGER,
        dry_run     INTEGER NOT NULL,
        actions     INTEGER NOT NULL DEFAULT 0,
        errors      INTEGER NOT NULL DEFAULT 0,
        summary     TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS settings (
        name       TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lock (
        id  INTEGER PRIMARY KEY CHECK (id = 1),
        pid INTEGER NOT NULL,
        at  INTEGER NOT NULL
      );
    `);
    // Added with covers; a database from before gets the column with every
    // link uncovered, so the next passes backfill them.
    const cols = this.db
      .query<{ name: string }, []>("PRAGMA table_info(links)")
      .all()
      .map((c) => c.name);
    if (!cols.includes("cover_key")) this.db.exec("ALTER TABLE links ADD COLUMN cover_key TEXT");
    // Added with folders. A link from before has folder NULL, which reads as
    // the root folder (all the bridge ever wrote then), and no list choice yet.
    if (!cols.includes("folder")) this.db.exec("ALTER TABLE links ADD COLUMN folder TEXT");
    if (!cols.includes("list_id")) this.db.exec("ALTER TABLE links ADD COLUMN list_id TEXT");
    if (!cols.includes("known_lists"))
      this.db.exec("ALTER TABLE links ADD COLUMN known_lists TEXT");
    // Added with tags: NULL means the bridge never wrote tags on the book, so
    // the first pass only adds and removes nothing.
    if (!cols.includes("tags")) this.db.exec("ALTER TABLE links ADD COLUMN tags TEXT");
    // Added with the sync filter: 1 when the bridge removed the book because its
    // bookmark left the filter, so it is not mistaken for a book deleted in Readest.
    if (!cols.includes("filtered"))
      this.db.exec("ALTER TABLE links ADD COLUMN filtered INTEGER NOT NULL DEFAULT 0");
    // Added with the second page layout; every book from before is in the first.
    if (!cols.includes("layout"))
      this.db.exec("ALTER TABLE links ADD COLUMN layout INTEGER NOT NULL DEFAULT 1");
  }

  close(): void {
    this.db.close();
  }

  /** Drops every link and highlight mapping, for `rebuild`. */
  resetLinks(): void {
    this.db.exec("DELETE FROM links; DELETE FROM highlights;");
  }

  links(): BookLink[] {
    return this.db
      .query<
        {
          bookmark_id: string;
          book_hash: string;
          content_key: string;
          tombstoned: number;
          cover_key: string | null;
          folder: string | null;
          tags: string | null;
          filtered: number;
          layout: number;
        },
        []
      >(
        "SELECT bookmark_id, book_hash, content_key, tombstoned, cover_key, folder, tags, filtered, layout FROM links",
      )
      .all()
      .map((r) => ({
        bookmarkId: r.bookmark_id,
        bookHash: r.book_hash,
        contentKey: r.content_key,
        tombstoned: r.tombstoned === 1,
        coverKey: r.cover_key,
        folder: r.folder,
        tags: r.tags === null ? null : (JSON.parse(r.tags) as string[]),
        filtered: r.filtered === 1,
        layout: r.layout,
      }));
  }

  putLink(l: BookLink, now: number): void {
    this.db
      .query(
        `INSERT INTO links (bookmark_id, book_hash, content_key, tombstoned, updated_at, cover_key, folder, tags, layout)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT (bookmark_id) DO UPDATE SET
           book_hash = ?2, content_key = ?3, tombstoned = ?4, updated_at = ?5, cover_key = ?6,
           folder = ?7, tags = ?8, layout = ?9, filtered = 0`,
      )
      .run(
        l.bookmarkId,
        l.bookHash,
        l.contentKey,
        l.tombstoned ? 1 : 0,
        now,
        l.coverKey ?? null,
        l.folder ?? null,
        l.tags == null ? null : JSON.stringify(l.tags),
        l.layout ?? 1,
      );
  }

  setTags(bookmarkId: string, tags: string[], now: number): void {
    this.db
      .query("UPDATE links SET tags = ?2, updated_at = ?3 WHERE bookmark_id = ?1")
      .run(bookmarkId, JSON.stringify(tags), now);
  }

  setFolder(bookmarkId: string, folder: string, now: number): void {
    this.db
      .query("UPDATE links SET folder = ?2, updated_at = ?3 WHERE bookmark_id = ?1")
      .run(bookmarkId, folder, now);
  }

  /** The list each linked bookmark's book is filed under (see folders.ts `chooseList`). */
  listChoices(): Map<string, ListChoice> {
    const rows = this.db
      .query<{ bookmark_id: string; list_id: string | null; known_lists: string }, []>(
        "SELECT bookmark_id, list_id, known_lists FROM links WHERE known_lists IS NOT NULL",
      )
      .all();
    return new Map(
      rows.map((r) => [
        r.bookmark_id,
        { listId: r.list_id, known: JSON.parse(r.known_lists) as string[] },
      ]),
    );
  }

  /** No-op for a bookmark with no link yet; its choice is remade the same way next pass. */
  setListChoice(bookmarkId: string, c: ListChoice, now: number): void {
    this.db
      .query(
        "UPDATE links SET list_id = ?2, known_lists = ?3, updated_at = ?4 WHERE bookmark_id = ?1",
      )
      .run(bookmarkId, c.listId, JSON.stringify(c.known), now);
  }

  /** Keeps the latest conflict per bookmark. */
  recordConflict(c: FolderConflict): void {
    this.db
      .query(
        `INSERT INTO conflicts (bookmark_id, readest, karakeep, at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (bookmark_id) DO UPDATE SET readest = ?2, karakeep = ?3, at = ?4`,
      )
      .run(c.bookmarkId, c.readest, c.karakeep, c.at);
  }

  /** Newest first; `since` keeps only those at or after it. */
  conflicts(since = 0): FolderConflict[] {
    return this.db
      .query<FolderConflict, [number]>(
        `SELECT bookmark_id AS bookmarkId, readest, karakeep, at FROM conflicts
         WHERE at >= ?1 ORDER BY at DESC`,
      )
      .all(since);
  }

  setCoverKey(bookmarkId: string, coverKey: string, now: number): void {
    this.db
      .query("UPDATE links SET cover_key = ?2, updated_at = ?3 WHERE bookmark_id = ?1")
      .run(bookmarkId, coverKey, now);
  }

  /** `filtered`: the bridge removed the book because its bookmark left the sync filter. */
  setTombstoned(bookmarkId: string, tombstoned: boolean, now: number, filtered = false): void {
    this.db
      .query(
        "UPDATE links SET tombstoned = ?2, filtered = ?4, updated_at = ?3 WHERE bookmark_id = ?1",
      )
      .run(bookmarkId, tombstoned ? 1 : 0, now, tombstoned && filtered ? 1 : 0);
  }

  getMeta(key: string): string | null {
    return (
      this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?1").get(key)
        ?.value ?? null
    );
  }

  setMeta(key: string, value: string | null, now: number): void {
    if (value === null) this.db.query("DELETE FROM meta WHERE key = ?1").run(key);
    else
      this.db
        .query(
          `INSERT INTO meta (key, value, updated_at) VALUES (?1, ?2, ?3)
           ON CONFLICT (key) DO UPDATE SET value = ?2, updated_at = ?3`,
        )
        .run(key, value, now);
  }

  highlights(): HighlightLink[] {
    return this.db
      .query<{ note_id: string; highlight_id: string; bookmark_id: string }, []>(
        "SELECT note_id, highlight_id, bookmark_id FROM highlights",
      )
      .all()
      .map((r) => ({ noteId: r.note_id, highlightId: r.highlight_id, bookmarkId: r.bookmark_id }));
  }

  putHighlight(h: HighlightLink): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO highlights (note_id, highlight_id, bookmark_id) VALUES (?1, ?2, ?3)",
      )
      .run(h.noteId, h.highlightId, h.bookmarkId);
  }

  removeHighlight(noteId: string): void {
    this.db.query("DELETE FROM highlights WHERE note_id = ?1").run(noteId);
  }

  noteFailures(): NoteFailure[] {
    return this.db
      .query<{ note_id: string; bookmark_id: string; reason: string; at: number }, []>(
        "SELECT note_id, bookmark_id, reason, at FROM note_failures ORDER BY at",
      )
      .all()
      .map((r) => ({ noteId: r.note_id, bookmarkId: r.bookmark_id, reason: r.reason, at: r.at }));
  }

  putNoteFailure(f: NoteFailure): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO note_failures (note_id, bookmark_id, reason, at) VALUES (?1, ?2, ?3, ?4)",
      )
      .run(f.noteId, f.bookmarkId, f.reason, f.at);
  }

  errors(): ItemError[] {
    return this.db
      .query<ItemError, []>("SELECT key, action, message, attempts, at FROM errors ORDER BY at")
      .all();
  }

  recordError(key: string, action: string, message: string, now: number): void {
    this.db
      .query(
        `INSERT INTO errors (key, action, message, attempts, at) VALUES (?1, ?2, ?3, 1, ?4)
         ON CONFLICT (key) DO UPDATE SET
           action = ?2, message = ?3, attempts = attempts + 1, at = ?4`,
      )
      .run(key, action, message, now);
  }

  clearError(key: string): void {
    this.db.query("DELETE FROM errors WHERE key = ?1").run(key);
  }

  /** Forgets one failed item by its error key; a note's failed placement counts too. */
  clearFailure(key: string): boolean {
    let n = this.db.query("DELETE FROM errors WHERE key = ?1").run(key).changes;
    if (key.startsWith("note:"))
      n += this.db
        .query("DELETE FROM note_failures WHERE note_id = ?1")
        .run(key.slice("note:".length)).changes;
    return n > 0;
  }

  /** Forgets failures and errors so the next sync retries; one bookmark, or all when null. */
  clearFailures(bookmarkId: string | null): number {
    if (bookmarkId === null) {
      const n = this.db.query("DELETE FROM note_failures").run().changes;
      return n + this.db.query("DELETE FROM errors").run().changes;
    }
    const n = this.db
      .query("DELETE FROM note_failures WHERE bookmark_id = ?1")
      .run(bookmarkId).changes;
    const noteKeys = this.db
      .query<{ note_id: string }, [string]>("SELECT note_id FROM highlights WHERE bookmark_id = ?1")
      .all(bookmarkId)
      .map((r) => `note:${r.note_id}`);
    let m = 0;
    for (const k of ["bookmark", "cover", "folder", "tags"].map((p) => `${p}:${bookmarkId}`))
      m += this.db.query("DELETE FROM errors WHERE key = ?1").run(k).changes;
    for (const k of noteKeys)
      m += this.db.query("DELETE FROM errors WHERE key = ?1").run(k).changes;
    return n + m;
  }

  /** Setting values stored with `settings set`; they override the env (see settings.ts). */
  storedSettings(): Record<string, string> {
    const rows = this.db
      .query<{ name: string; value: string }, []>("SELECT name, value FROM settings")
      .all();
    return Object.fromEntries(rows.map((r) => [r.name, r.value]));
  }

  setSetting(name: string, value: string, now: number): void {
    this.db
      .query(
        `INSERT INTO settings (name, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (name) DO UPDATE SET value = ?2, updated_at = ?3`,
      )
      .run(name, value, now);
  }

  /** True when a stored value was removed. */
  unsetSetting(name: string): boolean {
    return this.db.query("DELETE FROM settings WHERE name = ?1").run(name).changes > 0;
  }

  startRun(now: number, dryRun: boolean): number {
    return Number(
      this.db
        .query("INSERT INTO runs (started_at, dry_run) VALUES (?1, ?2)")
        .run(now, dryRun ? 1 : 0).lastInsertRowid,
    );
  }

  finishRun(id: number, now: number, actions: number, errors: number, summary: string): void {
    this.db
      .query(
        "UPDATE runs SET finished_at = ?2, actions = ?3, errors = ?4, summary = ?5 WHERE id = ?1",
      )
      .run(id, now, actions, errors, summary);
    // Keep a bounded history.
    this.db.query("DELETE FROM runs WHERE id <= ?1 - 500").run(id);
  }

  /** The latest pass that was not a dry run; with `changed`, the latest that changed something. */
  lastRun(changed = false): RunRecord | null {
    const r = this.db
      .query<
        {
          id: number;
          started_at: number;
          finished_at: number | null;
          dry_run: number;
          actions: number;
          errors: number;
          summary: string;
        },
        [number]
      >("SELECT * FROM runs WHERE dry_run = 0 AND actions >= ?1 ORDER BY id DESC LIMIT 1")
      .get(changed ? 1 : 0);
    if (!r) return null;
    return {
      id: r.id,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      dryRun: r.dry_run === 1,
      actions: r.actions,
      errors: r.errors,
      summary: r.summary,
    };
  }

  /**
   * Takes the run lock, so a scheduled sync and a webhook-triggered one never
   * overlap. A lock older than `staleMs`, or held by a process that is gone,
   * is taken over.
   */
  tryLock(pid: number, now: number, staleMs: number, alive: (pid: number) => boolean): boolean {
    const tx = this.db.transaction(() => {
      const held = this.db
        .query<{ pid: number; at: number }, []>("SELECT pid, at FROM lock WHERE id = 1")
        .get();
      if (held && held.pid !== pid && now - held.at < staleMs && alive(held.pid)) return false;
      this.db.query("INSERT OR REPLACE INTO lock (id, pid, at) VALUES (1, ?1, ?2)").run(pid, now);
      return true;
    });
    return tx.immediate();
  }

  /** Whether another live process holds the run lock (see `tryLock`). */
  lockedByOther(
    pid: number,
    now: number,
    staleMs: number,
    alive: (pid: number) => boolean,
  ): boolean {
    const held = this.db
      .query<{ pid: number; at: number }, []>("SELECT pid, at FROM lock WHERE id = 1")
      .get();
    return !!held && held.pid !== pid && now - held.at < staleMs && alive(held.pid);
  }

  unlock(pid: number): void {
    this.db.query("DELETE FROM lock WHERE id = 1 AND pid = ?1").run(pid);
  }
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
