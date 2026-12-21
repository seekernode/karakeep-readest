import type { State } from "./state";

export interface LockOptions {
  pid: number;
  /** A lock held longer than this is assumed dead. */
  staleMs: number;
  alive: (pid: number) => boolean;
  now: () => number;
  /** How often to look again while another process holds the lock. */
  retryMs?: number;
}

/**
 * One pass at a time. The state database's lock keeps other processes out, but
 * it is held per process, so passes inside this one (a triggered sync, a panel
 * preview) also queue here.
 */
export class PassLock {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly state: State,
    private readonly o: LockOptions,
  ) {}

  /** Runs `fn` under the lock; null when another process still holds it after `waitMs`. */
  run<T>(fn: () => Promise<T>, waitMs = 0): Promise<{ value: T } | null> {
    const turn = this.tail.then(() => this.locked(fn, waitMs));
    this.tail = turn.catch(() => {});
    return turn;
  }

  heldElsewhere(): boolean {
    const { pid, staleMs, alive, now } = this.o;
    return this.state.lockedByOther(pid, now(), staleMs, alive);
  }

  private async locked<T>(fn: () => Promise<T>, waitMs: number): Promise<{ value: T } | null> {
    const { pid, staleMs, alive, now, retryMs = 500 } = this.o;
    const deadline = now() + waitMs;
    while (!this.state.tryLock(pid, now(), staleMs, alive)) {
      if (now() >= deadline) return null;
      await Bun.sleep(retryMs);
    }
    try {
      return { value: await fn() };
    } finally {
      this.state.unlock(pid);
    }
  }
}
