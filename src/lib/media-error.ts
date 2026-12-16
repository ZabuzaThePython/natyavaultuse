/**
 * Why a clip will not play, asked rather than guessed.
 *
 * A media element only says "I could not play this" — the code it reports is
 * the same whether the bytes were unreadable, the file was deleted, or the
 * storage refused to hand it over. This module asks the URL itself what
 * happened, so the player can say something true: an exhausted Google Drive
 * download limit is not a broken codec, and telling someone to re-export a clip
 * that is perfectly fine sends them off to fix the wrong thing.
 */

export type PlaybackProblemKind =
  | "quota"
  | "permission"
  | "reconnect"
  | "missing"
  | "expired"
  | "busy"
  | "served"
  | "unreachable";

export interface PlaybackProblem {
  kind: PlaybackProblemKind;
  /** Plain words for the person watching. Empty when the bytes did arrive. */
  message: string;
}

/** Google Drive has used up how much this one file may be downloaded. */
const QUOTA_MESSAGE =
  "Google Drive is refusing to serve this file right now: the download limit for it has been used up. In practice that clears within about a day — or make a copy of the file in Drive and use that, since a copy starts with a fresh limit. Nothing is wrong with the clip itself.";

const PERMISSION_MESSAGE =
  "Google Drive would not hand this file over. The connection may have expired, or the file was moved or its sharing changed — reconnect Google Drive, or check it is still in the account's Drive.";

const RECONNECT_MESSAGE =
  "The Google Drive account that holds this clip is not connected to NatyaVault any more, so Google Drive will not hand the file over. That account needs to open the Media Vault and connect Google Drive again — clips play straight away after that. Nothing is wrong with the clip itself.";

const RECONNECT_READ_MESSAGE =
  "The Google Drive account that holds this clip is not connected any more. Shrinking has to read the whole file from that Drive, so connect Google Drive again on that account, then try again. Nothing is wrong with the clip itself.";

const MISSING_MESSAGE =
  "This file is no longer in Google Drive — it was moved, renamed or deleted.";

const EXPIRED_MESSAGE =
  "This clip's play link has expired. Reopen the vault page to get a fresh one.";

const BUSY_MESSAGE =
  "Google Drive is asking us to slow down. Give it a minute and play it again.";

/**
 * Ask the source what it answers.
 *
 * A two-byte range request is enough, and its body is dropped immediately, so
 * checking a 2.8 GB file costs nothing and never starts a real download. `Range`
 * is one of the few headers a browser may send cross-origin without a preflight,
 * which is why this works against the Drive relay.
 */
export async function explainPlaybackFailure(
  src: string,
): Promise<PlaybackProblem> {
  let response: Response;
  try {
    response = await fetch(src, {
      method: "GET",
      headers: { Range: "bytes=0-1" },
    });
  } catch {
    return {
      kind: "unreachable",
      message:
        "The clip could not be reached at all. Check the connection and try again.",
    };
  }

  // The bytes are being served, so the file is fine and the browser is what
  // cannot read it — the caller knows the codec story better than we do.
  if (response.ok || response.status === 206) {
    void response.body?.cancel().catch(() => undefined);
    return { kind: "served", message: "" };
  }

  let body = "";
  try {
    body = (await response.text()).slice(0, 400);
  } catch {
    // No body to read: the status still tells us enough.
  }

  // The account that holds the file has lost its Google Drive connection:
  // no download limit or permission change is behind this, only that account
  // has to connect again.
  if (/no longer connected/i.test(body)) {
    return { kind: "reconnect", message: RECONNECT_MESSAGE };
  }
  if (response.status === 403 && /quota/i.test(body)) {
    return { kind: "quota", message: QUOTA_MESSAGE };
  }
  if (response.status === 403 && /(permission|forbidden|insufficient)/i.test(body)) {
    return { kind: "permission", message: PERMISSION_MESSAGE };
  }
  if (response.status === 401 || response.status === 403) {
    return { kind: "permission", message: PERMISSION_MESSAGE };
  }
  if (response.status === 404) {
    return { kind: "missing", message: MISSING_MESSAGE };
  }
  if (response.status === 410) {
    return { kind: "expired", message: EXPIRED_MESSAGE };
  }
  if (response.status === 429 || response.status >= 500) {
    return { kind: "busy", message: BUSY_MESSAGE };
  }
  return {
    kind: "unreachable",
    message: `The clip could not be played — the storage answered ${response.status}.`,
  };
}

/**
 * The same plain answer for an error that arrives as text.
 *
 * The converter reads the file through `fetch`, and a refusal there surfaces as
 * "Error fetching …: 403 Forbidden". Shrinking needs the whole file, so the
 * download limit matters just as much — and the raw message says none of that.
 */
export function explainRefusedRead(message: string): string | null {
  if (/no longer connected/i.test(message)) {
    return RECONNECT_READ_MESSAGE;
  }
  if (/quota/i.test(message)) {
    return "Google Drive is refusing to serve this file: the download limit for it has been used up. Shrinking has to read the whole file, so it cannot run until Drive allows the download again — usually within about a day. A copy of the file in Drive starts with a fresh limit.";
  }
  if (/\b403\b/.test(message)) {
    return "Google Drive refused to hand this file over. That is usually the file's download limit being used up, which clears within about a day; a copy in Drive starts with a fresh limit. Shrinking has to read the whole file, so it cannot run until Drive allows it.";
  }
  if (/\b404\b/.test(message)) {
    return "That file is no longer in Google Drive — it was moved, renamed or deleted.";
  }
  return null;
}
