/**
 * Google Drive client helpers.
 *
 * The OAuth dance happens server-side (convex/drive.ts); this module only
 * starts it, reads the connection status, and resolves playable URLs. Google's
 * media URLs embed a short-lived access token, so they are fetched on demand
 * and cached briefly rather than stored in the vault.
 */
import { api } from "@/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

export type DriveStatus = FunctionReturnType<typeof api.drive.status>;

/**
 * Where uploads are relayed through.
 *
 * The preview iframe's Content-Security-Policy only permits the Convex hosts,
 * so a direct browser PUT to Google Drive is blocked (it surfaces as "Failed
 * to fetch"). The Convex site relays the body to Drive instead.
 *
 * The site URL is derived from the cloud URL when it is not given, so a build
 * that only sets `VITE_CONVEX_URL` still relays to its own deployment. A
 * hand-written host here once pointed at a deleted deployment, which made every
 * relayed upload fail with no explanation.
 */
const CLOUD_URL = (import.meta.env.VITE_CONVEX_URL as string | undefined)
  ?.trim()
  .replace(/\/$/, "");

const CONVEX_SITE_URL = (() => {
  const configured = (import.meta.env.VITE_CONVEX_SITE_URL as string | undefined)
    ?.trim()
    .replace(/\/$/, "");
  if (configured) return configured;
  if (CLOUD_URL) return CLOUD_URL.replace(/\.convex\.cloud$/, ".convex.site");
  return "";
})();

function proxiedUploadUrl(uploadUrl: string): string {
  if (!CONVEX_SITE_URL) {
    throw new Error(
      "This build has no Convex address, so the upload relay cannot be used. Reload the app and try again.",
    );
  }
  return `${CONVEX_SITE_URL}/drive/upload-proxy?uploadUrl=${encodeURIComponent(uploadUrl)}`;
}

export interface DriveUploadResult {
  fileId: string;
  name: string;
  mimeType: string;
  size: number;
  /** Ready-to-play URL, when the server could mint one immediately. */
  url: string;
  /** Which Drive received the bytes (the class archive when connected). */
  target: "vault" | "uploader";
}

/**
 * One level of the user's Drive, for the folder picker (see drive.browse).
 */
export type DriveBrowse = FunctionReturnType<typeof api.drive.browse>;
export type DriveBrowseFolder = DriveBrowse["folders"][number];
export type DriveBrowseFile = DriveBrowse["files"][number];

/**
 * A whole Drive folder walked recursively (see drive.listSubtree). Folders and
 * files each carry the Drive folder id they live in (`null` = the folder the
 * walk started from), so the vault can recreate the same structure.
 */
export type DriveSubtree = FunctionReturnType<typeof api.drive.listSubtree>;
export type DriveSubtreeFolder = DriveSubtree["folders"][number];
export type DriveSubtreeFile = DriveSubtree["files"][number];

const VIDEO_EXT = /\.(mp4|mov|webm|mkv|avi|m4v|ogv)$/i;
const AUDIO_EXT = /\.(mp3|wav|m4a|aac|ogg|oga|flac|opus|wma|aiff?|caf)$/i;

/**
 * Whether a file is audio or video, from its mime type (Drive can return a
 * generic `application/octet-stream`, so the file name is the fallback).
 *
 * Null for everything else. Falling back to "audio" for anything unknown is
 * what filed three HEIC "Positions" photos as tracks: they showed in the audio
 * list and could never play. A photo or a document belongs to neither kind.
 */
export function driveKind(
  mimeType: string,
  name: string,
): "audio" | "video" | null {
  if (mimeType.startsWith("video")) return "video";
  if (mimeType.startsWith("audio")) return "audio";
  if (VIDEO_EXT.test(name)) return "video";
  if (AUDIO_EXT.test(name)) return "audio";
  return null;
}

/** What a Drive PUT came back with. */
interface DrivePutResult {
  ok: boolean;
  status: number;
  text: string;
}

/**
 * What Google said when it refused the bytes, in words for the person.
 *
 * The status alone ("failed with status 403") sends everyone to the wrong
 * place: a full Drive, an expired connection and a rate limit are all 403 or
 * 401 and need different fixes.
 */
function uploadRefusal(status: number, body: string): Error {
  let reason = "";
  let message = "";
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: string; errors?: { reason?: string }[] };
    };
    reason = parsed.error?.errors?.[0]?.reason ?? "";
    message = parsed.error?.message ?? "";
  } catch {
    // Not JSON (an HTML error page, or a plain line): the status still helps.
  }
  const haystack = `${reason} ${message} ${body}`;

  if (/storageQuota|storage quota/i.test(haystack)) {
    return new Error(
      "Google Drive has no space left, so it could not take this file. Empty the Drive bin or free some space, then upload again.",
    );
  }
  if (/insufficientFilePermissions|fileNotWritable|permission/i.test(haystack)) {
    return new Error(
      "Google Drive would not allow this upload. Reconnect Google Drive from the Media Vault, then try again.",
    );
  }
  if (status === 401 || /invalidCredentials|unauthorized|invalid_grant/i.test(haystack)) {
    return new Error(
      "The Google Drive connection has expired. Reconnect Google Drive from the Media Vault, then try again.",
    );
  }
  if (status === 429 || /rateLimit|userRateLimit|quotaExceeded/i.test(haystack)) {
    return new Error(
      "Google Drive is asking us to slow down. Wait a minute, then upload again.",
    );
  }
  if (status >= 500) {
    return new Error(
      "Google Drive did not answer properly (it said the server had a problem). Try again in a few minutes.",
    );
  }
  return new Error(
    `Google Drive refused this file${
      message ? `: ${message}` : ` (status ${status})`
    }.`,
  );
}

/**
 * PUT the bytes, saying how much has gone so far.
 *
 * `fetch` cannot report upload progress, and a 2.8 GB clip gives no sign of
 * life for minutes — which looks exactly like a frozen page. XHR can, so the
 * progress bar keeps moving while the bytes are on their way. It also watches
 * for a stall: an upload that stops moving no longer sits on "Uploading…"
 * forever. That watch is reset by every byte, so a big upload is never cut just
 * for taking a long time.
 */
const UPLOAD_STALL_MS = 3 * 60 * 1000;

/**
 * How long to wait for Google's answer once the last byte has been sent.
 *
 * Nothing is lost at that point — the file is on its way — but Google, or the
 * relay in front of it, can take minutes to confirm a multi-gigabyte file.
 * Cutting that short would throw away a finished upload.
 */
const UPLOAD_FINISH_MS = 20 * 60 * 1000;

function putToDrive(
  url: string,
  file: File,
  mimeType: string,
  onProgress?: (fraction: number) => void,
): Promise<DrivePutResult> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let sent = 0;
    let settled = false;

    const stopTimer = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const succeed = (result: DrivePutResult) => {
      if (settled) return;
      settled = true;
      stopTimer();
      resolve(result);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      stopTimer();
      reject(error);
    };

    // Every byte that moves pushes the deadline out. Only silence reaches it,
    // so an hour-long upload of a huge file is never cut for being slow.
    const arm = (wait: number) => {
      stopTimer();
      timer = setTimeout(() => {
        request.abort();
        fail(
          new Error(
            `Google Drive stopped receiving this file — no data moved for ${Math.round(
              wait / 60000,
            )} minutes${
              sent > 0
                ? ` after ${Math.round(sent / (1024 * 1024))} MB of ${Math.round(
                    file.size / (1024 * 1024),
                  )} MB`
                : ""
            }. Check the connection, then try again.`,
          ),
        );
      }, wait);
    };

    request.open("PUT", url);
    request.setRequestHeader("Content-Type", mimeType);
    request.upload.onprogress = (event) => {
      sent = event.loaded;
      arm(UPLOAD_STALL_MS);
      if (!onProgress || !event.lengthComputable || event.total === 0) return;
      onProgress(event.loaded / event.total);
    };
    // The answer starting to arrive is movement too.
    request.onreadystatechange = () => {
      if (request.readyState >= 2) arm(UPLOAD_STALL_MS);
    };
    // The whole file is sent; now only Google's confirmation is outstanding.
    request.upload.onload = () => arm(UPLOAD_FINISH_MS);
    request.onload = () =>
      succeed({
        ok: request.status >= 200 && request.status < 300,
        status: request.status,
        text: request.responseText,
      });
    // A blocked request (the preview iframe's CSP, or no network) rejects,
    // which is what sends the upload through the Convex relay instead.
    request.onerror = () => fail(new Error("Network request failed"));
    request.onabort = () => fail(new Error("Upload cancelled"));
    request.send(file);
    arm(UPLOAD_STALL_MS);
  });
}

/**
 * Uploads a File to the user's Google Drive.
 *
 * The browser asks a Convex action to open a Drive resumable-upload session,
 * then PUTs the file straight to Google. The bytes never pass through a Convex
 * function, which is what previously ran out of memory (and why function
 * arguments were never an option either).
 */
export async function uploadFileToDrive(
  file: File,
  name: string,
  callbacks: {
    startUpload: (args: {
      name: string;
      mimeType: string;
      size: number;
      /** The class whose studio folder the file belongs in. */
      code?: string;
    }) => Promise<{ uploadUrl: string; target: "vault" | "uploader" }>;
    finishUpload: (args: {
      fileId: string;
      name: string;
      mimeType: string;
      size: number;
    }) => Promise<Omit<DriveUploadResult, "target">>;
    cancelUpload?: (args: { uploadUrl: string }) => Promise<{ ok: boolean }>;
    /** How much of the file has been sent, 0–1. */
    onProgress?: (fraction: number) => void;
  },
  /** The class this upload belongs to, when it is a class upload. */
  classCode?: string | null,
): Promise<DriveUploadResult> {
  const mimeType = file.type || "application/octet-stream";
  const { uploadUrl, target } = await callbacks.startUpload({
    name,
    mimeType,
    size: file.size,
    ...(classCode ? { code: classCode } : {}),
  });

  let response: DrivePutResult;
  try {
    response = await putToDrive(uploadUrl, file, mimeType, callbacks.onProgress);
  } catch {
    // Direct call blocked (e.g. the preview iframe's CSP) — relay through the
    // Convex site, which is allowed to reach Google.
    try {
      response = await putToDrive(
        proxiedUploadUrl(uploadUrl),
        file,
        mimeType,
        callbacks.onProgress,
      );
    } catch (error) {
      // The session may have created a file; drop it so nothing is left behind.
      void callbacks.cancelUpload?.({ uploadUrl });
      throw error;
    }
  }

  if (!response.ok) {
    void callbacks.cancelUpload?.({ uploadUrl });
    throw uploadRefusal(response.status, response.text);
  }

  let json: { id?: string; name?: string; size?: string };
  try {
    json = JSON.parse(response.text) as { id?: string; name?: string; size?: string };
  } catch {
    throw new Error("Google Drive did not return a file id.");
  }
  if (!json.id) throw new Error("Google Drive did not return a file id.");
  const size = json.size ? Number(json.size) : file.size;
  const finished = await callbacks.finishUpload({
    fileId: json.id,
    name: json.name ?? name,
    mimeType,
    size,
  });
  return { ...finished, target };
}

/** How long a resolved Drive URL is reused before asking for a fresh one. */
const URL_TTL_MS = 10 * 60 * 1000;

interface CachedUrl {
  url: string;
  at: number;
}

const urlCache = new Map<string, CachedUrl>();

export function cachedDriveUrl(fileId: string): string | null {
  const hit = urlCache.get(fileId);
  if (!hit) return null;
  if (Date.now() - hit.at > URL_TTL_MS) {
    urlCache.delete(fileId);
    return null;
  }
  return hit.url;
}

export function cacheDriveUrl(fileId: string, url: string) {
  urlCache.set(fileId, { url, at: Date.now() });
}

export function clearDriveUrlCache() {
  urlCache.clear();
}

/**
 * Open Google's consent screen in a top-level tab.
 *
 * Google refuses to render the consent page inside an embedded frame (the
 * Freebuff preview runs the app in one), which shows up as "We're sorry, but
 * you do not have access to this page". A real browser tab avoids that, and
 * the callback lands back in the app where the reactive status query picks the
 * connection up.
 */
export function connectDrive(authUrl: { url: string }) {
  const opened = window.open(authUrl.url, "_blank", "noopener,noreferrer");
  if (!opened) {
    // Popup blocked — fall back to navigating this frame.
    window.location.assign(authUrl.url);
  }
}

/** Read the `?drive=…` result the OAuth callback adds to the URL. */
export function readDriveResult(
  search: URLSearchParams,
): "connected" | "denied" | "error" | null {
  const value = search.get("drive");
  if (value === "connected" || value === "denied" || value === "error") {
    return value;
  }
  return null;
}

/** Remove the `?drive=…` flag once it has been reported to the user. */
export function stripDriveResult(url: URL): string {
  const next = new URL(url.toString());
  next.searchParams.delete("drive");
  return `${next.pathname}${next.search}${next.hash}`;
}
