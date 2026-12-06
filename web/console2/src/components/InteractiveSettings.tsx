export interface InteractiveForm { basic: boolean; present: boolean; enabled?: boolean }
const inputClass = "w-full min-w-0 rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function InteractiveSettings({ label, data, inherited, change }: {
  label: "Default" | "Channel"; data: InteractiveForm; inherited?: InteractiveForm; change: (value?: boolean) => void;
}) {
  const id = "interactive-" + label.toLowerCase();
  const own = data.basic && data.present;
  const unknown = !data.basic || !own && inherited && !inherited.basic;
  const effective = own ? data.enabled : inherited?.present ? inherited.enabled : false;
  const source = own ? label === "Default" ? "explicit global default" : "explicit channel override"
    : inherited?.present ? "inherited global default" : "built-in default (unset: false)";
  return <section aria-label={label + " canned-response buttons"} className="min-w-0 space-y-3 rounded-md border p-3">
    <h3 className="text-sm font-semibold">{label} canned-response buttons</h3>
    <p className="text-xs text-muted-foreground">Enables only the existing ask_canned_response feature with fixed responses: yes, no, continue, stop and cancel. It does not authorize scripts, HTTP callbacks, arbitrary Slack buttons, new identities, wider user access or factory approvals. Existing click authorization, originating-conversation routing, quiet-run and replay protections still apply.</p>
    {data.basic ? <>
      <label htmlFor={id} className="block text-sm font-medium">{label} canned-response buttons enabled</label>
      <select id={id} className={inputClass} value={data.present ? String(data.enabled) : "unset"} aria-describedby={id + "-state"}
        onChange={(event) => {
          const value = event.target.value;
          if (value === "unset") change(undefined);
          else if (value === "true" || value === "false") change(value === "true");
        }}>
        <option value="unset">{inherited ? "Inherit (unset)" : "Unset (built-in false)"}</option>
        <option value="true">Enabled (explicit true)</option>
        <option value="false">Disabled (explicit false)</option>
      </select>
    </> : <p className="text-sm">This value, reference, alias or YAML mapping cannot be edited safely here. Use Raw YAML; it is retained unchanged. Basic settings requires block mappings and a literal boolean.</p>}
    <p id={id + "-state"} className="break-words text-xs text-muted-foreground">{unknown ? "Effective: unresolved / unsupported — see Raw YAML" : `Effective: ${effective ? "enabled (true)" : "disabled (false)"} — ${source}`}</p>
    <p className="text-xs text-muted-foreground">Unset removes only the enabled leaf. Save follows existing reload semantics; already-open sessions and active turns may still use the previous configuration. No forced restart.</p>
  </section>;
}
