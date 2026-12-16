import { httpRouter } from "convex/server";
import { httpAction, type ActionCtx } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { auth } from "./auth";

const http = httpRouter();

auth.addHttpRoutes(http);

/**
 * Upload relay.
 *
 * The preview runs the app inside an iframe whose Content-Security-Policy only
 * allows the Convex hosts, so the browser cannot PUT straight to Google Drive.
 * This route streams the request body on to the Drive upload session instead,
 * so the bytes are never buffered here (which is what ran the isolate out of
 * memory when the upload went through a Convex function).
 */
const GOOGLE_UPLOAD_PREFIX = "https://www.googleapis.com/upload/";

const uploadCors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "3600",
};

http.route({
  path: "/drive/upload-proxy",
  method: "OPTIONS",
  handler: httpAction(async () =>
    new Response(null, { status: 204, headers: uploadCors }),
  ),
});

http.route({
  path: "/drive/upload-proxy",
  method: "PUT",
  handler: httpAction(async (_ctx, request) => {
    const target = new URL(request.url).searchParams.get("uploadUrl");
    // Only ever relay to Google's own upload endpoint — never an arbitrary host.
    if (!target || !target.startsWith(GOOGLE_UPLOAD_PREFIX)) {
      return new Response("Invalid upload URL", {
        status: 400,
        headers: uploadCors,
      });
    }
    const contentType =
      request.headers.get("Content-Type") ?? "application/octet-stream";
    try {
      const upstream = await fetch(target, {
        method: "PUT",
        headers: { "Content-Type": contentType },
        body: request.body,
        // Required by runtimes that accept streamed request bodies.
        // @ts-expect-error duplex is not in the DOM RequestInit type
        duplex: "half",
      });
      const text = await upstream.text();
      return new Response(text, {
        status: upstream.status,
        headers: { "Content-Type": "application/json", ...uploadCors },
      });
    } catch (error) {
      return new Response(
        JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }),
        { status: 502, headers: { "Content-Type": "application/json", ...uploadCors } },
      );
    }
  }),
});

/**
 * Drive media relay.
 *
 * Playback runs in an `<audio>`/`<video>` element, which can only authenticate
 * with a URL — and Google rejects the `access_token` query parameter on Drive
 * downloads (403) while accepting the same token as an `Authorization` header.
 * The browser streams the file from here instead and this route adds the
 * header, so playback works again (and, being a Convex host, it is not blocked
 * by the preview iframe's Content-Security-Policy either).
 *
 * Range requests are forwarded untouched so seeking and progressive playback
 * keep working, and 206/Content-Range are relayed back.
 */
const GOOGLE_MEDIA_PREFIX = "https://www.googleapis.com/drive/v3/files/";

/**
 * A plain refusal the app can read.
 *
 * Every answer from this relay must carry the CORS header, errors included:
 * the player follows a failed load with a small fetch to learn why, and a
 * refusal without the header fails as "could not be reached" — hiding the
 * real reason (an expired link, a disconnected Drive) behind a vague
 * connection message.
 */
function mediaRefusal(status: number, detail: string): Response {
  return new Response(detail, {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "content-type": "text/plain; charset=utf-8",
    },
  });
}

async function relayDriveMedia(ctx: ActionCtx, request: Request) {
  const params = new URL(request.url).searchParams;
  let fileId = params.get("fileId");
  let accessToken = params.get("access_token");

  // Class uploads play through an opaque, expiring link: the stored Drive
  // token (class archive or uploader) is resolved here, so no Google access
  // token ever appears in a page.
  const grant = params.get("grant");
  if (grant) {
    const resolved = await ctx.runMutation(internal.drive.grantFor, {
      token: grant,
    });
    if (resolved === null) {
      return mediaRefusal(410, "This media link has expired");
    }
    fileId = resolved.fileId;
    try {
      const minted = await ctx.runAction(internal.drive.tokenForGrant, {
        ...(resolved.ownerUserId ? { ownerUserId: resolved.ownerUserId } : {}),
      });
      accessToken = minted.accessToken;
    } catch {
      // The account that holds the file is not connected any more (its Google
      // grant expired or was removed). The file is fine; that account has to
      // connect again. "no longer connected" is the phrase the player looks
      // for (see explainPlaybackFailure in src/lib/media-error.ts).
      return mediaRefusal(
        403,
        "The Google Drive account that holds this file is no longer connected.",
      );
    }
  }

  if (!fileId || !accessToken) {
    return mediaRefusal(400, "Missing fileId or access token");
  }
  const headers = new Headers({ Authorization: `Bearer ${accessToken}` });
  const range = request.headers.get("Range");
  if (range) headers.set("Range", range);

  let upstream: Response;
  try {
    upstream = await fetch(
      `${GOOGLE_MEDIA_PREFIX}${encodeURIComponent(fileId)}?alt=media`,
      { headers },
    );
  } catch {
    return mediaRefusal(502, "Google Drive did not answer");
  }
  const passthrough = new Headers({ "Access-Control-Allow-Origin": "*" });
  for (const name of [
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "cache-control",
    "etag",
    "last-modified",
  ]) {
    const value = upstream.headers.get(name);
    if (value) passthrough.set(name, value);
  }
  if (!upstream.ok) {
    // Google's reason — `downloadQuotaExceeded`, `cannotDownloadFile`, … — was
    // being thrown away, leaving the app and the player able to say only "403".
    // The difference between a used-up download limit and a permission problem
    // is the whole answer, so it is passed through.
    const detail = (await upstream.text().catch(() => "")).slice(0, 600);
    return mediaRefusal(upstream.status, detail || `Drive answered ${upstream.status}`);
  }
  return new Response(upstream.body, {
    status: upstream.status,
    headers: passthrough,
  });
}

http.route({
  path: "/drive/media-proxy",
  method: "GET",
  handler: httpAction(async (ctx, request) => relayDriveMedia(ctx, request)),
});

/**
 * Google Drive OAuth redirect target. Google sends the user back here with
 * `code` + `state`; we exchange the code for tokens server-side, then bounce
 * the browser into the app.
 *
 * Register this exact URL on the OAuth client:
 *   <CONVEX_SITE_URL>/drive/callback
 */
http.route({
  path: "/drive/callback",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state") ?? undefined;
    const error = url.searchParams.get("error");

    // The exchange consumes (deletes) the one-time state row, so read it first
    // to learn where the browser should land. Otherwise any failure — a denied
    // consent, an expired code — would leave us with no app origin and drop the
    // user on the Convex site, which serves no app.
    let returnTo = "/dashboard/vault";
    let origin = appOrigin(request);
    if (state) {
      const pending = await ctx.runQuery(internal.drive.peekState, {
        nonce: state,
      });
      if (pending) {
        returnTo = pending.returnTo;
        if (pending.origin) origin = pending.origin;
      }
    }

    if (error || !code || !state) {
      const target = new URL(returnTo, `${origin}/`);
      target.searchParams.set("drive", error ? "denied" : "error");
      return Response.redirect(target.toString(), 302);
    }

    let result: "connected" | "error" = "error";
    try {
      const exchanged = await ctx.runAction(api.drive.exchange, { code, state });
      returnTo = exchanged.returnTo;
      if (exchanged.origin) origin = exchanged.origin;
      result = "connected";
    } catch (caught) {
      console.error("Drive OAuth exchange failed:", caught);
    }

    const target = new URL(returnTo, `${origin}/`);
    target.searchParams.set("drive", result);
    return Response.redirect(target.toString(), 302);
  }),
});

/** Where the app is served: APP_ORIGIN env → referer → the Convex site URL. */
function appOrigin(request: Request): string {
  const configured = process.env.APP_ORIGIN;
  if (configured) return configured.replace(/\/$/, "");
  const referer = request.headers.get("referer");
  if (referer) {
    try {
      return new URL(referer).origin;
    } catch {
      // fall through
    }
  }
  return process.env.CONVEX_SITE_URL ?? "http://localhost:5173";
}

export default http;
