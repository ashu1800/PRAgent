import type { BashJobSummary } from "@/types/ipc";

/** Terminal states a completed job can report. */
export const TERMINAL_JOB_STATUSES: ReadonlySet<BashJobSummary["status"]> = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
]);

export function isTerminalJobStatus(status: BashJobSummary["status"]): boolean {
  return TERMINAL_JOB_STATUSES.has(status);
}

/**
 * Completion notice in the same shape the runner injects when it wakes a run, so the model
 * sees one consistent `<background_job_completed>` block either way. The chat body hides
 * these entries (`isBackgroundJobNoticeEntry`).
 */
export function formatBackgroundJobNotice(
  job: BashJobSummary,
  output: string,
  outputTruncated: boolean
): string {
  const tail = output.trim();
  const lines = [
    `<background_job_completed job_id="${job.jobId}" status="${job.status}"${
      job.exitCode !== null ? ` exit_code="${job.exitCode}"` : ""
    }>`,
    `Command: ${job.command}`,
    `Duration: ${Math.max(0, Math.round(job.elapsedMs / 1000))}s`,
  ];
  if (tail) {
    lines.push("", "Output:", tail);
  } else {
    lines.push("", "Output:", "(no output)");
  }
  if (outputTruncated) {
    lines.push("[Only recent output is retained.]");
  }
  if (!isTerminalJobStatus(job.status)) {
    // Stops the model from assuming a stuck job is still running.
    lines.push(`[The job ended with status ${job.status}.]`);
  }
  lines.push("</background_job_completed>");
  return lines.join("\n");
}
