/**
 * Shrinking a clip this computer cannot decode.
 *
 * A phone's HEVC `.mov` plays on Apple hardware and, on Windows, only where the
 * HEVC codec is installed. Where it is missing, `lib/shrink-video` cannot start:
 * that path decodes with the browser's own decoder (WebCodecs), and the browser
 * has none for HEVC.
 *
 * ffmpeg compiled to WebAssembly carries its own HEVC decoder, so this module
 * takes that route instead. It is slow — measured at roughly four times the clip
 * length for 1080p, and four times worse again for 4K — but it works on any
 * Windows or Android machine with nothing installed, which is the point.
 *
 * The clip is *mounted* into ffmpeg's file system rather than copied into it, so
 * a multi-gigabyte recording never has to fit inside the 32-bit WebAssembly
 * heap; only the 1080p result lands there.
 */
import type { FFmpeg } from "@ffmpeg/ffmpeg";
import { ffmpegEngine } from "@/lib/link-video";

/** Same targets as the fast path, so both produce a matching clip. */
const TARGET_HEIGHT = 1080;
const TARGET_BITRATE = 4_000_000;
const TARGET_AUDIO_BITRATE = 128_000;

/**
 * Seconds of work per second of video, at 1080p, on a laptop-class CPU.
 *
 * Measured rather than guessed: 10 s of 1080p HEVC to 1080p H.264 took 41.5 s
 * in Chromium through this same engine. Decoding cost follows pixels, so 4K
 * (four times the pixels) is four times this.
 */
const SECONDS_PER_VIDEO_SECOND_1080P = 4.2;

/**
 * Refuse a clip that cannot finish, before an hour of work.
 *
 * The length decides it rather than the size on disk: the result is built in
 * WebAssembly memory, which is 32-bit, so a long clip dies part-way instead of
 * finishing. Callers use this before downloading a clip, so a refusal costs
 * nothing.
 */
export function assertSoftwareSizeOk(
  name: string,
  seconds: number,
  bitrate = TARGET_BITRATE,
): void {
  if (!(seconds > 0)) return;
  const videoBitrate = bitrate > 0 ? bitrate : TARGET_BITRATE;
  const expected = (seconds * (videoBitrate + TARGET_AUDIO_BITRATE)) / 8;
  if (expected <= MAX_OUTPUT_BYTES) return;
  throw new Error(
    `“${name}” is about ${Math.round(
      seconds / 60,
    )} minutes long, which would take hours of software conversion and more memory than a browser has. Shrink it on a device that can play it, or convert it to H.264 first (HandBrake does it free on Windows).`,
  );
}

/**
 * Largest result this will attempt.
 *
 * The output is built in WebAssembly memory, and that memory is addressed with
 * 32 bits, so a result approaching the 2 GB ceiling kills the tab instead of
 * finishing. A clip long enough to go past this is also one that would take
 * hours of software decoding, so it is refused with words instead.
 */
const MAX_OUTPUT_BYTES = 700 * 1024 * 1024;

/** What a software conversion produced. */
export interface SoftwareShrink {
  /** The smaller file, ready to upload. */
  file: File;
  /** Bytes after conversion. */
  after: number;
}

/** Roughly how long a software conversion will take, in seconds. */
export function softwareShrinkSeconds(
  height: number,
  durationSeconds: number,
): number {
  if (!(durationSeconds > 0)) return 0;
  const scale = Math.max(1, (height || TARGET_HEIGHT) / TARGET_HEIGHT);
  return durationSeconds * SECONDS_PER_VIDEO_SECOND_1080P * scale * scale;
}

/** "about 40 minutes", for the estimate shown before the work starts. */
export function softwareShrinkTimeText(seconds: number): string {
  if (!(seconds > 0)) return "a while";
  const minutes = seconds / 60;
  if (minutes < 2) return "about a minute";
  if (minutes < 60) return `about ${Math.round(minutes)} minutes`;
  const hours = minutes / 60;
  if (hours < 10) return `about ${hours.toFixed(1).replace(/\.0$/, "")} hours`;
  return "many hours";
}

/**
 * One conversion at a time.
 *
 * There is a single ffmpeg engine for the page, and two jobs writing into it at
 * once would read each other's files. Each request waits its turn instead.
 */
let chain: Promise<unknown> = Promise.resolve();

/**
 * Convert a file this device cannot decode, in software.
 *
 * Rejects with a sentence written for the person watching, so callers can show
 * it unchanged.
 */
export async function shrinkInSoftware(
  file: Blob,
  options: {
    name: string;
    /** The height to produce: 1080p, or the source height when smaller. */
    height: number;
    /** Source length in seconds, for the estimate and the size guard. */
    durationSeconds: number;
    /**
     * Video bitrate for the result, when the source has its own figure worth
     * keeping. Defaults to the 1080p / 4 Mbps target.
     */
    bitrate?: number;
    report: (message: string, fraction: number | null) => void;
  },
): Promise<SoftwareShrink> {
  const { name, durationSeconds, report } = options;
  const height = Math.min(TARGET_HEIGHT, options.height || TARGET_HEIGHT);
  const bitrate =
    options.bitrate && options.bitrate > 0 ? options.bitrate : TARGET_BITRATE;

  const run = chain.then(() =>
    convert(file, name, height, durationSeconds, bitrate, report),
  );
  // A failure must not poison the queue for the next clip.
  chain = run.catch(() => undefined);
  return run;
}

/**
 * Ask ffmpeg how long the clip is.
 *
 * `-i` with no output writes the stream list to the log and exits non-zero,
 * which is the cheapest way to ask without a separate ffprobe binary.
 */
async function probeDuration(ffmpeg: FFmpeg, path: string): Promise<number> {
  let log = "";
  const onLog = ({ message }: { message: string }) => {
    log += `${message}\n`;
  };
  ffmpeg.on("log", onLog);
  try {
    await ffmpeg.exec(["-i", path]).catch(() => undefined);
  } finally {
    ffmpeg.off("log", onLog);
  }
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(log);
  if (!match) return 0;
  return (
    Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
  );
}

/** The extension on a file name, so ffmpeg can sniff the container. */
function extensionOf(name: string): string {
  const match = /\.([A-Za-z0-9]+)$/.exec(name);
  return match ? `.${match[1].toLowerCase()}` : "";
}

async function convert(
  file: Blob,
  name: string,
  height: number,
  durationSeconds: number,
  bitrate: number,
  report: (message: string, fraction: number | null) => void,
): Promise<SoftwareShrink> {
  const ffmpeg = await ffmpegEngine(report);
  const mountPoint = "/clip";
  const outputPath = "/out.mp4";
  // A plain name inside the mount: a title with spaces or quotes would land in
  // ffmpeg's argument list as-is.
  const inputName = `input${extensionOf(name)}`;
  const mounted = new File([file], inputName, { type: file.type });
  const stem = name.replace(/\.[^.]+$/, "") || "clip";

  // `files` + WORKERFS reads from the File on demand, so the original never
  // enters the WebAssembly heap. The mount point has to exist first.
  await ffmpeg.createDir(mountPoint).catch(() => undefined);
  await ffmpeg.mount(
    "WORKERFS" as Parameters<FFmpeg["mount"]>[0],
    { files: [mounted] } as Parameters<FFmpeg["mount"]>[1],
    mountPoint,
  );

  // How long the whole job is expected to take. Known once the source has been
  // read; a clip this app could not inspect has no length until ffmpeg reports
  // its own, so it starts at zero and is filled in below.
  let total = 0;

  const onProgress = ({ progress }: { progress: number }) => {
    if (!Number.isFinite(progress)) return;
    const fraction = Math.min(1, Math.max(0, progress));
    const left = total * (1 - fraction);
    // Below a few seconds the estimate reads as "a while left", which is
    // worse than saying nothing.
    const remaining =
      total > 0 && fraction < 0.995 && left >= 5
        ? ` (${softwareShrinkTimeText(left)} left)`
        : "";
    report(
      `Converting in software — ${Math.round(fraction * 100)}%${remaining}`,
      fraction,
    );
  };
  ffmpeg.on("progress", onProgress);

  try {
    const seconds =
      durationSeconds > 0
        ? durationSeconds
        : await probeDuration(ffmpeg, `${mountPoint}/${inputName}`);

    // Refuse the clips that cannot finish, before spending an hour finding out.
    assertSoftwareSizeOk(name, seconds, bitrate);

    total = softwareShrinkSeconds(height, seconds);
    report(
      `This device cannot decode this clip directly, so it is converting it in software — ${
        total > 0 ? softwareShrinkTimeText(total) : "this takes a while"
      }. You can keep using the app; leave this tab open.`,
      null,
    );

    const code = await ffmpeg.exec([
      "-i",
      `${mountPoint}/${inputName}`,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-vf",
      `scale=-2:${height}`,
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-b:v",
      `${Math.round(bitrate / 1000)}k`,
      "-c:a",
      "aac",
      "-b:a",
      `${Math.round(TARGET_AUDIO_BITRATE / 1000)}k`,
      "-movflags",
      "+faststart",
      "-f",
      "mp4",
      outputPath,
    ]);

    if (code !== 0) {
      throw new Error(
        `“${name}” could not be converted on this device. Download it and convert it to MP4 with HandBrake, then upload that.`,
      );
    }

    const data = await ffmpeg.readFile(outputPath);
    if (typeof data === "string") {
      throw new Error(`“${name}” produced no video when it was converted.`);
    }
    // Copy out of the WebAssembly heap: the next conversion reuses that memory.
    const bytes = new Uint8Array(data);
    return {
      file: new File([bytes], `${stem}.mp4`, {
        type: "video/mp4",
        lastModified: Date.now(),
      }),
      after: bytes.byteLength,
    };
  } finally {
    ffmpeg.off("progress", onProgress);
    await ffmpeg.deleteFile(outputPath).catch(() => undefined);
    await ffmpeg.unmount(mountPoint).catch(() => undefined);
  }
}
