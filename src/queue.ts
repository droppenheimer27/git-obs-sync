import { SyncError, type Mode, type Resolution, type Result } from "./model";

export const delayMs = 30_000;
export interface Pending {
  due: number | null;
  deleted: string[];
}
export interface QueueHost {
  persist(pending: Pending): void;
  run(
    mode: Mode,
    deleted: ReadonlySet<string>,
    resolution?: Resolution,
  ): Promise<Result>;
  report(
    result: Result | SyncError | "busy" | "waiting",
    manual: boolean,
  ): void;
}

// A pending deadline and explicit deletions survive suspension. The vault itself
// stores the latest bytes, so a restart never replays a stale saved payload.
export class SyncQueue {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private tail = Promise.resolve();
  private revision = 0;
  private stopped = false;
  private retries = 0;
  private readonly removed: Set<string>;
  private due: number | null;
  private retryAt = 0;

  constructor(
    private readonly host: QueueHost,
    pending: Pending,
  ) {
    this.due = pending.due;
    this.removed = new Set(pending.deleted);
  }
  private save() {
    this.host.persist({ due: this.due, deleted: [...this.removed] });
  }
  private schedule() {
    clearTimeout(this.timer);
    if (this.stopped) return;
    const when = this.retryAt || this.due;
    if (when !== null)
      this.timer = setTimeout(
        () =>
          void this.request(
            this.due !== null && this.due <= Date.now() ? "sync" : "pull",
          ),
        Math.min(2_000_000_000, Math.max(0, when - Date.now())),
      );
  }
  change(removed: readonly string[] = []) {
    if (this.stopped) return;
    for (const path of removed) this.removed.add(path);
    this.revision++;
    this.due = Date.now() + delayMs;
    this.save();
    this.schedule();
    this.host.report("waiting", false);
  }
  resume() {
    return this.request(
      this.due !== null && this.due <= Date.now() ? "sync" : "pull",
    );
  }
  background() {
    if (this.due === null || this.stopped) return this.tail;
    this.due = Date.now();
    this.save();
    return this.request("sync");
  }
  request(mode: Mode, manual = false, resolution?: Resolution): Promise<void> {
    clearTimeout(this.timer);
    const task = this.tail.then(async () => {
      if (this.stopped) return;
      if (!manual && this.retryAt > Date.now()) {
        this.schedule();
        return;
      }
      const start = this.revision;
      this.retryAt = 0;
      this.host.report("busy", manual);
      try {
        const result = await this.host.run(
          mode,
          new Set(this.removed),
          resolution,
        );
        if (this.stopped) return;
        if (start === this.revision) {
          if (!result.pending) {
            this.due = null;
            this.removed.clear();
          } else this.due ??= Date.now() + delayMs;
        }
        this.retries = 0;
        this.save();
        this.host.report(result, manual);
        if (start !== this.revision) this.host.report("waiting", false);
        this.schedule();
      } catch (error) {
        if (this.stopped) return;
        const failure =
          error instanceof SyncError
            ? error
            : new SyncError(
                "Could not complete sync. Review settings and retry.",
              );
        // A failed manual send must retry as a send, even inside the debounce window.
        if (mode === "sync" && start === this.revision) this.due = Date.now();
        this.save();
        this.host.report(failure, manual);
        clearTimeout(this.timer);
        if (failure.retryMs !== null) {
          this.retryAt =
            Date.now() +
            Math.max(
              failure.retryMs,
              Math.min(300_000, 2000 * 2 ** this.retries++),
            );
          this.schedule();
        }
      }
    });
    this.tail = task.catch(() => {
      this.host.report(
        new SyncError("Could not save local sync state."),
        manual,
      );
    });
    return this.tail;
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
