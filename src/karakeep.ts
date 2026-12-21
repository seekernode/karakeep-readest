import type { KarakeepBookmark } from "./article";
import type { KList } from "./folders";
import { type Fetch, readCapped, request } from "./http";

export type HighlightColor = "yellow" | "red" | "green" | "blue";

export interface NewHighlight {
  bookmarkId: string;
  startOffset: number;
  endOffset: number;
  color: HighlightColor;
  text: string;
  prefix: string;
  suffix: string;
  note: string | null;
}

/** The Karakeep calls the bridge makes (see `docs/spec/karakeep.md`). */
export interface Highlight extends NewHighlight {
  id: string;
}

export interface Karakeep {
  /** Fails unless the server is reachable and the API key is valid. */
  ping(): Promise<void>;
  /** Every unarchived bookmark, with article HTML inline where Karakeep has it. */
  listUnarchived(): Promise<KarakeepBookmark[]>;
  /** Ids of every bookmark matching a query in Karakeep's search syntax. */
  searchIds(query: string): Promise<Set<string>>;
  /** One bookmark with its content; null when it no longer exists. */
  getBookmark(id: string): Promise<KarakeepBookmark | null>;
  /** The article HTML stored as a `linkHtmlContent` asset. */
  getAssetText(assetId: string): Promise<string>;
  /** An asset's bytes; fails past `maxBytes` or when the download is slow. */
  getAssetBytes(assetId: string, maxBytes: number): Promise<Uint8Array>;
  setArchived(id: string, archived: boolean): Promise<void>;
  /** Attaches tags by name, as a person would; a tag that does not exist is made. */
  attachTags(bookmarkId: string, names: string[]): Promise<void>;
  /** Takes tags off one bookmark; the tags themselves stay. */
  detachTags(bookmarkId: string, tagIds: string[]): Promise<void>;
  listHighlights(bookmarkId: string): Promise<Highlight[]>;
  createHighlight(h: NewHighlight): Promise<{ id: string }>;
  /** Removes a highlight; one already gone counts as removed. */
  deleteHighlight(id: string): Promise<void>;
  /** Every list the user can see, manual and smart. */
  listLists(): Promise<KList[]>;
  /** Ids of the bookmarks in a list, archived ones included. */
  listBookmarkIds(listId: string): Promise<string[]>;
  /** Makes a manual list. There is deliberately no call that deletes one. */
  createList(l: { name: string; parentId: string | null }): Promise<KList>;
  /** Adds a bookmark to a manual list; one already in it counts as added. */
  addToList(listId: string, bookmarkId: string): Promise<void>;
  /** Takes a bookmark out of a list; one already out counts as removed. */
  removeFromList(listId: string, bookmarkId: string): Promise<void>;
}

// Karakeep requires an icon on a new list; this is its web app's default.
const NEW_LIST_ICON = "\u{1F4C1}";

const PAGE_SIZE = 50;
// Karakeep's cap per page (MAX_NUM_BOOKMARKS_PER_PAGE); list pages carry no content.
const ID_PAGE_SIZE = 100;
// Covers are optional: a slow image server must not hold up a pass.
const ASSET_BYTES_TIMEOUT_MS = 20_000;

export function httpKarakeep(baseUrl: string, apiKey: string, fetchFn: Fetch = fetch): Karakeep {
  const api = `${baseUrl}/api/v1`;
  const auth = { Authorization: `Bearer ${apiKey}` };
  const json = { ...auth, "Content-Type": "application/json" };

  const listMember = (listId: string, bookmarkId: string) =>
    `${api}/lists/${encodeURIComponent(listId)}/bookmarks/${encodeURIComponent(bookmarkId)}`;

  const tagsOf = (bookmarkId: string) => `${api}/bookmarks/${encodeURIComponent(bookmarkId)}/tags`;

  async function asset(assetId: string, timeoutMs?: number): Promise<Response> {
    // A 307 points at a presigned URL that must be fetched without Karakeep credentials.
    const res = await request(fetchFn, "GET", `${api}/assets/${encodeURIComponent(assetId)}`, {
      headers: auth,
      redirect: "manual",
      allow: [301, 302, 303, 307, 308],
      timeoutMs,
    });
    const location = res.headers.get("location");
    if (res.status >= 300 && location) {
      return request(fetchFn, "GET", new URL(location, api).href, { timeoutMs });
    }
    return res;
  }

  return {
    async ping() {
      await request(fetchFn, "GET", `${api}/users/me`, { headers: auth });
    },

    async listUnarchived() {
      const out: KarakeepBookmark[] = [];
      let cursor: string | null = null;
      do {
        const q = new URLSearchParams({
          archived: "false",
          includeContent: "true",
          limit: String(PAGE_SIZE),
        });
        if (cursor) q.set("cursor", cursor);
        const res = await request(fetchFn, "GET", `${api}/bookmarks?${q}`, { headers: auth });
        const page = (await res.json()) as {
          bookmarks: KarakeepBookmark[];
          nextCursor: string | null;
        };
        out.push(...page.bookmarks);
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    },

    async searchIds(query) {
      const out = new Set<string>();
      let cursor: string | null = null;
      do {
        const q = new URLSearchParams({
          q: query,
          includeContent: "false",
          limit: String(ID_PAGE_SIZE),
        });
        if (cursor) q.set("cursor", cursor);
        const res = await request(fetchFn, "GET", `${api}/bookmarks/search?${q}`, {
          headers: auth,
        });
        const page = (await res.json()) as {
          bookmarks: Array<{ id: string }>;
          nextCursor: string | null;
        };
        for (const b of page.bookmarks) out.add(b.id);
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    },

    async getBookmark(id) {
      const res = await request(
        fetchFn,
        "GET",
        `${api}/bookmarks/${encodeURIComponent(id)}?includeContent=true`,
        { headers: auth, allow: [404] },
      );
      if (res.status === 404) return null;
      return (await res.json()) as KarakeepBookmark;
    },

    async getAssetText(assetId) {
      return (await asset(assetId)).text();
    },

    async getAssetBytes(assetId, maxBytes) {
      return readCapped(await asset(assetId, ASSET_BYTES_TIMEOUT_MS), maxBytes);
    },

    async setArchived(id, archived) {
      await request(fetchFn, "PATCH", `${api}/bookmarks/${encodeURIComponent(id)}`, {
        headers: json,
        body: JSON.stringify({ archived }),
      });
    },

    async attachTags(bookmarkId, names) {
      await request(fetchFn, "POST", tagsOf(bookmarkId), {
        headers: json,
        body: JSON.stringify({ tags: names.map((tagName) => ({ tagName })) }),
      });
    },

    async detachTags(bookmarkId, tagIds) {
      await request(fetchFn, "DELETE", tagsOf(bookmarkId), {
        headers: json,
        body: JSON.stringify({ tags: tagIds.map((tagId) => ({ tagId })) }),
      });
    },

    async listHighlights(bookmarkId) {
      const res = await request(
        fetchFn,
        "GET",
        `${api}/bookmarks/${encodeURIComponent(bookmarkId)}/highlights`,
        { headers: auth },
      );
      return ((await res.json()) as { highlights: Highlight[] }).highlights;
    },

    async createHighlight(h) {
      const res = await request(fetchFn, "POST", `${api}/highlights`, {
        headers: json,
        body: JSON.stringify(h),
      });
      const created = (await res.json()) as { id: string };
      return { id: created.id };
    },

    async listLists() {
      const res = await request(fetchFn, "GET", `${api}/lists`, { headers: auth });
      return ((await res.json()) as { lists: KList[] }).lists.map((l) => ({
        id: l.id,
        name: l.name,
        parentId: l.parentId ?? null,
        type: l.type ?? "manual",
      }));
    },

    async listBookmarkIds(listId) {
      const out: string[] = [];
      let cursor: string | null = null;
      do {
        const q = new URLSearchParams({ includeContent: "false", limit: String(ID_PAGE_SIZE) });
        if (cursor) q.set("cursor", cursor);
        const res = await request(
          fetchFn,
          "GET",
          `${api}/lists/${encodeURIComponent(listId)}/bookmarks?${q}`,
          { headers: auth },
        );
        const page = (await res.json()) as {
          bookmarks: Array<{ id: string }>;
          nextCursor: string | null;
        };
        out.push(...page.bookmarks.map((b) => b.id));
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    },

    async createList(l) {
      const res = await request(fetchFn, "POST", `${api}/lists`, {
        headers: json,
        body: JSON.stringify({
          name: l.name,
          icon: NEW_LIST_ICON,
          type: "manual",
          parentId: l.parentId,
        }),
      });
      const c = (await res.json()) as KList;
      return { id: c.id, name: c.name, parentId: c.parentId ?? null, type: c.type ?? "manual" };
    },

    async addToList(listId, bookmarkId) {
      await request(fetchFn, "PUT", listMember(listId, bookmarkId), { headers: auth });
    },

    async removeFromList(listId, bookmarkId) {
      // 400 is Karakeep's answer for a bookmark that is not in the list.
      await request(fetchFn, "DELETE", listMember(listId, bookmarkId), {
        headers: auth,
        allow: [400],
      });
    },

    async deleteHighlight(id) {
      await request(fetchFn, "DELETE", `${api}/highlights/${encodeURIComponent(id)}`, {
        headers: auth,
        allow: [404],
      });
    },
  };
}
