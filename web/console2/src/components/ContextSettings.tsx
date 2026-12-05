export interface ContextForm { basic: boolean; values: Record<string, unknown>; unsupported: string[] }
const fields = [
  { key: "threadBackfill", label: "thread backfill", help: "Messages from an existing thread when joining it." },
  { key: "channelBackfill", label: "channel backfill", help: "Recent channel messages when starting a top-level conversation. Off by default." },
  { key: "dmBackfill", label: "DM backfill", help: "Recent direct-message history when starting a top-level DM conversation." },
];
const inputClass = "w-full min-w-0 rounded-md border bg-background px-3 py-2 text-sm disabled:opacity-60";
const display = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value) ?? "unset";
const valid = (value: unknown): boolean => (typeof value === "number" || typeof value === "string" && /^\d+$/.test(value))
  && Number.isSafeInteger(Number(value)) && Number(value) >= 0;
export function ContextSettings({ label, data, inherited, builtins, change }: {
  label: string; data: ContextForm; inherited?: ContextForm; builtins: Record<string, number>;
  change: (key: string, value?: string) => void;
}) {
  return <section aria-label={label + " history backfill"} className="space-y-3 rounded-md border p-3">
    <h3 className="text-sm font-semibold">{label} Slack history backfill</h3>
    <p className="text-xs text-muted-foreground">Message counts apply only to initial history backfill, not recent-conversation summaries. Zero disables that scope. Viewing or saving does not enable channel backfill. References stay unexpanded; save follows existing reload semantics, not a forced restart.</p>
    {!data.basic ? <p className="text-sm">This mapping or YAML alias cannot be edited safely here. Use Raw YAML; it is retained unchanged.</p> :
      <div className="grid gap-3 sm:grid-cols-2">{fields.map(({ key, label: field, help }) => {
        const name = label + " " + field;
        const id = "context-" + label.toLowerCase() + "-" + key;
        const value = data.values[key];
        const global = inherited && (!inherited.basic || inherited.values[key] !== undefined);
        const fallback = global ? inherited.values[key] : builtins[key];
        const unknown = global && (!inherited.basic || inherited.unsupported.includes(key) || !valid(fallback));
        const fallbackText = unknown ? "Unresolved / unsupported global value — see Raw YAML" : display(fallback);
        const source = global ? "global default" : "built-in default";
        const unsupported = data.unsupported.includes(key);
        const invalid = value !== undefined && !unsupported && !valid(value);
        return <div key={key} className="min-w-0 space-y-2 rounded-md border p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={id} className="text-sm font-medium">{name}</label>
            <label className="flex items-center gap-2 text-xs"><input type="checkbox" aria-label={name + " explicit override"} checked={value !== undefined} disabled={unsupported}
              onChange={(event) => change(key, event.target.checked ? String(!unknown && valid(fallback) ? fallback : builtins[key]) : undefined)} />Explicit override</label>
          </div>
          <input id={id} className={inputClass} inputMode="numeric" aria-invalid={invalid || undefined} aria-describedby={id + "-help"}
            disabled={value === undefined || unsupported} value={value === undefined ? "" : display(value)} placeholder={fallbackText}
            onChange={(event) => change(key, event.target.value)} />
          <p id={id + "-help"} className="text-xs text-muted-foreground">{help} Nonnegative integer; 0 disables. Clear or uncheck to inherit.</p>
          <p className="break-words text-xs text-muted-foreground">{value === undefined ? "Unset / inherited" : "Explicit override"}. Inherited {source}: {fallbackText}</p>
          <p className="break-words text-xs text-muted-foreground">Effective: {value === undefined ? fallbackText : unsupported ? "Unresolved / unsupported — see Raw YAML" : invalid ? "Invalid draft" : display(value)}</p>
          {invalid && <p className="text-xs text-destructive">Enter a nonnegative integer, or clear to inherit.</p>}
          {unsupported && <p className="break-words text-xs text-amber-700 dark:text-amber-300">Unsupported value, reference or alias retained unchanged. Edit it explicitly in Raw YAML.</p>}
        </div>;
      })}</div>}
  </section>;
}
