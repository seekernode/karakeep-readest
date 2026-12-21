/**
 * Karakeep tags as Readest book tags. A book's tags are the reader's own plus
 * the ones the bridge mirrored; the bridge remembers the set it last wrote, so
 * a pass replaces only those, and in two-way mode can tell which tags the
 * reader added or removed. Readest compares tags trimmed (`libraryUtils.ts`
 * `getLibraryTags`), so this module does too.
 */

export type TagMode = "off" | "one-way" | "two-way";

export interface KTag {
  name: string;
  attachedBy: "ai" | "human";
}

/** Which kinds of tag are mirrored (the `tags_human`, `tags_ai`, `tags_lists` settings). */
export interface TagKinds {
  human: boolean;
  ai: boolean;
  /** One tag per manual list the bookmark is in, since its book can sit in one folder only. */
  lists: boolean;
}

export const LIST_TAG_PREFIX = "list:";

/** The tag for a list, from its folder path below the root (`Tech/Rust`). */
export const listTag = (path: string) => `${LIST_TAG_PREFIX}${path}`;

/** The tags the bridge wants on a bookmark's book: sorted, so the result never depends on API order. */
export function mirroredTags(tags: KTag[], listPaths: string[], kinds: TagKinds): string[] {
  const out = new Set<string>();
  for (const t of tags) {
    if (!(t.attachedBy === "ai" ? kinds.ai : kinds.human)) continue;
    const name = t.name.trim();
    if (name) out.add(name);
  }
  if (kinds.lists) for (const p of listPaths) out.add(listTag(p));
  return [...out].sort();
}

/**
 * The book's tags after a pass: `current` minus what the bridge wrote last
 * time (`previous`) and no longer wants, plus `mirrored`. Kept tags keep their
 * order; new ones go at the end.
 */
export function mergeTags(current: string[], previous: string[], mirrored: string[]): string[] {
  const prev = new Set(previous);
  const want = new Set(mirrored);
  const kept = current.filter((t) => !prev.has(t.trim()) || want.has(t.trim()));
  const have = new Set(kept.map((t) => t.trim()));
  return [...kept, ...mirrored.filter((t) => !have.has(t))];
}

export function sameTags(a: string[], b: string[]): boolean {
  const sa = new Set(a.map((t) => t.trim()));
  const sb = new Set(b.map((t) => t.trim()));
  return sa.size === sb.size && [...sa].every((t) => sb.has(t));
}

export interface TagSides {
  /** The book's tags now; null when its record carries none at all. */
  current: string[] | null;
  /** What the bridge last wrote on the book; null when it has no record. */
  previous: string[] | null;
  /** What Karakeep wants on the book (see `mirroredTags`). */
  mirrored: string[];
  /** Every tag on the bookmark, of a mirrored kind or not. */
  attached: string[];
}

export interface TagPlan {
  /** The book's tags after the pass. */
  tags: string[];
  /** The set to record as written. */
  mirrored: string[];
  /** Tags the reader added, to attach to the bookmark. */
  attach: string[];
  /** Tags the reader removed, to detach from the bookmark. */
  detach: string[];
}

/** A tag name as Karakeep stores it (`packages/shared/utils/tag.ts` `normalizeTagName`). */
const karakeepName = (tag: string) => tag.trim().replace(/^#+/, "").trim();
const isListTag = (tag: string) => tag.startsWith(LIST_TAG_PREFIX);

/**
 * Both sides' tag changes since the last pass. A tag is on or off, so the two
 * sides never conflict: whichever changed it wins. List tags stand for list
 * membership, so they only ever go from Karakeep to Readest.
 *
 * Detaching needs proof that the reader removed the tag. A record without a
 * tags field is not one: Readest writes `[]` when the reader removes them all.
 * With no record of what the bridge wrote, the pass only brings Karakeep's in.
 */
export function reconcileTags(
  s: TagSides,
  o: { mode: Exclude<TagMode, "off">; human: boolean },
): TagPlan {
  const { previous, mirrored } = s;
  let current = s.current ?? [];
  if (o.mode === "one-way" || previous === null)
    return {
      tags: mergeTags(current, previous ?? [], mirrored),
      mirrored,
      attach: [],
      detach: [],
    };

  const mine = (t: string) => !isListTag(t.trim()) && !previous.includes(t.trim());
  if (o.human)
    // Renamed on the book as well, or the next pass would read it as removed.
    current = [...new Set(current.map((t) => (mine(t) && karakeepName(t)) || t))];
  const have = new Set(current.map((t) => t.trim()));
  const detach = s.current
    ? previous.filter((t) => !isListTag(t) && mirrored.includes(t) && !have.has(t))
    : [];
  const attach = o.human
    ? [...have].filter((t) => mine(t) && karakeepName(t) && !s.attached.includes(t))
    : [];
  const wanted = [...mirrored.filter((t) => !detach.includes(t)), ...attach].sort();
  return { tags: mergeTags(current, previous, wanted), mirrored: wanted, attach, detach };
}
