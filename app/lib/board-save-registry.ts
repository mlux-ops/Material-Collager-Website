// Which review boards still have edits on their way to the server, for the
// paid paths that must not start before those edits land.
//
// A board's edits go out through its own save queue (board-save-queue.ts),
// which lives inside the open board's drawer. A render started from that
// drawer can await the queue directly. A render started from somewhere else —
// the overview's batch render, a hand-off — cannot see the queue at all, and a
// drawer closed a moment ago has already unmounted: its last flush is still in
// flight, owned by nothing. This registry is the one place both are visible.
//
// - While a board's workflow is mounted, its queue is registered under
//   (projectId, boardId). Registration is by token: an older instance's
//   cleanup can never remove a newer one (a board closed and reopened, or
//   React's development double mount).
// - Unregistering flushes the queue and keeps that flush tracked until it
//   settles. A tracked flush never rejects; its failure is recorded instead,
//   so it cannot surface as an unhandled rejection.
// - flushBoardSaves(projectId, boardId) awaits the live queue's flush() and
//   every tracked flush for that board, and rejects with
//   BoardEditsNotSavedError if any of them failed — including a failure
//   recorded before the call.
// - A recorded failure stays until the board is opened again. The edit it
//   carried is gone (no queue is left to retry it), so the stored board no
//   longer says what the person typed, and a render of it would bill for a
//   board they did not mean. Opening the board shows what is actually stored,
//   which is when the record clears. For the same reason a flush that fails
//   after the board was already reopened is not recorded: the reopened board
//   was built from the stored state, without the lost edit, so what it shows
//   is what a render would send.
//
// Framework-free so node --test can exercise it without a DOM.

export type FlushableQueue = { flush(): Promise<void> };

/**
 * A board's edits could not be saved, so nothing was sent for it. Distinct
 * from a render failure, which may have been billed: callers tell the two
 * apart with instanceof, never by matching message text.
 */
export class BoardEditsNotSavedError extends Error {
  readonly boardId: string;
  /** Why the save failed, as the save reported it. */
  readonly reason: string;

  constructor(boardId: string, reason: string) {
    super(`its latest edits could not be saved (${reason})`);
    this.name = "BoardEditsNotSavedError";
    this.boardId = boardId;
    this.reason = reason;
  }
}

type Registration = { queue: FlushableQueue };

const live = new Map<string, Registration>();
// Bumped on every registration, so a flush that settles later can tell
// whether the board was reopened since it began.
const generations = new Map<string, number>();
const tracked = new Map<string, Set<Promise<void>>>();
const failures = new Map<string, Error>();

function keyFor(projectId: string, boardId: string): string {
  return `${projectId}\u0000${boardId}`;
}

function reasonOf(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message;
  try {
    return String(cause);
  } catch {
    return "unknown error";
  }
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(reasonOf(cause));
}

/**
 * Registers a mounted board's save queue. Returns the cleanup to run on
 * unmount: it flushes the queue and keeps that flush tracked until it settles.
 * Registering clears a failure recorded from an earlier, unmounted instance.
 */
export function registerBoardSaveQueue(projectId: string, boardId: string, queue: FlushableQueue): () => void {
  const key = keyFor(projectId, boardId);
  const registration: Registration = { queue };
  live.set(key, registration);
  generations.set(key, (generations.get(key) ?? 0) + 1);
  failures.delete(key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (live.get(key) === registration) live.delete(key);
    const generationAtRelease = generations.get(key) ?? 0;
    let flushing: Promise<void>;
    try {
      flushing = queue.flush();
    } catch (cause) {
      flushing = Promise.reject(cause);
    }
    const settled: Promise<void> = flushing.then(
      () => {
        tracked.get(key)?.delete(settled);
      },
      (cause: unknown) => {
        tracked.get(key)?.delete(settled);
        if ((generations.get(key) ?? 0) === generationAtRelease) failures.set(key, asError(cause));
      },
    );
    const set = tracked.get(key) ?? new Set<Promise<void>>();
    set.add(settled);
    tracked.set(key, set);
  };
}

/**
 * Resolves once every edit made to this board has reached the server.
 * Rejects with BoardEditsNotSavedError if the live queue's flush fails, if a
 * tracked unmount flush fails, or if one already failed before this call.
 */
export async function flushBoardSaves(projectId: string, boardId: string): Promise<void> {
  const key = keyFor(projectId, boardId);
  const registration = live.get(key);
  const waiting = [...(tracked.get(key) ?? [])];
  let liveError: Error | null = null;
  if (registration) {
    try {
      await registration.queue.flush();
    } catch (cause) {
      liveError = asError(cause);
    }
  }
  // Tracked flushes never reject (see registerBoardSaveQueue); a failure is
  // read from `failures` below.
  await Promise.all(waiting);
  if (liveError) throw new BoardEditsNotSavedError(boardId, reasonOf(liveError));
  const recorded = failures.get(key);
  if (recorded) throw new BoardEditsNotSavedError(boardId, reasonOf(recorded));
}

/** Test-only: forgets every registration, tracked flush and recorded failure. */
export function resetBoardSaveRegistryForTests(): void {
  live.clear();
  generations.clear();
  tracked.clear();
  failures.clear();
}
