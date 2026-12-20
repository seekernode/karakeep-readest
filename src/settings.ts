/**
 * Feature switches. Each setting has a built-in default, an optional env value
 * (`KR_<NAME>` upper-cased) that replaces it, and an optional value stored in
 * the state database (`settings set`) that replaces both. Stored values are
 * read at the start of every pass, so a change applies to the next sync with
 * no restart.
 */

import type { FolderMode, TagMode } from "./planner";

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
  /** Karakeep tags as Readest book tags: off, or Karakeep to Readest. */
  tags: TagMode;
  /** Tags a person attached in Karakeep are mirrored. */
  tagsHuman: boolean;
  /** Tags Karakeep's AI attached are mirrored. */
  tagsAi: boolean;
  /** Every list a bookmark is in becomes a `list:<path>` tag. */
  tagsLists: boolean;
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

const TAG_MODES: readonly TagMode[] = ["off", "one-way"];

function tagMode(raw: string): TagMode {
  const v = raw.trim().toLowerCase();
  if ((TAG_MODES as readonly string[]).includes(v)) return v as TagMode;
  throw new Error(`expected ${TAG_MODES.join(", ")}, got '${raw}'`);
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
    default: true,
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
    help: "Karakeep tags as Readest book tags: off or one-way",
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
} as const;

export const SETTING_NAMES = Object.keys(SPECS) as SettingName[];

export const envKey = (name: SettingName) => `KR_${name.toUpperCase()}`;

export function isSettingName(name: string): name is SettingName {
  return Object.hasOwn(SPECS, name);
}

/** Checks a value for `name`, returning it normalised; throws when it is not valid. */
export function normalise(name: SettingName, raw: string): string {
  const v = (SPECS[name].parse as (r: string) => unknown)(raw);
  return typeof v === "boolean" ? (v ? "on" : "off") : String(v);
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
  return typeof v === "boolean" ? (v ? "on" : "off") : String(v);
}
