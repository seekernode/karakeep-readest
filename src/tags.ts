/**
 * Karakeep tags as Readest book tags (Karakeep to Readest). A book's tags are
 * the reader's own plus the ones the bridge mirrored; the bridge remembers the
 * set it last wrote, so a pass replaces only those and never a tag the reader
 * added in Readest. Readest compares tags trimmed (`libraryUtils.ts`
 * `getLibraryTags`), so this module does too.
 */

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
