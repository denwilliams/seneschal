export interface RootMessageForm { basic: boolean; value?: unknown }
export function RootMessageSettings({ data, change }: { data: RootMessageForm; change: (value?: boolean) => void }) {
  const id = "channel-root-message-replies";
  return <section aria-label="Root-message reply settings" className="space-y-3 rounded-md border p-3">
    <label htmlFor={id} className="block text-sm font-semibold">Channel root-message replies</label>
    <p id={id + "-help"} className="text-xs text-muted-foreground">Enabling permits replies to new top-level channel messages without a mention. It does not enable arbitrary replies to inactive threads. Existing mention, DM, active-thread and authorization rules are unchanged. This is per-channel only; there is no global inheritance.</p>
    <select id={id} aria-describedby={id + "-help " + id + "-state"} disabled={!data.basic}
      className="w-full min-w-0 rounded-md border bg-background px-3 py-2 text-sm disabled:opacity-60"
      value={!data.basic ? "unsupported" : data.value === undefined ? "default" : String(data.value)}
      onChange={(event) => change(event.target.value === "default" ? undefined : event.target.value === "true")}>
      {!data.basic && <option value="unsupported">Unsupported — use Raw YAML</option>}
      <option value="default">Built-in default: false (off)</option>
      <option value="false">Explicit false (off)</option>
      <option value="true">Explicit true (on)</option>
    </select>
    <p id={id + "-state"} className="break-words text-xs text-muted-foreground">{!data.basic
      ? "Unsupported channel, value, reference or alias retained unchanged. Edit it explicitly in Raw YAML."
      : data.value === undefined ? "Unset — built-in false. Choose an explicit value to override; viewing does not enable replies."
        : "Explicit " + String(data.value) + ". Choose Built-in default to remove this override."}</p>
  </section>;
}
