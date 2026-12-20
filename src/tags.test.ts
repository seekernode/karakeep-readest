import { describe, expect, test } from "bun:test";
import { listTag, mergeTags, mirroredTags, sameTags } from "./tags";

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
