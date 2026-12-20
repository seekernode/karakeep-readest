import { describe, expect, test } from "bun:test";
import { SyncTrigger, webhookHandler } from "./serve";

const post = (auth?: string, path = "/webhook") =>
  new Request(`http://listener.invalid${path}`, {
    method: "POST",
    headers: auth ? { Authorization: auth } : {},
    body: "{}",
  });

describe("webhook handler", () => {
  test("only a call with the shared secret triggers a sync", () => {
    let fired = 0;
    const handle = webhookHandler("s3cret", () => fired++);
    expect(handle(post()).status).toBe(401);
    expect(handle(post("Bearer wrong!")).status).toBe(401);
    expect(handle(post("Bearer s3cret-but-longer")).status).toBe(401);
    expect(fired).toBe(0);
    expect(handle(post("Bearer s3cret")).status).toBe(202);
    expect(fired).toBe(1);
  });

  test("webhook off: an authorised call is accepted and ignored, a bad one still refused", () => {
    let fired = 0;
    let on = false;
    const handle = webhookHandler(
      "s3cret",
      () => fired++,
      () => on,
    );
    expect(handle(post("Bearer wrong!")).status).toBe(401);
    expect(handle(post("Bearer s3cret")).status).toBe(204);
    expect(fired).toBe(0);
    on = true;
    expect(handle(post("Bearer s3cret")).status).toBe(202);
    expect(fired).toBe(1);
  });

  test("other paths and methods do nothing", () => {
    let fired = 0;
    const handle = webhookHandler("s3cret", () => fired++);
    expect(handle(post("Bearer s3cret", "/other")).status).toBe(404);
    expect(handle(new Request("http://listener.invalid/webhook")).status).toBe(405);
    expect(handle(new Request("http://listener.invalid/healthz")).status).toBe(200);
    expect(fired).toBe(0);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("sync trigger", () => {
  test("a burst of calls runs one sync", async () => {
    let runs = 0;
    const t = new SyncTrigger(async () => ++runs > 0, 20, 50);
    for (let i = 0; i < 5; i++) t.fire();
    await sleep(60);
    expect(runs).toBe(1);
  });

  test("a call during a run queues exactly one more", async () => {
    let runs = 0;
    const t = new SyncTrigger(
      async () => {
        runs++;
        await sleep(30);
        return true;
      },
      5,
      50,
    );
    t.fire();
    await sleep(15);
    t.fire();
    t.fire();
    await sleep(100);
    expect(runs).toBe(2);
  });

  test("a run that found the lock taken is retried", async () => {
    let runs = 0;
    const t = new SyncTrigger(async () => ++runs > 1, 5, 20);
    t.fire();
    await sleep(60);
    expect(runs).toBe(2);
  });
});
