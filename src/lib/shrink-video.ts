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
 * that is missing, the conversion reports why instead of failing silently.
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

/** 1080p at 4 Mbps: a sixth of a 4K phone clip, comfortably inside the pipe. */
const TARGET_HEIGHT = 1080;
const TARGET_BITRATE = 4_000_000;
const TARGET_AUDIO_BITRATE = 128_000;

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

/** Why a clip could not be read on this machine, in words that help. */
function undecodableMessage(name: string): string {
  return `“${name}” is in a video format this computer cannot decode. Shrinking has to read the video first, so it cannot run here — Safari on a Mac or iPhone can do it, and so can Chrome or Edge on a machine with HEVC support installed.`;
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
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("There is no video inside that file.");

    const sourceWidth = await track.getDisplayWidth();
    const sourceHeight = await track.getDisplayHeight();
    // Never upscale, and only come down to 1080p when the clip is bigger.
    const height = Math.min(TARGET_HEIGHT, sourceHeight || TARGET_HEIGHT);
    const width =
      sourceWidth && sourceHeight
        ? Math.round((sourceWidth * height) / sourceHeight)
        : 0;

    const output = new Output({
      // Fast start puts the index at the front, so playback begins at once.
      format: new Mp4OutputFormat({ fastStart: "in-memory" }),
      target: new BufferTarget(),
    });

    const conversion = await Conversion.init({
      input,
      output,
      video: {
        height,
        fit: "contain",
        quality: new Quality({ bitrate: TARGET_BITRATE }),
        hardwareAcceleration: "prefer-hardware",
        keyFrameInterval: 2,
      },
      audio: { codec: "aac", quality: new Quality({ bitrate: TARGET_AUDIO_BITRATE }) },
    });

    if (!conversion.isValid) {
      const reasons = conversion.discardedTracks.map((entry) => entry.reason);
      throw new Error(
        reasons.includes("undecodable_source_codec")
          ? undecodableMessage(name)
          : `This video cannot be converted here (${
              reasons.join(", ") || "unsupported format"
            }).`,
      );
    }

    conversion.onProgress = (progress) =>
      report(`Shrinking to ${height}p…`, progress);
    await conversion.execute();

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
