// Public-safe wire fixtures generated through the real read adapters. Regenerate from the repository root:
// node --experimental-strip-types src/console2/native-workflow-fixtures.ts
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { emptyFactoryRun, emptyStage } from "../factory/workflow/docs.ts";
import { SOFTWARE_FACTORY_WORKFLOW } from "../factory/workflow/definition.ts";
import { workflowRunView } from "./workflows.ts";
import { taskWorkflowRunView } from "./task-workflows.ts";
import { validateSteps, type TaskWorkflow } from "../tasks/workflow.ts";

export function nativeWorkflowFixtures() {
  const at = Date.parse("2026-12-05T08:00:00Z");
  const factory = emptyFactoryRun("frun_native_running");
  Object.assign(factory, { repo: "example/demo", issue: 42, issueTitle: "Add a public-safe workflow browser",
    issueUrl: "https://github.com/example/demo/issues/42", current: "implement", startedAt: at,
    definition: JSON.stringify(SOFTWARE_FACTORY_WORKFLOW), stages: SOFTWARE_FACTORY_WORKFLOW.stages.map(s => emptyStage(s.name)) });
  const stage = factory.stages.find(s => s.name === "implement")!;
  stage.entries = 1; stage.status = "in_progress";
  stage.attempts = [{ entry: 1, role: "coder", runKey: "synthetic-attempt", status: "in_progress", verdict: "", summary: "Building the shared browser and tests.",
    report: "Not exposed in the read API", reask: false, startedAt: at, endedAt: 0, durationMs: 0, costUsd: 0, steps: 2 }];
  factory.stages[0]!.status = "success";
  const running = workflowRunView(factory, false, undefined);
  stage.status = "success"; stage.attempts[0]!.status = "done"; stage.attempts[0]!.endedAt = at + 30_000;
  stage.attempts[0]!.summary = "Implemented shared models, native views and focused regressions.";
  factory.stages.find(s => s.name === "review")!.status = "success";
  factory.runId = "frun_native_waiting"; factory.status = "waiting"; factory.current = "merge"; factory.wait = { kind: "merge", since: at };
  factory.pr = { number: 43, url: "https://github.com/example/demo/pull/43", reviewedHead: "synthetic-head", mergeCommit: "" };
  factory.reason = "Review passed; an authorized person must still decide the merge.";
  factory.risk = { model: 3, scored: true, final: 3, reason: "One contained native behavior change.", floors: [] };
  const waiting = workflowRunView(factory, false, undefined);
  factory.runId = "frun_native_completed"; factory.status = "completed"; factory.endedAt = at + 60_000;
  factory.stages.forEach(s => { s.status = "success"; });
  const completed = workflowRunView(factory, false, undefined);
  const steps = validateSteps(["Research", "Draft", "Verify"].map(name => ({ name, directive: "Synthetic instruction, not exposed", gates: ["Parent verifies evidence"] })));
  Object.assign(steps[0]!, { status: "approved", output: "Found three primary sources.", attempt: 1 });
  Object.assign(steps[1]!, { status: "working", attempt: 2, feedback: "Include citations." });
  const task: TaskWorkflow = { id: "workflow_native_running", channelId: "C0SENESCHAL", parentThreadKey: "main", parentTaskId: "synthetic-parent",
    revision: 5, status: "active", index: 1, steps, history: [{ revision: 1, at, step: 0, actor: "parent", event: "created", detail: "Synthetic history" }] };
  const customRunning = taskWorkflowRunView(task, false, { executingAt: at });
  task.id = "workflow_native_waiting"; steps[1]!.status = "submitted"; steps[1]!.output = "Draft with three cited sources, awaiting parent review.";
  const customWaiting = taskWorkflowRunView(task, false);
  task.id = "workflow_native_completed"; task.status = "completed"; task.index = 3; steps.forEach(s => { s.status = "approved"; });
  const customCompleted = taskWorkflowRunView(task, false);
  return { channelId: task.channelId, availability: "available", problems: [], history: { limit: 20, mayHaveMore: true },
    runs: [running, customRunning, waiting, customWaiting, completed, customCompleted] };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(new URL("../../apps/apple/Packages/SeneschalCore/Tests/SeneschalCoreTests/Fixtures/workflows.json", import.meta.url), JSON.stringify(nativeWorkflowFixtures(), null, 2) + "\n");
}
