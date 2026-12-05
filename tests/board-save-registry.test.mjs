// The registry a paid render outside a board's drawer (the overview's batch
// render, a hand-off) waits on before it sends anything: the open board's
// live save queue plus any flush a just-closed drawer left in flight.
//
// The rule under test is fail-closed: flushBoardSaves rejects with
// BoardEditsNotSavedError whenever an edit to that board did not land, so the
// caller sends nothing for it.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  BoardEditsNotSavedError,
  flushBoardSaves,
  registerBoardSaveQueue,
  resetBoardSaveRegistryForTests,
} from "../app/lib/board-save-registry.ts";

const TIMEOUT = { timeout: 5000 };

// A queue whose flush the test settles by hand.
function heldQueue() {
  const calls = [];
  return {
    calls,
    flush() {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      calls.push({ resolve, reject });
      return promise;
    },
  };
}

function okQueue() {
  let flushes = 0;
  return {
    get flushes() {
      return flushes;
    },
    async flush() {
      flushes += 1;
    },
  };
}

function failingQueue(message = "HTTP 503") {
  return {
    async flush() {
      throw new Error(message);
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => resetBoardSaveRegistryForTests());

test("nothing registered and nothing pending resolves", TIMEOUT, async () => {
  await flushBoardSaves("p1", "b1");
});

test("awaits the live queue's flush", TIMEOUT, async () => {
  const queue = okQueue();
  registerBoardSaveQueue("p1", "b1", queue);
  await flushBoardSaves("p1", "b1");
  assert.equal(queue.flushes, 1);
});

test("the live queue failing rejects with BoardEditsNotSavedError", TIMEOUT, async () => {
  registerBoardSaveQueue("p1", "b1", failingQueue("HTTP 503"));
  await assert.rejects(flushBoardSaves("p1", "b1"), (error) => {
    assert.ok(error instanceof BoardEditsNotSavedError);
    assert.equal(error.boardId, "b1");
    assert.match(error.message, /could not be saved \(HTTP 503\)/);
    return true;
  });
});

test("a pending unmount flush is waited for, and its success resolves", TIMEOUT, async () => {
  const queue = heldQueue();
  const release = registerBoardSaveQueue("p1", "b1", queue);
  release();
  assert.equal(queue.calls.length, 1);
  let settled = false;
  const waiting = flushBoardSaves("p1", "b1").then(() => {
    settled = true;
  });
  await tick();
  assert.equal(settled, false, "must not resolve while the unmount flush is still out");
  queue.calls[0].resolve();
  await waiting;
  assert.equal(settled, true);
});

test("a pending unmount flush that then fails rejects", TIMEOUT, async () => {
  const queue = heldQueue();
  registerBoardSaveQueue("p1", "b1", queue)();
  const waiting = flushBoardSaves("p1", "b1");
  queue.calls[0].reject(new Error("offline"));
  await assert.rejects(waiting, BoardEditsNotSavedError);
});

test("a failure that settled before the call still rejects, until the board is opened again", TIMEOUT, async () => {
  registerBoardSaveQueue("p1", "b1", failingQueue("HTTP 500"))();
  await tick();
  await tick();
  await assert.rejects(flushBoardSaves("p1", "b1"), /could not be saved \(HTTP 500\)/);
  // Still refused on a second attempt: nothing retried the lost edit.
  await assert.rejects(flushBoardSaves("p1", "b1"), BoardEditsNotSavedError);
  // Opening the board again shows what is stored, which clears the record.
  const reopened = okQueue();
  registerBoardSaveQueue("p1", "b1", reopened);
  await flushBoardSaves("p1", "b1");
  assert.equal(reopened.flushes, 1);
});

test("a re-register while the old unmount flush is pending: both are awaited, in order", TIMEOUT, async () => {
  const old = heldQueue();
  registerBoardSaveQueue("p1", "b1", old)();
  const fresh = okQueue();
  registerBoardSaveQueue("p1", "b1", fresh);
  let settled = false;
  const waiting = flushBoardSaves("p1", "b1").then(() => {
    settled = true;
  });
  await tick();
  assert.equal(fresh.flushes, 1);
  assert.equal(settled, false, "the old instance's flush is still out");
  old.calls[0].resolve();
  await waiting;
  assert.equal(settled, true);
});

test("an old flush failing after the board was reopened is not held against the reopened board", TIMEOUT, async () => {
  const old = heldQueue();
  registerBoardSaveQueue("p1", "b1", old)();
  registerBoardSaveQueue("p1", "b1", okQueue());
  old.calls[0].reject(new Error("late failure"));
  await tick();
  await flushBoardSaves("p1", "b1");
});

test("an older instance's cleanup never removes a newer registration", TIMEOUT, async () => {
  const first = okQueue();
  const releaseFirst = registerBoardSaveQueue("p1", "b1", first);
  const second = heldQueue();
  registerBoardSaveQueue("p1", "b1", second);
  releaseFirst();
  const waiting = flushBoardSaves("p1", "b1");
  await tick();
  // The newer queue is still the live one: its flush was called by
  // flushBoardSaves, and nothing resolves until it settles.
  assert.equal(second.calls.length, 1);
  second.calls[0].resolve();
  await waiting;
});

test("release is idempotent: a second call does not flush twice", TIMEOUT, async () => {
  const queue = okQueue();
  const release = registerBoardSaveQueue("p1", "b1", queue);
  release();
  release();
  await tick();
  assert.equal(queue.flushes, 1);
});

test("a queue whose flush throws synchronously on unmount is recorded, not thrown", TIMEOUT, async () => {
  const release = registerBoardSaveQueue("p1", "b1", {
    flush() {
      throw new Error("sync boom");
    },
  });
  assert.doesNotThrow(release);
  await tick();
  await assert.rejects(flushBoardSaves("p1", "b1"), /sync boom/);
});

test("boards are independent: one board's failure does not block another", TIMEOUT, async () => {
  registerBoardSaveQueue("p1", "b1", failingQueue())();
  await tick();
  registerBoardSaveQueue("p1", "b2", okQueue());
  await flushBoardSaves("p1", "b2");
  await flushBoardSaves("p2", "b1");
  await assert.rejects(flushBoardSaves("p1", "b1"), BoardEditsNotSavedError);
});
