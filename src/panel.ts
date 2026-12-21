/**
 * The control panel: one page and a small JSON API to watch the bridge, change
 * its settings, preview a pass and start one. It has no login; whatever fronts
 * it decides who may reach it. What it guards against itself is another web
 * page driving it from the reader's browser (see `refuse`).
 */

import page from "./panel/page.html" with { type: "text" };
import type { Action } from "./planner";
import { errorMessage } from "./redact";
import {
  formatValue,
  isSettingName,
  normalise,
  resolveSettings,
  SETTING_NAMES,
  type Settings,
  SPECS,
  settingOptions,
} from "./settings";
import type { State } from "./state";
import { FILTER_HOLD_KEY, type FilterHold, MAX_ATTEMPTS, type SyncReport } from "./sync";

export interface PanelDeps {
  state: State;
  env: Record<string, string | undefined>;
  now: () => number;
  /** For "open in Karakeep" links. */
  karakeepUrl: string;
  /** Host names the panel answers to, besides the loopback ones. */
  hostnames: readonly string[];
  /** A pass is running or about to, in this process or another. */
  syncing: () => boolean;
  /** Starts a pass; `confirmQuery` also applies the removals held for that filter. */
  sync: (confirmQuery: string | null) => void;
  /** A dry run under `settings`; null when another pass kept the lock too long. */
  preview: (settings: Settings) => Promise<SyncReport | null>;
  bookmarkTitle: (id: string) => Promise<string | null>;
}

const CONFLICT_DAYS = 7;
// Failing items get their title from Karakeep; an outage must not turn one
// status request into hundreds of lookups.
const MAX_TITLE_LOOKUPS = 20;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface PreviewGroup {
  label: string;
  items: Array<{ title: string; detail: string | null }>;
}

export interface Preview {
  filter: SyncReport["filter"];
  onShelf: number;
  /** Books the pass would add to the shelf, those left for later passes included. */
  adds: number;
  /** Books it would take off; the held ones are not among them. */
  removes: number;
  /** Removals the filter would hold until confirmed. */
  heldRemovals: number;
  /** Uploads left for later passes. */
  deferred: number;
  groups: PreviewGroup[];
}

export function panelHandler(d: PanelDeps): (req: Request) => Promise<Response> {
  const names = new Set(d.hostnames.map((h) => h.toLowerCase()));
  const titles = new Map<string, string>();

  const current = () => resolveSettings(d.env, d.state.storedSettings());

  async function learnTitles(ids: Iterable<string>): Promise<void> {
    const missing = [...new Set(ids)].filter((id) => !titles.has(id)).slice(0, MAX_TITLE_LOOKUPS);
    await Promise.all(
      missing.map(async (id) => {
        const t = await d.bookmarkTitle(id).catch(() => null);
        if (t) titles.set(id, t);
      }),
    );
  }

  async function status() {
    const { state } = d;
    const links = state.links();
    const live = links.filter((l) => !l.tombstoned);
    const bookmarkOfNote = new Map(state.highlights().map((h) => [h.noteId, h.bookmarkId]));
    const errors = state.errors().map((e) => {
      const [kind, id] = splitKey(e.key);
      const bookmarkId = kind === "note" ? (bookmarkOfNote.get(id) ?? null) : id;
      return {
        key: e.key,
        bookmarkId,
        what: ERROR_LABELS[e.action] ?? e.action,
        message: e.message,
        at: e.at,
        // Only file uploads stop retrying on their own (see `runSync`).
        stopped: UPLOADS.has(e.action) && e.attempts >= MAX_ATTEMPTS,
      };
    });
    const unplaced = state.noteFailures().map((f) => ({
      key: `note:${f.noteId}`,
      bookmarkId: f.bookmarkId as string | null,
      what: "Highlight could not be placed in Karakeep",
      message: f.reason,
      at: f.at,
      stopped: true,
    }));
    const failures = [...errors, ...unplaced];
    const conflicts = state.conflicts(d.now() - CONFLICT_DAYS * 86_400_000);
    await learnTitles(
      [...failures, ...conflicts].flatMap((f) => (f.bookmarkId ? [f.bookmarkId] : [])),
    );
    const titled = <T extends { bookmarkId: string | null }>(f: T) => ({
      ...f,
      title: (f.bookmarkId && titles.get(f.bookmarkId)) || f.bookmarkId || "Unknown article",
    });
    const hold = state.getMeta(FILTER_HOLD_KEY);
    const r = current();
    const fallback = resolveSettings(d.env, {}).settings;
    return {
      now: d.now(),
      syncing: d.syncing(),
      karakeepUrl: d.karakeepUrl,
      books: live.length,
      covers: live.filter((l) => l.coverKey).length,
      highlights: state.highlights().length,
      lastRun: state.lastRun(),
      lastChange: state.lastRun(true),
      hold: hold ? (JSON.parse(hold) as FilterHold) : null,
      failures: failures.map(titled),
      conflicts: conflicts.map(titled),
      settings: SETTING_NAMES.map((name) => ({
        name,
        value: formatValue(r.settings[SPECS[name].field]),
        source: r.sources[name],
        /** What it goes back to without a stored value. */
        fallback: formatValue(fallback[SPECS[name].field]),
        options: settingOptions(name),
        help: SPECS[name].help,
      })),
      invalidSettings: r.invalid,
    };
  }

  /** Checks every value before storing any; null drops the stored value. */
  function checkSettings(body: Record<string, unknown>): Array<[string, string | null]> {
    return Object.entries(body).map(([name, value]) => {
      if (!isSettingName(name)) throw new BadRequest(`unknown setting '${name}'`);
      if (value === null) return [name, null];
      if (typeof value !== "string") throw new BadRequest(`${name}: expected text`);
      try {
        return [name, normalise(name, value)];
      } catch (e) {
        throw new BadRequest(`${name}: ${errorMessage(e)}`);
      }
    });
  }

  async function post(path: string, body: Record<string, unknown>): Promise<Response> {
    switch (path) {
      case "/api/settings": {
        for (const [name, value] of checkSettings(body)) {
          if (value === null) d.state.unsetSetting(name);
          else d.state.setSetting(name, value, d.now());
        }
        return json(await status());
      }
      case "/api/preview": {
        const stored = d.state.storedSettings();
        for (const [name, value] of checkSettings(body)) {
          if (value === null) delete stored[name];
          else stored[name] = value;
        }
        const report = await d.preview(resolveSettings(d.env, stored).settings);
        if (!report) return problem(409, "A sync is running. Try again when it is done.");
        for (const [id, t] of report.titles) titles.set(id, t);
        return json(previewOf(report));
      }
      case "/api/sync": {
        const q = body.confirmQuery ?? null;
        if (q !== null && typeof q !== "string")
          throw new BadRequest("confirmQuery: expected text");
        if (q !== null && q !== current().settings.syncQuery)
          return problem(409, "The filter changed since. Reload and check again.");
        d.sync(q);
        return json({ started: true }, 202);
      }
      case "/api/retry": {
        if (body.all === true) d.state.clearFailures(null);
        else if (typeof body.key === "string") d.state.clearFailure(body.key);
        else throw new BadRequest("expected a key, or all");
        d.sync(null);
        return json({ started: true }, 202);
      }
      default:
        return problem(404, "not found");
    }
  }

  return async (req) => {
    try {
      const refused = refuse(req, names);
      if (refused) return refused;
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path === "/") return html();
      if (req.method === "GET" && path === "/api/status") return json(await status());
      if (req.method === "POST") return await post(path, await readBody(req));
      return problem(404, "not found");
    } catch (e) {
      if (e instanceof BadRequest) return problem(400, e.message);
      return problem(502, errorMessage(e));
    }
  };
}

class BadRequest extends Error {}

/**
 * Turns away what another site's page can send. An unknown Host is a name some
 * page pointed at this server (DNS rebinding). A change needs a header that a
 * cross-site request cannot carry without a CORS preflight, which the panel
 * never grants, and an Origin that is the panel itself.
 */
function refuse(req: Request, names: ReadonlySet<string>): Response | null {
  const host = (req.headers.get("host") ?? "").toLowerCase();
  const name = host.replace(/:\d+$/, "");
  if (!LOOPBACK.has(name) && !names.has(name)) return problem(421, "unknown host name");
  if (req.method === "GET") return null;
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  if (
    req.headers.get("x-panel") !== "1" ||
    (site !== null && site !== "same-origin") ||
    (origin !== null && hostOf(origin) !== host)
  )
    return problem(403, "cross-site request refused");
  return null;
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new BadRequest("expected JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new BadRequest("expected a JSON object");
  return body as Record<string, unknown>;
}

const COMMON_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: COMMON_HEADERS });

const problem = (status: number, error: string) => json({ error }, status);

function html(): Response {
  const nonce = crypto.randomUUID();
  // Bun types every .html import as a bundle; `type: "text"` makes it the file's text.
  return new Response((page as unknown as string).replaceAll("__NONCE__", nonce), {
    headers: {
      ...COMMON_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "img-src data:",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
    },
  });
}

const splitKey = (key: string): [string, string] => {
  const i = key.indexOf(":");
  return [key.slice(0, i), key.slice(i + 1)];
};

const UPLOADS: ReadonlySet<string> = new Set(["upload", "replace", "cover"]);

const ERROR_LABELS: Record<string, string> = {
  upload: "Could not add the book",
  replace: "Could not rebuild the book",
  tombstone: "Could not take the book off the shelf",
  resurrect: "Could not bring the book back",
  archive: "Could not archive in Karakeep",
  "create-highlight": "Could not send a highlight",
  "delete-highlight": "Could not remove a highlight",
  cover: "Could not add the cover",
  folder: "Could not move the book",
  "list-move": "Could not move the link to its list",
  tags: "Could not update the tags",
};

/** Heading and detail of a planned action; null for changes only the bridge's records see. */
function explain(a: Action): [label: string, detail: string | null] | null {
  switch (a.kind) {
    case "upload":
      return ["New on the shelf", null];
    case "replace":
      return ["Rebuilt with the latest text", null];
    case "resurrect":
      return ["Back on the shelf", null];
    case "tombstone":
      if (!a.pushDelete) return null;
      return a.filtered
        ? ["Off the shelf: outside the filter", null]
        : ["Off the shelf: archived or finished", null];
    case "archive":
      return [
        "Archived in Karakeep",
        a.reason === "finished" ? "finished in Readest" : "deleted in Readest",
      ];
    case "create-highlight":
      return ["Highlights sent to Karakeep", a.note.text];
    case "delete-highlight":
      return ["Highlights removed from Karakeep", null];
    case "cover":
      return ["New cover", null];
    case "folder":
      if (!a.push) return null;
      return [
        "Moved to another folder in Readest",
        a.conflict ? `${a.groupName} (you had put it in ${a.conflict})` : a.groupName,
      ];
    case "list-move":
      return ["Moved to another list in Karakeep", a.groupName];
    case "tags":
      if (!a.push && !a.attach && !a.detach) return null;
      return ["Tags updated", a.tags.join(", ") || "no tags"];
  }
}

export function previewOf(r: SyncReport): Preview {
  const groups = new Map<string, PreviewGroup>();
  let adds = 0;
  let removes = 0;
  for (const a of r.planned) {
    if (a.kind === "upload" || a.kind === "resurrect") adds++;
    if (a.kind === "tombstone" && a.pushDelete) {
      if (a.filtered && r.filterHeld) continue;
      removes++;
    }
    const e = explain(a);
    if (!e) continue;
    const [label, detail] = e;
    const g = groups.get(label) ?? { label, items: [] };
    groups.set(label, g);
    const id = "bookmarkId" in a ? a.bookmarkId : null;
    g.items.push({ title: (id && r.titles.get(id)) ?? id ?? "A highlight", detail });
  }
  return {
    filter: r.filter,
    onShelf: r.onShelf,
    adds,
    removes,
    heldRemovals: r.filterHeld?.removals ?? 0,
    deferred: r.deferred,
    groups: [...groups.values()],
  };
}
