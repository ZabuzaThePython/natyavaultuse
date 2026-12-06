/**
 * Links that point at a real video file, turned into a `.mov` in the browser.
 *
 * A YouTube, Drive or Instagram link is only ever an embedded player: those
 * hosts serve the video through their own page and do not let anyone read the
 * bytes, so there is nothing to convert — and quietly pulling the stream out
 * would break the host's terms. A link that names a file, though
 * (`https://…/rehearsal.mp4`), can be read, remuxed into QuickTime `.mov`
 * here in the page, and then saved to the vault like any chosen file.
 *
 * Everything happens in the browser — the download, the conversion and the
 * upload. That is deliberate: this app deploys to a Cloudflare Worker, which
 * cannot run a binary, spawn `ffmpeg`, or hold a video in memory. ffmpeg is
 * compiled to WebAssembly and runs on the viewer's own machine instead.
 */

import { FFmpeg } from "@ffmpeg/ffmpeg";
import { toBlobURL } from "@ffmpeg/util";

/**
 * Where the WebAssembly build of ffmpeg is fetched from (same version).
 *
 * The `esm` build is required, not `umd`: ffmpeg starts its worker as a module
 * worker, so `importScripts` throws and the worker falls back to `import()` —
 * which only understands an ES module. Handing it the UMD bundle fails with
 * "failed to import ffmpeg-core.js".
 */
const CORE_VERSION = "0.12.10";
const CORE_BASE = `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/esm`;

/**
 * Largest source file that will be attempted.
 *
 * The whole clip is held in the WebAssembly heap together with its `.mov`
 * output, and that heap is addressable with 32 bits, so a bigger file runs out
 * of memory part-way through rather than finishing. Refusing early with a
 * clear limit beats a transcode that dies after ten minutes.
 */
export const MAX_LINK_BYTES = 250 * 1024 * 1024;

/** Progress for the dialog: what is happening, and how far along it is. */
export type LinkReport = (message: string, fraction: number | null) => void;

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|ogv|3gp|flv|wmv|ts)$/i;

const EXT_BY_TYPE: Record<string, string> = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "video/x-matroska": ".mkv",
  "video/x-msvideo": ".avi",
  "video/ogg": ".ogv",
  "video/3gpp": ".3gp",
};

/** Whether a link's path plainly names a video file (a hint, not a promise). */
export function looksLikeVideoFile(link: string): boolean {
  try {
    return VIDEO_EXT.test(new URL(link.trim()).pathname);
  } catch {
    return false;
  }
}

/** "1.4 GB" style label for the size limits in a message. */
function sizeLabel(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/** A title that is safe to use as a Drive file name. */
function safeName(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return cleaned || "Video";
}

// ------------------------------------------------------------------ engine

let engine: Promise<FFmpeg> | null = null;

/**
 * The one ffmpeg instance for this page.
 *
 * The WebAssembly core is about 30 MB, so it is fetched the first time a link
 * is converted and reused afterwards. A failed load is forgotten, so a retry
 * after a dropped connection tries again instead of reusing the rejection.
 */
export function ffmpegEngine(report: LinkReport): Promise<FFmpeg> {
  if (engine === null) {
    engine = (async () => {
      report("Loading the video engine (about 30 MB, first time only)…", null);
      const ffmpeg = new FFmpeg();
      const [coreURL, wasmURL] = await Promise.all([
        toBlobURL(`${CORE_BASE}/ffmpeg-core.js`, "text/javascript"),
        toBlobURL(`${CORE_BASE}/ffmpeg-core.wasm`, "application/wasm"),
      ]);
      await ffmpeg.load({ coreURL, wasmURL });
      return ffmpeg;
    })().catch((error: unknown) => {
      engine = null;
      const reason = error instanceof Error ? error.message : String(error ?? "");
      throw new Error(
        `The video engine could not load${reason ? ` (${reason.slice(0, 100)})` : ""}. Check your connection and try again.`,
      );
    });
  }
  return engine;
}

// ---------------------------------------------------------------- download

/**
 * Read the bytes behind a link.
 *
 * Cross-origin access is the usual failure: a host that does not send
 * `Access-Control-Allow-Origin` cannot be read from a page at all, and no
 * amount of retrying changes that — so the message says what to do instead.
 */
async function fetchBytes(
  link: string,
  report: LinkReport,
): Promise<{ bytes: Uint8Array; extension: string }> {
  let target: URL;
  try {
    target = new URL(link.trim());
  } catch {
    throw new Error("That isn't a valid link.");
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error("Only http and https links can be read.");
  }

  report("Reading the video…", null);

  let response: Response;
  try {
    response = await fetch(target.href, {
      mode: "cors",
      credentials: "omit",
      redirect: "follow",
    });
  } catch {
    throw new Error(
      "That host won't let the app read the file. Open the link, download it, then use “Choose a file” — or ask for a direct link to the video file itself.",
    );
  }

  if (!response.ok) {
    throw new Error(
      `That link answered ${response.status}. Open it in a browser to check it still works.`,
    );
  }

  const contentType = (response.headers.get("Content-Type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();

  // A share page (HTML) is not the video. Catching it here gives a clear
  // message instead of an ffmpeg error about an unreadable input.
  if (
    contentType.startsWith("text/") ||
    contentType.includes("html") ||
    contentType.includes("json")
  ) {
    throw new Error(
      "That link is a web page, not a video file. Use a link that points straight at the file (ending in .mp4, .mov, .webm…).",
    );
  }

  const announced = Number(response.headers.get("Content-Length") ?? 0);
  if (Number.isFinite(announced) && announced > MAX_LINK_BYTES) {
    throw new Error(
      `That video is ${sizeLabel(announced)}. Links can be converted up to ${sizeLabel(MAX_LINK_BYTES)} — download it and upload the file instead.`,
    );
  }

  const extension =
    EXT_BY_TYPE[contentType] ??
    (VIDEO_EXT.exec(target.pathname)?.[0].toLowerCase() || ".mp4");

  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > MAX_LINK_BYTES) {
      throw new Error(
        `That video is ${sizeLabel(buffer.byteLength)}, over the ${sizeLabel(MAX_LINK_BYTES)} limit.`,
      );
    }
    return { bytes: buffer, extension };
  }

  // Streamed so the dialog can show real progress instead of a frozen spinner.
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    loaded += value.byteLength;
    if (loaded > MAX_LINK_BYTES) {
      void reader.cancel();
      throw new Error(
        `That video is larger than ${sizeLabel(MAX_LINK_BYTES)}, so it is too big to convert here.`,
      );
    }
    // The chunk belongs to the reader's buffer, so keep a copy.
    chunks.push(new Uint8Array(value));
    report(
      "Reading the video…",
      announced > 0 ? Math.min(1, loaded / announced) : null,
    );
  }

  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (loaded === 0) throw new Error("That link returned an empty file.");

  return { bytes, extension };
}

// ---------------------------------------------------------------- convert

/**
 * Codecs the browsers that run this app can actually decode.
 *
 * A `.mov` holding HEVC (what every recent iPhone records) or PCM audio will
 * be stored happily and then refuse to play in Chrome and Edge — the clip
 * either never starts or plays with no sound. So the conversion only copies a
 * stream when it is one of these, and re-encodes anything else.
 */
const COPYABLE_VIDEO = new Set(["h264"]);
const COPYABLE_AUDIO = new Set(["aac", "mp3"]);

/**
 * The codecs inside a file, read from ffmpeg's own report on it.
 *
 * Running `ffmpeg -i` with no output writes the stream list to the log and
 * exits non-zero, which is the cheapest way to ask "what is in here?" without
 * ffprobe (the WebAssembly build ships no separate binary).
 */
async function probeCodecs(
  ffmpeg: FFmpeg,
  inputName: string,
): Promise<{ video: string | null; audio: string | null }> {
  let log = "";
  const onLog = ({ message }: { message: string }) => {
    log += `${message}\n`;
  };
  ffmpeg.on("log", onLog);
  try {
    // Expected to fail: there is no output file to write.
    await ffmpeg.exec(["-i", inputName]).catch(() => undefined);
  } finally {
    ffmpeg.off("log", onLog);
  }
  return {
    video: /Video:\s*([A-Za-z0-9_]+)/.exec(log)?.[1]?.toLowerCase() ?? null,
    audio: /Audio:\s*([A-Za-z0-9_]+)/.exec(log)?.[1]?.toLowerCase() ?? null,
  };
}

/**
 * Rewrap the video as a QuickTime `.mov` built to play anywhere.
 *
 * Streams are copied when they are already H.264 + AAC — that keeps the
 * original quality and takes seconds. Anything else (HEVC from a phone, VP9
 * from a `.webm`, Opus or PCM audio) is re-encoded, because copying it would
 * produce a file this app cannot play back. The index is always moved to the
 * front (`+faststart`), so playback starts instead of waiting for the whole
 * file.
 */
async function remuxToMov(
  bytes: Uint8Array,
  inputName: string,
  report: LinkReport,
): Promise<Blob> {
  const ffmpeg = await ffmpegEngine(report);
  const outputName = "converted.mov";

  await ffmpeg.writeFile(inputName, bytes);

  const onProgress = ({ progress }: { progress: number }) => {
    report(
      "Converting to QuickTime .mov…",
      Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : null,
    );
  };
  ffmpeg.on("progress", onProgress);

  try {
    report("Checking the video…", null);
    const codecs = await probeCodecs(ffmpeg, inputName);
    const playable =
      codecs.video !== null &&
      COPYABLE_VIDEO.has(codecs.video) &&
      (codecs.audio === null || COPYABLE_AUDIO.has(codecs.audio));

    report("Converting to QuickTime .mov…", null);
    let code = await ffmpeg.exec([
      "-i",
      inputName,
      ...(playable
        ? ["-c", "copy"]
        : [
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "23",
            "-c:a",
            "aac",
            "-b:a",
            "160k",
          ]),
      "-movflags",
      "+faststart",
      "-f",
      "mov",
      outputName,
    ]);

    if (code !== 0 && playable) {
      // The copy failed for a reason the codec check did not catch; re-encode
      // rather than hand back a file nothing can play.
      report("Converting to QuickTime .mov (re-encoding)…", null);
      code = await ffmpeg.exec([
        "-i",
        inputName,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-c:a",
        "aac",
        "-b:a",
        "160k",
        "-movflags",
        "+faststart",
        "-f",
        "mov",
        outputName,
      ]);
    }

    if (code !== 0) {
      throw new Error(
        "That video's format could not be converted to .mov. Download it and upload the file as it is.",
      );
    }

    const data = await ffmpeg.readFile(outputName);
    if (typeof data === "string") {
      throw new Error("The conversion produced no video. Try another link.");
    }
    // Copy out of the WebAssembly heap: the next command reuses that memory.
    return new Blob([new Uint8Array(data)], { type: "video/quicktime" });
  } finally {
    ffmpeg.off("progress", onProgress);
    // The clip can be large, so always drop both files — a failed attempt
    // would otherwise keep a copy in memory until the page is reloaded.
    await ffmpeg.deleteFile(inputName).catch(() => undefined);
    await ffmpeg.deleteFile(outputName).catch(() => undefined);
  }
}

/** Wrap converted bytes as a `.mov` file with the given name. */
async function bytesToMovFile(
  bytes: Uint8Array,
  extension: string,
  name: string,
  report: LinkReport,
): Promise<File> {
  report("Converting to QuickTime .mov…", null);
  const mov = await remuxToMov(bytes, `source${extension}`, report);
  return new File([mov], `${safeName(name)}.mov`, {
    type: "video/quicktime",
    lastModified: Date.now(),
  });
}

/** "IMG_5773.mov" → "IMG_5773". */
function baseName(name: string): string {
  return name.replace(/\.[^.]+$/, "") || name;
}

/** The extension on a file name, so ffmpeg can sniff the container. */
function extensionOf(name: string): string {
  const match = /\.([A-Za-z0-9]+)$/.exec(name);
  return match ? `.${match[1].toLowerCase()}` : "";
}

/**
 * Read a link and return the video as a `.mov` file, ready to store.
 *
 * Rejects with a message written for the person who pasted the link, so the
 * dialog can show it as-is.
 */
export async function linkToMovFile(
  link: string,
  title: string,
  report: LinkReport,
): Promise<File> {
  const { bytes, extension } = await fetchBytes(link, report);
  return bytesToMovFile(bytes, extension, title, report);
}

/** What happened when a video was made safe to play. */
export interface PlayableResult {
  /** What to store: a converted `.mov`, or the original when it could not be. */
  file: File;
  /** True when the file was converted, so its name and type changed. */
  converted: boolean;
  /**
   * Why the original was kept, for a clip that will not play in every browser.
   * Null when it was converted, or was not a video at all.
   */
  warning: string | null;
}

/**
 * Re-save a chosen or imported video so it plays in every browser.
 *
 * This is the same conversion a pasted link gets: H.264 video, AAC audio, and
 * the index moved to the front of the file. It runs on anything picked with
 * "Choose a file" and on anything brought in from Google Drive, because a
 * phone's `.mov` is exactly the file that refuses to play in Chrome.
 *
 * A file that cannot be converted is handed back untouched with the reason:
 * refusing the whole upload would be worse than storing it as it is.
 */
export async function playableVideoFile(
  input: File,
  report: LinkReport,
): Promise<PlayableResult> {
  // Audio (and anything else) is left alone — this is about video that will
  // not decode, not about re-encoding the whole vault.
  if (!input.type.startsWith("video/") && !VIDEO_EXT.test(input.name)) {
    return { file: input, converted: false, warning: null };
  }

  if (input.size > MAX_LINK_BYTES) {
    return {
      file: input,
      converted: false,
      warning: `“${input.name}” is ${sizeLabel(
        input.size,
      )}, over the ${sizeLabel(
        MAX_LINK_BYTES,
      )} a browser can convert, so it is stored as it is — it may not play in Chrome or Edge.`,
    };
  }

  try {
    const bytes = new Uint8Array(await input.arrayBuffer());
    const mov = await bytesToMovFile(
      bytes,
      extensionOf(input.name),
      baseName(input.name),
      report,
    );
    return { file: mov, converted: true, warning: null };
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error ?? ""))
      .trim()
      .slice(0, 140);
    return {
      file: input,
      converted: false,
      warning: `“${input.name}” could not be converted${
        reason ? ` (${reason})` : ""
      }, so it is stored as it is — it may not play in Chrome or Edge.`,
    };
  }
}
