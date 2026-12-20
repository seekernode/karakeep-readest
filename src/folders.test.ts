import { describe, expect, test } from "bun:test";
import { chooseList, folderTarget, inTree, type KList, listFolders } from "./folders";

const list = (id: string, name: string, over: Partial<KList> = {}): KList => ({
  id,
  name,
  parentId: null,
  type: "manual",
  ...over,
});

describe("listFolders", () => {
  test("a top-level list is a folder under the root, nested lists nest", () => {
    const f = listFolders(
      [
        list("t", "Tech"),
        list("r", "Rust", { parentId: "t" }),
        list("x", "Async", { parentId: "r" }),
      ],
      "Karakeep",
    );
    expect(f.get("t")).toBe("Karakeep/Tech");
    expect(f.get("r")).toBe("Karakeep/Tech/Rust");
    expect(f.get("x")).toBe("Karakeep/Tech/Rust/Async");
  });

  test("smart lists are not folders, but still name their manual children's path", () => {
    const f = listFolders(
      [list("s", "Saved search", { type: "smart" }), list("m", "Picked", { parentId: "s" })],
      "Karakeep",
    );
    expect(f.has("s")).toBe(false);
    expect(f.get("m")).toBe("Karakeep/Saved search/Picked");
  });

  test("a slash in a name never reads as an extra level; a blank name falls back to the id", () => {
    const f = listFolders([list("a", " Rust/Go "), list("b", "  ")], "Karakeep");
    expect(f.get("a")).toBe("Karakeep/Rust-Go");
    expect(f.get("b")).toBe("Karakeep/b");
  });

  test("a missing parent or a parent cycle ends the path instead of looping", () => {
    const f = listFolders(
      [
        list("o", "Orphan", { parentId: "gone" }),
        list("p", "P", { parentId: "q" }),
        list("q", "Q", { parentId: "p" }),
      ],
      "Karakeep",
    );
    expect(f.get("o")).toBe("Karakeep/Orphan");
    expect(f.get("p")).toBe("Karakeep/Q/P");
    expect(f.get("q")).toBe("Karakeep/P/Q");
  });
});

describe("inTree", () => {
  test("the root and anything below it, nothing else", () => {
    expect(inTree("Karakeep", "Karakeep")).toBe(true);
    expect(inTree("Karakeep/Tech", "Karakeep")).toBe(true);
    expect(inTree("Karakeeping", "Karakeep")).toBe(false);
    expect(inTree("Novels", "Karakeep")).toBe(false);
    expect(inTree(null, "Karakeep")).toBe(false);
    expect(inTree("", "Karakeep")).toBe(false);
  });
});

describe("chooseList", () => {
  const folders = new Map([
    ["t", "Karakeep/Tech"],
    ["c", "Karakeep/Cooking"],
    ["r", "Karakeep/Tech/Rust"],
  ]);

  test("no list means the root", () => {
    expect(chooseList([], null, folders)).toEqual({ listId: null, known: [] });
  });

  test("first sight of several lists: the first folder by path", () => {
    expect(chooseList(["t", "r", "c"], null, folders)).toEqual({
      listId: "c",
      known: ["c", "r", "t"],
    });
  });

  test("unchanged lists keep the earlier choice, whatever its path sorts as", () => {
    const prev = { listId: "t", known: ["c", "t"] };
    expect(chooseList(["c", "t"], prev, folders).listId).toBe("t");
  });

  test("a list joined since the last pass wins", () => {
    const prev = { listId: "c", known: ["c"] };
    expect(chooseList(["c", "r"], prev, folders)).toEqual({ listId: "r", known: ["c", "r"] });
  });

  test("leaving the chosen list falls back to the first remaining by path", () => {
    const prev = { listId: "c", known: ["c", "r", "t"] };
    expect(chooseList(["t", "r"], prev, folders).listId).toBe("t");
  });

  test("a book the reader filed at the root stays there while it is still in other lists", () => {
    const prev = { listId: null, known: ["t"] };
    expect(chooseList(["t"], prev, folders)).toEqual({ listId: null, known: ["t"] });
    expect(chooseList(["t", "c"], prev, folders).listId).toBe("c");
  });

  test("lists that are not folders (smart, unknown) are ignored", () => {
    expect(chooseList(["smart", "t"], null, folders)).toEqual({ listId: "t", known: ["t"] });
  });
});

describe("folderTarget", () => {
  const lists = [
    list("t", "Tech"),
    list("r", "Rust", { parentId: "t" }),
    list("s", "Search", { type: "smart" }),
  ];

  test("a folder of an existing manual list resolves to it", () => {
    expect(folderTarget(lists, "Karakeep", "Karakeep/Tech/Rust")).toEqual({ listId: "r" });
  });

  test("a new folder names the lists to create, under the deepest one that exists", () => {
    expect(folderTarget(lists, "Karakeep", "Karakeep/Tech/Go/Generics")).toEqual({
      parentId: "t",
      create: ["Go", "Generics"],
    });
    expect(folderTarget(lists, "Karakeep", "Karakeep/Books")).toEqual({
      parentId: null,
      create: ["Books"],
    });
  });

  test("a smart list can be a parent, never the target", () => {
    expect(folderTarget(lists, "Karakeep", "Karakeep/Search/Kept")).toEqual({
      parentId: "s",
      create: ["Kept"],
    });
    expect(() => folderTarget(lists, "Karakeep", "Karakeep/Search")).toThrow("smart list");
  });

  test("two lists with the same path resolve to the lower id, every time", () => {
    const dup = [list("b", "Tech"), list("a", "Tech")];
    expect(folderTarget(dup, "Karakeep", "Karakeep/Tech")).toEqual({ listId: "a" });
  });

  test("the root, a path outside it, or an empty segment has no list", () => {
    expect(() => folderTarget(lists, "Karakeep", "Karakeep")).toThrow();
    expect(() => folderTarget(lists, "Karakeep", "Novels/Tech")).toThrow();
    expect(() => folderTarget(lists, "Karakeep", "Karakeep//Tech")).toThrow("empty");
  });
});
