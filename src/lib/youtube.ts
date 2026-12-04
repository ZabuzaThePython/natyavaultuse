/**
 * YouTube links as vault media.
 *
 * A pasted link becomes a shelf entry that plays in an embedded player: no
 * bytes are downloaded, so there is nothing to upload to Drive and nothing to
 * delete when the entry is removed.
 */

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * The 11-character video id in a YouTube link, or null.
 *
 * Accepts the forms people actually paste: `youtu.be/<id>`, `watch?v=<id>`,
 * `/shorts/<id>`, `/embed/<id>`, `/live/<id>`, `/v/<id>`, and a bare id.
 */
export function youtubeIdFrom(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  if (VIDEO_ID.test(raw)) return raw;

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
  const parts = url.pathname.split("/").filter(Boolean);

  if (host === "youtu.be") {
    const id = parts[0] ?? "";
    return VIDEO_ID.test(id) ? id : null;
  }
  if (host !== "youtube.com" && host !== "youtube-nocookie.com") return null;

  const queryId = url.searchParams.get("v") ?? "";
  if (VIDEO_ID.test(queryId)) return queryId;

  const [prefix, id] = parts;
  if (
    prefix !== undefined &&
    id !== undefined &&
    ["shorts", "embed", "live", "v"].includes(prefix) &&
    VIDEO_ID.test(id)
  ) {
    return id;
  }
  return null;
}

/** Embed player for a video id (`youtube-nocookie.com` keeps tracking out). */
export function youtubeEmbedUrl(id: string): string {
  return `https://www.youtube-nocookie.com/embed/${id}?rel=0`;
}

/** Poster frame for the gallery card. */
export function youtubeThumbUrl(id: string): string {
  return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}
