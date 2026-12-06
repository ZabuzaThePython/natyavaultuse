/**
 * Work that outlives the screen that started it.
 *
 * Shrinking a 2.8 GB clip takes minutes, and sending the result to Drive takes
 * minutes more. While that progress lived in the vault page's own state, a
 * click on another page threw the card away — the work carried on with nothing
 * on screen to show it. These jobs sit in a module-level store instead, so the
 * progress bar follows the person around the app, and the tab warns before it
 * is closed mid-conversion.
 *
 * The conversion itself still runs in this tab: a browser can only decode video
 * while the page is open. "Background" here means you can browse the rest of
 * NatyaVault while it works.
 */
import { useSyncExternalStore } from "react";

export type MediaJobKind = "shrink" | "upload" | "import";
export type MediaJobState = "running" | "done" | "failed";

export interface MediaJob {
  id: string;
  kind: MediaJobKind;
  /** The clip or file being worked on. */
  title: string;
  /** What it is doing right now, in words for the person watching. */
  message: string;
  /** 0–1, or null when this step cannot report one. */
  fraction: number | null;
  /** Place in a queue, when a folder import has several files. */
  position?: number;
  total?: number;
  state: MediaJobState;
  /** How it ended: a result line, or why it failed. */
  note?: string;
}

export interface MediaJobHandle {
  id: string;
  report: (
    message: string,
    fraction?: number | null,
    extra?: { position?: number; total?: number },
  ) => void;
  succeed: (note?: string) => void;
  fail: (note: string) => void;
}

const jobs = new Map<string, MediaJob>();
const listeners = new Set<() => void>();
let sequence = 0;
let snapshot: MediaJob[] = [];
const emptySnapshot: MediaJob[] = [];
let unloadBound = false;

function publish() {
  snapshot = [...jobs.values()];
  for (const listener of listeners) listener();

  // A closed tab loses the conversion, so ask first while anything runs.
  if (typeof window === "undefined") return;
  const running = snapshot.some((job) => job.state === "running");
  if (running && !unloadBound) {
    window.addEventListener("beforeunload", warnBeforeLeaving);
    unloadBound = true;
  } else if (!running && unloadBound) {
    window.removeEventListener("beforeunload", warnBeforeLeaving);
    unloadBound = false;
  }
}

function warnBeforeLeaving(event: BeforeUnloadEvent) {
  event.preventDefault();
  // Older browsers only show their own wording, but setting a value is what
  // triggers the prompt there.
  event.returnValue = "";
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * How often a running job may redraw, in milliseconds.
 *
 * Encoding and the progress card share one thread, so the bar deliberately
 * moves twice a second: fast enough to look alive, slow enough that drawing it
 * never steals time from the conversion.
 */
const REDRAW_MS = 500;

/** Every known job, newest last. Re-renders the caller as they change. */
export function useMediaJobs(): MediaJob[] {
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => emptySnapshot,
  );
}

/**
 * Put a job on screen. The returned handle is how the work reports itself —
 * `report` moves the bar, and exactly one of `succeed`/`fail` ends it.
 */
export function startMediaJob(init: {
  kind: MediaJobKind;
  title: string;
  message: string;
  fraction?: number | null;
  position?: number;
  total?: number;
}): MediaJobHandle {
  const id = `job-${++sequence}`;
  jobs.set(id, {
    id,
    kind: init.kind,
    title: init.title,
    message: init.message,
    fraction: init.fraction ?? null,
    ...(init.position === undefined ? {} : { position: init.position }),
    ...(init.total === undefined ? {} : { total: init.total }),
    state: "running",
  });
  publish();

  let settled = false;
  let lastAt = Date.now();
  let timer: number | null = null;
  let pending: {
    message: string;
    fraction: number | null;
    extra?: { position?: number; total?: number };
  } | null = null;

  const cancelTimer = () => {
    if (timer === null) return;
    if (typeof window !== "undefined") window.clearTimeout(timer);
    timer = null;
  };

  const apply = (update: NonNullable<typeof pending>) => {
    const job = jobs.get(id);
    if (!job) return;
    jobs.set(id, {
      ...job,
      message: update.message,
      fraction: update.fraction,
      ...(update.extra ?? {}),
    });
    lastAt = Date.now();
    publish();
  };

  const finish = (state: Exclude<MediaJobState, "running">, note?: string) => {
    if (settled) return;
    settled = true;
    // Drop anything still waiting: the final state is the one that matters.
    cancelTimer();
    pending = null;
    const job = jobs.get(id);
    if (!job) return;
    jobs.set(id, {
      ...job,
      state,
      ...(note ? { note } : {}),
      ...(state === "done" ? { fraction: 1 } : {}),
    });
    publish();
    // A finished job clears itself. A failure stays until it is read and
    // dismissed, so the reason is not missed.
    if (state === "done" && typeof window !== "undefined") {
      window.setTimeout(() => dismissMediaJob(id), 6000);
    }
  };

  return {
    id,
    report: (message, fraction = null, extra) => {
      if (settled) return;
      const job = jobs.get(id);
      if (!job) return;

      const stepChanged =
        job.message !== message ||
        (extra?.position ?? job.position) !== job.position ||
        (extra?.total ?? job.total) !== job.total;
      pending = { message, fraction, extra };

      // A new step is worth showing at once; a fraction tick waits its turn.
      if (stepChanged || typeof window === "undefined") {
        const update = pending;
        pending = null;
        cancelTimer();
        apply(update);
        return;
      }
      if (timer !== null) return;

      const wait = Math.max(0, REDRAW_MS - (Date.now() - lastAt));
      timer = window.setTimeout(() => {
        timer = null;
        if (!pending) return;
        const update = pending;
        pending = null;
        apply(update);
      }, wait);
    },
    succeed: (note) => finish("done", note),
    fail: (note) => finish("failed", note),
  };
}

/** Take a finished job off screen. */
export function dismissMediaJob(id: string) {
  if (jobs.delete(id)) publish();
}
