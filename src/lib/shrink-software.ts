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

/** The best target: 1080p at 4 Mbps, same as the fast path. */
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
 * Largest result this will attempt.
 *
 * The output is built in WebAssembly memory, and that memory is addressed with
 * 32 bits, so a result approaching the 2 GB ceiling kills the tab instead of
 * finishing. Staying well below it leaves room for ffmpeg's own buffers.
 */
const MAX_OUTPUT_BYTES = 700 * 1024 * 1024;

/**
 * Longest software conversion this will start, in seconds of work.
 *
 * A tab left converting for four hours is not going to finish: phones suspend
 * it, laptops sleep, and the person gives up long before. Refusing with words
 * beats starting a job that is certain to die.
 */
const MAX_SOFTWARE_SECONDS = 2 * 60 * 60;

/** Smallest height a long clip is dropped to rather than refused. */
const MIN_HEIGHT = 480;

/**
 * The heights a long clip may be stepped down to.
 *
 * A 40-minute recording cannot be 1080p inside this memory budget, but 720p is
 * still sharp enough to learn from, and it is the difference between "shrunk"
 * and "refused". Each step is tried in order; the first that fits is used.
 */
const RUNGS = [
  { height: 1080, bitrate: 4_000_000 },
  { height: 720, bitrate: 2_500_000 },
  { height: 640, bitrate: 1_500_000 },
  { height: 480, bitrate: 1_000_000 },
];

/** Bytes the result will take, from length and video bitrate. */
function estimateBytes(seconds: number, bitrate: number): number {
  return (seconds * (bitrate + TARGET_AUDIO_BITRATE)) / 8;
}

/** What a software conversion will produce, and at what quality. */
export interface SoftwareTarget {
  height: number;
  bitrate: number;
}

/**
 * The best quality that still fits in browser memory.
 *
 * The requested target is used when it fits. When it does not — a long class
 * recording — the clip is stepped down instead of refused, because a 720p copy
 * that plays on Windows is worth more than no copy at all.
 */
export function planSoftwareTarget(
  seconds: number,
  height = TARGET_HEIGHT,
  bitrate = TARGET_BITRATE,
): SoftwareTarget {
  const capHeight = Math.min(TARGET_HEIGHT, height > 0 ? height : TARGET_HEIGHT);
  const capBitrate =
    bitrate > 0 ? Math.min(TARGET_BITRATE, Math.round(bitrate)) : TARGET_BITRATE;

  let chosen: SoftwareTarget = { height: capHeight, bitrate: capBitrate };
  for (const rung of RUNGS) {
    chosen = {
      height: Math.min(rung.height, capHeight),
      bitrate: Math.min(rung.bitrate, capBitrate),
    };
    if (!(seconds > 0) || estimateBytes(seconds, chosen.bitrate) <= MAX_OUTPUT_BYTES) {
      return chosen;
    }
  }
  return chosen;
}

/** Whether this clip is too much for a browser conversion at all. */
function refusalFor(
  name: string,
  seconds: number,
  sourceHeight: number,
  target: SoftwareTarget,
): Error | null {
  if (!(seconds > 0)) return null;
  const work = softwareShrinkSeconds(sourceHeight, seconds);
  if (work > MAX_SOFTWARE_SECONDS) {
    return new Error(
      `“${name}” is about ${Math.round(
        seconds / 60,
      )} minutes long, and converting it on this device would take about ${softwareShrinkTimeText(
        work,
      )} — longer than a browser tab survives. Convert it once on the phone or Mac that recorded it (or with HandBrake, which is free on Windows), then add the MP4: that copy plays on Windows and Android too.`,
    );
  }
  if (
    estimateBytes(seconds, target.bitrate) > MAX_OUTPUT_BYTES &&
    target.height <= MIN_HEIGHT
  ) {
    return new Error(
      `“${name}” is about ${Math.round(
        seconds / 60,
      )} minutes long, and even at ${target.height}p the result is more memory than a browser has. Convert it once on the phone or Mac that recorded it (or with HandBrake on a computer), then add the MP4.`,
    );
  }
  return null;
}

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
  sourceHeight = TARGET_HEIGHT,
): void {
  const target = planSoftwareTarget(seconds, sourceHeight, bitrate);
  const refusal = refusalFor(name, seconds, sourceHeight, target);
  if (refusal) throw refusal;
}

/** What a software conversion produced. */
export interface SoftwareShrink {
  /** The smaller file, ready to upload. */
  file: File;
  /** Bytes after conversion. */
  after: number;
  /** The height it was actually produced at (a long clip steps down). */
  height: number;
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

/** What `ffmpeg -i` says about a clip: its length, and its picture size. */
interface Probe {
  seconds: number;
  width: number;
  height: number;
}

/**
 * Ask ffmpeg about the clip.
 *
 * `-i` with no output writes the stream list to the log and exits non-zero,
 * which is the cheapest way to ask without a separate ffprobe binary.
 */
async function probe(ffmpeg: FFmpeg, path: string): Promise<Probe> {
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
  const duration = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(log);
  const size = /Video:.*?(\d{2,5})x(\d{2,5})/.exec(log);
  return {
    seconds: duration
      ? Number(duration[1]) * 3600 +
        Number(duration[2]) * 60 +
        Number(duration[3])
      : 0,
    width: size ? Number(size[1]) : 0,
    height: size ? Number(size[2]) : 0,
  };
}

/** The extension on a file name, so ffmpeg can sniff the container. */
function extensionOf(name: string): string {
  const match = /\\.([A-Za-z0-9]+)$/.exec(name);
  return match ? `.${match[1].toLowerCase()}` : "";
}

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
    /** The source's own height, which decides the decoding cost. */
    sourceHeight?: number;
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
  const sourceHeight = Math.max(options.sourceHeight ?? 0, height);

  const run = chain.then(() =>
    convert(file, name, {
      height,
      bitrate,
      durationSeconds,
      sourceHeight,
      report,
    }),
  );
  // A failure must not poison the queue for the next clip.
  chain = run.catch(() => undefined);
  return run;
}

async function convert(
  file: Blob,
  name: string,
  options: {
    height: number;
    bitrate: number;
    durationSeconds: number;
    sourceHeight: number;
    report: (message: string, fraction: number | null) => void;
  },
): Promise<SoftwareShrink> {
  const { report } = options;
  const ffmpeg = await ffmpegEngine(report);
  const mountPoint = "/clip";
  const outputPath = "/out.mp4";
  // A plain name inside the mount: a title with spaces or quotes would land in
  // ffmpeg's argument list as-is.
  const inputName = `input${extensionOf(name)}`;
  const mounted = new File([file], inputName, { type: file.type });
  const stem = name.replace(/\\.[^.]+$/, "") || "clip";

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

  // The last lines ffmpeg wrote, so a failure can say why instead of guessing.
  const logTail: string[] = [];
  const onLog = ({ message }: { message: string }) => {
    logTail.push(message);
    if (logTail.length > 40) logTail.shift();
  };
  ffmpeg.on("log", onLog);

  try {
    const info =
      options.durationSeconds > 0
        ? { seconds: options.durationSeconds, width: 0, height: options.sourceHeight }
        : await probe(ffmpeg, `${mountPoint}/${inputName}`);
    const seconds = info.seconds;
    const sourceHeight = Math.max(info.height || 0, options.sourceHeight);

    // Step the quality down rather than refuse a long clip, then refuse only
    // the clips that cannot finish at all.
    const target = planSoftwareTarget(seconds, options.height, options.bitrate);
    const refusal = refusalFor(name, seconds, sourceHeight, target);
    if (refusal) throw refusal;

    total = softwareShrinkSeconds(sourceHeight, seconds);
    report(
      `This device cannot decode this clip directly, so it is converting it to ${
        target.height
      }p H.264 in software — ${
        total > 0 ? softwareShrinkTimeText(total) : "this takes a while"
      }. You can keep using the app; leave this tab open.`,
      null,
    );

    // `format=yuv420p` is not decoration: an iPhone records HEVC at 10 bits,
    // and libx264 here is an 8-bit build. Without this the encode can fail —
    // or produce a file Chrome shows as a black frame.
    const code = await ffmpeg.exec([
      "-i",
      `${mountPoint}/${inputName}`,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-vf",
      `scale=-2:${target.height},format=yuv420p`,
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-profile:v",
      "main",
      "-pix_fmt",
      "yuv420p",
      "-b:v",
      `${Math.round(target.bitrate / 1000)}k`,
      "-maxrate",
      `${Math.round(target.bitrate / 1000)}k`,
      "-bufsize",
      `${Math.round((target.bitrate * 2) / 1000)}k`,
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
      // ffmpeg's own line is the only thing that says what went wrong, so it is
      // carried into the message instead of being thrown away.
      const detail = logTail
        .reverse()
        .find((line) => /error|invalid|unable|failed|no such/i.test(line))
        ?.replace(/^\\[[^\\]]*\\]\\s*/, "")
        .trim()
        .slice(0, 150);
      throw new Error(
        `“${name}” could not be converted on this device${
          detail ? ` (${detail})` : ""
        }. Download it and convert it to MP4 with HandBrake, then upload that.`,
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
      height: target.height,
    };
  } finally {
    ffmpeg.off("progress", onProgress);
    ffmpeg.off("log", onLog);
    await ffmpeg.deleteFile(outputPath).catch(() => undefined);
    await ffmpeg.unmount(mountPoint).catch(() => undefined);
  }
}
