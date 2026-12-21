#!/usr/bin/env bun
import { bookTitle } from "./article";
import { type Config, loadConfig } from "./config";
import { httpImageFetcher } from "./images";
import { httpKarakeep } from "./karakeep";
import { PassLock } from "./lock";
import { panelHandler } from "./panel";
import { httpReadest } from "./readest";
import { rebuild } from "./rebuild";
import { errorMessage } from "./redact";
import { SyncTrigger, webhookHandler } from "./serve";
import {
  envKey,
  formatValue,
  isSettingName,
  normalise,
  resolveSettings,
  SETTING_NAMES,
  type Settings,
  SPECS,
} from "./settings";
import { planShelf, shelfMatches } from "./shelf";
import { processAlive, State } from "./state";
import { FILTER_HOLD_KEY, type FilterHold, runSync, type SyncDeps, type SyncReport } from "./sync";

const USAGE = `karakeep-readest <command> [--dry-run]

  sync [--confirm-filter]  run one reconcile pass; --confirm-filter applies a held filter change
  serve                    listen for Karakeep webhooks, and serve the control panel if PANEL_PORT is set
  status                   linked items, failures, last run
  resync <bookmarkId|--all>  forget recorded failures so the next sync retries them
  rebuild                  recreate the state DB from both servers
  doctor                   check connectivity and credentials
  shelf                    add a Readest shelf showing the folder and its subfolders (once)
  settings                 show every feature switch, its value and where it comes from
  settings set <name> <value>  store a value; the next sync follows it
  settings unset <name>    drop the stored value, back to the env or the default

Configuration comes from the environment; see .env.example.
`;

// A pass that holds the lock longer than this is assumed dead.
const LOCK_STALE_MS = 30 * 60 * 1000;

// How long a panel preview waits for a scheduled pass to finish.
const PREVIEW_WAIT_MS = 60_000;

const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);

/** The effective settings for this moment; stored values that no longer parse are logged. */
function currentSettings(state: State): Settings {
  const r = resolveSettings(process.env, state.storedSettings());
  for (const i of r.invalid) log(`ignoring stored setting ${i.name}=${i.value}: ${i.message}`);
  return r.settings;
}

function deps(cfg: Config, state: State): SyncDeps {
  return {
    karakeep: httpKarakeep(cfg.karakeepUrl, cfg.karakeepApiKey),
    readest: httpReadest(cfg.readestUrl, {
      authUrl: cfg.readestAuthUrl,
      anonKey: cfg.readestAnonKey,
      email: cfg.readestEmail,
      password: cfg.readestPassword,
    }),
    state,
    fetchImage: httpImageFetcher(),
    now: Date.now,
    log,
    groupName: cfg.groupName,
    maxUploads: cfg.maxUploadsPerRun,
    settings: () => currentSettings(state),
  };
}

function summarize(r: SyncReport): string {
  const counts = new Map<string, number>();
  for (const a of r.planned) counts.set(a.kind, (counts.get(a.kind) ?? 0) + 1);
  const planned = [...counts].map(([k, n]) => `${k}=${n}`).join(" ") || "nothing to do";
  const filter = r.filterHeld ? ` filter-held=${r.filterHeld.removals}` : "";
  return `${planned}; done=${r.done} failed=${r.failed.length} deferred=${r.deferred} held=${r.held}${filter}`;
}

const passLock = (state: State) =>
  new PassLock(state, {
    pid: process.pid,
    staleMs: LOCK_STALE_MS,
    alive: processAlive,
    now: Date.now,
  });

/** One sync under the run lock; false when another pass holds it. */
async function lockedSync(
  d: SyncDeps,
  lock: PassLock,
  opts: { dryRun?: boolean; confirmFilter?: boolean | string } = {},
): Promise<boolean> {
  const ran = await lock.run(() => recordedSync(d, opts));
  if (!ran) log("another sync is running; skipped");
  return ran !== null;
}

async function recordedSync(
  d: SyncDeps,
  opts: { dryRun?: boolean; confirmFilter?: boolean | string },
): Promise<void> {
  const { state } = d;
  const dryRun = opts.dryRun ?? false;
  const run = state.startRun(Date.now(), dryRun);
  try {
    const report = await runSync(d, opts);
    const summary = summarize(report);
    state.finishRun(run, Date.now(), report.done, report.failed.length, summary);
    log(`${dryRun ? "dry run: " : ""}${summary}`);
  } catch (e) {
    state.finishRun(run, Date.now(), 0, 1, `pass failed: ${errorMessage(e)}`);
    throw e;
  }
}

const CONFLICT_DAYS = 7;

function status(state: State): void {
  const links = state.links();
  const live = links.filter((l) => !l.tombstoned).length;
  const covered = links.filter((l) => !l.tombstoned && l.coverKey).length;
  const filtered = links.filter((l) => l.tombstoned && l.filtered).length;
  const out: string[] = [
    `books: ${live} on the shelf, ${links.length - live} removed (${filtered} by the sync filter)`,
    `covers: ${covered} of ${live} books on the shelf`,
    `highlights sent to Karakeep: ${state.highlights().length}`,
  ];
  const r = resolveSettings(process.env, state.storedSettings());
  const off = SETTING_NAMES.filter((n) => {
    const v = r.settings[SPECS[n].field];
    return v === false || v === "off";
  });
  out.push(`modules off: ${off.length ? off.join(", ") : "none"}`);
  out.push(`folders: ${r.settings.folders}`);
  out.push(
    `sync filter: ${r.settings.syncQuery} (always: #${r.settings.overrideTag}; excluded hosts: ${formatValue(r.settings.excludeDomains)})`,
  );
  const hold = state.getMeta(FILTER_HOLD_KEY);
  if (hold) {
    const h = JSON.parse(hold) as FilterHold;
    out.push(
      `  HELD ${new Date(h.at).toISOString()}: '${h.query}' would remove ${h.removals} of ${h.onShelf} books; run sync --confirm-filter to apply`,
    );
  }
  for (const i of r.invalid)
    out.push(`  ignored stored setting ${i.name}=${i.value}: ${i.message}`);
  const last = state.lastRun();
  out.push(
    last
      ? `last sync: ${new Date(last.startedAt).toISOString()} ${last.finishedAt ? "" : "(unfinished) "}${last.summary}`
      : "last sync: never",
  );
  const failures = state.noteFailures();
  out.push(`highlights that could not be placed: ${failures.length}`);
  for (const f of failures) out.push(`  note ${f.noteId} on ${f.bookmarkId}: ${f.reason}`);
  const conflicts = state.conflicts(Date.now() - CONFLICT_DAYS * 86_400_000);
  out.push(
    `folder conflicts in the last ${CONFLICT_DAYS} days (Karakeep won): ${conflicts.length}`,
  );
  for (const c of conflicts)
    out.push(
      `  ${new Date(c.at).toISOString()} ${c.bookmarkId}: Readest had ${c.readest}, kept ${c.karakeep}`,
    );
  const errors = state.errors();
  out.push(`items with errors: ${errors.length}`);
  for (const e of errors) out.push(`  ${e.key} ${e.action} x${e.attempts}: ${e.message}`);
  process.stdout.write(`${out.join("\n")}\n`);
}

async function doctor(): Promise<boolean> {
  let ok = true;
  const check = async (
    name: string,
    fn: () => Promise<string | undefined> | string | undefined,
  ) => {
    try {
      const note = await fn();
      process.stdout.write(`ok    ${name}${note ? ` (${note})` : ""}\n`);
    } catch (e) {
      ok = false;
      process.stdout.write(`FAIL  ${name}: ${errorMessage(e)}\n`);
    }
  };
  let cfg: Config | null = null;
  await check("configuration", () => {
    cfg = loadConfig();
    return undefined;
  });
  if (!cfg) return false;
  const c: Config = cfg;
  const d = deps(c, new State(c.stateDb));
  await check("karakeep: reachable, API key accepted", () =>
    d.karakeep.ping().then(() => undefined),
  );
  await check("readest: reachable, sign-in works", () => d.readest.ping().then(() => undefined));
  await check("state database: writable", () => {
    d.state.db.exec("BEGIN IMMEDIATE; ROLLBACK;");
    return c.stateDb;
  });
  await check("settings", () => {
    const r = resolveSettings(process.env, d.state.storedSettings());
    if (r.invalid.length)
      throw new Error(r.invalid.map((i) => `${i.name}=${i.value}: ${i.message}`).join("; "));
    return undefined;
  });
  await check("webhook secret", () => {
    if (!c.webhookSecret)
      throw new Error("WEBHOOK_SECRET is not set; `serve` will refuse to start");
    if (c.webhookSecret.length < 24)
      throw new Error("WEBHOOK_SECRET is shorter than 24 characters");
    return undefined;
  });
  d.state.close();
  return ok;
}

function serve(cfg: Config): void {
  if (!cfg.webhookSecret) throw new Error("WEBHOOK_SECRET must be set to serve webhooks");
  const d = deps(cfg, new State(cfg.stateDb));
  const lock = passLock(d.state);
  // The filter whose held removals the reader confirmed, for the next pass only.
  let confirmed: string | null = null;
  const trigger = new SyncTrigger(
    async () => {
      const confirmFilter = confirmed ?? undefined;
      confirmed = null;
      const ran = await lockedSync(d, lock, { confirmFilter });
      // Never started: the retry still owes the reader their confirmation.
      if (!ran) confirmed ??= confirmFilter ?? null;
      return ran;
    },
    3_000,
    30_000,
    (e) => log(`sync failed: ${errorMessage(e)}`),
  );
  const handle = webhookHandler(
    cfg.webhookSecret,
    () => trigger.fire(),
    () => currentSettings(d.state).webhook,
  );
  const server = Bun.serve({
    hostname: cfg.listenHost,
    port: cfg.listenPort,
    fetch: handle,
  });
  log(`listening on ${server.hostname}:${server.port}`);
  if (cfg.panelPort === null) return;

  const panel = Bun.serve({
    hostname: cfg.panelHost,
    port: cfg.panelPort,
    // A preview reads both servers whole, which outlasts Bun's 10 s default.
    idleTimeout: 255,
    maxRequestBodySize: 64 * 1024,
    fetch: panelHandler({
      state: d.state,
      env: process.env,
      now: Date.now,
      karakeepUrl: cfg.karakeepUrl,
      hostnames: cfg.panelHostnames,
      syncing: () => trigger.busy || lock.heldElsewhere(),
      sync: (confirmQuery) => {
        if (confirmQuery !== null) confirmed = confirmQuery;
        trigger.fire(0);
      },
      preview: async (settings) => {
        const quiet = { ...d, settings: () => settings, log: () => {} };
        const ran = await lock.run(() => runSync(quiet, { dryRun: true }), PREVIEW_WAIT_MS);
        return ran?.value ?? null;
      },
      bookmarkTitle: async (id) => {
        const b = await d.karakeep.getBookmark(id);
        return b && bookTitle(b);
      },
    }),
  });
  log(`panel on ${panel.hostname}:${panel.port}`);
}

function settingsCommand(args: string[]): number {
  const [verb, name, value] = args;
  const state = new State(loadConfig().stateDb);
  try {
    if (verb === undefined) {
      const r = resolveSettings(process.env, state.storedSettings());
      for (const n of SETTING_NAMES) {
        const v = formatValue(r.settings[SPECS[n].field]);
        process.stdout.write(
          `${n.padEnd(24)} ${v.padEnd(4)} ${r.sources[n].padEnd(8)} ${SPECS[n].help}\n`,
        );
      }
      for (const i of r.invalid)
        process.stdout.write(`ignored stored setting ${i.name}=${i.value}: ${i.message}\n`);
      return 0;
    }
    if ((verb === "set" && value !== undefined) || (verb === "unset" && name !== undefined)) {
      if (!name || !isSettingName(name)) {
        process.stderr.write(`unknown setting '${name}'; one of: ${SETTING_NAMES.join(", ")}\n`);
        return 2;
      }
      if (verb === "set") {
        state.setSetting(name, normalise(name, value as string), Date.now());
        log(`${name} = ${normalise(name, value as string)} (stored; overrides ${envKey(name)})`);
      } else {
        log(state.unsetSetting(name) ? `${name}: stored value dropped` : `${name}: nothing stored`);
      }
      return 0;
    }
    process.stderr.write("usage: karakeep-readest settings [set <name> <value> | unset <name>]\n");
    return 2;
  } finally {
    state.close();
  }
}

/** Creates the folder's shelf unless a live one with its name exists; never edits one. */
async function shelf(cfg: Config, dryRun: boolean): Promise<void> {
  const readest = httpReadest(cfg.readestUrl, {
    authUrl: cfg.readestAuthUrl,
    anonKey: cfg.readestAnonKey,
    email: cfg.readestEmail,
    password: cfg.readestPassword,
  });
  const plan = planShelf(await readest.pullShelves(), {
    groupName: cfg.groupName,
    userId: await readest.userId(),
    now: Date.now(),
    newId: () => crypto.randomUUID(),
  });
  if (plan.action === "exists") {
    log(`shelf '${cfg.groupName}' already exists (${plan.id}); left as it is`);
    return;
  }
  const books = (await readest.pullBooks()).filter(
    (b) => !b.deletedAt && shelfMatches(plan.row, b.groupName),
  );
  if (dryRun) {
    log(`would create shelf '${cfg.groupName}' (${books.length} books on it)`);
    return;
  }
  await readest.pushShelf(plan.row);
  log(`created shelf '${cfg.groupName}' (${plan.row.replica_id}, ${books.length} books on it)`);
}

async function main(argv: string[]): Promise<number> {
  const dryRun = argv.includes("--dry-run");
  const confirmFilter = argv.includes("--confirm-filter");
  const args = argv.filter((a) => a !== "--dry-run" && a !== "--confirm-filter");
  const [command, arg] = args;
  switch (command) {
    case "sync": {
      const cfg = loadConfig();
      const state = new State(cfg.stateDb);
      try {
        await lockedSync(deps(cfg, state), passLock(state), { dryRun, confirmFilter });
      } finally {
        state.close();
      }
      return 0;
    }
    case "status": {
      const state = new State(loadConfig().stateDb);
      status(state);
      state.close();
      return 0;
    }
    case "resync": {
      if (!arg) {
        process.stderr.write("usage: karakeep-readest resync <bookmarkId|--all>\n");
        return 2;
      }
      const state = new State(loadConfig().stateDb);
      const n = state.clearFailures(arg === "--all" ? null : arg);
      state.close();
      log(`cleared ${n} recorded failures; the next sync retries them`);
      return 0;
    }
    case "rebuild": {
      const cfg = loadConfig();
      const state = new State(cfg.stateDb);
      try {
        await rebuild(deps(cfg, state), { dryRun });
      } finally {
        state.close();
      }
      return 0;
    }
    case "doctor":
      return (await doctor()) ? 0 : 1;
    case "shelf":
      await shelf(loadConfig(), dryRun);
      return 0;
    case "settings":
      return settingsCommand(args.slice(1));
    case "serve":
      serve(loadConfig());
      return -1;
    case undefined:
    case "help":
    case "--help":
      process.stdout.write(USAGE);
      return 0;
    default:
      process.stderr.write(`karakeep-readest: unknown command '${command}'\n${USAGE}`);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (e) => {
    process.stderr.write(`karakeep-readest: ${errorMessage(e)}\n`);
    process.exit(1);
  },
);
