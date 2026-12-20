import { describe, expect, test } from "bun:test";
import type { KarakeepBookmark } from "./article";
import { type FilterRule, holdsFilter, hostExcluded, inFilter, searchQuery } from "./filter";

const bm = (id: string, url: string, tags: string[] = []): KarakeepBookmark => ({
  id,
  title: id,
  archived: false,
  content: { type: "link", url },
  tags: tags.map((name) => ({ id: `t-${name}`, name, attachedBy: "human" as const })),
});

const rule = (over: Partial<FilterRule> = {}): FilterRule => ({
  matches: { kind: "ids", ids: new Set(["a", "gh"]) },
  overrideTag: "to-readest",
  excludeDomains: ["github.com", "x.com"],
  ...over,
});

describe("filter", () => {
  test("the query is always limited to unarchived bookmarks; * searches nothing", () => {
    expect(searchQuery("#article or #to-readest")).toBe("(#article or #to-readest) -is:archived");
    expect(searchQuery(" * ")).toBeNull();
  });

  test("a host is excluded with its subdomains, not by a name that merely ends alike", () => {
    const d = ["github.com", "youtu.be"];
    expect(hostExcluded("https://github.com/a/b", d)).toBe(true);
    expect(hostExcluded("https://gist.GitHub.com/x", d)).toBe(true);
    expect(hostExcluded("https://notgithub.com/x", d)).toBe(false);
    expect(hostExcluded("https://youtu.be/abc", d)).toBe(true);
    expect(hostExcluded("not a url", d)).toBe(false);
    expect(hostExcluded("https://github.com/a", [])).toBe(false);
  });

  test("a match from an excluded host stays off; the override tag beats both", () => {
    expect(inFilter(bm("a", "https://blog.example/a"), rule(), false)).toBe(true);
    expect(inFilter(bm("gh", "https://github.com/r"), rule(), true)).toBe(false);
    expect(inFilter(bm("gh", "https://github.com/r", ["to-readest"]), rule(), false)).toBe(true);
    expect(inFilter(bm("z", "https://x.com/p", ["to-readest"]), rule(), false)).toBe(true);
    expect(inFilter(bm("n", "https://blog.example/n"), rule(), true)).toBe(false);
  });

  test("the * query matches everything except excluded hosts", () => {
    const r = rule({ matches: { kind: "all" } });
    expect(inFilter(bm("q", "https://blog.example/q"), r, false)).toBe(true);
    expect(inFilter(bm("q", "https://x.com/q"), r, false)).toBe(false);
  });

  test("when the search failed, the shelf stays as it is", () => {
    const r = rule({ matches: { kind: "unknown" } });
    expect(inFilter(bm("n", "https://blog.example/n"), r, true)).toBe(true);
    expect(inFilter(bm("n", "https://blog.example/n"), r, false)).toBe(false);
    expect(inFilter(bm("n", "https://blog.example/n", ["to-readest"]), r, false)).toBe(true);
  });

  test("more than half the shelf in one pass is held; exactly half is not", () => {
    expect(holdsFilter(6, 10)).toBe(true);
    expect(holdsFilter(5, 10)).toBe(false);
    expect(holdsFilter(0, 0)).toBe(false);
    expect(holdsFilter(1, 1)).toBe(true);
  });
});
