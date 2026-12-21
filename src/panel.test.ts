import { beforeEach, describe, expect, test } from "bun:test";
import { type Preview, panelHandler, previewOf } from "./panel";
import type { Action } from "./planner";
import type { Settings } from "./settings";
import { State } from "./state";
import { FILTER_HOLD_KEY, MAX_ATTEMPTS, type SyncReport } from "./sync";

const HOST = "panel.example.com";

const emptyReport = (over: Partial<SyncReport> = {}): SyncReport => ({
  planned: [],
  done: 0,
  deferred: 0,
  held: 0,
  failed: [],
  filterHeld: null,
  filter: { query: "*", matched: 0, readable: 0 },
  onShelf: 0,
  titles: new Map(),
  ...over,
});

let state: State;
let synced: Array<string | null>;
let previewedWith: Settings[];
let report: SyncReport | null;
let lookups: string[];
let handle: (req: Request) => Promise<Response>;

beforeEach(() => {
  state = new State(":memory:");
  synced = [];
  previewedWith = [];
  report = emptyReport();
  lookups = [];
  handle = panelHandler({
    state,
    env: { KARAKEEP_API_KEY: "k-secret", WEBHOOK_SECRET: "w-secret", KR_COVERS: "off" },
    now: () => 1_000_000,
    karakeepUrl: "https://karakeep.example.com",
    hostnames: [HOST],
    syncing: () => false,
    sync: (q) => synced.push(q),
    preview: async (s) => {
      previewedWith.push(s);
      return report;
    },
    bookmarkTitle: async (id) => {
      lookups.push(id);
      if (id === "gone") throw new Error("404");
      return `Title of ${id}`;
    },
  });
});

const get = (path: string, host = HOST) =>
  handle(new Request(`http://${host}${path}`, { headers: { Host: host } }));

const SAME_SITE = { "X-Panel": "1", Origin: `https://${HOST}`, "Sec-Fetch-Site": "same-origin" };

const post = (path: string, body: unknown, headers: Record<string, string> = SAME_SITE) =>
  handle(
    new Request(`http://${HOST}${path}`, {
      method: "POST",
      headers: { Host: HOST, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

// biome-ignore lint/suspicious/noExplicitAny: test-only view of the JSON
const read = async (res: Response) => (await res.json()) as any;

describe("panel: who may call it", () => {
  test("a host name it was not given is refused, reads included", async () => {
    expect((await get("/api/status", "rebound.example.org")).status).toBe(421);
    expect((await get("/", "rebound.example.org")).status).toBe(421);
    expect((await get("/api/status", "127.0.0.1:8788")).status).toBe(200);
    expect((await get("/api/status")).status).toBe(200);
  });

  test("a change from another site's page is refused and does nothing", async () => {
    const attempts: Record<string, string>[] = [
      {},
      { "Content-Type": "text/plain", Origin: "https://evil.example.org" },
      { ...SAME_SITE, Origin: "https://evil.example.org" },
      { ...SAME_SITE, Origin: "null" },
      { ...SAME_SITE, "Sec-Fetch-Site": "cross-site" },
      { ...SAME_SITE, "Sec-Fetch-Site": "same-site" },
    ];
    for (const headers of attempts) {
      expect((await post("/api/settings", { covers: "on" }, headers)).status).toBe(403);
      expect((await post("/api/sync", {}, headers)).status).toBe(403);
    }
    expect(state.storedSettings()).toEqual({});
    expect(synced).toEqual([]);
  });

  test("no secret reaches the browser", async () => {
    state.recordError("bookmark:a", "upload", "GET /x?token=abc123 -> 500", 1);
    const all = (await (await get("/")).text()) + (await (await get("/api/status")).text());
    expect(all).not.toContain("k-secret");
    expect(all).not.toContain("w-secret");
  });

  test("the page only runs its own script", async () => {
    const res = await get("/");
    const csp = res.headers.get("content-security-policy") ?? "";
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    const page = await res.text();
    expect(nonce).toBeTruthy();
    expect(page).toContain(`<script nonce="${nonce}">`);
    expect(page).not.toContain("__NONCE__");
    expect((await (await get("/")).text()).includes(nonce as string)).toBe(false);
  });
});

describe("panel: settings", () => {
  const value = (body: { settings: { name: string }[] }, name: string) =>
    body.settings.find((s) => s.name === name);

  test("a change is stored; null goes back to the env or default", async () => {
    const on = await read(await post("/api/settings", { covers: "on", tags: "two-way" }));
    expect(value(on, "covers")).toMatchObject({ value: "on", source: "stored", fallback: "off" });
    expect(state.storedSettings()).toEqual({ covers: "on", tags: "two-way" });
    const back = await read(await post("/api/settings", { covers: null }));
    expect(value(back, "covers")).toMatchObject({ value: "off", source: "env" });
  });

  test("one bad value stores nothing", async () => {
    for (const bad of [
      { covers: "on", folders: "sideways" },
      { covers: "on", nope: "x" },
      { covers: "on", sync_query: "  " },
      { covers: "on", tags: 1 },
    ])
      expect((await post("/api/settings", bad)).status).toBe(400);
    expect((await post("/api/settings", "not json")).status).toBe(400);
    expect((await post("/api/settings", [])).status).toBe(400);
    expect(state.storedSettings()).toEqual({});
  });
});

describe("panel: sync and preview", () => {
  test("a preview uses the values typed, on top of the stored ones, and stores nothing", async () => {
    state.setSetting("folders", "off", 1);
    state.setSetting("covers", "on", 1);
    expect((await post("/api/preview", { sync_query: "#x", covers: null })).status).toBe(200);
    expect(previewedWith[0]).toMatchObject({ syncQuery: "#x", folders: "off", covers: false });
    expect(state.storedSettings()).toEqual({ folders: "off", covers: "on" });
    expect(synced).toEqual([]);
  });

  test("a preview that never got its turn says so", async () => {
    report = null;
    expect((await post("/api/preview", {})).status).toBe(409);
  });

  test("held removals are confirmed only for the filter that is still set", async () => {
    state.setSetting("sync_query", "#x", 1);
    expect((await post("/api/sync", { confirmQuery: "#old" })).status).toBe(409);
    expect(synced).toEqual([]);
    expect((await post("/api/sync", { confirmQuery: "#x" })).status).toBe(202);
    expect((await post("/api/sync", {})).status).toBe(202);
    expect(synced).toEqual(["#x", null]);
  });

  test("retry forgets that one failure and syncs", async () => {
    state.recordError("bookmark:a", "upload", "boom", 1);
    state.recordError("cover:a", "cover", "boom", 1);
    expect((await post("/api/retry", { key: "cover:a" })).status).toBe(202);
    expect(state.errors().map((e) => e.key)).toEqual(["bookmark:a"]);
    expect((await post("/api/retry", {})).status).toBe(400);
    await post("/api/retry", { all: true });
    expect(state.errors()).toEqual([]);
    expect(synced).toEqual([null, null]);
  });
});

describe("panel: status", () => {
  test("a failing item carries its title, and whether the bridge still tries it", async () => {
    for (let i = 0; i < MAX_ATTEMPTS; i++) state.recordError("bookmark:a", "upload", "boom", i);
    for (let i = 0; i < MAX_ATTEMPTS; i++) state.recordError("tags:gone", "tags", "boom", i);
    state.putHighlight({ noteId: "n1", highlightId: "h1", bookmarkId: "b" });
    state.recordError("note:n1", "delete-highlight", "boom", 9);
    state.putNoteFailure({ noteId: "n2", bookmarkId: "a", reason: "not-found", at: 9 });
    const { failures } = await read(await get("/api/status"));
    const by = Object.fromEntries(failures.map((f: { key: string }) => [f.key, f]));
    expect(by["bookmark:a"]).toMatchObject({ title: "Title of a", stopped: true });
    expect(by["tags:gone"]).toMatchObject({ title: "gone", stopped: false });
    expect(by["note:n1"]).toMatchObject({ title: "Title of b", bookmarkId: "b" });
    expect(by["note:n2"]).toMatchObject({ title: "Title of a", stopped: true });
  });

  test("titles are looked up once, and an outage does not cause a flood of lookups", async () => {
    for (let i = 0; i < 100; i++) state.recordError(`bookmark:b${i}`, "upload", "boom", i);
    await get("/api/status");
    expect(lookups).toHaveLength(20);
    await get("/api/status");
    expect(new Set(lookups).size).toBe(lookups.length);
  });

  test("a held filter shows with its counts", async () => {
    const hold = { query: "#x", removals: 6, onShelf: 10, at: 5 };
    state.setMeta(FILTER_HOLD_KEY, JSON.stringify(hold), 5);
    expect((await read(await get("/api/status"))).hold).toEqual(hold);
  });
});

describe("previewOf", () => {
  const planned: Action[] = [
    { kind: "upload", bookmarkId: "new" },
    { kind: "resurrect", bookmarkId: "back", bookHash: "h1", readingStatus: "unread" },
    { kind: "tombstone", bookmarkId: "out", bookHash: "h2", pushDelete: true, filtered: true },
    { kind: "tombstone", bookmarkId: "done", bookHash: "h3", pushDelete: true },
    { kind: "tombstone", bookmarkId: "seen", bookHash: "h4", pushDelete: false },
    { kind: "folder", bookmarkId: "f", bookHash: "h5", groupName: "Karakeep/Tech", push: false },
  ];
  const labels = (p: Preview) => p.groups.map((g) => g.label);

  test("counts what comes and goes, and leaves out bookkeeping", () => {
    const p = previewOf(emptyReport({ planned, titles: new Map([["new", "A new one"]]) }));
    expect(p).toMatchObject({ adds: 2, removes: 2, heldRemovals: 0 });
    expect(p.groups[0]?.items).toEqual([{ title: "A new one", detail: null }]);
    expect(p.groups.flatMap((g) => g.items).map((i) => i.title)).not.toContain("seen");
    expect(labels(p)).toHaveLength(4);
  });

  test("held removals are counted apart, since the pass will not make them", () => {
    const filterHeld = { query: "#x", removals: 1, onShelf: 1, at: 1 };
    const p = previewOf(emptyReport({ planned, filterHeld }));
    expect(p).toMatchObject({ removes: 1, heldRemovals: 1 });
    expect(labels(p)).not.toContain("Off the shelf: outside the filter");
  });
});
