import { describe, expect, test } from "bun:test";
import { listTag, mergeTags, mirroredTags, reconcileTags, sameTags, type TagSides } from "./tags";

const ALL = { human: true, ai: true, lists: true };

describe("mirroredTags", () => {
  const tags = [
    { name: "rust", attachedBy: "human" as const },
    { name: " ai-pick ", attachedBy: "ai" as const },
    { name: "rust", attachedBy: "ai" as const },
  ];

  test("human, AI and list tags, trimmed, deduplicated and sorted", () => {
    expect(mirroredTags(tags, ["Tech/Rust", "Tech"], ALL)).toEqual([
      "ai-pick",
      "list:Tech",
      "list:Tech/Rust",
      "rust",
    ]);
  });

  test("each kind can be left out on its own", () => {
    expect(mirroredTags(tags, ["Tech"], { ...ALL, ai: false })).toEqual(["list:Tech", "rust"]);
    expect(mirroredTags([tags[1] as (typeof tags)[0]], [], { ...ALL, human: false })).toEqual([
      "ai-pick",
    ]);
    expect(mirroredTags([tags[0] as (typeof tags)[0]], [], { ...ALL, human: false })).toEqual([]);
    expect(mirroredTags(tags, ["Tech"], { ...ALL, lists: false })).toEqual(["ai-pick", "rust"]);
  });

  test("a blank tag name is dropped", () => {
    expect(mirroredTags([{ name: "  ", attachedBy: "human" }], [], ALL)).toEqual([]);
  });

  test("list tags carry the path below the root folder", () => {
    expect(listTag("Tech/Rust")).toBe("list:Tech/Rust");
  });
});

describe("mergeTags", () => {
  test("the reader's own tags stay; the bridge's are replaced by the new set", () => {
    expect(mergeTags(["mine", "old"], ["old"], ["new"])).toEqual(["mine", "new"]);
  });

  test("a mirrored tag still wanted stays where it is", () => {
    expect(mergeTags(["a", "mine", "b"], ["a", "b"], ["a", "b", "c"])).toEqual([
      "a",
      "mine",
      "b",
      "c",
    ]);
  });

  test("a tag the reader had already added is not doubled when Karakeep gains it", () => {
    expect(mergeTags(["rust "], [], ["rust"])).toEqual(["rust "]);
  });

  test("first sight: nothing was mirrored before, so nothing is removed", () => {
    expect(mergeTags(["mine"], [], ["k"])).toEqual(["mine", "k"]);
  });
});

describe("sameTags", () => {
  test("compares trimmed sets, not order", () => {
    expect(sameTags(["a", "b "], ["b", "a"])).toBe(true);
    expect(sameTags(["a"], ["a", "b"])).toBe(false);
  });
});

describe("reconcileTags", () => {
  const sides = (over: Partial<TagSides>): TagSides => ({
    current: ["a", "b"],
    previous: ["a", "b"],
    mirrored: ["a", "b"],
    attached: over.mirrored ?? ["a", "b"],
    ...over,
  });
  const two = (over: Partial<TagSides>, human = true) =>
    reconcileTags(sides(over), { mode: "two-way", human });

  test("one-way: Karakeep decides, and nothing goes back to it", () => {
    expect(
      reconcileTags(sides({ current: ["a", "mine"] }), { mode: "one-way", human: true }),
    ).toEqual({ tags: ["a", "mine", "b"], mirrored: ["a", "b"], attach: [], detach: [] });
  });

  test("two-way: each side's changes reach the other in one go", () => {
    // Reader: removed b, added mine. Karakeep: removed a, added c.
    expect(two({ current: ["a", "mine"], mirrored: ["b", "c"] })).toEqual({
      tags: ["mine", "c"],
      mirrored: ["c", "mine"],
      attach: ["mine"],
      detach: ["b"],
    });
  });

  test("a leading # is dropped as Karakeep would, so the tag is not seen as removed next time", () => {
    const first = two({ current: ["a", "b", " #new"] });
    expect(first).toMatchObject({ tags: ["a", "b", "new"], attach: ["new"] });
    expect(
      two({ current: first.tags, previous: first.mirrored, mirrored: first.mirrored }),
    ).toMatchObject({ tags: first.tags, attach: [], detach: [] });
  });

  test("missing tags are not a removal, an emptied list is", () => {
    expect(two({ current: null })).toMatchObject({ tags: ["a", "b"], detach: [] });
    expect(two({ current: [] })).toMatchObject({ tags: [], mirrored: [], detach: ["a", "b"] });
  });

  test("with no record of what the bridge wrote, nothing is sent to Karakeep", () => {
    expect(two({ current: ["mine"], previous: null })).toEqual({
      tags: ["mine", "a", "b"],
      mirrored: ["a", "b"],
      attach: [],
      detach: [],
    });
  });

  test("list tags stay one-way: a removed one returns, a typed one is never a Karakeep tag", () => {
    const t = ["list:Tech"];
    expect(two({ current: ["list:Mine"], previous: t, mirrored: t, attached: [] })).toEqual({
      tags: ["list:Mine", "list:Tech"],
      mirrored: t,
      attach: [],
      detach: [],
    });
  });

  test("a tag of a kind that is not mirrored is neither attached again nor detached", () => {
    // tags_ai off: `ai` is on the bookmark, but the bridge does not mirror it.
    expect(two({ current: ["a", "b", "ai"], attached: ["a", "b", "ai"] })).toMatchObject({
      tags: ["a", "b", "ai"],
      attach: [],
      detach: [],
    });
    // Just switched off: it leaves the book and stays in Karakeep.
    expect(two({ mirrored: ["a"], attached: ["a", "b"] })).toMatchObject({
      tags: ["a"],
      detach: [],
    });
  });

  test("tags_human off: the reader's tags stay in Readest", () => {
    expect(two({ current: ["a", "b", "mine"] }, false)).toMatchObject({
      tags: ["a", "b", "mine"],
      attach: [],
    });
  });
});
