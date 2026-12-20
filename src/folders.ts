/**
 * Karakeep lists as Readest folders. Readest has no folder records: a book's
 * `groupName` is the whole path joined by `/` (see docs/spec/readest.md,
 * "Nested folders"), so a list's folder is its ancestors' names under the root.
 */

export interface KList {
  id: string;
  name: string;
  parentId: string | null;
  /** Karakeep omits it on old lists, which are manual. */
  type?: "manual" | "smart";
}

/** The list a bookmark's book is filed under, and the lists it was in when chosen. */
export interface ListChoice {
  /** null files the book in the root folder. */
  listId: string | null;
  /** Sorted ids of the bookmark's folder lists at the time of the choice. */
  known: string[];
}

/** One path segment: a `/` would read as a nesting level, so it becomes `-`. */
function segment(l: KList): string {
  const name = l.name.trim().replace(/\//g, "-");
  return name || l.id;
}

/**
 * The folder path of every manual list. Smart lists are saved searches, not
 * places, so they get no folder, but a manual list nested under one keeps the
 * smart list's name in its path. A missing parent or a cycle ends the path.
 */
export function listFolders(lists: KList[], root: string): Map<string, string> {
  const byId = new Map(lists.map((l) => [l.id, l]));
  const out = new Map<string, string>();
  for (const l of lists) {
    if ((l.type ?? "manual") !== "manual") continue;
    const parts: string[] = [];
    const seen = new Set<string>();
    for (let cur: KList | undefined = l; cur && !seen.has(cur.id); ) {
      seen.add(cur.id);
      parts.unshift(segment(cur));
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    out.set(l.id, [root, ...parts].join("/"));
  }
  return out;
}

/** True for the root folder and every folder below it. */
export function inTree(groupName: string | null | undefined, root: string): boolean {
  return !!groupName && (groupName === root || groupName.startsWith(`${root}/`));
}

/**
 * Which of a bookmark's lists its book is filed under; a book holds one folder.
 * A list the bookmark joined since the last choice wins, so adding it to a
 * list moves the book there. Otherwise the earlier choice stands while the
 * bookmark is still in that list. Ties (first sight, or leaving the chosen
 * list) go to the first folder by path, then by id, so the result never
 * depends on the order Karakeep returns lists in.
 */
export function chooseList(
  current: string[],
  prev: ListChoice | null,
  folders: Map<string, string>,
): ListChoice {
  const known = [...new Set(current.filter((id) => folders.has(id)))].sort();
  const first = (ids: string[]): string | null => {
    const sorted = [...ids].sort((a, b) => {
      const pa = folders.get(a) as string;
      const pb = folders.get(b) as string;
      return pa === pb ? a.localeCompare(b) : pa.localeCompare(pb);
    });
    return sorted[0] ?? null;
  };
  const before = new Set(prev?.known ?? []);
  const joined = prev ? known.filter((id) => !before.has(id)) : known;
  if (joined.length) return { listId: first(joined), known };
  if (prev?.listId && known.includes(prev.listId)) return { listId: prev.listId, known };
  return { listId: first(known), known };
}
