/** Runtime configuration, read from the environment (see `.env.example`). */
export interface Config {
  karakeepUrl: string;
  karakeepApiKey: string;
  readestUrl: string;
  readestAuthUrl: string;
  readestAnonKey: string | null;
  readestEmail: string;
  readestPassword: string;
  webhookSecret: string | null;
  stateDb: string;
  groupName: string;
  /** Most books uploaded in one pass, so a first sync of a long list proceeds in steps. */
  maxUploadsPerRun: number;
  listenHost: string;
  listenPort: number;
  /** Where the control panel listens; null leaves it off. It has no login of its own. */
  panelPort: number | null;
  panelHost: string;
  /** Host names the panel answers to besides the loopback ones. */
  panelHostnames: string[];
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const missing: string[] = [];
  const need = (key: string) => {
    const v = env[key]?.trim();
    if (!v) missing.push(key);
    return v ?? "";
  };
  const opt = (key: string) => env[key]?.trim() || null;
  const trimSlash = (u: string) => u.replace(/\/+$/, "");

  const readestUrl = trimSlash(need("READEST_URL"));
  const cfg: Config = {
    karakeepUrl: trimSlash(need("KARAKEEP_URL")),
    karakeepApiKey: need("KARAKEEP_API_KEY"),
    readestUrl,
    readestAuthUrl: trimSlash(opt("READEST_AUTH_URL") ?? readestUrl),
    readestAnonKey: opt("READEST_ANON_KEY"),
    readestEmail: need("READEST_EMAIL"),
    readestPassword: need("READEST_PASSWORD"),
    webhookSecret: opt("WEBHOOK_SECRET"),
    stateDb: opt("STATE_DB") ?? "./karakeep-readest.db",
    groupName: opt("READEST_GROUP") ?? "Karakeep",
    maxUploadsPerRun: positiveInt(opt("MAX_UPLOADS_PER_RUN"), 25),
    listenHost: opt("LISTEN_HOST") ?? "127.0.0.1",
    listenPort: positiveInt(opt("LISTEN_PORT"), 8787),
    panelPort: opt("PANEL_PORT") ? positiveInt(opt("PANEL_PORT"), 0) : null,
    panelHost: opt("PANEL_HOST") ?? "127.0.0.1",
    panelHostnames: (opt("PANEL_HOSTNAMES") ?? "")
      .toLowerCase()
      .split(/[\s,]+/)
      .filter(Boolean),
  };
  if (missing.length) throw new Error(`missing configuration: ${missing.join(", ")}`);
  return cfg;
}

function positiveInt(raw: string | null, fallback: number): number {
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`not a positive integer: ${raw}`);
  return n;
}
