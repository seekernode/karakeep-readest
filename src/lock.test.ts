import { expect, test } from "bun:test";
import { PassLock } from "./lock";
import { State } from "./state";

const lockFor = (state: State, pid: number) =>
  new PassLock(state, { pid, staleMs: 60_000, alive: () => true, now: Date.now, retryMs: 5 });

test("passes in one process run one after another, a failed one included", async () => {
  const lock = lockFor(new State(":memory:"), 1);
  const seen: string[] = [];
  const pass = (name: string, fail = false) =>
    lock.run(async () => {
      seen.push(`${name} in`);
      await Bun.sleep(5);
      seen.push(`${name} out`);
      if (fail) throw new Error("boom");
      return name;
    });
  const a = pass("a", true);
  const b = pass("b");
  await expect(a).rejects.toThrow("boom");
  expect(await b).toEqual({ value: "b" });
  expect(seen).toEqual(["a in", "a out", "b in", "b out"]);
});

test("a lock held by another process is waited for, then given up on", async () => {
  const state = new State(":memory:");
  const lock = lockFor(state, 1);
  state.tryLock(2, Date.now(), 60_000, () => true);
  expect(lock.heldElsewhere()).toBe(true);
  expect(await lock.run(async () => "ran", 20)).toBeNull();
  setTimeout(() => state.unlock(2), 20);
  expect(await lock.run(async () => "ran", 2_000)).toEqual({ value: "ran" });
  expect(lock.heldElsewhere()).toBe(false);
});
