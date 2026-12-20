import { type Fetch, HttpError, request } from "./http";
import type { ReadingStatus, RNote } from "./planner";
import type { NewShelfRow, ShelfRow } from "./shelf";

/**
 * A book as the Readest sync API takes it on push (camelCase, ms timestamps).
 * The server writes NULL into any column a pushed record leaves out, so a
 * changed book is always re-pushed whole, starting from the pulled record.
 */
export interface ReadestBook {
  hash: string;
  metaHash?: string | null;
  format: string;
  title: string;
  sourceTitle?: string | null;
  author: string;
  groupId?: string | null;
  groupName?: string | null;
  groupUpdatedAt?: number | null;
  tags?: string[] | null;
  progress?: [number, number] | null;
  readingStatus?: ReadingStatus | null;
  readingStatusUpdatedAt?: number | null;
  coverHash?: string | null;
  coverUpdatedAt?: number | null;
  metadata?: Record<string, unknown> | null;
  metadataUpdatedAt?: number | null;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number | null;
  uploadedAt?: number | null;
}

/** The Readest calls the bridge makes (see `docs/spec/readest.md`). */
export interface Readest {
  /** Fails unless the server is reachable and the account can sign in. */
  ping(): Promise<void>;
  /** Every book in the account, tombstoned ones included. */
  pullBooks(): Promise<ReadestBook[]>;
  /** Every note in the account, deleted ones included. */
  pullNotes(): Promise<RNote[]>;
  pushBooks(books: ReadestBook[]): Promise<void>;
  /** Stores a book file under the key the server serves it from. */
  uploadBook(hash: string, ext: string, bytes: Uint8Array): Promise<void>;
  /** Stores (or replaces) a book's cover, which the apps fetch as `cover.png`. */
  uploadCover(hash: string, bytes: Uint8Array): Promise<void>;
}

/** Shelf (`bookshelf` replica) calls, used only by the `shelf` command. */
export interface ReadestShelves {
  /** The signed-in account's id, which every pushed replica row must carry. */
  userId(): Promise<string>;
  pullShelves(): Promise<ShelfRow[]>;
  pushShelf(row: NewShelfRow): Promise<void>;
}

type Row = Record<string, unknown>;

const ms = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const t = typeof v === "number" ? v : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
};
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** A pulled `books` row (snake_case, ISO timestamps) as a pushable record. */
export function bookFromRow(r: Row): ReadestBook {
  let metadata: Record<string, unknown> | null = null;
  if (typeof r.metadata === "string" && r.metadata) {
    try {
      metadata = JSON.parse(r.metadata) as Record<string, unknown>;
    } catch {}
  } else if (r.metadata && typeof r.metadata === "object") {
    metadata = r.metadata as Record<string, unknown>;
  }
  return {
    hash: String(r.book_hash ?? r.hash),
    metaHash: str(r.meta_hash),
    format: String(r.format ?? ""),
    title: String(r.title ?? ""),
    sourceTitle: str(r.source_title),
    author: String(r.author ?? ""),
    groupId: str(r.group_id),
    groupName: str(r.group_name),
    groupUpdatedAt: ms(r.group_updated_at),
    tags: Array.isArray(r.tags) ? (r.tags as string[]) : null,
    progress: Array.isArray(r.progress) ? (r.progress as [number, number]) : null,
    readingStatus: (str(r.reading_status) as ReadingStatus | null) ?? null,
    readingStatusUpdatedAt: ms(r.reading_status_updated_at),
    coverHash: str(r.cover_hash),
    coverUpdatedAt: ms(r.cover_updated_at),
    metadata,
    metadataUpdatedAt: ms(r.metadata_updated_at),
    createdAt: ms(r.created_at) ?? 0,
    updatedAt: ms(r.updated_at) ?? 0,
    deletedAt: ms(r.deleted_at),
    uploadedAt: ms(r.uploaded_at),
  };
}

/** A pulled `notes` row as the planner's note. */
export function noteFromRow(r: Row): RNote {
  return {
    id: String(r.id),
    bookHash: String(r.book_hash),
    type: String(r.type ?? ""),
    text: str(r.text),
    note: str(r.note),
    color: str(r.color),
    deletedAt: ms(r.deleted_at),
    xpointer0: str(r.xpointer0),
    cfi: str(r.cfi),
  };
}

// The server's default JSON body limit is 1 MB; book records are a few hundred bytes.
const PUSH_BATCH = 50;

export interface ReadestAuth {
  authUrl: string;
  anonKey: string | null;
  email: string;
  password: string;
}

export function httpReadest(
  apiBase: string,
  auth: ReadestAuth,
  fetchFn: Fetch = fetch,
  now: () => number = Date.now,
): Readest & ReadestShelves {
  const api = `${apiBase}/api`;
  let token: { value: string; expiresAt: number } | null = null;

  async function login(): Promise<string> {
    const res = await request(
      fetchFn,
      "POST",
      `${auth.authUrl}/auth/v1/token?grant_type=password`,
      {
        headers: {
          "Content-Type": "application/json",
          ...(auth.anonKey ? { apikey: auth.anonKey } : {}),
        },
        body: JSON.stringify({ email: auth.email, password: auth.password }),
      },
    );
    const body = (await res.json()) as { access_token: string; expires_in?: number };
    // Renew a minute early so a long pass never sends an expired token.
    token = {
      value: body.access_token,
      expiresAt: now() + ((body.expires_in ?? 3600) - 60) * 1000,
    };
    return token.value;
  }

  async function call(method: string, path: string, init: RequestInit = {}): Promise<Response> {
    const send = async (t: string) =>
      request(fetchFn, method, `${api}${path}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${t}` },
      });
    const t = token && token.expiresAt > now() ? token.value : await login();
    try {
      return await send(t);
    } catch (e) {
      // Readest answers an expired or revoked token with 403, not 401.
      if (e instanceof HttpError && e.status === 403) return send(await login());
      throw e;
    }
  }

  async function pull(type: "books" | "notes"): Promise<Row[]> {
    const q = new URLSearchParams({ since: "0", type, book: "", meta_hash: "" });
    const res = await call("GET", `/sync?${q}`);
    const body = (await res.json()) as Record<string, Row[] | undefined>;
    return body[type] ?? [];
  }

  async function store(fileName: string, bookHash: string, bytes: Uint8Array): Promise<void> {
    const res = await call("POST", "/storage/upload", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName, fileSize: bytes.length, bookHash }),
    });
    const { uploadUrl } = (await res.json()) as { uploadUrl: string };
    await request(fetchFn, "PUT", uploadUrl, {
      body: bytes,
      headers: { "Content-Length": String(bytes.length) },
      timeoutMs: 120_000,
    });
  }

  return {
    async ping() {
      const q = new URLSearchParams({
        since: String(now()),
        type: "books",
        book: "",
        meta_hash: "",
      });
      await call("GET", `/sync?${q}`);
    },
    async pullBooks() {
      return (await pull("books")).map(bookFromRow);
    },
    async pullNotes() {
      return (await pull("notes")).map(noteFromRow);
    },
    async pushBooks(books) {
      for (let i = 0; i < books.length; i += PUSH_BATCH) {
        await call("POST", "/sync", {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ books: books.slice(i, i + PUSH_BATCH), notes: [], configs: [] }),
        });
      }
    },
    async uploadBook(hash, ext, bytes) {
      await store(`Readest/Books/${hash}/${hash}.${ext}`, hash, bytes);
    },
    async uploadCover(hash, bytes) {
      await store(`Readest/Books/${hash}/cover.png`, hash, bytes);
    },
    async userId() {
      const t = token && token.expiresAt > now() ? token.value : await login();
      const payload = t.split(".")[1] ?? "";
      const sub = (JSON.parse(Buffer.from(payload, "base64url").toString()) as { sub?: unknown })
        .sub;
      if (typeof sub !== "string" || !sub) throw new Error("access token carries no user id");
      return sub;
    },
    async pullShelves() {
      const res = await call("GET", "/sync/replicas?kind=bookshelf");
      return ((await res.json()) as { rows?: ShelfRow[] }).rows ?? [];
    },
    async pushShelf(row) {
      await call("POST", "/sync/replicas", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rows: [row] }),
      });
    },
  };
}
