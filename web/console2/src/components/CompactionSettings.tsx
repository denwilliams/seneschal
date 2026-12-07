export interface CompactionForm { basic: boolean; present: boolean; value?: unknown; defaultFraction: number }
/** Decimal text only, never Number("") / hex / coercion of booleans or JSON containers. */
export function compactionNumber(value: unknown): number | undefined {
  if (!(typeof value === "number" || typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim()))) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 && number < 1 ? number : undefined;
}
export function CompactionSettings({ data, change }: { data: CompactionForm; change: (value?: string) => void }) {
  const invalid = data.present && compactionNumber(data.value) === undefined;
  return <section aria-label="Global compaction settings" className="space-y-3 rounded-md border p-3">
    <h3 className="text-sm font-semibold">Background compaction</h3>
    <p className="text-xs text-muted-foreground">Context-window-relative background target, not a hard limit. Conservative small/unknown-window fallbacks and hard-limit safety are unchanged. Global only; there is no per-channel override.</p>
    {!data.basic ? <p className="break-words text-sm">This value uses a reference, alias, anchor or unsupported YAML shape. Edit it explicitly in Raw YAML; use block mappings with a literal number. It is retained unchanged.</p> : <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor="compaction-fraction" className="text-sm font-medium">Compaction background fraction</label>
        <label className="flex items-center gap-2 text-xs"><input type="checkbox" aria-label="Compaction background fraction explicit override" checked={data.present}
          onChange={(event) => change(event.target.checked ? String(data.defaultFraction) : undefined)} />Explicit override</label>
      </div>
      <input id="compaction-fraction" className="w-full min-w-0 rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        inputMode="decimal" aria-invalid={invalid || undefined} aria-describedby="compaction-fraction-help" disabled={!data.present}
        value={data.present ? String(data.value ?? "") : ""} placeholder={String(data.defaultFraction)} onChange={(event) => change(event.target.value)} />
      <p id="compaction-fraction-help" className="text-xs text-muted-foreground">Finite fraction strictly between 0 and 1. Uncheck to restore the built-in default: {data.defaultFraction} (50% of the context window).</p>
      <p className="text-xs text-muted-foreground">{data.present ? "Explicit override" : "Unset — built-in default"}: {data.present ? invalid ? "Invalid draft" : String(data.value) : data.defaultFraction}</p>
      {invalid && <p className="text-xs text-destructive">Enter a number strictly between 0 and 1, or uncheck the override. Blank input is not zero.</p>}
    </>}
    <p className="text-xs text-muted-foreground">Save follows existing reload semantics. Already-running conversations may retain their previous policy; restart the harness if needed to apply it to them.</p>
  </section>;
}
