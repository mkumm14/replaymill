import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { globs } from "../dist/config.js";
import { report, suggest } from "../dist/report.js";
import { failures } from "../dist/sandbox.js";
import { draftRequest, guessType, sizeOf, spread, toTask } from "../dist/tasks.js";

const cli = (...args) =>
  spawnSync(process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), ...args], { cwd: tmpdir(), encoding: "utf8" });

test("--version prints only the package version, outside a git repository", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const r = cli("--version");
  assert.deepEqual([r.stdout, r.stderr, r.status], [`${version}\n`, "", 0]);
});

test("help mentions --version, which has no short form", () => {
  assert.match(cli("--help").stdout, /replaymill --version/);
  assert.equal(cli("-v").status, 2);
});

test("globs match test files at any depth", () => {
  const m = globs(["**/tests/**", "**/*.test.*", "docs/*.md"]);
  for (const p of ["tests/a.py", "pkg/tests/deep/a.py", "a.test.ts", "src/a.test.ts", "docs/x.md"]) assert.ok(m(p), p);
  for (const p of ["src/contests/a.py", "atest.ts", "docs/sub/x.md", "tests"]) assert.ok(!m(p), p);
});

test("types, sizes and requests come from the change", () => {
  assert.equal(guessType("Fix crash on empty input"), "bug fix");
  assert.equal(guessType("Add prefix option"), "feature");
  assert.equal(guessType("Bump minimum version"), "maintenance");
  assert.equal(guessType("Update address format"), "maintenance");
  assert.equal(sizeOf([{ path: "a", lines: 20 }]), "small");
  assert.equal(sizeOf([{ path: "a", lines: 21 }]), "medium");
  assert.equal(sizeOf([{ path: "a", lines: 101 }]), "large");
  const c = { commit: "a".repeat(40), subject: "Fix it (#12)", body: "Details\n\nCo-authored-by: X <x@example.com>\n", code: [], size: "small" };
  assert.equal(draftRequest(c), "Fix it\n\nDetails");
  assert.equal(toTask(c).id, "pr-12");
  const merge = { ...c, subject: "Merge pull request #7 from x/y", body: "Add thing\n" };
  assert.deepEqual([toTask(merge).id, toTask(merge).type, toTask(merge).request], ["pr-7", "feature", "Add thing"]);
});

test("spread mixes sizes", () => {
  const list = ["small", "small", "small", "large", "medium"].map((size, i) => ({ size, commit: String(i) }));
  assert.deepEqual(spread(list).map((c) => c.size), ["large", "medium", "small", "small", "small"]);
});

const ok = { withinRequest: true, wouldMerge: true, notes: "" };
const runs = (n, over = {}) => Array.from({ length: n }, (_, i) => ({
  task: `t${i}`, type: "bug fix", size: "small", attempt: 1, status: "passed", minutes: 1, costUsd: 0.1,
  extraFiles: [], agentLines: 1, originalLines: 1, review: ok, ...over,
}));

test("suggestions need enough tasks and a clean review", () => {
  assert.match(suggest(runs(4)), /Not enough/);
  assert.match(suggest(runs(1).concat(runs(1), runs(1), runs(1), runs(1))), /Not enough/);
  assert.equal(suggest(runs(5)), "Could run alone");
  assert.equal(suggest([...runs(4), { ...runs(5)[4], review: { ...ok, withinRequest: false } }]), "Needs review");
  assert.match(suggest(runs(5, { review: undefined })), /no second opinion/);
  assert.equal(suggest([...runs(8), { ...runs(9)[8], status: "failed" }]), "Needs review");
  assert.equal(suggest([...runs(5, { status: "failed" }), ...runs(6).slice(5)]), "Not ready: check the failures");
  assert.match(suggest(runs(6, { status: "error" })), /Not enough/);
});

test("the report warns when tasks are too easy", () => {
  const t = { startedAt: "now", agent: "x", skipped: 0 };
  assert.match(report({ ...t, runs: runs(5) }), /too easy/);
  assert.doesNotMatch(report({ ...t, runs: runs(5, { review: { ...ok, wouldMerge: false } }) }), /too easy/);
  assert.match(report({ ...t, runs: runs(1, { costUsd: undefined }) }), /cost of some runs is unknown/);
  assert.match(report({ ...t, runs: runs(1, { costUsd: 0.1, costUnknown: true }) }), /cost of some runs is unknown/);
});

test("the report shows elapsed time for each run and group averages", () => {
  const t = { startedAt: "now", agent: "x", skipped: 1 };
  const result = report({ ...t, runs: [
    ...runs(1, { minutes: 2 / 3 }),
    ...runs(1, { task: "t1", minutes: 4 / 3, size: "medium", status: "failed" }),
    ...runs(1, { task: "t2", minutes: 1.5, type: "feature", status: "error" }),
    ...runs(1, { task: "t3", minutes: 0, type: "feature", size: "medium" }),
  ] });
  const [typeTable, sizeTable, everyRun] = result.split(/## By type of work|## By size|## Every run/).slice(1);
  assert.match(typeTable, /\| Average time \|/);
  assert.match(typeTable, /\| bug fix \| 2 \| 1 of 2 \| 0 \| \$0\.10 \| 1 min \|/);
  assert.match(typeTable, /\| feature \| 2 \| 1 of 1 \| 0 \| \$0\.10 \| 0 s \|/);
  assert.match(sizeTable, /\| medium \| 2 \| 1 of 2 \| 0 \| \$0\.10 \| 40 s \|/);
  assert.match(sizeTable, /\| small \| 2 \| 1 of 1 \| 0 \| \$0\.10 \| 40 s \|/);
  assert.match(everyRun, /\| Time \|/);
  for (const row of [
    "| t0 | 1 | bug fix | small | passed | $0.10 | 40 s | 1 / 1 |  |",
    "| t1 | 1 | bug fix | medium | failed | $0.10 | 1 min 20 s | 1 / 1 |  |",
    "| t2 | 1 | feature | small | error | $0.10 | 1 min 30 s | 1 / 1 |  |",
    "| t3 | 1 | feature | medium | passed | $0.10 | 0 s | 1 / 1 |  |",
  ]) assert.ok(everyRun.includes(row), row);
  const errorsOnly = report({ ...t, runs: runs(2, { status: "error", minutes: 0.025, costUsd: undefined }) });
  const errorTables = errorsOnly.split("## Every run")[0];
  assert.match(errorTables, /\| bug fix \| 2 \| 0 of 0 \| 0 \| unknown \| unknown \|/);
  assert.match(errorTables, /\| small \| 2 \| 0 of 0 \| 0 \| unknown \| unknown \|/);
  assert.match(errorsOnly.split("## Every run")[1], /\| error \| unknown \| 2 s \|/);
  assert.doesNotMatch(report({ ...t, runs: [] }), /NaN|Infinity/);
});

test("failures names the failing tests, not the last line", () => {
  const r = (stdout) => ({ code: 1, stdout, stderr: "", timedOut: false });
  assert.equal(failures(r("FAILED tests/test_a.py::test_x - assert 1 > 1\nwarning: unrelated")), "FAILED tests/test_a.py::test_x - assert 1 > 1");
  assert.equal(failures(r("1\n2 failed")), "2 failed");
  assert.match(failures(r([1, 2, 3, 4].map((n) => `not ok ${n} - t`).join("\n"))), /; and 1 more$/);
});
