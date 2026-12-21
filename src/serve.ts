import { timingSafeEqual } from "node:crypto";

/**
 * The webhook endpoint. All a valid call can do is ask for a sync sooner;
 * the body is ignored, because `sync` reconciles from both servers' state.
 */
export function webhookHandler(
  secret: string,
  trigger: () => void,
  enabled: () => boolean = () => true,
) {
  const expected = Buffer.from(`Bearer ${secret}`);
  return (req: Request): Response => {
    const path = new URL(req.url).pathname;
    if (path === "/healthz") return new Response("ok\n");
    if (path !== "/webhook") return new Response("not found\n", { status: 404 });
    if (req.method !== "POST")
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const given = Buffer.from(req.headers.get("authorization") ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return new Response("unauthorized\n", { status: 401 });
    }
    // Off: accepted and ignored, so Karakeep does not log failures or retry.
    if (!enabled()) return new Response(null, { status: 204 });
    trigger();
    return new Response(null, { status: 202 });
  };
}

/**
 * Turns a burst of webhook calls into one sync: Karakeep sends several events
 * per saved link (created, crawled, tagged) within seconds. A call during a
 * run queues exactly one more run; a run that could not take the lock
 * (another sync holds it) is retried later.
 */
export class SyncTrigger {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private again = false;

  constructor(
    private readonly run: () => Promise<boolean>,
    private readonly debounceMs = 3_000,
    private readonly retryMs = 30_000,
    private readonly onError: (e: unknown) => void = () => {},
  ) {}

  /** A pass is running, or one is about to. */
  get busy(): boolean {
    return this.running || this.timer !== null;
  }

  /** `delayMs` 0 is a person asking, who should not wait for the burst window. */
  fire(delayMs = this.debounceMs): void {
    if (this.running) {
      this.again = true;
      return;
    }
    this.schedule(delayMs);
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), ms);
  }

  private async tick(): Promise<void> {
    this.timer = null;
    this.running = true;
    this.again = false;
    let ran = true;
    try {
      ran = await this.run();
    } catch (e) {
      this.onError(e);
    } finally {
      this.running = false;
    }
    if (!ran) this.schedule(this.retryMs);
    else if (this.again) this.schedule(this.debounceMs);
  }
}
