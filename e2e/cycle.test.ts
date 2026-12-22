// Full cycle against real servers started by e2e/compose.yml: a link saved in
// Karakeep becomes a Readest book, a Readest highlight becomes a Karakeep
// highlight at the right offsets, finishing a book leaves Karakeep alone until
// archive_on_finish is switched on, then finishing or deleting a book archives
// the bookmark, and archive/unarchive in Karakeep tombstones/resurrects the book.
// Needs docker and E2E_READEST_COMPOSE (see README, "End-to-end tests").
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { imageType } from "../src/cover";
import { groupIdFor, partialMD5 } from "../src/fingerprint";
import { httpReadest, type Readest, type ReadestBook } from "../src/readest";

const READEST_COMPOSE = process.env.E2E_READEST_COMPOSE ?? "";
const COMPOSE = [
  "docker",
  "compose",
  "-f",
  `${import.meta.dir}/compose.yml`,
  "-f",
  READEST_COMPOSE,
];
const WEBHOOK_SECRET = "e2e-webhook-secret-0123456789abcdef";
const KK_USER = { name: "E2E", email: "e2e@example.com", password: "e2e-password-1234" };
const RD_USER = { email: "reader@example.com", password: "reader-password-1234" };
const QUOTE = "the fishermen say the faded colours are easier on tired eyes at dawn";
const KEEP_STACK = process.env.E2E_KEEP === "1";

let env: Record<string, string> = {};
let karakeepUrl = "";
let readestUrl = "";
let bridgeUrl = "";
let panelUrl = "";
let apiKey = "";
let readest: Readest;

function compose(args: string[], extraEnv: Record<string, string> = {}): string {
  const p = Bun.spawnSync([...COMPOSE, ...args], {
    env: { ...process.env, ...env, ...extraEnv },
    stderr: "pipe",
  });
  if (p.exitCode !== 0) {
    throw new Error(`docker compose ${args.join(" ")} failed:\n${p.stderr.toString()}`);
  }
  return p.stdout.toString();
}

function hostPort(service: string, port: number): string {
  const out = compose(["port", service, String(port)]).trim();
  return `http://${out.replace("0.0.0.0", "127.0.0.1")}`;
}

async function waitFor<T>(
  what: string,
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 60_000,
  stepMs = 500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await Bun.sleep(stepMs);
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${last}` : ""}`);
}

async function kk(method: string, path: string, body?: unknown): Promise<Response> {
  const res = await fetch(`${karakeepUrl}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res;
}

async function trpc(path: string, input: unknown, auth = true): Promise<unknown> {
  const res = await fetch(`${karakeepUrl}/api/trpc/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(auth ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({ json: input }),
  });
  if (!res.ok) throw new Error(`trpc ${path}: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { result: { data: { json: unknown } } }).result.data.json;
}

interface Bookmark {
  id: string;
  archived: boolean;
  content: { type: string; htmlContent?: string | null; crawlStatus?: string };
  assets?: { id: string; assetType: string }[];
}

const getBookmark = async (id: string) =>
  (await (await kk("GET", `/bookmarks/${id}?includeContent=true`)).json()) as Bookmark;

async function saveLink(path: string): Promise<string> {
  const res = await kk("POST", "/bookmarks", { type: "link", url: `http://fixtures/${path}` });
  return ((await res.json()) as { id: string }).id;
}

async function bookFor(bookmarkId: string): Promise<ReadestBook | undefined> {
  return (await readest.pullBooks()).find((b) => b.metadata?.karakeepId === bookmarkId);
}

const bridgeCli = (...args: string[]) =>
  compose(["exec", "-T", "bridge", "bun", "src/cli.ts", ...args]);

/** One sync pass; waits out a webhook-triggered pass that holds the lock. */
function sync(...flags: string[]): string {
  for (let i = 0; i < 30; i++) {
    const out = bridgeCli("sync", ...flags);
    if (!out.includes("another sync is running")) return out;
    Bun.sleepSync(1_000);
  }
  throw new Error("sync lock never freed");
}

let browserOpen = false;

/**
 * Drives the panel in a headless browser of its own, through the agent-browser
 * CLI. The empty config keeps a personal one from pointing it at a browser in use.
 */
function browser(...args: string[]): string {
  const own = ["--config", `${import.meta.dir}/agent-browser.json`];
  own.push("--session", "karakeep-readest-e2e");
  const p = Bun.spawnSync(["agent-browser", ...own, ...args], { stderr: "pipe" });
  if (p.exitCode !== 0)
    throw new Error(`agent-browser ${args.join(" ")}: ${p.stdout}${p.stderr.toString()}`);
  browserOpen = args[0] !== "close";
  return p.stdout.toString().trim();
}

async function readestToken(): Promise<string> {
  const login = await fetch(`${readestUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(RD_USER),
  });
  return ((await login.json()) as { access_token: string }).access_token;
}

/** A book's file or cover as a Readest app downloads it. */
async function readestFile(hash: string, name: string): Promise<Uint8Array> {
  const token = await readestToken();
  const sub = JSON.parse(atob(token.split(".")[1] as string)).sub as string;
  const q = new URLSearchParams({ fileKey: `${sub}/Readest/Books/${hash}/${name}` });
  const res = await fetch(`${readestUrl}/api/storage/download?${q}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`${name} download URL: ${res.status} ${await res.text()}`);
  // The URL names the server as the bridge container sees it; fetch it via the host port.
  const url = new URL(((await res.json()) as { downloadUrl: string }).downloadUrl);
  const file = await fetch(`${readestUrl}${url.pathname}${url.search}`);
  if (!file.ok) throw new Error(`${name} download: ${file.status}`);
  return new Uint8Array(await file.arrayBuffer());
}

async function karakeepAsset(id: string): Promise<Uint8Array> {
  return new Uint8Array(await (await kk("GET", `/assets/${id}`)).arrayBuffer());
}

async function readestPull(type: "notes" | "configs"): Promise<Record<string, unknown>[]> {
  const token = await readestToken();
  const res = await fetch(`${readestUrl}/api/sync?since=0&type=${type}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`readest pull: ${res.status} ${await res.text()}`);
  return ((await res.json()) as Record<string, Record<string, unknown>[]>)[type] ?? [];
}

async function readestPush(payload: { books?: unknown[]; notes?: unknown[] }): Promise<void> {
  const access_token = await readestToken();
  const res = await fetch(`${readestUrl}/api/sync`, {
    method: "POST",
    headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ books: [], notes: [], configs: [], ...payload }),
  });
  if (!res.ok) throw new Error(`readest push: ${res.status} ${await res.text()}`);
}

beforeAll(async () => {
  if (!READEST_COMPOSE) throw new Error("set E2E_READEST_COMPOSE (see README)");
  compose(["--profile", "bridge", "down", "-v", "--remove-orphans"]);
  compose(["up", "-d", "--wait", "karakeep", "readest", "fixtures"]);
  karakeepUrl = hostPort("karakeep", 3000);
  readestUrl = hostPort("readest", 8080);

  await waitFor("karakeep", async () => (await fetch(`${karakeepUrl}/api/health`)).ok, 120_000);
  await waitFor("readest", async () => (await fetch(`${readestUrl}/auth/v1/health`)).ok);

  const signUp = await fetch(`${karakeepUrl}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
    body: JSON.stringify(KK_USER),
  });
  if (!signUp.ok) throw new Error(`karakeep sign-up: ${signUp.status} ${await signUp.text()}`);
  const key = (await trpc(
    "apiKeys.exchange",
    { keyName: "e2e", email: KK_USER.email, password: KK_USER.password },
    false,
  )) as { key: string };
  apiKey = key.key;

  const rd = await fetch(`${readestUrl}/auth/v1/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(RD_USER),
  });
  if (!rd.ok) throw new Error(`readest sign-up: ${rd.status} ${await rd.text()}`);
  readest = httpReadest(readestUrl, { authUrl: readestUrl, anonKey: null, ...RD_USER });

  env = {
    E2E_KARAKEEP_API_KEY: apiKey,
    E2E_READEST_EMAIL: RD_USER.email,
    E2E_READEST_PASSWORD: RD_USER.password,
  };
  compose(["--profile", "bridge", "up", "-d", "bridge"]);
  bridgeUrl = hostPort("bridge", 8787);
  panelUrl = hostPort("bridge", 8788);
  await waitFor("bridge", async () => (await fetch(`${bridgeUrl}/healthz`)).ok);

  await trpc("webhooks.create", {
    url: "http://bridge:8787/webhook",
    events: ["created", "edited", "crawled", "deleted"],
    token: WEBHOOK_SECRET,
  });
}, 240_000);

afterAll(() => {
  if (browserOpen) browser("close");
  if (!KEEP_STACK) compose(["--profile", "bridge", "down", "-v", "--remove-orphans"]);
});

describe("webhook listener", () => {
  test("rejects a call without the secret", async () => {
    const none = await fetch(`${bridgeUrl}/webhook`, { method: "POST", body: "{}" });
    expect(none.status).toBe(401);
    const wrong = await fetch(`${bridgeUrl}/webhook`, {
      method: "POST",
      headers: { Authorization: "Bearer not-the-secret-not-the-secret-xx" },
      body: "{}",
    });
    expect(wrong.status).toBe(401);
  });
});

describe("full cycle", () => {
  let bookmarkId = "";
  let hash = "";

  test("a saved link reaches the Readest shelf through the webhook within 30 s", async () => {
    bookmarkId = await saveLink("article.html");
    const started = Date.now();
    const book = await waitFor("book on the shelf", () => bookFor(bookmarkId), 30_000, 1_000);
    process.stdout.write(`  shelf latency: ${((Date.now() - started) / 1000).toFixed(1)} s\n`);
    hash = book.hash;
    expect(book.title).toBe("A Field Guide to Quiet Lighthouses");
    expect(book.groupName).toBe("Karakeep");
    expect(book.format).toBe("HTML");
    expect(book.deletedAt ?? null).toBeNull();
    expect(book.uploadedAt).toBeGreaterThan(0);
  }, 40_000);

  test("the book's cover is the article's preview image", async () => {
    const banner = await waitFor("banner stored", async () =>
      (await getBookmark(bookmarkId)).assets?.find((a) => a.assetType === "bannerImage"),
    );
    // A banner stored after the first upload reaches the cover on the next pass.
    sync();
    const book = (await bookFor(bookmarkId)) as ReadestBook;
    expect(book.hash).toBe(hash);
    const cover = await readestFile(hash, "cover.png");
    expect(cover).toEqual(await karakeepAsset(banner.id));
    expect(imageType(cover)).not.toBeNull();
    expect(book.coverHash).toBe(partialMD5(cover));
    expect(book.coverUpdatedAt).toBeGreaterThan(0);
  }, 70_000);

  test("the reader shows the title and a link to the original at the top", async () => {
    const file = new TextDecoder().decode(await readestFile(hash, `${hash}.html`));
    // Readest shows what Readability keeps of an HTML book.
    const doc = parseHTML(file).document as unknown as ConstructorParameters<typeof Readability>[0];
    const shown = parseHTML(
      `<html><body>${new Readability(doc).parse()?.content}</body></html>`,
    ).document;
    expect(shown.querySelector("h3")?.textContent).toBe("A Field Guide to Quiet Lighthouses");
    const link = shown.querySelector("a");
    expect(link?.getAttribute("href")).toBe("http://fixtures/article.html");
    expect(link?.textContent).toBe("Open the original on fixtures");
  });

  test("a Readest highlight lands in Karakeep at the quote's offsets", async () => {
    const t = Date.now();
    await readestPush({
      notes: [
        {
          bookHash: hash,
          id: "e2enote1",
          type: "annotation",
          style: "highlight",
          color: "yellow",
          text: QUOTE,
          note: "easier at dawn",
          cfi: "epubcfi(/6/2!/4/8,/1:40,/1:108)",
          xpointer0: "/body/DocFragment[1]/body/p[4]/text().40",
          createdAt: t,
          updatedAt: t,
        },
      ],
    });
    sync();

    const res = await kk("GET", `/bookmarks/${bookmarkId}/highlights`);
    const { highlights } = (await res.json()) as {
      highlights: { startOffset: number; endOffset: number; text: string; note: string | null }[];
    };
    expect(highlights).toHaveLength(1);
    const h = highlights[0];
    expect(h?.text).toBe(QUOTE);
    expect(h?.note).toBe("easier at dawn");

    // Karakeep counts offsets over the text nodes of the stored article HTML.
    const html = (await getBookmark(bookmarkId)).content.htmlContent ?? "";
    const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    const text = document.body.textContent ?? "";
    expect(text.slice(h?.startOffset, h?.endOffset)).toBe(QUOTE);
  });

  test("deleting the note in Readest removes the bridge's Karakeep highlight", async () => {
    const t = Date.now();
    await readestPush({
      notes: [
        {
          bookHash: hash,
          id: "e2enote1",
          type: "annotation",
          style: "highlight",
          color: "yellow",
          text: QUOTE,
          note: "easier at dawn",
          cfi: "epubcfi(/6/2!/4/8,/1:40,/1:108)",
          createdAt: t,
          updatedAt: t,
          deletedAt: t,
        },
      ],
    });
    sync();
    const res = await kk("GET", `/bookmarks/${bookmarkId}/highlights`);
    expect(((await res.json()) as { highlights: unknown[] }).highlights).toHaveLength(0);
  });

  test("by default a finished book stays on the shelf and its bookmark unarchived", async () => {
    const book = await bookFor(bookmarkId);
    if (!book) throw new Error("book missing");
    const t = Date.now();
    await readestPush({
      books: [{ ...book, readingStatus: "finished", readingStatusUpdatedAt: t, updatedAt: t }],
    });
    sync();
    expect((await getBookmark(bookmarkId)).archived).toBe(false);
    const after = await bookFor(bookmarkId);
    expect(after?.deletedAt ?? null).toBeNull();
    expect(after?.readingStatus).toBe("finished");
    bridgeCli("settings", "set", "archive_on_finish", "on");
  }, 30_000);

  test("marking the book finished archives the bookmark", async () => {
    const book = await bookFor(bookmarkId);
    if (!book) throw new Error("book missing");
    const t = Date.now();
    await readestPush({
      books: [{ ...book, readingStatus: "finished", readingStatusUpdatedAt: t, updatedAt: t }],
    });
    sync();
    expect((await getBookmark(bookmarkId)).archived).toBe(true);
    const after = await waitFor("book tombstoned", async () => {
      const b = await bookFor(bookmarkId);
      return b?.deletedAt ? b : null;
    });
    expect(after.deletedAt).toBeGreaterThan(0);
  }, 30_000);

  test("unarchiving in Karakeep brings the book back as unread", async () => {
    await kk("PATCH", `/bookmarks/${bookmarkId}`, { archived: false });
    sync();
    const b = await bookFor(bookmarkId);
    expect(b?.deletedAt ?? null).toBeNull();
    expect(b?.readingStatus).toBe("unread");
    expect(b?.hash).toBe(hash);
  });

  test("archiving in Karakeep removes the book from the shelf", async () => {
    await kk("PATCH", `/bookmarks/${bookmarkId}`, { archived: true });
    sync();
    expect((await bookFor(bookmarkId))?.deletedAt).toBeGreaterThan(0);
  });

  let secondId = "";

  test("an article without a preview image gets a title cover", async () => {
    secondId = await saveLink("second.html");
    const crawled = await waitFor("second article crawled", async () => {
      const b = await getBookmark(secondId);
      return b.content.htmlContent ? b : null;
    });
    expect(crawled.assets?.some((a) => a.assetType === "bannerImage")).toBe(false);
    sync();
    const book = await waitFor("second book", () => bookFor(secondId));
    const cover = await readestFile(book.hash, "cover.png");
    expect(imageType(cover)).toBe("png");
    const view = new DataView(cover.buffer, cover.byteOffset);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([600, 900]);
    expect(book.coverHash).toBe(partialMD5(cover));
  }, 60_000);

  test("deleting a book in Readest archives its bookmark", async () => {
    const id = secondId;
    const book = await waitFor("second book", () => bookFor(id));
    const t = Date.now();
    await readestPush({ books: [{ ...book, deletedAt: t, updatedAt: t }] });
    sync();
    expect((await getBookmark(id)).archived).toBe(true);
    bridgeCli("settings", "unset", "archive_on_finish");
  }, 60_000);

  test("a second pass right after changes nothing", () => {
    sync();
    expect(sync()).toContain("nothing to do");
  });
});

describe("folders and tags", () => {
  let id = "";
  let hash = "";
  const lists: Record<string, string> = {};
  const NOTE = "e2efoldernote";

  const makeList = async (name: string, parentId: string | null = null) =>
    ((await (await kk("POST", "/lists", { name, icon: "x", parentId })).json()) as { id: string })
      .id;
  const listsOf = async (bookmarkId: string) =>
    (
      (await (await kk("GET", `/bookmarks/${bookmarkId}/lists`)).json()) as {
        lists: { id: string; name: string; parentId: string | null }[];
      }
    ).lists;
  const moveInReadest = async (groupName: string) => {
    const book = (await bookFor(id)) as ReadestBook;
    const t = Date.now();
    await readestPush({
      books: [
        { ...book, groupName, groupId: groupIdFor(groupName), groupUpdatedAt: t, updatedAt: t },
      ],
    });
  };
  const invariants = async () => {
    const book = (await bookFor(id)) as ReadestBook;
    expect(book.hash).toBe(hash);
    expect(book.deletedAt ?? null).toBeNull();
    const note = (await readestPull("notes")).find((n) => n.id === NOTE);
    expect(note?.deleted_at ?? null).toBeNull();
    expect(note?.text).toBe(QUOTE);
    const config = (await readestPull("configs")).find((c) => c.book_hash === hash);
    expect(JSON.parse(String(config?.progress))).toEqual([4, 12]);
    expect(config?.location).toBe("epubcfi(/6/2!/4/6)");
  };

  test("a link in a list is filed under that list's folder", async () => {
    lists.tech = await makeList("Tech");
    lists.cooking = await makeList("Cooking");
    id = await saveLink("article.html?folders");
    await waitFor("article crawled", async () => (await getBookmark(id)).content.htmlContent);
    await kk("PUT", `/lists/${lists.tech}/bookmarks/${id}`);
    sync();
    const book = await waitFor("book filed", async () => {
      const b = await bookFor(id);
      return b?.groupName === "Karakeep/Tech" ? b : null;
    });
    hash = book.hash;
    const t = Date.now();
    await readestPush({
      notes: [
        {
          bookHash: hash,
          id: NOTE,
          type: "annotation",
          style: "highlight",
          color: "yellow",
          text: QUOTE,
          note: "",
          cfi: "epubcfi(/6/2!/4/8,/1:40,/1:108)",
          createdAt: t,
          updatedAt: t,
        },
      ],
      configs: [
        { bookHash: hash, progress: [4, 12], location: "epubcfi(/6/2!/4/6)", updatedAt: t },
      ],
    });
    sync();
    await invariants();
  }, 60_000);

  test("moving the book in Readest moves the link to that list only", async () => {
    await moveInReadest("Karakeep/Cooking");
    sync();
    expect((await listsOf(id)).map((l) => l.id)).toEqual([lists.cooking as string]);
    expect((await bookFor(id))?.groupName).toBe("Karakeep/Cooking");
    await invariants();
  });

  test("moving the link in Karakeep moves the book", async () => {
    await kk("PUT", `/lists/${lists.tech}/bookmarks/${id}`);
    await kk("DELETE", `/lists/${lists.cooking}/bookmarks/${id}`);
    sync();
    expect((await bookFor(id))?.groupName).toBe("Karakeep/Tech");
    await invariants();
  });

  test("renaming the list renames the folder", async () => {
    await kk("PATCH", `/lists/${lists.tech}`, { name: "Engineering" });
    sync();
    expect((await bookFor(id))?.groupName).toBe("Karakeep/Engineering");
    await invariants();
  });

  test("Karakeep tags and the list become book tags; the reader's own tag stays", async () => {
    await kk("POST", `/bookmarks/${id}/tags`, { tags: [{ tagName: "e2etag" }] });
    const book = (await bookFor(id)) as ReadestBook;
    const t = Date.now();
    await readestPush({
      books: [
        { ...book, tags: [...(book.tags ?? []), "mine"], metadataUpdatedAt: t, updatedAt: t },
      ],
    });
    sync();
    expect([...((await bookFor(id))?.tags ?? [])].sort()).toEqual([
      "e2etag",
      "list:Engineering",
      "mine",
    ]);
    await invariants();
  });

  test("a new folder in Readest becomes a nested Karakeep list", async () => {
    await moveInReadest("Karakeep/Engineering/Rust");
    sync();
    const now = await listsOf(id);
    expect(now.map((l) => [l.name, l.parentId])).toEqual([["Rust", lists.tech as string]]);
    const book = await bookFor(id);
    expect(book?.groupName).toBe("Karakeep/Engineering/Rust");
    expect([...(book?.tags ?? [])].sort()).toEqual(["e2etag", "list:Engineering/Rust", "mine"]);
    await invariants();
  });

  test("two-way tags: the reader's tag edits reach the bookmark, and no tag is deleted", async () => {
    const retagInReadest = async (tags: string[]) => {
      const book = (await bookFor(id)) as ReadestBook;
      const t = Date.now();
      await readestPush({ books: [{ ...book, tags, metadataUpdatedAt: t, updatedAt: t }] });
    };
    const tagsInKarakeep = async () =>
      ((await (await kk("GET", `/bookmarks/${id}`)).json()) as { tags: { name: string }[] }).tags
        .map((t) => t.name)
        .sort();

    bridgeCli("settings", "set", "tags", "two-way");
    await retagInReadest(["list:Engineering/Rust", "mine", "#from-reader"]);
    sync();
    expect(await tagsInKarakeep()).toEqual(["from-reader", "mine"]);
    expect([...((await bookFor(id))?.tags ?? [])].sort()).toEqual([
      "from-reader",
      "list:Engineering/Rust",
      "mine",
    ]);
    expect(sync()).toContain("nothing to do");
    await invariants();

    // "Remove All Tags" in the app: list tags stand for lists, so they return.
    await retagInReadest([]);
    sync();
    expect(await tagsInKarakeep()).toEqual([]);
    expect((await bookFor(id))?.tags).toEqual(["list:Engineering/Rust"]);
    const all = ((await (await kk("GET", "/tags")).json()) as { tags: { name: string }[] }).tags;
    expect(all.map((t) => t.name)).toEqual(expect.arrayContaining(["e2etag", "from-reader"]));
    await invariants();
    bridgeCli("settings", "unset", "tags");
  });

  test("leaving the sync filter removes the book; matching again brings it back whole", async () => {
    bridgeCli("settings", "set", "sync_query", "#e2ekeep");
    // Every book on the shelf would go: held until confirmed.
    expect(sync()).toContain("filter-held");
    expect((await bookFor(id))?.deletedAt ?? null).toBeNull();
    expect(bridgeCli("status")).toContain("HELD");

    sync("--confirm-filter");
    expect((await bookFor(id))?.deletedAt).toBeGreaterThan(0);
    expect((await getBookmark(id)).archived).toBe(false);

    await kk("POST", `/bookmarks/${id}/tags`, { tags: [{ tagName: "e2ekeep" }] });
    // Karakeep indexes the new tag for search in the background.
    await waitFor(
      "book back on the shelf",
      async () => {
        sync();
        return ((await bookFor(id))?.deletedAt ?? null) === null;
      },
      60_000,
      2_000,
    );
    expect((await bookFor(id))?.groupName).toBe("Karakeep/Engineering/Rust");
    await invariants();
    bridgeCli("settings", "unset", "sync_query");
  }, 90_000);

  test("the control panel: preview and save a filter, flip a switch, and the next sync follows", async () => {
    const shown = (sel: string) => browser("get", "text", sel);
    const onShelf = async () => ((await bookFor(id))?.deletedAt ?? null) === null;
    const syncFromPanel = async () => {
      await waitFor("idle panel", async () => shown("#sync") === "Sync now");
      browser("click", "#sync");
    };

    browser("open", panelUrl);
    await waitFor("panel status", async () => shown("#last").startsWith("Synced"));
    expect(shown("#books")).toBe("1");

    browser("fill", "#sync_query", "#e2epanel");
    expect(browser("is", "enabled", "#filter-save")).toBe("false");
    browser("click", "#filter-preview");
    await waitFor("filter preview", async () => shown("#filter-out").includes("0 links match"));
    expect(shown("#filter-out")).toContain("+0 / −1");
    expect(await onShelf()).toBe(true);
    browser("click", "#filter-save");
    await waitFor("filter saved", async () =>
      /^sync_query\s+#e2epanel\s+stored/m.test(bridgeCli("settings")),
    );

    // The only book would go, so the sync holds it until the panel's button is pressed.
    await syncFromPanel();
    await waitFor("held removal", async () => browser("is", "visible", "#hold-apply") === "true");
    expect(await onShelf()).toBe(true);
    browser("click", "#hold-apply");
    await waitFor("book off the shelf", async () => !(await onShelf()));
    expect((await getBookmark(id)).archived).toBe(false);

    // With articles off, a filter that matches again brings nothing back.
    browser("click", "#s-articles");
    await waitFor("switch saved", async () => /^articles\s+off/m.test(bridgeCli("settings")));
    browser("click", "#filter-reset");
    browser("click", "#filter-preview");
    await waitFor("reset preview", async () => shown("#filter-out").includes("+0 / −0"));
    browser("click", "#filter-save");
    await waitFor("filter reset", async () => /^sync_query\s+\*/m.test(bridgeCli("settings")));
    sync();
    expect(await onShelf()).toBe(false);

    browser("click", "#s-articles");
    await waitFor("switch back", async () => /^articles\s+on/m.test(bridgeCli("settings")));
    await syncFromPanel();
    await waitFor("book back on the shelf", onShelf);
    await invariants();
    bridgeCli("settings", "unset", "articles");
  }, 120_000);

  test("the shelf command adds one Karakeep shelf the server accepts, once", async () => {
    expect(bridgeCli("shelf")).toContain("created shelf 'Karakeep'");
    expect(bridgeCli("shelf")).toContain("already exists");
    const res = await fetch(`${readestUrl}/api/sync/replicas?kind=bookshelf`, {
      headers: { Authorization: `Bearer ${await readestToken()}` },
    });
    const rows = (
      (await res.json()) as {
        rows: {
          fields_jsonb: { definition?: { v?: { name?: string } }; position?: { v?: number } };
        }[];
      }
    ).rows;
    const mine = rows.filter((r) => r.fields_jsonb.definition?.v?.name === "Karakeep");
    expect(mine).toHaveLength(1);
    expect(mine[0]?.fields_jsonb.position?.v).toBe(768);
  });

  test("no list was deleted, and a second pass changes nothing", async () => {
    const all = ((await (await kk("GET", "/lists")).json()) as { lists: { id: string }[] }).lists;
    expect(all.map((l) => l.id)).toEqual(
      expect.arrayContaining([lists.tech as string, lists.cooking as string]),
    );
    sync();
    expect(sync()).toContain("nothing to do");
  });
});
