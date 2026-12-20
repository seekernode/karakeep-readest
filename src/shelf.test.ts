import { describe, expect, test } from "bun:test";
import { hlc, planShelf, type ShelfRow, shelfMatches } from "./shelf";

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const ID = "3b0c9a52-6f43-4c1e-9d7a-2a1f0d4e5c6b";
const opts = { groupName: "Karakeep", userId: "u1", now: NOW, newId: () => ID };

const live = (name: string, extra: Partial<ShelfRow> = {}): ShelfRow => ({
  replica_id: "0f8e5c1a-2b3d-4e5f-8a9b-0c1d2e3f4a5b",
  deleted_at_ts: null,
  reincarnation: null,
  updated_at_ts: hlc(NOW - 1000),
  fields_jsonb: { definition: { v: { id: "x", name }, t: hlc(NOW - 1000), s: "d" } },
  ...extra,
});

describe("hlc", () => {
  test("is 13 hex ms, 8 hex counter and the device, so it sorts by time", () => {
    expect(hlc(NOW)).toMatch(/^[0-9a-f]{13}-00000000-karakeep-readest$/);
    expect(hlc(NOW) < hlc(NOW + 1)).toBe(true);
  });
});

describe("planShelf", () => {
  test("creates a shelf for the folder and everything under it", () => {
    const plan = planShelf([], opts);
    expect(plan.action).toBe("create");
    if (plan.action !== "create") return;
    const { row } = plan;
    expect(row).toMatchObject({
      user_id: "u1",
      kind: "bookshelf",
      replica_id: ID,
      manifest_jsonb: null,
      reincarnation: null,
      deleted_at_ts: null,
      schema_version: 1,
      updated_at_ts: hlc(NOW),
    });
    const def = row.fields_jsonb.definition.v;
    expect(def.id).toBe(ID);
    expect(def.name).toBe("Karakeep");
    expect(def.exclusive).toBe(false);
    expect(def.filters).toEqual({
      type: "group",
      match: "any",
      children: [
        { type: "rule", field: "group", kind: "text", operator: "equals", value: "Karakeep" },
        { type: "rule", field: "group", kind: "text", operator: "startsWith", value: "Karakeep/" },
      ],
    });
    // Between the built-in podcasts (512) and main library (1024) shelves.
    expect(row.fields_jsonb.position.v).toBe(768);
  });

  test("leaves an existing shelf of that name alone, whatever the reader changed on it", () => {
    expect(planShelf([live(" karakeep ")], opts)).toEqual({
      action: "exists",
      id: "0f8e5c1a-2b3d-4e5f-8a9b-0c1d2e3f4a5b",
    });
  });

  test("a deleted shelf of that name does not count, so it is made again", () => {
    const gone = live("Karakeep", { deleted_at_ts: hlc(NOW - 500) });
    expect(planShelf([gone], opts).action).toBe("create");
  });

  test("a shelf revived after its deletion counts", () => {
    const back = live("Karakeep", {
      deleted_at_ts: hlc(NOW - 500),
      reincarnation: "r1",
      updated_at_ts: hlc(NOW - 100),
    });
    expect(planShelf([back], opts).action).toBe("exists");
  });

  test("shelves with other names are not the folder's shelf", () => {
    expect(planShelf([live("Karakeep old"), live("Reading")], opts).action).toBe("create");
  });
});

describe("shelfMatches", () => {
  const plan = planShelf([], opts);
  if (plan.action !== "create") throw new Error("expected create");
  const match = (groupName: string | null) => shelfMatches(plan.row, groupName);

  test("takes the folder and its subfolders, case-insensitively like Readest", () => {
    expect(match("Karakeep")).toBe(true);
    expect(match("Karakeep/Tech/Rust")).toBe(true);
    expect(match("karakeep/tech")).toBe(true);
  });

  test("not a folder that only starts with the same letters, nor other books", () => {
    expect(match("Karakeeper")).toBe(false);
    expect(match("Books")).toBe(false);
    expect(match(null)).toBe(false);
  });
});
