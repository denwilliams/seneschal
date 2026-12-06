# Workflow runs in the companion app

On the Mac, choose a project, show **Details** if hidden, and choose **Workflows**
from the pane menu. Threads and the main conversation keep their existing roles.
On iPhone, choose **Project → Workflows**. Both clients use the same Swift models.

The list includes software-factory and custom task workflows, not just runs
waiting on a person. Each row names its type, stable run ID, status and current
stage/step. A run does not need a conversation node or a previously opened Slack
thread to appear. Issue/PR references appear where the harness provides them.

Select a run to inspect its available progress:

- **Software factory:** stages distinguish agent work from gates, with attempt
  status, verdicts and server-bounded summaries. Issue/PR links, risk, recovery
  routes and merge guidance are shown when provided. Full private agent reports
  are not fetched by a new route. Review approval is not merge/deploy authority.
- **Custom workflow:** ordered steps retain their native statuses, submitted
  result excerpts, parent feedback and execution diagnostics. Submission is not
  completion: the parent agent still reviews/approves each step. There are no
  new worker-retry or parent-approval controls in this browser.

Existing **Needs you** cards remain under Threads and have **View Run** links.
Run details reuse those same authorized, confirmed actions when a current card
exists; an older run outside that bounded action index remains inspectable but
does not acquire action authority. Deploy/merge restrictions and stale-action
checks still belong to the harness. Merely viewing, refreshing or reconnecting
only issues reads; it never starts, retries, approves or merges workflow work.

## Freshness, history and errors

The visible browser (including a card's run sheet) polls at most once every
15 seconds after each read, with manual refresh. It refreshes immediately on
opening/reopening, even if the conversation tree never changed. List rows are
reconciled by run ID; selected details refresh with the list, including completion.
Leaving the view, switching projects or disconnecting cancels polling/in-flight
reads; generation checks prevent late responses replacing the current project.

The existing server list is capped at 20 combined runs, prioritizing waits and
then newest starts; it is **not complete history**. The app discloses that limit
and potential omission. There is no new paging/archive API. If you already know
an older run ID, **Find an older run by ID** reads its existing detail endpoint.

An empty successful list is distinct from a closed workflow runtime, partially
unreadable stores, permission failure, network failure or incompatible API data.
The last good data stays visible with a stale warning on failed refresh. Retry
with **Refresh** or **Retry Run Details**. On older harness versions, availability
is unknown and the app says so. The overview API's availability/problems/history
fields are additive; they disclose no raw store diagnostics. Existing channel
access and direct-message redaction remain in place.

## Synthetic validation and native captures

Fixtures are generated through the real factory/custom server adapters, and a
TypeScript regression checks the committed JSON stays in sync:

```sh
node --experimental-strip-types src/console2/native-workflow-fixtures.ts
node apps/apple/MockHarness/server.mjs --port 4031 --workflow-fixtures
```

The synthetic running factory/custom runs deliberately have no corresponding
conversation nodes. The fixture also covers merge waiting, parent review and
both terminal models. Never point public screenshot capture at a real harness.

On a Mac with Xcode and xcodegen:

```sh
cd apps/apple/Packages/SeneschalCore && swift test
cd ../.. && xcodegen generate
xcodebuild -project Seneschal.xcodeproj -scheme SeneschalMac -derivedDataPath build build
# Keep the synthetic server above running in another terminal:
xcodebuild -project Seneschal.xcodeproj -scheme SeneschalMac -derivedDataPath build -destination 'platform=macOS' test
scripts/workflow-screenshots.sh
```

The opt-in UI tests cover discovery, factory details, custom parent review,
empty vs unavailable and project separation, and retain screenshot attachments.
The capture script writes public-safe native list/factory/custom window PNGs to
`docs/screenshots/native-workflows/`. Inspect those actual captures before publishing.
The **Native companion** pull-request job runs these checks on `macos-15` and retains
the Xcode test results, UI attachments and screenshots as the `native-workflows`
artifact. It has read-only repository permissions and never publishes or deploys.

[Verified native run](https://github.com/denwilliams/seneschal/actions/runs/47614613328)
at `bb89539e96ee409f64e24668ee39af01a851a02a`: shared Swift tests completed with
102 passed, 6 skipped (real-server tests require an explicitly configured harness),
and no failures; Mac and iPhone simulator builds passed; all 3 Mac UI tests passed.
Actual Mac window captures from that run are committed below. All content is
synthetic, including the adjacent main conversation. iPhone rendering/UI tests
and testing against a real harness remain outside this evidence; the local coding
sandbox is Linux, and the native checks ran on the hosted Mac, not locally.

### Mac workflow list

![Mac workflow list, light appearance](screenshots/native-workflows/list.png)

### Factory stage and attempt details

![Mac factory run, light appearance](screenshots/native-workflows/factory.png)

### Custom workflow parent-review gate

![Mac custom workflow run, dark appearance](screenshots/native-workflows/custom.png)

Rollback: revert this feature commit. No configuration, workflow engine,
permissions, persistence schema or migration changes are needed.
