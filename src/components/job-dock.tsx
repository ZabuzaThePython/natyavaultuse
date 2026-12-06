import {
  dismissMediaJob,
  useMediaJobs,
  type MediaJob,
} from "@/lib/media-jobs";
import { cn } from "@/lib/utils";
import { AlertTriangle, CheckCircle2, Loader2, X } from "lucide-react";

/**
 * The small progress card in the corner while a clip is being shrunk or sent
 * to Drive.
 *
 * It lives in the app shell rather than in the vault page, so walking to the
 * dashboard or the practice log does not lose sight of a conversion that is
 * still running. Every running card says plainly that the tab has to stay open,
 * because the encoding really does happen in this tab.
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
      className="pointer-events-none fixed right-3 bottom-3 z-50 flex w-[min(22rem,calc(100vw-1.5rem))] flex-col gap-2"
    >
      {jobs.map((job) => (
        <JobCard key={job.id} job={job} />
      ))}
    </div>
  );
}

function JobCard({ job }: { job: MediaJob }) {
  const running = job.state === "running";
  const percent =
    job.fraction === null ? null : Math.round(job.fraction * 100);

  return (
    <div className="pointer-events-auto rounded-xl border border-border bg-card/95 p-3 shadow-lg backdrop-blur">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0">
          {job.state === "done" ? (
            <CheckCircle2 className="size-4 text-emerald-600" />
          ) : job.state === "failed" ? (
            <AlertTriangle className="size-4 text-destructive" />
          ) : (
            <Loader2 className="size-4 animate-spin text-primary" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium">
            {KIND_LABEL[job.kind]} · {job.title}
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
        {!running && (
          <button
            type="button"
            aria-label="Dismiss"
            className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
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
            Keep this tab open and on screen — switching apps or locking the
            phone pauses it. The screen stays awake while it runs.
          </p>
        </>
      )}
    </div>
  );
}
