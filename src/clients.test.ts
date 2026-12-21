import { describe, expect, test } from "bun:test";
import type { Fetch } from "./http";
import { httpKarakeep } from "./karakeep";
import { bookFromRow, httpReadest } from "./readest";

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

function fakeFetch(handler: (c: Call) => Response): { fetch: Fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn: Fetch = async (url, init = {}) => {
    const c: Call = {
      method: init.method ?? "GET",
      url,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: typeof init.body === "string" ? init.body : undefined,
    };
    calls.push(c);
    return handler(c);
  };
  return { fetch: fetchFn, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("karakeep client", () => {
  test("follows the cursor until the list ends", async () => {
    const { fetch, calls } = fakeFetch((c) => {
      const cursor = new URL(c.url).searchParams.get("cursor");
      return cursor === null
        ? json({ bookmarks: [{ id: "a" }], nextCursor: "p2" })
        : json({ bookmarks: [{ id: "b" }], nextCursor: null });
    });
    const list = await httpKarakeep("https://k.example.com", "key", fetch).listUnarchived();
    expect(list.map((b) => b.id)).toEqual(["a", "b"]);
    expect(new URL(calls[0]?.url ?? "").searchParams.get("archived")).toBe("false");
  });

  test("list members are paged by cursor without article content", async () => {
    const { fetch, calls } = fakeFetch((c) => {
      const cursor = new URL(c.url).searchParams.get("cursor");
      return cursor === null
        ? json({ bookmarks: [{ id: "a" }], nextCursor: "p2" })
        : json({ bookmarks: [{ id: "b" }], nextCursor: null });
    });
    const ids = await httpKarakeep("https://k.example.com", "key", fetch).listBookmarkIds("l 1");
    expect(ids).toEqual(["a", "b"]);
    const first = new URL(calls[0]?.url ?? "");
    expect(first.pathname).toBe("/api/v1/lists/l%201/bookmarks");
    expect(first.searchParams.get("includeContent")).toBe("false");
  });

  test("search sends the query as is and follows Karakeep's offset cursor", async () => {
    const { fetch, calls } = fakeFetch((c) => {
      const cursor = new URL(c.url).searchParams.get("cursor");
      return cursor === null
        ? json({ bookmarks: [{ id: "a" }, { id: "b" }], nextCursor: "2" })
        : json({ bookmarks: [{ id: "c" }], nextCursor: null });
    });
    const k = httpKarakeep("https://k.example.com", "key", fetch);
    const ids = await k.searchIds("(#article or #to read) -is:archived");
    expect([...ids]).toEqual(["a", "b", "c"]);
    const first = new URL(calls[0]?.url ?? "");
    expect(first.pathname).toBe("/api/v1/bookmarks/search");
    expect(first.searchParams.get("q")).toBe("(#article or #to read) -is:archived");
    expect(first.searchParams.get("includeContent")).toBe("false");
    expect(new URL(calls[1]?.url ?? "").searchParams.get("cursor")).toBe("2");
  });

  test("a list without a type is a manual one", async () => {
    const { fetch } = fakeFetch(() =>
      json({ lists: [{ id: "l", name: "Tech", parentId: null, icon: "x" }] }),
    );
    expect(await httpKarakeep("https://k.example.com", "key", fetch).listLists()).toEqual([
      { id: "l", name: "Tech", parentId: null, type: "manual" },
    ]);
  });

  test("a new list is a manual one with an icon, under its parent", async () => {
    const { fetch, calls } = fakeFetch(() =>
      json({ id: "n", name: "Go", parentId: "t", type: "manual", icon: "x" }, 201),
    );
    const made = await httpKarakeep("https://k.example.com", "key", fetch).createList({
      name: "Go",
      parentId: "t",
    });
    expect(made).toEqual({ id: "n", name: "Go", parentId: "t", type: "manual" });
    const body = JSON.parse(calls[0]?.body ?? "{}");
    expect(calls[0]?.method).toBe("POST");
    expect(body).toMatchObject({ name: "Go", parentId: "t", type: "manual" });
    expect(body.icon).toBeTruthy();
  });

  test("taking a bookmark out of a list it is not in counts as done; other errors throw", async () => {
    const k = (status: number) =>
      httpKarakeep("https://k.example.com", "key", fakeFetch(() => json({}, status)).fetch);
    await k(400).removeFromList("l", "b");
    expect(k(404).removeFromList("l", "b")).rejects.toThrow();
    expect(k(400).addToList("l", "b")).rejects.toThrow();
  });

  test("tags attach by name and detach by id, on the bookmark only", async () => {
    const { fetch, calls } = fakeFetch(() => json({}));
    const k = httpKarakeep("https://k.example.com", "key", fetch);
    await k.attachTags("b", ["new one"]);
    await k.detachTags("b", ["t1"]);
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      [
        "POST",
        "https://k.example.com/api/v1/bookmarks/b/tags",
        JSON.stringify({ tags: [{ tagName: "new one" }] }),
      ],
      [
        "DELETE",
        "https://k.example.com/api/v1/bookmarks/b/tags",
        JSON.stringify({ tags: [{ tagId: "t1" }] }),
      ],
    ]);
  });

  test("a missing bookmark is null, not an error", async () => {
    const { fetch } = fakeFetch(() => json({ code: "NOT_FOUND" }, 404));
    expect(await httpKarakeep("https://k.example.com", "key", fetch).getBookmark("x")).toBeNull();
  });

  test("an asset redirect is followed without the API key", async () => {
    const { fetch, calls } = fakeFetch((c) =>
      c.url.includes("/api/v1/assets/")
        ? new Response(null, {
            status: 307,
            headers: { location: "https://s3.example.com/obj?sig=1" },
          })
        : new Response("<p>body</p>"),
    );
    const text = await httpKarakeep("https://k.example.com", "key", fetch).getAssetText("as1");
    expect(text).toBe("<p>body</p>");
    expect(calls[1]?.headers.authorization).toBeUndefined();
  });

  test("asset bytes stop at the size cap, whether the size is declared or not", async () => {
    const big = new Uint8Array(64);
    const declared = fakeFetch(() => new Response(big, { headers: { "content-length": "64" } }));
    const undeclared = fakeFetch(
      () =>
        new Response(
          new ReadableStream({
            start(ctrl) {
              for (let i = 0; i < 8; i++) ctrl.enqueue(new Uint8Array(16));
              ctrl.close();
            },
          }),
        ),
    );
    for (const { fetch } of [declared, undeclared]) {
      const client = httpKarakeep("https://k.example.com", "key", fetch);
      expect(await client.getAssetBytes("as1", 32).catch((e: Error) => e.message)).toContain(
        "limit",
      );
      expect((await client.getAssetBytes("as1", 1024)).length).toBe(
        fetch === declared.fetch ? 64 : 128,
      );
    }
  });

  test("errors carry no credentials", async () => {
    const { fetch } = fakeFetch(() => new Response("bad token=abc123", { status: 500 }));
    const err = await httpKarakeep("https://k.example.com", "key", fetch)
      .setArchived("a", true)
      .catch((e: Error) => e);
    expect(String(err)).toContain("500");
    expect(String(err)).not.toContain("abc123");
  });
});

describe("readest client", () => {
  const auth = {
    authUrl: "https://r.example.com",
    anonKey: null,
    email: "reader@example.com",
    password: "pw",
  };

  test("logs in again when the server rejects the token with 403", async () => {
    let logins = 0;
    const { fetch, calls } = fakeFetch((c) => {
      if (c.url.includes("/auth/v1/token")) {
        logins++;
        return json({ access_token: `t${logins}`, expires_in: 3600 });
      }
      return c.headers.authorization === "Bearer t1"
        ? json({ error: "Not authenticated" }, 403)
        : json({ books: [] });
    });
    await httpReadest("https://r.example.com", auth, fetch).pullBooks();
    expect(logins).toBe(2);
    expect(calls.at(-1)?.headers.authorization).toBe("Bearer t2");
  });

  test("reuses a token until it is about to expire", async () => {
    let t = 0;
    let logins = 0;
    const { fetch } = fakeFetch((c) => {
      if (c.url.includes("/auth/v1/token")) {
        logins++;
        return json({ access_token: "tok", expires_in: 3600 });
      }
      return json({ notes: [] });
    });
    const client = httpReadest("https://r.example.com", auth, fetch, () => t);
    await client.pullNotes();
    t = 3_000_000;
    await client.pullNotes();
    expect(logins).toBe(1);
    t = 3_560_000;
    await client.pullNotes();
    expect(logins).toBe(2);
  });

  test("uploads to the presigned URL without the Readest token", async () => {
    const { fetch, calls } = fakeFetch((c) => {
      if (c.url.includes("/auth/v1/token")) return json({ access_token: "tok" });
      if (c.url.endsWith("/api/storage/upload"))
        return json({ uploadUrl: "https://s3.example.com/put?sig=1", fileKey: "k" });
      return new Response(null, { status: 200 });
    });
    await httpReadest("https://r.example.com", auth, fetch).uploadBook(
      "abc",
      "html",
      new Uint8Array([1, 2, 3]),
    );
    const req = JSON.parse(calls[1]?.body ?? "{}");
    expect(req).toEqual({
      fileName: "Readest/Books/abc/abc.html",
      fileSize: 3,
      bookHash: "abc",
    });
    expect(calls[2]?.method).toBe("PUT");
    expect(calls[2]?.headers.authorization).toBeUndefined();
  });

  test("a cover goes to the key the apps download it from", async () => {
    const { fetch, calls } = fakeFetch((c) => {
      if (c.url.includes("/auth/v1/token")) return json({ access_token: "tok" });
      if (c.url.endsWith("/api/storage/upload"))
        return json({ uploadUrl: "https://s3.example.com/put?sig=1", fileKey: "k" });
      return new Response(null, { status: 200 });
    });
    await httpReadest("https://r.example.com", auth, fetch).uploadCover(
      "abc",
      new Uint8Array([1, 2]),
    );
    expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({
      fileName: "Readest/Books/abc/cover.png",
      fileSize: 2,
      bookHash: "abc",
    });
    expect(calls[2]?.method).toBe("PUT");
  });

  test("a pulled row becomes a push record with ms timestamps and parsed metadata", () => {
    const b = bookFromRow({
      book_hash: "h",
      format: "HTML",
      title: "T",
      author: "",
      group_name: "Karakeep",
      reading_status: "reading",
      progress: [2, 9],
      metadata: '{"karakeepId":"a"}',
      created_at: "2026-01-02T03:04:05.678000+00:00",
      updated_at: "2026-01-02T03:04:05.678000+00:00",
      deleted_at: null,
    });
    expect(b).toMatchObject({
      hash: "h",
      readingStatus: "reading",
      progress: [2, 9],
      metadata: { karakeepId: "a" },
      createdAt: Date.UTC(2026, 0, 2, 3, 4, 5, 678),
      deletedAt: null,
    });
  });
});

describe("readest shelves", () => {
  const auth = { authUrl: "https://r.example.com", anonKey: null, email: "e", password: "p" };
  const jwt = (claims: object) =>
    `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

  test("the user id is the token's subject", async () => {
    const { fetch } = fakeFetch(() => json({ access_token: jwt({ sub: "u-1" }) }));
    expect(await httpReadest("https://r.example.com", auth, fetch).userId()).toBe("u-1");
  });

  test("a token with no subject is an error, not an empty id", async () => {
    const { fetch } = fakeFetch(() => json({ access_token: jwt({}) }));
    await expect(httpReadest("https://r.example.com", auth, fetch).userId()).rejects.toThrow(
      "no user id",
    );
  });
});
