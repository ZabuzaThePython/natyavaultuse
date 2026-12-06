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

  if (typeof window === "undefined") return;
  const running = snapshot.some((job) => job.state === "running");

  // A closed tab loses the conversion, so ask first while anything runs.
  if (running && !unloadBound) {
    window.addEventListener("beforeunload", warnBeforeLeaving);
    unloadBound = true;
  } else if (!running && unloadBound) {
    window.removeEventListener("beforeunload", warnBeforeLeaving);
    unloadBound = false;
  }

  // A phone that dims and locks suspends the page, and a suspended page cannot
  // encode. Holding the screen on is what keeps a long shrink going.
  if (running) {
    watchVisibility();
    void holdScreenAwake();
  } else {
    void releaseScreenAwake();
  }
}

/** The small part of the Screen Wake Lock API this app uses. */
interface WakeLockSentinelLike {
  release: () => Promise<void>;
  addEventListener: (type: "release", listener: () => void) => void;
}

let wakeLock: WakeLockSentinelLike | null = null;
let watchingVisibility = false;

function wakeLockApi() {
  if (typeof navigator === "undefined") return null;
  const api = (
    navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
    }
  ).wakeLock;
  return api ?? null;
}

async function holdScreenAwake() {
  const api = wakeLockApi();
  if (!api || wakeLock !== null) return;
  // A hidden page is not allowed to hold the lock, so asking would only throw.
  if (typeof document !== "undefined" && document.visibilityState !== "visible") {
    return;
  }
  try {
    const sentinel = await api.request("screen");
    wakeLock = sentinel;
    // The browser drops the lock on its own when the page is hidden or the
    // screen is turned off; forgetting it here lets the next job take it again.
    sentinel.addEventListener("release", () => {
      wakeLock = null;
    });
  } catch {
    // Not supported, or refused (low battery, no permission): the work still
    // runs, the screen is simply allowed to dim.
  }
}

async function releaseScreenAwake() {
  const held = wakeLock;
  wakeLock = null;
  if (!held) return;
  try {
    await held.release();
  } catch {
    // Already released by the browser.
  }
}

function watchVisibility() {
  if (watchingVisibility || typeof document === "undefined") return;
  watchingVisibility = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    // Coming back to the tab takes the lock again, so the screen does not dim
    // straight away and suspend the encode a second time.
    if (snapshot.some((job) => job.state === "running")) {
      void holdScreenAwake();
    }
  });
}

/**
 * Say a long job finished while the app was out of sight.
 *
 * The corner card can only be seen when the app is on screen, so a conversion
 * that ends while the person is in another app sends a notification instead —
 * one of the things an installed app can do that a browser tab cannot.
 */
function announce(job: MediaJob, body: string) {
  if (typeof Notification === "undefined") return;
  if (Notification.permission !== "granted") return;
  if (typeof document === "undefined" || !document.hidden) return;

  const options = {
    body,
    icon: "/icons/icon-192.png",
    tag: `media-job-${job.id}`,
  };
  const container =
    typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? navigator.serviceWorker
      : null;
  if (!container) {
    new Notification(job.title, options);
    return;
  }
  void container
    .getRegistration()
    .then((registration) => {
      if (registration) void registration.showNotification(job.title, options);
      else new Notification(job.title, options);
    })
    .catch(() => {
      // No notification is better than an error on a finished job.
    });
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
  const startedAt = Date.now();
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

    // Only worth a notification when it took a while: a 20-second upload that
    // ends while you glance away does not need to buzz your phone.
    if (Date.now() - startedAt > 20_000) {
      const done = jobs.get(id);
      if (done) {
        announce(
          done,
          state === "done"
            ? (note ?? done.message)
            : `Stopped: ${note ?? done.message}`,
        );
      }
    }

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
