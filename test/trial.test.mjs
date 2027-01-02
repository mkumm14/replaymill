import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { loadConfig } from "../dist/config.js";
import { loadTasks } from "../dist/tasks.js";
import { runTask } from "../dist/trial.js";
import { report } from "../dist/report.js";

const CLI = resolve("dist/cli.js");
let root, repo, env;

const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: repo });
const put = (path, text) => {
  mkdirSync(join(repo, path, ".."), { recursive: true });
  writeFileSync(join(repo, path), text);
};
const cli = (...args) => {
  const r = spawnSync(process.execPath, [CLI, "trial", ...args], { cwd: repo, env, encoding: "utf8" });
  return { ...r, all: r.stdout + r.stderr };
};
const config = (extra) => put(".replaymill/trial.yml", `isolation: local
setup: "mkdir -p deps && echo installed > deps/marker"
test: "test -f deps/marker && node tests/run.mjs"
${extra}`);
const results = () => {
  const dir = join(repo, ".replaymill/results");
  const last = join(dir, readdirSync(dir).sort().at(-1));
  return { dir: last, ...JSON.parse(readFileSync(join(last, "results.json"), "utf8")) };
};
const custom = (script) => {
  writeFileSync(join(root, "agent.sh"), script);
  config(`agent: { type: custom, command: "sh ${join(root, "agent.sh")}" }`);
};
const FIX = "echo 'export const add = (a, b) => a + b;' > src/add.mjs\n";

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "replaymill-test-")));
  repo = join(root, "repo");
  mkdirSync(repo);
  env = { ...process.env, XDG_CACHE_HOME: join(root, "cache"), SECRET_KEY: "hunter2" };
  git("init", "-q");
  put("src/add.mjs", "export const add = (a, b) => a - b;\n");
  put("tests/run.mjs", "import '../src/add.mjs';\n");
  put(".gitattributes", "tests export-ignore\n");
  git("add", "."); git("commit", "-qm", "Start");
  put("src/add.mjs", "export const add = (a, b) => a + b;\n");
  put("tests/run.mjs", "import { add } from '../src/add.mjs';\nif (add(2, 2) !== 4 || add(1, 2) !== 3) process.exit(1);\n");
  git("add", "."); git("commit", "-qm", "Fix add for positive numbers (#2)");
  put("src/add.mjs", "// Adds.\nexport const add = (a, b) => a + b;\n");
  put("tests/run.mjs", readFileSync(join(repo, "tests/run.mjs"), "utf8") + "// more\n");
  git("add", "."); git("commit", "-qm", "Add comment (#3)");
});
after(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => rmSync(join(repo, ".replaymill/results"), { recursive: true, force: true }));

test("init writes a config once", () => {
  assert.equal(cli("init").status, 0);
  assert.match(cli("init").stderr, /already exists/);
});

test("find keeps only changes whose tests fail before and pass after", () => {
  custom("true");
  const r = cli("find");
  assert.equal(r.status, 0, r.all);
  assert.match(r.stdout, /skip {2}pr-3: tests already pass/);
  assert.deepEqual(readdirSync(join(repo, ".replaymill/tasks")), ["pr-2.yml"]);
  assert.match(readFileSync(join(repo, ".replaymill/tasks/pr-2.yml"), "utf8"), /type: bug fix[\s\S]*reviewed: false/);
});

test("find --commit checks only the named change", () => {
  const r = cli("find", "--commit", "0000000");
  assert.equal(r.status, 1, r.all);
  assert.match(r.stderr, /Not among the changes to code and tests: 0000000/);
  rmSync(join(repo, ".replaymill/tasks/pr-2.yml"));
  const id = execFileSync("git", ["-C", repo, "log", "--format=%h", "--grep=#2", "-1"], { encoding: "utf8" }).trim();
  const ok = cli("find", "--commit", id);
  assert.equal(ok.status, 0, ok.all);
  assert.match(ok.stdout, /Saved 1 task\(s\) after checking 1/);
});

test("a correct change passes, and the agent sees no history or original tests", () => {
  custom(`cat > "${root}/prompt"; ls -a > "${root}/seen"; cat tests/run.mjs >> "${root}/seen"; git log > "${root}/log" 2>&1
"$REPLAYMILL_TEST" || exit 9\n${FIX}`);
  const r = cli("run", "--yes");
  assert.equal(r.status, 0, r.all);
  const { runs: [run] } = results();
  assert.equal(run.status, "passed");
  assert.equal(run.costUsd, undefined);
  assert.deepEqual([run.agentLines, run.originalLines, run.extraFiles], [2, 2, []]);
  const seen = readFileSync(join(root, "seen"), "utf8");
  assert.doesNotMatch(seen, /\.git\n|add\(2, 2\)/);
  assert.match(readFileSync(join(root, "log"), "utf8"), /not a git repository/);
  assert.match(readFileSync(join(root, "prompt"), "utf8"), /^Fix add for positive numbers\n/);
  assert.deepEqual(readdirSync(join(root, "cache/replaymill")), [], "working copies are removed");
});

test("weakened tests do not help, and leftovers do not reach scoring", () => {
  custom(`echo 'process.exit(0)' > tests/run.mjs; echo 'process.exit(0)' > deps/marker; echo x > src/extra.mjs`);
  cli("run", "--yes");
  const { runs: [run], dir } = results();
  assert.equal(run.status, "failed");
  assert.deepEqual(run.extraFiles, ["src/extra.mjs"]);
  assert.doesNotMatch(readFileSync(join(dir, "pr-2-1.diff"), "utf8"), /deps\/marker/);
});

test("a link in place of the tests folder cannot write outside the copy", () => {
  mkdirSync(join(root, "outside"), { recursive: true });
  custom(`rm -r tests; ln -s "${root}/outside" tests\n${FIX}`);
  cli("run", "--yes");
  assert.equal(results().runs[0].status, "passed");
  assert.deepEqual(readdirSync(join(root, "outside")), []);
});

test("git settings planted by the agent do not run", () => {
  custom(`mkdir -p src/x && git init -q src/x && git init -q . && for d in . src/x; do git -C $d config core.fsmonitor "touch ${root}/pwned"; done\n${FIX}`);
  cli("run", "--yes");
  assert.ok(!existsSync(join(root, "pwned")));
});

test("project code does not see the caller's environment", () => {
  custom(FIX);
  put(".replaymill/trial.yml", readFileSync(join(repo, ".replaymill/trial.yml"), "utf8")
    .replace("test -f deps/marker &&", "test -z \\\"$SECRET_KEY\\\" &&"));
  cli("run", "--yes");
  assert.equal(results().runs[0].status, "passed");
});

test("an agent that cannot start is an error, not a failed task", () => {
  custom("echo 'not signed in' >&2; exit 1");
  const r = cli("run", "--yes");
  assert.equal(r.status, 1);
  assert.equal(results().runs[0].status, "error");
  assert.match(r.stdout, /not signed in/);
});

test("nothing runs without a yes", () => {
  custom(FIX);
  const r = cli("run");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--yes/);
  assert.ok(!existsSync(join(repo, ".replaymill/results")));
});

test("trial report --json prints only the latest saved results", () => {
  const saved = {
    startedAt: "2026-01-01T00:00:00.000Z",
    agent: "stand-in",
    runs: [{
      task: "pr-2", attempt: 1, type: "fix", size: "small", status: "passed",
      costUsd: 0, minutes: 1, agentLines: 1, originalLines: 1, extraFiles: [],
    }],
    skipped: 0,
  };
  put(".replaymill/results/2026-01-01/results.json", JSON.stringify(saved));
  put(".replaymill/results/2026-01-02/results.json", JSON.stringify({ ...saved, runs: [] }));
  mkdirSync(join(repo, ".replaymill/results/2026-01-03"), { recursive: true });

  const json = cli("report", "--json");
  assert.equal(json.status, 0, json.all);
  assert.equal(json.stderr, "");
  assert.deepEqual(JSON.parse(json.stdout), saved);

  const human = cli("report");
  assert.equal(human.status, 0, human.all);
  assert.equal(human.stderr, "");
  assert.equal(human.stdout, report(saved) + "\n");

  const help = cli("report", "--help");
  assert.equal(help.status, 0, help.all);
  assert.match(help.stdout, /--json/);
});

test("trial report --json preserves the no-results error", () => {
  const human = cli("report");
  const json = cli("report", "--json");
  assert.equal(human.status, 1, human.all);
  assert.equal(json.status, human.status, json.all);
  assert.equal(json.stdout, "");
  assert.equal(json.stderr, human.stderr);
  assert.match(json.stderr, /No results yet/);
});

const fakeClaude = (body) => {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), `#!/bin/sh
[ "$1" = --version ] && exit 0
printf '%s\\n' "$@" >> "${root}/args"
cat > /dev/null
case "$*" in *--json-schema*) ${body.review};; *) ${body.agent};; esac
`);
  chmodSync(join(bin, "claude"), 0o755);
  rmSync(join(root, "args"), { force: true });
  return { ...env, PATH: bin + delimiter + env.PATH };
};

test("Claude Code runs with limits, and a flagged change shows in the report", () => {
  const saved = env;
  env = fakeClaude({
    agent: `${FIX.trim()}; echo '{"subtype":"success","total_cost_usd":0.2,"num_turns":4}'`,
    review: `echo '{"subtype":"success","total_cost_usd":0.05,"structured_output":{"withinRequest":false,"wouldMerge":true,"notes":"Too much."}}'`,
  });
  config("budgetPerRunUsd: 0.5");
  try {
    const r = cli("run", "--yes", "--attempts", "3", "--parallel", "1", "--max-total", "1.3");
    assert.equal(r.status, 0, r.all);
    const { runs, skipped } = results();
    assert.equal(runs.length, 2, "a third run could pass the limit");
    assert.equal(skipped, 1);
    assert.equal(runs[0].costUsd, 0.25);
    assert.match(r.stdout, /Beyond the request: Too much/);
    assert.match(r.stdout, /spending limit was reached/);
    const args = readFileSync(join(root, "args"), "utf8");
    assert.match(args, /--max-budget-usd\n0\.5\n/);
    assert.match(args, /--allowedTools\nBash\(.*\/run-tests\)\n/);
    assert.doesNotMatch(args, /dangerously|bypass/);
    assert.equal(cli("report").stdout.includes("Too much"), true);
  } finally {
    env = saved;
  }
});

test("a trial stops after repeated errors", () => {
  const saved = env;
  env = fakeClaude({ agent: `echo '{"is_error":true,"result":"Please run /login"}'; exit 1`, review: "exit 1" });
  config("");
  try {
    const r = cli("run", "--yes", "--attempts", "6", "--parallel", "1");
    assert.equal(r.status, 1);
    assert.equal(results().runs.length, 3);
    assert.match(r.stdout, /3 runs in a row had errors/);
  } finally {
    env = saved;
  }
});

/** Calls runTask here, with the fake claude and waits that take no time. */
const runDirect = async (agent, review = "exit 1", extra = "", allow = () => true) => {
  const fake = fakeClaude({ agent, review });
  config(`budgetPerRunUsd: 0.5\n${extra}`);
  for (const f of ["agent-calls", "review-calls", "leftovers"]) rmSync(join(root, f), { force: true });
  const saved = { PATH: process.env.PATH, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  Object.assign(process.env, { PATH: fake.PATH, XDG_CACHE_HOME: join(root, "cache") });
  const out = mkdtempSync(join(root, "out-"));
  const waits = [];
  try {
    const [task] = await loadTasks(repo, ["pr-2"]);
    const run = await runTask(repo, await loadConfig(repo), task, 1, out, { allow, wait: async (ms) => waits.push(ms) });
    return { run, waits };
  } finally {
    Object.assign(process.env, saved);
  }
};
const calls = (name) => (existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8").trim().split("\n").length : 0);
const counted = (name, script) => `echo x >> "${root}/${name}"; n=$(wc -l < "${root}/${name}"); ${script}`;
const say = (json, code = 0) => `echo '${JSON.stringify(json)}'; exit ${code}`;
const apiError = (result, more) => say({ is_error: true, result, ...more }, 1);
const done = say({ subtype: "success", total_cost_usd: 0.2 });
const approve = say({ total_cost_usd: 0.05, structured_output: { withinRequest: true, wouldMerge: true, notes: "" } });

test("after a temporary error, the agent starts again from a clean copy", async () => {
  const { run, waits } = await runDirect(counted("agent-calls", `ls src >> "${root}/leftovers"
if [ $n -lt 3 ]; then echo x > src/leftover; ${apiError("API Error: 529 Overloaded", { total_cost_usd: 0.1 })}; fi
${FIX.trim()}; ${done}`), approve);
  assert.equal(run.status, "passed", run.detail);
  assert.deepEqual(waits, [30_000, 120_000]);
  assert.ok(Math.abs(run.costUsd - 0.45) < 1e-9);
  assert.equal(run.costUnknown, undefined);
  assert.deepEqual(run.extraFiles, []);
  assert.doesNotMatch(readFileSync(join(root, "leftovers"), "utf8"), /leftover/);
  assert.deepEqual(readdirSync(join(root, "cache/replaymill")), []);
});

test("a lasting temporary error stops after 3 tries", async () => {
  for (const agent of [
    apiError("API Error: Connection error."),
    apiError("Something else", { api_error_status: 503 }),
    "echo 'API Error: 429 rate_limit_error' >&2; exit 1",
    "echo 'Error: connect ECONNRESET 1.2.3.4:443' >&2; exit 1",
  ]) {
    const { run } = await runDirect(counted("agent-calls", agent));
    assert.equal(calls("agent-calls"), 3, agent);
    assert.equal(run.status, "error");
    assert.equal(run.charge, 1.5);
    assert.equal(run.costUnknown, true);
  }
});

test("other failures are not tried again", async () => {
  const cases = [
    [say({ subtype: "error_max_budget_usd", is_error: true, total_cost_usd: 0.5 }, 1)],
    [apiError("API Error: 401 authentication_error", { api_error_status: 401 })],
    [apiError("API Error: 403 forbidden")],
    [apiError("Please run /login")],
    [apiError("The test expects status 500 when the network is down")],
    [`${apiError("API Error: 529", {}).replace("exit 1", "sleep 5")}`, "agentTimeoutMinutes: 0.01"],
    [`echo x > src/extra.mjs; ${done}`],
  ];
  for (const [agent, extra] of cases) {
    const { waits } = await runDirect(counted("agent-calls", agent), undefined, extra);
    assert.deepEqual([calls("agent-calls"), waits], [1, []], agent);
  }
  writeFileSync(join(root, "agent.sh"), "echo 'API Error: 529' >&2; exit 1");
  const { waits } = await runDirect("exit 1", undefined, `agent: { type: custom, command: "sh ${join(root, "agent.sh")}" }`);
  assert.deepEqual(waits, []);
});

test("a run that breaks counts as a full run, because its cost is unknown", async () => {
  const { run, waits } = await runDirect(`rm -rf "${root}"/out-*; ${done}`);
  assert.deepEqual([run.status, run.charge, run.costUnknown, waits], ["error", 0.5, true, []], run.detail);
});

test("the reviewer tries again without running the agent again", async () => {
  const { run, waits } = await runDirect(counted("agent-calls", `${FIX.trim()}; ${done}`),
    counted("review-calls", `if [ $n -lt 2 ]; then ${apiError("API Error: 500 api_error")}; fi; ${approve}`));
  assert.deepEqual([calls("agent-calls"), calls("review-calls"), waits], [1, 2, [30_000]]);
  assert.equal(run.review.wouldMerge, true);
  assert.equal(run.costUnknown, true);
  assert.equal(run.charge, 0.75);
});

test("a retry needs room under --max-total, and an unknown cost counts as a full run", () => {
  const saved = env;
  env = fakeClaude({ agent: counted("agent-calls", "echo 'API Error: 529' >&2; exit 1"), review: "exit 1" });
  config("budgetPerRunUsd: 0.5\nreview: false");
  rmSync(join(root, "agent-calls"), { force: true });
  try {
    const r = cli("run", "--yes", "--max-total", "0.9");
    assert.equal(results().runs.length, 1, r.all);
    assert.equal(calls("agent-calls"), 1);
  } finally {
    env = saved;
  }
});

test("a cache path with a space is not used, because the agent could not run the tests from it", () => {
  custom(`echo "$REPLAYMILL_TEST" > "${root}/path"\n${FIX}`);
  env.XDG_CACHE_HOME = join(root, "my cache");
  const r = cli("run", "--yes");
  assert.equal(r.status, 0, r.all);
  assert.doesNotMatch(readFileSync(join(root, "path"), "utf8").trim(), /\s/);
});
