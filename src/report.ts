import type { RunResult } from "./trial.js";

export interface TrialResults {
  startedAt: string;
  agent: string;
  runs: RunResult[];
  /** Runs that were not started. */
  skipped: number;
  skipReason?: string;
  /** Every run of the trial, so that a trial that stopped can go on. Older results do not have it. */
  planned?: { task: string; attempt: number }[];
}

/** Planned runs without a result that can be judged. */
export function unfinished(t: TrialResults): { task: string; attempt: number }[] {
  return (t.planned ?? []).filter((p) => !t.runs.some((r) => r.task === p.task && r.attempt === p.attempt && r.status !== "error"));
}

/** Below this many tasks, a group says too little to suggest anything. */
export const MIN_TASKS = 5;

export const needsLook = (r: RunResult) =>
  r.status === "passed" && r.review !== undefined && !(r.review.withinRequest && r.review.wouldMerge);

export function suggest(runs: RunResult[]): string {
  const judged = runs.filter((r) => r.status !== "error");
  const tasks = new Set(judged.map((r) => r.task)).size;
  if (tasks < MIN_TASKS) return `Not enough tasks (${tasks} of ${MIN_TASKS})`;
  const passed = judged.filter((r) => r.status === "passed");
  if (passed.length / judged.length < 0.7) return "Not ready: check the failures";
  if (passed.length < judged.length) return "Needs review";
  if (passed.some((r) => !r.review)) return "Needs review (no second opinion)";
  return passed.some(needsLook) ? "Needs review" : "Could run alone";
}

const cell = (s: string) => s.replace(/\s+/g, " ").replace(/\|/g, "\\|").slice(0, 200);
const usd = (n: number) => `$${n.toFixed(2)}`;
const cost = (runs: RunResult[]) => {
  const known = runs.flatMap((r) => (r.costUsd === undefined ? [] : [r.costUsd]));
  return known.length ? usd(known.reduce((a, b) => a + b, 0) / known.length) : "unknown";
};

const duration = (minutes: number) => {
  const seconds = Math.round(minutes * 60);
  if (seconds < 60) return `${seconds} s`;
  const remainder = seconds % 60;
  return `${Math.floor(seconds / 60)} min${remainder ? ` ${remainder} s` : ""}`;
};

const averageTime = (runs: RunResult[]) =>
  runs.length ? duration(runs.reduce((sum, r) => sum + r.minutes, 0) / runs.length) : "unknown";

function groupTable(title: string, runs: RunResult[], key: (r: RunResult) => string): string {
  const rows = [...new Set(runs.map(key))].sort().map((k) => {
    const g = runs.filter((r) => key(r) === k);
    const judged = g.filter((r) => r.status !== "error");
    const passed = judged.filter((r) => r.status === "passed").length;
    return `| ${cell(k)} | ${new Set(g.map((r) => r.task)).size} | ${passed} of ${judged.length} | ${g.filter(needsLook).length} | ${cost(g)} | ${averageTime(judged)} | ${suggest(g)} |`;
  });
  return `## ${title}

| Group | Tasks | Runs passed | Passed, but flagged | Average cost | Average time | Suggestion |
| --- | --- | --- | --- | --- | --- | --- |
${rows.join("\n")}
`;
}

export function report(t: TrialResults): string {
  const judged = t.runs.filter((r) => r.status !== "error");
  const passed = judged.filter((r) => r.status === "passed");
  const errors = t.runs.length - judged.length;
  const known = t.runs.filter((r) => r.costUsd !== undefined);
  const total = known.reduce((n, r) => n + r.costUsd!, 0);
  const warnings: string[] = [];
  if (judged.length && passed.length === judged.length && !judged.some(needsLook)) {
    warnings.push("Every run passed with nothing flagged. These tasks may be too easy to show where the agent needs help. Add larger ones.");
  }
  if (judged.length && !passed.length) {
    warnings.push("No run passed. Check the requests and the test setup before you blame the agent.");
  }
  if (errors) warnings.push(`${errors} run(s) could not be judged and are left out of the suggestions.`);
  if (t.skipped) warnings.push(`${t.skipped} run(s) were not started because ${t.skipReason ?? "the trial stopped early"}.`);
  const missing = t.planned ? t.planned.length - t.runs.length - t.skipped : 0;
  if (missing > 0) warnings.push(`${missing} run(s) have not finished, and are not in this report.`);
  if (known.length < t.runs.length || t.runs.some((r) => r.costUnknown)) warnings.push("The cost of some runs is unknown, so the total is too low.");

  const detail = t.runs.map((r) => {
    const notes = [
      r.detail,
      r.review && needsLook(r) ? `${r.review.withinRequest ? "Would not merge" : "Beyond the request"}: ${r.review.notes}` : undefined,
      r.reviewProblem && `No review: ${r.reviewProblem}`,
      r.extraFiles.length ? `Other files changed: ${r.extraFiles.join(", ")}` : undefined,
    ].filter(Boolean).join(". ");
    return `| ${r.task} | ${r.attempt} | ${cell(r.type)} | ${r.size} | ${r.status} | ${r.costUsd === undefined ? "unknown" : usd(r.costUsd)} | ${duration(r.minutes)} | ${r.agentLines} / ${r.originalLines} | ${cell(notes)} |`;
  });

  return `# Trial report

${passed.length} of ${judged.length} runs passed the original tests. Agent: ${t.agent}. Started: ${t.startedAt}. Total cost: ${known.length ? usd(total) : "unknown"}.

${warnings.map((w) => `> ${w}\n`).join(">\n")}
${groupTable("By type of work", t.runs, (r) => r.type)}
${groupTable("By size", t.runs, (r) => r.size)}
## Every run

| Task | Attempt | Type | Size | Result | Cost | Time | Lines changed, agent / original | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
${detail.join("\n")}

Suggestions are a starting point, not proof. They reflect this repository, these requests and this agent. The second opinion comes from an AI reviewer, which can be wrong.
`;
}
