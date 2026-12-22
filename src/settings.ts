/**
 * Feature switches. Each setting has a built-in default, an optional env value
 * (`KR_<NAME>` upper-cased) that replaces it, and an optional value stored in
 * the state database (`settings set`) that replaces both. Stored values are
 * read at the start of every pass, so a change applies to the next sync with
 * no restart.
 */

import type { FolderMode } from "./planner";
import type { TagMode } from "./tags";

export interface Settings {
  /** Unarchived Karakeep articles become books, and leave when archived there. */
  articles: boolean;
  /** Finishing or deleting a book in Readest archives its bookmark. */
  archiveOnFinish: boolean;
  /** Readest highlights are added to the Karakeep bookmark. */
  highlightsToKarakeep: boolean;
  /** Every book gets the article's preview image (or a title cover). */
  covers: boolean;
  /** `serve` turns authorised webhook calls into syncs. */
  webhook: boolean;
  /** Karakeep lists as Readest folders: off, Karakeep to Readest only, or both ways. */
  folders: FolderMode;
  /** Karakeep tags as Readest book tags: off, Karakeep to Readest only, or both ways. */
  tags: TagMode;
  /** Tags a person attached in Karakeep are mirrored. */
  tagsHuman: boolean;
  /** Tags Karakeep's AI attached are mirrored. */
  tagsAi: boolean;
  /** Every list a bookmark is in becomes a `list:<path>` tag. */
  tagsLists: boolean;
  /** Which unarchived bookmarks become books, in Karakeep's search syntax; `*` for all. */
  syncQuery: string;
  /** A bookmark with this tag syncs whatever the query and the excluded domains say. */
  overrideTag: string;
  /** Hosts (and their subdomains) whose bookmarks never sync without the override tag. */
  excludeDomains: string[];
}

export type SettingName = keyof typeof SPECS;
export type SettingSource = "default" | "env" | "stored";

interface Spec<K extends keyof Settings> {
  field: K;
  default: Settings[K];
  parse: (raw: string) => Settings[K];
  help: string;
}

function bool(raw: string): boolean {
  const v = raw.trim().toLowerCase();
  if (["on", "true", "1", "yes"].includes(v)) return true;
  if (["off", "false", "0", "no"].includes(v)) return false;
  throw new Error(`expected on or off, got '${raw}'`);
}

const FOLDER_MODES: readonly FolderMode[] = ["off", "one-way", "two-way"];

function folderMode(raw: string): FolderMode {
  const v = raw.trim().toLowerCase();
  if ((FOLDER_MODES as readonly string[]).includes(v)) return v as FolderMode;
  throw new Error(`expected ${FOLDER_MODES.join(", ")}, got '${raw}'`);
}

const TAG_MODES: readonly TagMode[] = ["off", "one-way", "two-way"];

function tagMode(raw: string): TagMode {
  const v = raw.trim().toLowerCase();
  if ((TAG_MODES as readonly string[]).includes(v)) return v as TagMode;
  throw new Error(`expected ${TAG_MODES.join(", ")}, got '${raw}'`);
}

function text(raw: string): string {
  const v = raw.trim();
  if (!v) throw new Error("expected a value, got nothing");
  return v;
}

function tagName(raw: string): string {
  const v = text(raw).replace(/^#/, "");
  if (/\s/.test(v)) throw new Error(`a tag name without spaces, got '${raw}'`);
  return v;
}

/** Comma- or space-separated hosts, lower-cased; `none` for an empty list. */
function domains(raw: string): string[] {
  const v = raw.trim().toLowerCase();
  if (v === "none") return [];
  const out = v.split(/[\s,]+/).filter(Boolean);
  for (const d of out)
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) throw new Error(`'${d}' is not a host name`);
  if (!out.length) throw new Error("expected host names or none");
  return [...new Set(out)];
}

const spec = <K extends keyof Settings>(s: Spec<K>) => s;

/** Keyed by the setting's public name, the one `settings set` and the env use. */
export const SPECS = {
  articles: spec({
    field: "articles",
    default: true,
    parse: bool,
    help: "unarchived articles become books; archiving in Karakeep removes them",
  }),
  archive_on_finish: spec({
    field: "archiveOnFinish",
    default: false,
    parse: bool,
    help: "finishing or deleting a book in Readest archives the bookmark",
  }),
  highlights_to_karakeep: spec({
    field: "highlightsToKarakeep",
    default: true,
    parse: bool,
    help: "Readest highlights are added to the Karakeep bookmark",
  }),
  covers: spec({
    field: "covers",
    default: true,
    parse: bool,
    help: "books get the article's preview image as their cover",
  }),
  webhook: spec({
    field: "webhook",
    default: true,
    parse: bool,
    help: "the webhook listener triggers syncs",
  }),
  folders: spec({
    field: "folders",
    default: "two-way" as FolderMode,
    parse: folderMode,
    help: "Karakeep lists as Readest folders: off, one-way or two-way",
  }),
  tags: spec({
    field: "tags",
    default: "one-way" as TagMode,
    parse: tagMode,
    help: "Karakeep tags as Readest book tags: off, one-way or two-way",
  }),
  tags_human: spec({
    field: "tagsHuman",
    default: true,
    parse: bool,
    help: "mirror tags a person attached in Karakeep",
  }),
  tags_ai: spec({
    field: "tagsAi",
    default: true,
    parse: bool,
    help: "mirror tags Karakeep's AI attached",
  }),
  tags_lists: spec({
    field: "tagsLists",
    default: true,
    parse: bool,
    help: "tag each book list:<path> for every Karakeep list it is in",
  }),
  sync_query: spec({
    field: "syncQuery",
    default: "#article or #to-readest",
    parse: text,
    help: "which unarchived bookmarks sync, in Karakeep search syntax; * for all",
  }),
  override_tag: spec({
    field: "overrideTag",
    default: "to-readest",
    parse: tagName,
    help: "a bookmark with this tag always syncs, even from an excluded domain",
  }),
  exclude_domains: spec({
    field: "excludeDomains",
    default: ["x.com", "twitter.com", "github.com", "youtube.com", "youtu.be"],
    parse: domains,
    help: "hosts whose bookmarks never sync without the override tag; none for no hosts",
  }),
} as const;

export const SETTING_NAMES = Object.keys(SPECS) as SettingName[];

export const envKey = (name: SettingName) => `KR_${name.toUpperCase()}`;

/** The values a setting can take; null when it is free text. */
export function settingOptions(name: SettingName): readonly string[] | null {
  if (name === "folders") return FOLDER_MODES;
  if (name === "tags") return TAG_MODES;
  return typeof SPECS[name].default === "boolean" ? ["on", "off"] : null;
}

export function isSettingName(name: string): name is SettingName {
  return Object.hasOwn(SPECS, name);
}

/** Checks a value for `name`, returning it normalised; throws when it is not valid. */
export function normalise(name: SettingName, raw: string): string {
  return formatValue((SPECS[name].parse as (r: string) => unknown)(raw));
}

export interface Resolved {
  settings: Settings;
  sources: Record<SettingName, SettingSource>;
  /** Stored values that no longer parse; they are ignored and the env/default wins. */
  invalid: Array<{ name: string; value: string; message: string }>;
}

type Env = Record<string, string | undefined>;

/**
 * Effective settings. A bad env value is a configuration error and throws; a
 * bad stored value is skipped and reported, so one bad row never stops syncing.
 */
export function resolveSettings(env: Env, stored: Record<string, string>): Resolved {
  const settings = {} as Record<keyof Settings, unknown>;
  const sources = {} as Record<SettingName, SettingSource>;
  const invalid: Resolved["invalid"] = [];
  for (const name of SETTING_NAMES) {
    const s = SPECS[name] as Spec<keyof Settings>;
    let value: unknown = s.default;
    let source: SettingSource = "default";
    const fromEnv = env[envKey(name)]?.trim();
    if (fromEnv) {
      try {
        value = s.parse(fromEnv);
      } catch (e) {
        throw new Error(`${envKey(name)}: ${(e as Error).message}`);
      }
      source = "env";
    }
    const fromDb = stored[name];
    if (fromDb !== undefined) {
      try {
        value = s.parse(fromDb);
        source = "stored";
      } catch (e) {
        invalid.push({ name, value: fromDb, message: (e as Error).message });
      }
    }
    settings[s.field] = value;
    sources[name] = source;
  }
  for (const [name, value] of Object.entries(stored))
    if (!isSettingName(name)) invalid.push({ name, value, message: "unknown setting" });
  return { settings: settings as unknown as Settings, sources, invalid };
}

export const DEFAULT_SETTINGS: Settings = resolveSettings({}, {}).settings;

export function formatValue(v: unknown): string {
  if (typeof v === "boolean") return v ? "on" : "off";
  if (Array.isArray(v)) return v.length ? v.join(",") : "none";
  return String(v);
}
