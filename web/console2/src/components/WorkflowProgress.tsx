import type { WorkflowProgressView } from "@api/api-types";
import { relativeTime } from "@/lib/format";

/** Replace the server snapshot on refresh: sequence numbers are scoped to this run, never concatenate replays. */
export function WorkflowProgress({ progress, now }: { progress?: WorkflowProgressView; now: number }) {
  return <section aria-label="Worker progress" data-testid="workflow-progress" className="space-y-2 rounded-md border px-3 py-2 text-xs">
    <h3 className="font-semibold">Worker progress</h3>
    <p className="text-muted-foreground">Public worker commentary, not a stage result or approval. Elapsed time alone does not confirm forward progress.</p>
    <p>Last recorded activity: {progress?.lastActivity ? <>{relativeTime(progress.lastActivity.at, now)} · {progress.lastActivity.stage} · attempt {progress.lastActivity.attempt}</> : "unknown; no activity recorded"}.</p>
    {progress?.truncated && <p>Earlier updates expired. Showing the latest retained updates (up to 100).</p>}
    {progress?.deliveryUncertain && <p>Some Slack delivery is uncertain; updates remain available here and are not blindly resent.</p>}
    {!progress?.entries.length && <p className="text-muted-foreground">No public progress updates recorded yet.</p>}
    <ol className="space-y-2" aria-live="polite" aria-relevant="additions text">
      {progress?.entries.map((entry) => <li key={entry.sequence} data-sequence={entry.sequence} className="space-y-1 border-l-2 pl-2">
        <p className="text-muted-foreground">{entry.stage} · attempt {entry.attempt}{entry.agent ? ` · ${entry.agent}` : ""} · <time dateTime={entry.at}>{relativeTime(entry.at, now)}</time></p>
        <p className="whitespace-pre-wrap break-words">{entry.text ?? "Commentary withheld for direct messages."}</p>
      </li>)}
    </ol>
  </section>;
}
