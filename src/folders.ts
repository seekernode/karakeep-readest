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

/** The path of every list, smart ones included. A missing parent or a cycle ends the path. */
function listPaths(lists: KList[], root: string): Map<string, string> {
  const byId = new Map(lists.map((l) => [l.id, l]));
  const out = new Map<string, string>();
  for (const l of lists) {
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

const isManual = (l: KList) => (l.type ?? "manual") === "manual";

/**
 * The folder path of every manual list. Smart lists are saved searches, not
 * places, so they get no folder, but a manual list nested under one keeps the
 * smart list's name in its path.
 */
export function listFolders(lists: KList[], root: string): Map<string, string> {
  const paths = listPaths(lists, root);
  return new Map(lists.filter(isManual).map((l) => [l.id, paths.get(l.id) as string]));
}

/** Where a book moved into folder `path` belongs in Karakeep: an existing list, or new ones to make. */
export type FolderTarget = { listId: string } | { parentId: string | null; create: string[] };

/**
 * Resolves a folder under the root to its list. A folder no list has yet
 * names the lists to create, nested under the deepest existing one; a smart
 * list can be that parent but never the target, since nothing can be added
 * to it. Lists sharing a path resolve to the lowest id. Throws for the root
 * itself, a path outside it, or an empty segment.
 */
export function folderTarget(lists: KList[], root: string, path: string): FolderTarget {
  if (!path.startsWith(`${root}/`)) throw new Error(`folder ${path} is not below ${root}`);
  const segs = path.slice(root.length + 1).split("/");
  if (segs.some((s) => s.trim() === "")) throw new Error(`folder ${path} has an empty name`);
  const byPath = new Map<string, KList>();
  const paths = listPaths(lists, root);
  for (const l of [...lists].sort((a, b) => a.id.localeCompare(b.id))) {
    const p = paths.get(l.id) as string;
    if (!byPath.has(p)) byPath.set(p, l);
  }
  const exact = byPath.get(path);
  if (exact) {
    if (!isManual(exact)) throw new Error(`folder ${path} is a smart list; books cannot be added`);
    return { listId: exact.id };
  }
  for (let depth = segs.length - 1; depth > 0; depth--) {
    const parent = byPath.get([root, ...segs.slice(0, depth)].join("/"));
    if (parent) return { parentId: parent.id, create: segs.slice(depth).map((s) => s.trim()) };
  }
  return { parentId: null, create: segs.map((s) => s.trim()) };
}

/** True for the root folder and every folder below it. */
export function inTree(groupName: string | null | undefined, root: string): boolean {
  return !!groupName && (groupName === root || groupName.startsWith(`${root}/`));
}

/**
 * Which of a bookmark's lists its book is filed under; a book holds one folder.
 * A list the bookmark joined since the last choice wins, so adding it to a
 * list moves the book there. Otherwise the earlier choice stands while the
 * bookmark is still in that list, and a book the reader filed at the root
 * (listId null while in lists) stays there. Ties (first sight, or leaving the chosen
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
  if (prev && prev.listId === null) return { listId: null, known };
  if (prev?.listId && known.includes(prev.listId)) return { listId: prev.listId, known };
  return { listId: first(known), known };
}
