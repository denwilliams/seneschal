# Conversation context compaction

Long-lived conversations start background compaction at approximately **50% of the
selected model's context window**, when there is an older prefix to summarize.
For a 1,000,000-token window this is just above 500,000 estimated context tokens;
for 128,000 it is just above 64,000. It is a headroom/latency policy, not a claim
that 50% is optimal for every model. Earlier summaries trade verbatim detail for
a smaller working context and extra summarization requests.

## Configuration and safety

```yaml
defaults:
  compaction:
    backgroundFraction: 0.5 # strictly greater than 0 and less than 1
```

This is one global operator setting, applied to every channel and model, including
scheduled work and subagents. There is no channel/conversation override or settings
UI for the fraction. Edit it on the host; admin-agent config tools cannot change
this global retention/spend policy. Reload configuration to reopen stores with the changed policy.
Model switches and catalog refreshes resolve against the current selected model's
advertised context window on each SDK settings read; no universal 500k limit is used.

Only Durable 1.7's supported **per-model `backgroundTokens`** is overridden:

- Background distance is `max(32768, window - 16384 - floor(window * fraction))`.
  A fraction near 1 never delays the SDK's original background trigger.
- If the window is unknown/nonpositive/nonfinite, or the proposed target is at or
  below 36,384 tokens (20,000 retained + 16,384 reserve), keep the SDK background
  distance of 32,768. For example, 32k/64k windows retain the SDK policy rather
  than forcing a potentially unproductive half-window trigger.
- The separate **blocking threshold remains `window - 16384`**. SDK provider-overflow
  compaction/retry remains enabled and unchanged. Unknown windows cannot have a
  computed threshold, but provider-overflow handling still applies.
- The SDK still selects safe message/tool boundaries and retains roughly **20,000
  recent tokens** verbatim. Automatic background tasks do not retry an identical
  selected prefix without progress; the persisted first-kept entry/task pair also
  suppresses repeated failed background attempts on that prefix. Replay of the
  same task, manual compaction, blocking compaction and overflow are exempt.

Compaction appends a summary/head marker, **not a reset or deletion**. Original
transcript entries remain in Durable storage; channel/conversation isolation and
model authorization are unchanged. This neither writes long-term memory nor
changes overnight consolidation.

## Slack notices

Visible conversation work posts `⏳ Summarising earlier conversation…` when the
SDK enters its actual summarization hook (after selecting a range). The same
message becomes `✅ Conversation compacted.` only after a terminal successful
task has appended its summary, or its background write submission has actually
been placed. A queued summary write is not completion. Failures, aborts, no-change
results, and unverifiable outcomes get distinct truthful messages, without leaking
provider errors or transcript content.

The response delivery intent establishes the visible audience. Notices use its
channel/thread destination captured at compaction start; in-channel replies get
in-channel notices, threaded replies get notices in that thread. Quiet scheduled
runs, heartbeats, dreams and subagents have no visible delivery intent, so compaction
does not produce unsolicited Slack chatter for them. Newly forked conversations
never inherit another conversation's visibility.

Each actual compaction task has a persisted notice identity and send intent.
A channel-serialized presenter draws changes independently of normal response
streaming (roughly once per second, with immediate start notifications). Overlapping
tasks get separate identities. Restart, duplicate observations and lost/coalesced
turn events reconcile the persisted notice against Slack message metadata before
retrying an uncertain send. Incomplete/unavailable Slack history fails closed:
no blind duplicate post. Delivery failures are logged and retried without failing
the model turn. Slack must be reachable and allow posting, editing and history
reads; notices are best effort while it is unavailable.

Rollback: revert this change and reload/restart the harness. Stored transcripts
remain usable; already produced summaries are retained, not automatically undone.
