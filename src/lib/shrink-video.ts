/**
 * Shrink an oversized video so it streams smoothly.
 *
 * `lib/link-video` converts a clip by loading it into ffmpeg's WebAssembly
 * filesystem, which needs the whole file in memory — fine for a 40 MB phone
 * clip, impossible for a 2.8 GB 4K recording. This module takes the other
 * route: WebCodecs decodes and re-encodes the video a few frames at a time and
 * the result is muxed as it goes, so memory stays flat no matter the size.
 *
 * The clips that stall are 4K at roughly 50 Mbps, which needs more bandwidth
 * than the relay can carry in real time. 1080p at 4 Mbps needs an eighth of
 * that and plays anywhere.
 *
 * The one hard limit is decoding: a browser can only shrink a format it can
 * read. Safari on Apple hardware decodes HEVC in hardware; Chrome and Edge need
 * the platform's HEVC support (on Windows, the HEVC Video Extensions). Where
 * that is missing the conversion is handed to `lib/shrink-software`, which
 * carries its own decoder and is slow but needs nothing installed.
 */
import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  UrlSource,
} from "mediabunny";
import { MAX_LINK_BYTES } from "./link-video";
import { assertSoftwareSizeOk, shrinkInSoftware } from "./shrink-software";

/** 1080p at 4 Mbps: a sixth of a 4K phone clip, comfortably inside the pipe. */
const TARGET_HEIGHT = 1080;
const TARGET_BITRATE = 4_000_000;
const TARGET_AUDIO_BITRATE = 128_000;

/**
 * Above this, a clip is heavier than a normal connection can stream.
 *
 * A file is not slow because it is big — a 400 MB clip at 5 Mbps plays fine.
 * Only the resolution and the rate the bytes arrive matter, which is what this
 * decides, so a perfectly good video is not re-encoded for nothing.
 */
const SMOOTH_BITRATE = 10_000_000;

export type ShrinkReport = (message: string, fraction: number | null) => void;

/** Where the source bytes come from: a chosen file, or a Drive URL. */
export type ShrinkSource =
  | { kind: "blob"; blob: Blob }
  | { kind: "url"; url: string; size?: number };

export interface ShrunkVideo {
  /** The smaller file, ready to upload. */
  file: File;
  /** Bytes before (0 when the source size is unknown). */
  before: number;
  /** Bytes after. */
  after: number;
  width: number;
  height: number;
}

/**
 * Whether this browser can transcode at all.
 *
 * Without WebCodecs there is no chunked path, and the in-memory converter
 * cannot handle files this large — so callers must check before promising
 * anything.
 */
export function canShrinkVideo(): boolean {
  return (
    typeof VideoEncoder !== "undefined" &&
    typeof VideoDecoder !== "undefined" &&
    typeof VideoFrame !== "undefined"
  );
}

/** "2.8 GB" / "150 MB", for the messages around a shrink. */
export function sizeText(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

/** What a clip is, and whether it actually needs re-saving. */
export interface VideoVerdict {
  /** True only when shrinking would genuinely make playback smoother. */
  needed: boolean;
  /**
   * False when the clip could not be read at all.
   *
   * Then `needed` means nothing: the file still has to be converted, because
   * nobody knows whether it plays. Callers must not treat it as "no need".
   */
  inspected: boolean;
  width: number;
  height: number;
  /** Average bitrate in bits per second; 0 when it could not be read. */
  bitrate: number;
  /** The codec as mediabunny names it ("hevc", "avc", …); "" when unknown. */
  codec: string;
  /** A plain-English line for the person, ready to show as-is. */
  reason: string;
}

/**
 * Look at a clip before spending minutes re-encoding it.
 *
 * Only the container has to be read, not the picture, so this is quick even for
 * a multi-gigabyte file, and it works on a machine that cannot decode the video
 * at all. Anything it cannot inspect is left alone rather than guessed at.
 */
export async function checkShrinkVideo(
  source: ShrinkSource,
  name: string,
): Promise<VideoVerdict> {
  const input = new Input({
    formats: ALL_FORMATS,
    source:
      source.kind === "blob"
        ? new BlobSource(source.blob)
        : new UrlSource(source.url),
  });

  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) {
      return {
        needed: false,
        inspected: true,
        width: 0,
        height: 0,
        bitrate: 0,
        codec: "",
        reason: `“${name}” has no video inside it`,
      };
    }

    const height = (await track.getDisplayHeight()) ?? 0;
    const width = (await track.getDisplayWidth()) ?? 0;
    const codec = track.codec ?? "";

    // A codec is not a size problem. An HEVC clip plays on an iPhone and a Mac
    // and shows nothing on a Windows PC without the HEVC extensions, however
    // small it is — so this is decided first, before any measurement of how
    // heavy the clip is.
    if (codec === "hevc") {
      return {
        needed: true,
        inspected: true,
        width,
        height,
        bitrate: 0,
        codec,
        reason: `It is HEVC, which Windows PCs and many Android phones cannot play without extra codecs`,
      };
    }

    // Bigger than 1080p is enough to say so without reading any frames — which
    // also keeps a 2.8 GB file from being downloaded just to measure it.
    if (height > TARGET_HEIGHT) {
      return {
        needed: true,
        inspected: true,
        width,
        height,
        bitrate: 0,
        codec,
        reason: `At ${height}p it is bigger than 1080p, so it needs more bandwidth than most connections carry`,
      };
    }

    const bitrate = await averageBitrate(track);
    const mbps = bitrate / 1_000_000;

    if (bitrate > SMOOTH_BITRATE) {
      return {
        needed: true,
        inspected: true,
        width,
        height,
        bitrate,
        codec,
        reason: `At ${mbps.toFixed(0)} Mbps it is heavier than a connection can stream smoothly`,
      };
    }

    const label = height ? `${height}p` : "This video";
    return {
      needed: false,
      inspected: true,
      width,
      height,
      bitrate,
      codec,
      reason: `${label}${
        bitrate ? ` at ${mbps.toFixed(1)} Mbps` : ""
      } already plays smoothly`,
    };
  } catch (error) {
    console.warn("Could not inspect video:", error);
    // Saying "no need to shrink" here was a lie: nothing was read, so nothing
    // is known. The caller converts it instead, and the reason carries the
    // error so a container this reader chokes on is visible.
    const detail = (error instanceof Error ? error.message : String(error ?? ""))
      .trim()
      .slice(0, 120);
    return {
      needed: false,
      inspected: false,
      width: 0,
      height: 0,
      bitrate: 0,
      codec: "",
      reason: `“${name}” could not be inspected on this device${
        detail ? ` (${detail})` : ""
      }`,
    };
  } finally {
    await input.dispose();
  }
}

/**
 * Whether a clip should be converted on the way into the vault.
 *
 * Two different problems lead here, and they are worth different amounts of
 * work. A codec problem is not about size: an HEVC clip is unplayable on a
 * Windows PC without the HEVC extensions whatever its size, so it is converted
 * every time. A bandwidth problem only matters for a big file — a short 4K clip
 * already streams fine on the machine that made it, and is left alone.
 */
export function shouldConvert(verdict: VideoVerdict, bytes: number): boolean {
  // "Not inspected" is not "fine": nothing was read, so nothing is known.
  if (!verdict.inspected) return true;
  if (!verdict.needed) return false;
  if (verdict.codec === "hevc") return true;
  return bytes >= MAX_LINK_BYTES;
}

/** Google's own reason inside an error body, for a message that explains it. */
function driveReason(body: string): string {
  const reason =
    /"reason"\s*:\s*"([^"]+)"/.exec(body)?.[1] ??
    /"message"\s*:\s*"([^"]+)"/.exec(body)?.[1] ??
    body;
  return reason.replace(/\s+/g, " ").trim().slice(0, 140);
}

/** What a refused Drive read means, and what clears it. */
function downloadRefused(name: string, status: number, body: string): Error {
  const detail = driveReason(body);
  // The account that holds the clip has lost its Drive connection — the clip
  // is fine, so say that instead of a generic refusal.
  if (/no longer connected/i.test(body)) {
    return new Error(
      `The Google Drive account that holds “${name}” is not connected any more, so Google Drive will not send the file. Connect Google Drive again on that account, then try again.`,
    );
  }
  if (/quota/i.test(body)) {
    return new Error(
      `Google Drive has used up the download limit for “${name}”, so it will not send the file at the moment. That clears within about a day — or make a copy of the clip in Drive, which starts with a fresh limit, and add that.`,
    );
  }
  if (status === 404) {
    return new Error(`“${name}” is no longer in Google Drive.`);
  }
  return new Error(
    `Google Drive refused to send “${name}”${detail ? ` (${detail})` : ""}. Download the clip in Drive and add it with “Add media”, which converts the file on this device instead of fetching it.`,
  );
}

/**
 * Pull a Drive clip into the page.
 *
 * ffmpeg's WebAssembly build can only read a file that sits on its own virtual
 * disk, so a clip from Drive is downloaded once and then read back from disk as
 * it converts — it is never copied into the WebAssembly heap, which is what
 * makes a multi-gigabyte clip possible at all.
 *
 * It comes down in ranges rather than one response. The relay in front of Drive
 * hands the whole file to a `<video>` element perfectly well, but a single full
 * response to `fetch` is cut off part-way through (the body read fails with
 * "Failed to fetch" and no CORS header comes back) — the same relay serves
 * ranges happily, and the player streams through them, which is why playback
 * works where one big download did not.
 */
async function downloadSource(
  url: string,
  name: string,
  report: ShrinkReport,
  knownSize = 0,
): Promise<Blob> {
  report(
    `Downloading “${name}” from Google Drive${
      knownSize > 0 ? ` (${sizeText(knownSize)})` : ""
    }…`,
    null,
  );

  /** Small enough for the relay to finish, big enough that a big clip is quick. */
  const CHUNK_BYTES = 4 * 1024 * 1024;
  const parts: Blob[] = [];
  let offset = 0;
  let total = knownSize;
  let type = "video/mp4";

  for (let guard = 0; guard < 10_000; guard++) {
    let response: Response | null;
    try {
      response = await fetch(url, {
        headers: { Range: `bytes=${offset}-${offset + CHUNK_BYTES - 1}` },
      });
    } catch {
      response = null;
    }

    if (response === null) {
      throw new Error(
        offset === 0
          ? `“${name}” could not be downloaded from Google Drive. Check the connection and try again.`
          : `Google Drive stopped sending “${name}” part-way through. Try again, or download the clip in Drive and add it with “Add media”.`,
      );
    }

    if (!response.ok && response.status !== 206) {
      const body = (await response.text().catch(() => "")).slice(0, 600);
      throw downloadRefused(name, response.status, body);
    }

    if (offset === 0) {
      // "bytes 0-4194303/18134614": the total is what makes progress real.
      const totalMatch = /\/(\d+)\s*$/.exec(
        response.headers.get("content-range") ?? "",
      );
      if (totalMatch) total = Number(totalMatch[1]);
      type = response.headers.get("content-type") || type;
    }

    let chunk: Blob;
    try {
      chunk = await response.blob();
    } catch {
      throw new Error(
        `Google Drive stopped sending “${name}” part-way through. Try again, or download the clip in Drive and add it with “Add media”.`,
      );
    }
    if (chunk.size === 0) break;
    parts.push(chunk);
    offset += chunk.size;
    report(
      `Downloading “${name}”${total > 0 ? ` (${sizeText(total)})` : ""}…`,
      total > 0 ? Math.min(1, offset / total) : null,
    );
    if (total > 0 ? offset >= total : chunk.size < CHUNK_BYTES) break;
  }

  if (parts.length === 0) {
    throw new Error(`Google Drive sent no video for “${name}”. Try again.`);
  }
  return new Blob(parts, { type });
}

/** Average bitrate in bits per second, or 0 when the container refuses. */
async function averageBitrate(track: unknown): Promise<number> {
  const candidate = track as {
    computePacketStats?: (
      count: number,
    ) => Promise<{ averageBitrate: number }>;
  };
  if (typeof candidate.computePacketStats !== "function") return 0;
  try {
    const stats = await candidate.computePacketStats(120);
    return Number.isFinite(stats.averageBitrate) ? stats.averageBitrate : 0;
  } catch {
    // Some containers refuse statistics; the caller falls back to the target.
    return 0;
  }
}

/**
 * Whether this browser can decode the track at all.
 *
 * mediabunny asks the browser's own decoder. When it cannot answer, assume it
 * can: the conversion attempt then reports the truth for the video's codec.
 */
async function canDecodeTrack(track: unknown): Promise<boolean> {
  const candidate = track as { canDecode?: () => Promise<boolean> };
  if (typeof candidate.canDecode !== "function") return true;
  try {
    return await candidate.canDecode();
  } catch {
    return true;
  }
}

/**
 * Convert a file this app's own reader cannot open.
 *
 * ffmpeg's WebAssembly build understands containers mediabunny rejects, so it
 * is the last resort. Nothing is known about the clip yet — the software
 * converter asks ffmpeg for its length itself and produces 1080p.
 */
async function shrinkUnreadable(
  source: ShrinkSource,
  name: string,
  report: ShrinkReport,
): Promise<ShrunkVideo> {
  const blob =
    source.kind === "blob"
      ? source.blob
      : await downloadSource(source.url, name, report, source.size);
  const shrunk = await shrinkInSoftware(blob, {
    name,
    height: TARGET_HEIGHT,
    durationSeconds: 0,
    report,
  });
  return {
    file: shrunk.file,
    before: blob.size,
    after: shrunk.after,
    width: 0,
    // The software converter reports the height it actually produced: a long
    // clip is stepped down rather than refused.
    height: shrunk.height,
  };
}

/** How long the clip is, for the software estimate. 0 when it cannot be read. */
async function durationOf(input: Input): Promise<number> {
  try {
    const seconds = await input.computeDuration();
    return Number.isFinite(seconds) ? seconds : 0;
  } catch {
    return 0;
  }
}

/**
 * Re-encode a video at 1080p / 4 Mbps.
 *
 * Rejects with a message written for the person watching, so the caller can
 * show it as-is. Never touches the original: the caller decides what to do
 * with the result.
 */
export async function shrinkVideo(
  source: ShrinkSource,
  name: string,
  report: ShrinkReport,
): Promise<ShrunkVideo> {
  if (!canShrinkVideo()) {
    throw new Error(
      "This browser cannot convert video. Try Safari, Chrome or Edge on a computer.",
    );
  }

  report("Reading the video…", null);
  const input = new Input({
    formats: ALL_FORMATS,
    source:
      source.kind === "blob"
        ? new BlobSource(source.blob)
        : new UrlSource(source.url),
  });

  try {
    // The reader cannot open this container at all. ffmpeg usually can, so the
    // clip is converted there instead of giving up — a Drive file included,
    // which is downloaded first.
    const track = await input
      .getPrimaryVideoTrack()
      .catch(() => "unreadable" as const);
    if (track === "unreadable") {
      return await shrinkUnreadable(source, name, report);
    }
    if (!track) throw new Error("There is no video inside that file.");

    const sourceWidth = await track.getDisplayWidth();
    const sourceHeight = await track.getDisplayHeight();
    // Never upscale, and only come down to 1080p when the clip is bigger.
    const height = Math.min(TARGET_HEIGHT, sourceHeight || TARGET_HEIGHT);
    const width =
      sourceWidth && sourceHeight
        ? Math.round((sourceWidth * height) / sourceHeight)
        : 0;

    // Storage must not grow: an HEVC clip that already sits at 2.5 Mbps is
    // re-encoded at that same rate rather than pushed up to the 4 Mbps target,
    // so converting it to H.264 costs pixels, not megabytes.
    const sourceBitrate = await averageBitrate(track);
    const targetBitrate =
      sourceBitrate > 0
        ? Math.min(TARGET_BITRATE, Math.round(sourceBitrate))
        : TARGET_BITRATE;

    /**
     * Fall back to the software converter.
     *
     * A Drive clip takes the same route: the bytes are fetched once, then read
     * from disk as it converts. Nothing is written until the smaller file
     * exists, so a failure here leaves the clip exactly as it was.
     */
    const convertInSoftware = async (): Promise<ShrunkVideo> => {
      const durationSeconds = await durationOf(input);
      // Said before gigabytes come down, not after: a clip too long for the
      // browser's memory is refused either way, and asking first is free.
      assertSoftwareSizeOk(name, durationSeconds, targetBitrate, sourceHeight);
      const blob =
        source.kind === "blob"
          ? source.blob
          : await downloadSource(source.url, name, report, source.size);
      const shrunk = await shrinkInSoftware(blob, {
        name,
        height,
        durationSeconds,
        sourceHeight,
        report,
        bitrate: targetBitrate,
      });
      return {
        file: shrunk.file,
        before: blob.size,
        after: shrunk.after,
        width,
        height: shrunk.height,
      };
    };

    // No decoder here means the chunked path cannot even start.
    if (!(await canDecodeTrack(track))) return await convertInSoftware();

    const output = new Output({
      // Fast start puts the index at the front, so playback begins at once.
      format: new Mp4OutputFormat({ fastStart: "in-memory" }),
      target: new BufferTarget(),
    });

    /**
     * Build the chunked conversion, or say the browser cannot encode.
     *
     * mediabunny configures the browser's encoder while it sets this up, so a
     * browser with no usable H.264 encoder fails here rather than at the first
     * frame — with Chrome's "Unsupported configuration" DOMException.
     */
    let conversion: Conversion;
    try {
      conversion = await Conversion.init({
        input,
        output,
        video: {
          // Always H.264: converting is mostly done to leave HEVC behind, and a
          // clip that stays HEVC plays nowhere but Safari.
          codec: "avc",
          height,
          fit: "contain",
          quality: new Quality({ bitrate: targetBitrate }),
          hardwareAcceleration: "prefer-hardware",
          keyFrameInterval: 2,
        },
        audio: {
          codec: "aac",
          quality: new Quality({ bitrate: TARGET_AUDIO_BITRATE }),
        },
      });
    } catch {
      report(
        "This browser has no video encoder it can use — converting in software instead…",
        null,
      );
      return await convertInSoftware();
    }

    if (!conversion.isValid) {
      const reasons = conversion.discardedTracks.map((entry) => entry.reason);
      // A codec the browser cannot decode is the one case the software
      // converter can still rescue.
      if (reasons.includes("undecodable_source_codec")) {
        return await convertInSoftware();
      }
      throw new Error(
        `This video cannot be converted here (${
          reasons.join(", ") || "unsupported format"
        }).`,
      );
    }

    conversion.onProgress = (progress) =>
      report(`Shrinking to ${height}p…`, progress);
    try {
      await conversion.execute();
    } catch {
      // The browser declined its own encoder — an H.264 encoder can be missing
      // even where WebCodecs exists (some Chromium builds, older Android, or a
      // machine with no hardware encoder). "Configure" fails at the first
      // frame, so nothing was written; ffmpeg carries its own encoder and is
      // slow but needs nothing installed, which is the whole point of it.
      report("This browser has no video encoder it can use — converting in software instead…", null);
      return await convertInSoftware();
    }

    const buffer = output.target.buffer;
    if (!buffer) throw new Error("The conversion produced no output.");

    const before = source.kind === "blob" ? source.blob.size : (source.size ?? 0);
    const stem = name.replace(/\.[^.]+$/, "") || name;
    return {
      file: new File([buffer], `${stem}.mp4`, {
        type: "video/mp4",
        lastModified: Date.now(),
      }),
      before,
      after: buffer.byteLength,
      width,
      height,
    };
  } finally {
    await input.dispose();
  }
}
