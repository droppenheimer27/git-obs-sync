import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { SyncError, type Mode, type Result } from "../src/model";
import { SyncQueue, type Pending, type QueueHost } from "../src/queue";

const done: Result = {
  pending: 0,
  conflicts: [],
  skipped: [],
  sent: 0,
  pulled: 0,
};
function fixture(t: TestContext, run?: QueueHost["run"]) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
  const calls: Mode[] = [];
  let saved: Pending = { due: null, deleted: [] };
  const host: QueueHost = {
    persist(state) {
      saved = state;
    },
    report() {},
    async run(mode, deleted, choice) {
      calls.push(mode);
      return run ? run(mode, deleted, choice) : done;
    },
  };
  const make = () => new SyncQueue(host, saved);
  return {
    queue: make(),
    calls,
    reload: make,
    get pending() {
      return saved;
    },
    async tick(ms: number) {
      t.mock.timers.tick(ms);
      await settle();
    },
  };
}

test("edits at 0, 2 and 4 seconds yield one send at 34 seconds", async (t) => {
  const f = fixture(t);
  f.queue.change();
  await f.tick(2000);
  f.queue.change();
  await f.tick(2000);
  f.queue.change();
  await f.tick(29_999);
  assert.equal(f.calls.length, 0);
  await f.tick(1);
  assert.deepEqual(f.calls, ["sync"]);
  assert.equal(f.pending.due, null);
  await f.tick(60_000);
  assert.equal(f.calls.length, 1);
});

test("background flush skips the delay, a clean vault does not send", async (t) => {
  const f = fixture(t);
  await f.queue.background();
  f.queue.change();
  await f.tick(1000);
  await f.queue.background();
  await f.tick(30_000);
  assert.deepEqual(f.calls, ["sync"]);
});

test("restart preserves a failed send and explicit deletions", async (t) => {
  let offline = true;
  const f = fixture(t, async (_, deleted) => {
    assert.ok(deleted.has("gone.md"));
    if (offline) throw new SyncError("offline", 5000);
    return done;
  });
  f.queue.change(["gone.md"]);
  await f.queue.background();
  f.queue.stop();
  assert.ok(f.pending.due);
  await f.tick(35_000);
  offline = false;
  await f.reload().resume();
  assert.deepEqual(f.calls, ["sync", "sync"]);
  assert.deepEqual(f.pending, { due: null, deleted: [] });
});

test("retry keeps the deadline and does not spin on permanent failures", async (t) => {
  const f = fixture(t, async () => {
    throw new SyncError("retry", 9000);
  });
  f.queue.change();
  await f.tick(30_000);
  await f.tick(8999);
  assert.equal(f.calls.length, 1);
  await f.tick(1);
  assert.equal(f.calls.length, 2);
  f.queue.stop();
  const stopped = f.reload();
  await stopped.request("pull");
  stopped.stop();
  await f.tick(90_000);
  assert.equal(f.calls.length, 3);
});

test("authentication errors wait for user action", async (t) => {
  const f = fixture(t, async () => {
    throw new SyncError("denied");
  });
  f.queue.change();
  await f.tick(30_000);
  await f.tick(200_000);
  assert.equal(f.calls.length, 1);
  assert.ok(f.pending.due);
});

test("retrying Sync now within the 30s delay still sends edits", async (t) => {
  let failed = false;
  const f = fixture(t, async () => {
    if (!failed) {
      failed = true;
      throw new SyncError("branch moved", 2000);
    }
    return done;
  });
  f.queue.change();
  await f.queue.request("sync", true);
  await f.tick(2000);
  assert.deepEqual(f.calls, ["sync", "sync"]);
  assert.equal(f.pending.due, null);
});

test("manual and scheduled actions serialize, edits made in flight survive", async (t) => {
  let busy = 0,
    peak = 0;
  let finish: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const f = fixture(t, async () => {
    peak = Math.max(peak, ++busy);
    await gate;
    busy--;
    return done;
  });
  f.queue.change();
  const first = f.queue.request("sync");
  await settle();
  f.queue.change(["renamed.md"]);
  finish();
  await first;
  assert.ok(f.pending.due);
  await f.tick(30_000);
  assert.equal(f.pending.due, null);
  await Promise.all([f.queue.request("pull"), f.queue.request("sync")]);
  assert.equal(peak, 1);
  assert.deepEqual(f.calls, ["sync", "sync", "pull", "sync"]);
});
