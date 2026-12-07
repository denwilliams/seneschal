# Moving a stopped installation's data directory

The configured **channel root** (`<dataDir>/channels/<channel-id>`) anchors portable
paths. It is never the shell's working directory. For the standard layout the
workspace reference is `workspace`, and durable storage remains its sibling
`durable/`. Store ownership requires the channel ID, validated layout and a
matching workspace identity independent of the database. Changing channel IDs,
moving a database alone to an unrelated workspace (even with the same Slack
ID), and root escapes are not supported relocation procedures.

## Storage format

- `slack.host` now carries `pathVersion: 2`, a channel-root-relative `workspace`,
  and a randomly assigned `workspaceId`. The matching ID is stored independently
  in `workspace/.seneschal-workspace-id`. Move and back up this hidden file as part
  of the workspace. It is not a secret or proof against deliberate copying of
  both halves; it prevents accidental DB-only attachment. Never remove, edit or
  recreate the marker to make a mismatched database open.
- The Durable document definition remains version 1: `pathVersion` identifies
  the path format, not the upstream SQLite schema version. Unknown versions and
  portable stores without a matching marker fail closed.
- Newly configured `pi.agent.cwd` values are the same relative hint. Durable has
  **no execution environment** here: these hints are not resolved by Node or
  used as ambient capabilities. Current host-bound tools resolve canonical
  absolute paths from the configured workspace at the execution boundary.
- Attachment `attachments/index.json` entries carry `pathVersion: 2`; `textPath`
  and `originalPath` are relative to the channel root. Runtime attachment APIs
  still return validated absolute paths. Both staging locations are checked.
- Normal opening refuses legacy absolute host identity with migration guidance;
  it does not guess that a changed absolute path authorizes a rebind. Matching
  absolute paths also require the offline migration once.

Canonical roots, workspace/store separation (neither may contain the other),
resolved containment, channel ownership and exclusive SQLite ownership locks
remain enforced. Neither `channels/` nor an individual channel directory may
redirect through a symlink. The workspace and durable storage roots must be
real sibling directories. The SQLite database, owner lock and their sidecars
must be regular, single-link files; the migration backup directory must not
redirect. A symlink alias for the whole data root is resolved canonically. The
operator owns the private layout; do not change it while processes are using
it. This is not a mechanism to import an arbitrary store into another channel.

## Procedure

Use an upgraded checkout with dependencies installed, or the upgraded Compose
image. Paths below are synthetic. For Compose, use the same project, `-f`
overrides and environment as normal startup for every command below, so the
one-off containers get the same configuration, data mounts and service user.

1. **Stop every harness instance, timers and workers. Stop all sandbox commands
   and background processes**, including containers; a stopped harness alone
   does not mean its containers are stopped. Do not run replicas during this
   procedure. For Compose, `docker compose stop harness` stops the service;
   separately stop any channel sandbox commands and containers. Path migration
   checks each store's exclusive owner lock, but `--stopped` is also your
   assertion that file writers/containers are quiescent.
2. Take a consistent **whole-data-root backup**, including databases and sidecars,
   files, shared state, channel directories and sandbox installation IDs. Back up
   configuration/secrets separately using their existing secure procedure. See
   [backup documentation](../README.md#data-backups). Never copy only conversations.sqlite from
   an active installation.
3. Move the **intact layout**, not individual stores, to its destination. Remove
   or archive the old layout so it cannot accidentally run as a second instance.
4. Update `dataDir` in the selected configuration. Use an absolute `HARNESS_CONFIG` when launching from a
   different cwd. Update Compose volume sources and `HARNESS_DOCKER_DATA_DIR` to
   the daemon-visible new root as well; these are external configuration, not
   relative metadata. Update other external paths described below.
5. **Only for legacy metadata:** while still stopped, run:

   ```sh
   # Source checkout
   HARNESS_CONFIG=/srv/harness/harness.yaml npm run migrate-paths -- --stopped
   ```

   For Compose, make the upgraded image available without starting the service
   (for a local build, use `docker compose build harness`). Then run the compiled
   CLI in a one-off container:

   ```sh
   docker compose run --rm --no-deps harness node dist/cli/migrate-paths.js --stopped
   ```

   The image does not include the TypeScript sources needed by the `npm run`
   commands. `run` uses the service's data and config mounts, but replaces the
   normal startup command. Keep the image entrypoint so it runs the CLI as the
   normal `node` user; don't use `exec` on a running harness or run migration as
   root. If config selection isn't already in the service environment, pass
   `-e HARNESS_CONFIG=/app/config/harness.yaml` before `harness` (using the actual
   path inside your container). Use the same selection for doctor and startup.

   In-place conversion is safest before the move and needs no relocation
   confirmation. If legacy data has **already moved**, give the old canonical
   data-root path and explicitly confirm **each** relocated channel:

   ```sh
   HARNESS_CONFIG=/srv/harness/harness.yaml npm run migrate-paths -- \
     --stopped --from-data-dir /old/data \
     --confirm-channel C1 --confirm-channel C2
   ```

   With Compose, append the same migration options directly after the compiled
   script (no npm `--` separator):

   ```sh
   docker compose run --rm --no-deps harness node dist/cli/migrate-paths.js \
     --stopped --from-data-dir /old/data --confirm-channel C1 --confirm-channel C2
   ```

   Use the old path **as seen by the harness**: for Compose this is the old
   container-side data root, not a host volume source or `HARNESS_DOCKER_DATA_DIR`.
   If both layouts mount the data at `/app/data` and the stored paths use that
   spelling, a host-only move does not change legacy paths inside the container;
   use the in-place command without old-root or confirmation options.

   The old root need not exist. If the previous configured `dataDir` was a
   symlink alias, pass the old canonical root as `--from-data-dir` and add
   `--from-data-dir-alias /old/configured-alias` so legacy cwd and attachment
   references can match both spellings. The alias need not exist either; if it
   still exists, it must resolve to the old canonical root. Remove a dangling
   alias before passing its former path. For in-place migration, the current
   configured `dataDir` and its canonical spelling are recognized automatically.

   The tool validates the stored channel ID and exact old
   `channels/<id>/workspace` identity independently of the alias. Confirmation
   cannot authorize an unrelated workspace or a different channel. Because
   legacy stores have no independent workspace marker, the stopped operator
   must supply the intact legacy workspace. The migration publishes the marker
   before committing the DB binding; an interrupted attempt reuses it after
   repeating legacy checks. Channels with no store but a legacy attachment
   manifest are migrated too.

   The command constructs **no Harness, model runtime, tools or scheduler**.
   It preserves interrupted work, approval/recovery decisions and routes without
   dispatching any work. It takes the normal channel owner lock and makes a
   consistent SQLite backup **before** opening upstream storage or applying its
   schema upgrades. Backups and the old manifest are retained under
   `channels/<id>/durable/path-backups/<unique-id>/` with restricted permissions.
   Each channel emits JSON: `migrated`, `unchanged` or `failed`, its backup path
   (if created), and an error when applicable. Exit status is nonzero if any
   channel failed. Fix the reported problem while stopped and repeat: successful
   channels stay portable. Do not treat a partial run as success for all channels.

   All current host/cwd DB updates for one channel are one durable transaction;
   its manifest is a separate atomic file replacement. A crash between them is
   safe to retry with the same old-root/confirmation arguments. Previous backups
   are not overwritten. No SQLite hand-editing is part of the supported path.
6. Run `npm run doctor` from a checkout (using the same `HARNESS_CONFIG`), or
   `docker compose run --rm --no-deps harness node dist/cli/doctor.js` with Compose.
   Inspect mount-source/config diagnostics, then start one harness instance
   (`docker compose up -d harness` for Compose). Verify all expected channels,
   history/forks, memory, lists, state, schedules and workflows; inspect
   `!recovery` and workflow pending decisions **before choosing to retry
   anything**. Use a harmless file read in
   each moved workspace to verify the current tool boundary and sandbox mount.
   Migration itself never retries an interrupted action or approves a workflow.

New-format intact roots can skip step 5 on subsequent moves, even when the old
root no longer exists. Running migration again is safe but retains another
preflight backup when a database is present.

## Audited references and limits

| Reference | Relocation behavior |
| --- | --- |
| Host workspace identity, current agent cwd hints | Relative to configured channel root; migration updates only current loadouts, not historical agent revisions/checkpoints. |
| Attachment manifests | Relative staging paths; legacy manifests require migration. File APIs return current absolute paths. |
| Conversations, forks, route/delivery mappings, native/factory/custom workflow records and pending decisions | Stay in the same SQLite database. No reset, task-state transition, route replacement or message rewrite. |
| Memory, state, lists, schedules, recent conversations, shared knowledge/skills, documents, library/bin provenance, OAuth/grants | Their stores are located from the configured layout. Documents use local filenames/IDs, not stored absolute source-file identity. User-provided values inside these records are not rewritten. |
| Sandbox installation IDs and activity/lease records | Copy intact with the root. Fingerprints include canonical runtime workspace and bind arguments. Reuse with changed roots/mounts replaces quiescent owned containers, or refuses active/uncertain ones; never adopts a foreign container. Container-local checkout/writable layers are not part of the data-root backup. |
| Host/container translation | Rebuilt from current data root and explicit daemon mapping. Native file tools use the current jail; `/workspace` aliases and container cwd translation use the new workspace. Docker daemon paths cannot be verified from a service container: verify that mapping yourself with doctor and a harmless read. |
| Pending inputs, unsafe tool arguments, task checkpoints, workflow briefs/reports, state values, historical message text and absolute links | **Not globally rewritten.** They can contain old or external paths. Existing recovery gates revalidate current permissions; unsafe effects are not blindly replayed. Inspect stale-path failures and pending decisions, then supply a current path in a new request or make the existing explicit recovery decision. Never infer that an uncertain side effect is safe to repeat because a path moved. |
| External absolute configuration | Auth path, documentsDir overrides, external knowledge/skill directories, repository mounts, connector/env executable arguments, backup destination, TLS/secrets paths and daemon data mapping remain operator configuration. Update them explicitly; relocation is not portability for arbitrary external resources. |

Trunk/thread/scheduled tools are constructed from the current resolved channel;
subagent and workflow-stage dependencies are rebuilt at activation, not loaded
from saved tool permissions. Existing recovery still abandons ephemeral/subagent
work and retains decisions for interrupted external job/workflow effects.

## Troubleshooting and rollback

- **Channel or workspace identity mismatch** means wrong ownership (or a
  missing marker), not an invitation to confirm a move. Restore the correct
  intact layout from a matching stopped backup. The migrator never invents a
  replacement marker for portable metadata.
- **Legacy absolute metadata / relocation candidate** means use the stopped
  migration above. It is distinct from a wrong channel or unknown path version.
- **Database locked** means a live owner/migration still holds the store. Stop it;
  do not delete lock databases or weaken ownership checks.
- **Escapes / symlink redirects / unsafe nesting** mean fix the layout, not the
  stored identity. Root-relative strings alone do not establish containment.
- **Invalid attachment manifest** blocks staging and migration; neither silently
  replaces it. Keep a stopped backup and inspect `attachments/index.json` for
  the reported channel. Restore the matching manifest and staged files from a
  known-good backup if available; do not substitute an empty manifest to bypass
  validation.
- **External cwd** during migration requires inspecting the reported conversation
  before proceeding; no unrelated absolute cwd is silently remapped.
- **Stale/active container** means stop its work explicitly before replacement.
  Never force-remove a running container to make migration appear successful.

Older harness versions expect an absolute host identity and **cannot read this
format as portable**. For rollback, stop everything and restore the whole
pre-upgrade backup with matching code/configuration at its original location.
Do not restore only a path backup after new work has run: it would discard newer
conversation changes or mismatch manifests and sidecars. Per-channel path backups
are recovery evidence for the stopped migration, not a replacement for the
whole-root backup. Reverting code does not undo external effects or restore a
container's writable layer. No live relocation, deployment or automatic worker
retry is performed by this feature.
