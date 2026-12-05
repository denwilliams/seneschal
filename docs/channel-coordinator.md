# Channel coordinator and deliberate threads

## What people see

With `respondToRootMessages: true`, eligible new user channel posts receive
in-channel replies from the coordinator. With the setting false or absent, they
receive ordinary replies in a thread rooted at the source user's post. Further
plain replies in that active thread continue its conversation without another
mention. Unmentioned new root posts remain ineligible when the setting is off.
This changes placement, not eligibility: mentions, allowed users,
reaction invitations, and configured channel/DM policies still apply. DMs keep
their existing behavior. Existing thread conversations are not migrated or moved.

- **`spawn_thread`** publishes one new root with a short task summary and starts
  separate work underneath it. Supply a self-contained work prompt with relevant
  findings. The child inherits native source context through the latest complete
  user-input boundary, excluding the current assistant's pending tool calls. It
  does not inherit/rerun the source worker. The coordinator remains available.
- **`continue_in_thread`** takes the current discussion beneath its originating
  user post. The active work, model context, and tool principal remain intact;
  further normal output goes into that thread. It does not run the discussion
  again. Already visible Slack messages are never relocated or deleted.
- Choosing **Reply** beneath the current coordinator post is also a deliberate
  continuation. Replies beneath older coordinator posts open their own native
  context fork; replies in established threads retain that thread's conversation.
- Choosing **Reply** beneath an ordinary top-level assistant answer also continues
  that answer's discussion, without another mention. Every part of a multipart
  answer is an anchor. Its thread inherits the source through the completed answer,
  excluding unrelated coordinator turns admitted afterward. Further replies stay
  in the new thread and run under the responding person's own permissions.
- Separate threads do not exchange subsequent transcripts. They retain the same
  channel-scoped memory, workspace, model policy, and configured permissions.

Use separate threads for independent investigations or deliverables, and continue
in a thread when a channel discussion becomes detailed or long-running. Do not use
either tool to duplicate a factory-owned task, skip review, approve a merge/deploy,
or retry an interrupted worker. Factory runs and their status threads still use
the existing workflow engine and its gates. Subagents, quiet runs, and scheduled
turns are not offered the thread-routing tools.

Visible scheduled tasks still create their own root and thread. Quiet tasks still
post nothing unless they explicitly publish. Explicit in-thread schedules retain
the conversation key and Slack destination. From a coordinator discussion, first
continue into its thread before requesting an in-thread follow-up.

## Persistence and busy-session semantics

The installed Pi Durable **1.7.0** API is
`Conversation.fork(entryId, options, context)`, not the Cloudflare integration's
`harness.sessions.fork(id)`. Its native fork inherits transcript history but starts
with fresh `pi.live`, `pi.inbox`, usage, and provider state. It does not copy active
tasks. This routing fix does not change the installed Pi Durable version.

The existing shared trunk stays host-managed. With root-message responses off,
each eligible source root selects its own numeric thread key, forked from the
shared trunk, before work starts. Its persisted source-post route is marked as
threaded; history, turn origin, delivery, and active-thread participation agree.
No coordinator work is copied or rerun to achieve default threading.

With root-message responses enabled, eligible roots share a coordinator
generation. At continuation, the currently running conversation becomes the source
post's thread; a new idle coordinator is natively forked at the **pre-request**
boundary. The thread retains the complete current discussion, while unrelated new
channel posts do not inherit its unfinished work. Queued unrelated roots are
released to the new generation without waiting for the handed-off work to finish.

Channel-local Durable documents persist the current coordinator generation,
source-post route, turn origin, thread destination, and thread-transition outbox.
The fork and route publication share a commit. Existing numeric thread mappings
remain compatible. No state or permissions are copied between channel stores.

Config reloads affect the default for subsequent incoming roots, not routes
already selected for an in-flight discussion. Streaming output stays in its
selected destination, without splitting or duplicating the answer. Replays use
the saved source route even if the setting has changed; restart recovery and
uncertain-send reconciliation retain the recorded delivery destination. An
existing coordinator source may still be deliberately continued by the user or
tool, as before. Intentional top-level publishing (including factory/task status
posts and visible scheduled roots) is not governed by this incoming-reply default.

Ordinary assistant answer timestamps carry immutable, channel-local source
conversation and request provenance. This includes streamed previews, frozen text,
replacement timestamps, multipart tails, and sends found by delivery reconciliation.
A reply received while that source is busy is durably retained before waiting for
its committed answer boundary (including steering input). The source keeps running;
its tasks/tool calls are never copied into the child or submitted again. Unrelated
coordinator work is not held by this wait. Restart recovery rechecks current channel
and speaker policy and resumes retained replies using stable Slack request IDs.

An uncertain response send can be recognized from this bot's Slack root metadata
only when it matches a persisted channel-local top-level coordinator delivery.
That delivery captures its source conversation ID before sending, so a part first
recognized after `!reset` still forks the original answer, not the reset coordinator.
Deliveries without captured source identity cannot grant new answer anchors.
Untracked pre-upgrade answers are not backfilled: plain replies under unknown roots
remain ineligible; a mention keeps the existing new-thread behavior, without guessing
that the current coordinator produced the unknown post. Missing history access fails
closed for uncertain root eligibility. Progress-only interjections, scheduled/task
roots, and factory status roots are not ordinary answer anchors and keep their
existing routing.

For spawning, intent is committed before posting to Slack. The root carries a
stable metadata identity; restart/retry reconciliation searches all available
history pages before another send. Missing history access or an exhausted paging
bound fails closed rather than guessing that a post does not exist. A failed or
uncertain root creates no active child worker. Operators must restore Slack
history access before a pending uncertain creation can recover; opening the
channel is held if its route cannot be safely reconciled. No new Slack scopes
beyond the existing channel/thread history and posting scopes are introduced.

Once a root is confirmed, its native fork and route are committed atomically.
The child uses a stable request ID and the normal FIFO, channel authorization,
recovery gate, and response ledger. Repeated tool IDs, repeated equivalent spawn
calls in one request, Slack redeliveries, and restart recovery cannot start a
second worker. On recovery, routing transitions settle **before** the scheduler
resumes; live tools are rebound under current channel permissions and their
original speaker. Reply reconciliation handles both channel and thread delivery.

## Operations and rollback

This is additive store metadata, not a destructive transcript migration. Back up
using the supported stopped-harness/backup procedure, not a live SQLite copy.
A forward fix is preferable to a blind downgrade: older binaries do not understand
coordinator aliases. Before downgrading, stop new work and drain active
coordinator/child work, preserve the store backup, and plan for the older binary
not following the new source-post mappings. No merge, deployment, or website
publication is part of this feature change.

Regression coverage includes real model/tool dispatch against synthetic Slack,
parallel thread routing, duplicate outbox reconciliation, uncertain sends, a real
SIGKILL during a busy continuation, response-stream retargeting, and the existing
schedule/factory routing suites. Conditional-default regressions exercise the
actual Slack listeners, real Durable store, faux model and Slack delivery for
absent/false/true settings, mention deduplication, unauthorized users, plain
follow-ups, existing threads, DMs, concurrent source discussions, read-trigger
reactions, live config reloads, replay, uncertain sends, and SIGKILL recovery.
