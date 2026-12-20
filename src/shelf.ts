/**
 * A Readest shelf (a `bookshelf` replica row) that shows the bridge's folder and
 * every folder under it, so the articles are one tap away on every device.
 * Row and definition shapes: Readest `services/bookshelves/replica.ts` and
 * `definitions.ts` (`createBookshelf`); the server merges fields per key by HLC.
 */

const DEVICE = "karakeep-readest";
// Readest places built-in shelves at recent 0, audiobooks 256, podcasts 512,
// default (the main library) 1024; 768 puts this one just above the library.
const POSITION = 768;

interface Envelope<T> {
  v: T;
  t: string;
  s: string;
}

interface Rule {
  type: "rule";
  field: string;
  kind: "text";
  operator: "equals" | "startsWith";
  value: string;
}

export interface ShelfDefinition {
  id: string;
  name: string;
  enabled: boolean;
  layout: "carousel" | "grid" | "list";
  hideCovers: boolean;
  coverFit: "crop" | "fit";
  skeuomorphicCovers: boolean;
  filters: { type: "group"; match: "all" | "any"; children: Rule[] };
  useGlobalGrouping: boolean;
  groupBy: "group";
  useGlobalSort: boolean;
  sort: { by: "updated"; ascending: boolean; thenBy: "none"; thenAscending: boolean };
  exclusive: boolean;
  includeExclusiveBooks: boolean;
}

/** A pulled row; only the parts the bridge reads. */
export interface ShelfRow {
  replica_id: string;
  deleted_at_ts: string | null;
  reincarnation: string | null;
  updated_at_ts: string;
  fields_jsonb: { definition?: { v?: { id?: unknown; name?: unknown }; t?: string; s?: string } };
}

export interface NewShelfRow {
  user_id: string;
  kind: "bookshelf";
  replica_id: string;
  fields_jsonb: { definition: Envelope<ShelfDefinition>; position: Envelope<number> };
  manifest_jsonb: null;
  deleted_at_ts: null;
  reincarnation: null;
  updated_at_ts: string;
  schema_version: 1;
}

export type ShelfPlan = { action: "exists"; id: string } | { action: "create"; row: NewShelfRow };

/** Readest's hybrid logical clock: `<ms, 13 hex>-<counter, 8 hex>-<device>`. */
export const hlc = (ms: number): string =>
  `${ms.toString(16).padStart(13, "0")}-00000000-${DEVICE}`;

const norm = (s: string) => s.normalize("NFKC").toLocaleLowerCase();

// Readest's client reading of a replica row (`libs/replicaInterpret.ts`).
const alive = (r: ShelfRow) =>
  !r.deleted_at_ts || (r.reincarnation !== null && r.updated_at_ts >= r.deleted_at_ts);

/**
 * The shelf to create, unless a live shelf with the folder's name already
 * exists. An existing one is never rewritten: the reader may have tuned it.
 */
export function planShelf(
  rows: ShelfRow[],
  o: { groupName: string; userId: string; now: number; newId: () => string },
): ShelfPlan {
  const found = rows.find((r) => {
    const name = r.fields_jsonb.definition?.v?.name;
    return alive(r) && typeof name === "string" && norm(name.trim()) === norm(o.groupName);
  });
  if (found) return { action: "exists", id: found.replica_id };

  const id = o.newId();
  const t = hlc(o.now);
  const rule = (operator: Rule["operator"], value: string): Rule => ({
    type: "rule",
    field: "group",
    kind: "text",
    operator,
    value,
  });
  const definition: ShelfDefinition = {
    id,
    name: o.groupName,
    enabled: true,
    layout: "carousel",
    hideCovers: false,
    coverFit: "crop",
    skeuomorphicCovers: false,
    // `equals` plus `startsWith "<name>/"`, so a sibling folder that merely
    // shares the prefix ("KarakeepOld") stays off the shelf.
    filters: {
      type: "group",
      match: "any",
      children: [rule("equals", o.groupName), rule("startsWith", `${o.groupName}/`)],
    },
    useGlobalGrouping: true,
    groupBy: "group",
    useGlobalSort: true,
    sort: { by: "updated", ascending: false, thenBy: "none", thenAscending: true },
    // Not exclusive: the books stay in the main library too.
    exclusive: false,
    includeExclusiveBooks: false,
  };
  return {
    action: "create",
    row: {
      user_id: o.userId,
      kind: "bookshelf",
      replica_id: id,
      fields_jsonb: {
        definition: { v: definition, t, s: DEVICE },
        position: { v: POSITION, t, s: DEVICE },
      },
      manifest_jsonb: null,
      deleted_at_ts: null,
      reincarnation: null,
      updated_at_ts: t,
      schema_version: 1,
    },
  };
}

/** Whether a book in `groupName` shows on the shelf, read the way Readest evaluates it. */
export function shelfMatches(row: NewShelfRow, groupName: string | null | undefined): boolean {
  if (!groupName) return false;
  const g = norm(groupName);
  return row.fields_jsonb.definition.v.filters.children.some((r) =>
    r.operator === "equals" ? g === norm(r.value) : g.startsWith(norm(r.value)),
  );
}
