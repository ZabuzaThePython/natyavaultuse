import { useState } from "react";
import {
  dismissMediaJob,
  useMediaJobs,
  type MediaJob,
} from "@/lib/media-jobs";
import { cn } from "@/lib/utils";
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Maximize2,
  Minimize2,
  X,
} from "lucide-react";

/**
 * The small progress card in the corner while a clip is being shrunk or sent
 * to Drive.
 *
 * It lives in the app shell rather than in the vault page, so walking to the
 * dashboard or the practice log does not lose sight of a conversion that is
 * still running. Each card also collapses into a one-line pill — the "run in
 * background" control — so a long job can be out of the way without being
 * hidden or stopped.
 */
const KIND_LABEL: Record<MediaJob["kind"], string> = {
  shrink: "Shrinking",
  upload: "Uploading",
  import: "Importing",
};

export function JobDock() {
  const jobs = useMediaJobs();
  if (jobs.length === 0) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed right-3 bottom-3 z-50 flex w-[min(22rem,calc(100vw-1.5rem))] flex-col items-end gap-2"
    >
      {jobs.map((job) => (
        <JobCard key={job.id} job={job} />
      ))}
    </div>
  );
}

function StatusIcon({ job }: { job: MediaJob }) {
  if (job.state === "done") {
    return <CheckCircle2 className="size-4 shrink-0 text-emerald-600" />;
  }
  if (job.state === "failed") {
    return <AlertTriangle className="size-4 shrink-0 text-destructive" />;
  }
  return <Loader2 className="size-4 shrink-0 animate-spin text-primary" />;
}

function JobCard({ job }: { job: MediaJob }) {
  const [collapsed, setCollapsed] = useState(false);
  const running = job.state === "running";
  const percent =
    job.fraction === null ? null : Math.round(job.fraction * 100);
  const label = KIND_LABEL[job.kind];

  // Run in background: the job keeps going, only the card goes out of the way.
  if (collapsed) {
    return (
      <button
        type="button"
        onClick={() => setCollapsed(false)}
        aria-label={`Show ${label.toLowerCase()} progress for ${job.title}`}
        title="Show this job again"
        className="pointer-events-auto flex max-w-full items-center gap-2 rounded-full border border-border bg-card/95 px-3 py-1.5 text-left shadow-lg backdrop-blur"
      >
        <StatusIcon job={job} />
        <span className="max-w-[11rem] truncate text-[11px] font-medium">
          {label} · {job.title}
        </span>
        {running && percent !== null && (
          <span className="text-[11px] tabular-nums text-muted-foreground">
            {percent}%
          </span>
        )}
        <Maximize2 className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
    );
  }

  return (
    <div className="pointer-events-auto w-full rounded-xl border border-border bg-card/95 p-3 shadow-lg backdrop-blur">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0">
          <StatusIcon job={job} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium">
            {label} · {job.title}
          </p>
          <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
            {job.position && job.total ? `(${job.position}/${job.total}) ` : ""}
            {job.note ?? job.message}
          </p>
        </div>
        {running && percent !== null && (
          <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
            {percent}%
          </span>
        )}
        {running ? (
          <button
            type="button"
            aria-label="Run in background"
            title="Run in background"
            className="shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
            onClick={() => setCollapsed(true)}
          >
            <Minimize2 className="size-3.5" />
          </button>
        ) : (
          <button
            type="button"
            aria-label="Dismiss"
            className="shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
            onClick={() => dismissMediaJob(job.id)}
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>

      {running && (
        <>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className={cn(
                "h-full rounded-full bg-primary transition-[width] duration-300",
                percent === null && "animate-pulse",
              )}
              style={{ width: `${percent ?? 100}%` }}
            />
          </div>
          <p className="mt-1.5 text-[10px] leading-snug text-muted-foreground">
            Leave this tab open. On a computer you can switch apps or lock the
            screen and it keeps going; on a phone, locking the screen pauses it
            until you unlock it, then it carries on from where it stopped.
          </p>
        </>
      )}
    </div>
  );
}
