#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { DIR, initConfig, loadConfig, type Config } from "./config.js";
import { exec, mapLimit } from "./exec.js";
import { git } from "./git.js";
import { report, unfinished, type TrialResults } from "./report.js";
import { createResults, latestResults, saver } from "./results.js";
import { detectPlatform, platformNames, writeFactory, type PlatformName } from "./setup.js";
import { candidates, loadTasks, saveTask, spread, taskExists, toTask } from "./tasks.js";
import { runTask, verifyTask, type RunResult } from "./trial.js";
import { removeLeftovers } from "./workspace.js";

const HELP = `Replaymill tests a coding agent on your repository's own past changes,
then sets up a software factory with limits based on the results.

Usage: replaymill trial <command> [options]
       replaymill setup [--platform github|gitlab]
       replaymill --version

Commands of "trial":
  init      Write ${DIR}/trial.yml with a guess at how to run your tests
  find      Find past changes that make fair tasks, and save them in ${DIR}/tasks
              --count <n>      Tasks to find (default 10)
              --scan <n>       Past commits to look through (default 500)
              --commit <id>    Check only this commit. Can be repeated
              --parallel <n>   Changes to check at once (default 3)
  run       Run the agent on the saved tasks. Asks before it spends money
              --task <id>      Run only this task. Can be repeated
              --attempts <n>   Runs per task (default 1)
              --parallel <n>   Runs at once (default 3)
              --max-total <n>  Start no run that could take the total above this many US dollars
              --resume         Go on with the latest trial: do the runs that did not finish or had errors
              --yes            Do not ask before starting
  report    Print the latest report
              --json           Print only the saved results as JSON

"setup" writes a GitHub Actions workflow or GitLab pipeline that turns labeled issues into
draft pull requests or merge requests. It uses ${DIR}/trial.yml and the latest trial, and never
replaces a file. Without --platform, it goes by the address of the remote "origin".
`;

class UsageError extends Error {}

function count(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`--${name} must be a whole number above 0.`);
  return n;
}

async function checkTools(config: Config, agent: boolean) {
  if (config.isolation === "docker") {
    const r = await exec("docker", ["info"]).catch(() => undefined);
    if (r?.code !== 0) throw new Error("Docker is not running. Start it, or set isolation to local for code you trust.");
    const image = await exec("docker", ["image", "inspect", config.image]);
    if (image.code !== 0) {
      console.log(`Downloading ${config.image}...`);
      const pull = await exec("docker", ["pull", "-q", config.image]);
      if (pull.code !== 0) throw new Error(`Could not download ${config.image}: ${pull.stderr.trim()}`);
    }
  }
  if (agent && config.agent.type === "claude") {
    const r = await exec("claude", ["--version"]).catch(() => undefined);
    if (r?.code !== 0) throw new Error("Claude Code is not installed. See https://code.claude.com/docs");
  }
}

async function cleanUp(config: Config) {
  const n = await removeLeftovers(config.isolation === "docker");
  if (n) console.log(`Removed ${n} working ${n === 1 ? "copy" : "copies"} left by a command that was stopped.`);
}

async function find(repo: string, args: string[]) {
  const { values } = parseArgs({ args, options: {
    count: { type: "string" }, scan: { type: "string" }, commit: { type: "string", multiple: true }, parallel: { type: "string" },
  } });
  const want = count(values.count, values.commit?.length ?? 10, "count");
  const parallel = count(values.parallel, 3, "parallel");
  const config = await loadConfig(repo);
  await checkTools(config, false);
  await cleanUp(config);
  let all = await candidates(repo, config, count(values.scan, 500, "scan"));
  if (values.commit) {
    const missing = values.commit.filter((id) => !all.some((c) => c.commit.startsWith(id)));
    if (missing.length) throw new Error(`Not among the changes to code and tests: ${missing.join(", ")}`);
    all = all.filter((c) => values.commit!.some((id) => c.commit.startsWith(id)));
  }
  const fresh = spread(all).filter((c) => !taskExists(repo, toTask(c).id));
  console.log(`${all.length} past change(s) touched both code and tests. Checking up to ${want}...`);
  let saved = 0;
  let checked = 0;
  while (saved < want && fresh.length) {
    const batch = fresh.splice(0, Math.min(parallel, want - saved));
    const verdicts = await mapLimit(batch, parallel, (c) => verifyTask(repo, config, c.commit));
    for (const [i, c] of batch.entries()) {
      checked++;
      const v = verdicts[i]!;
      const task = toTask(c);
      if (!v.ok) {
        console.log(`  skip  ${task.id}: ${v.reason!.replace(/\s+/g, " ").slice(0, 200)}`);
        continue;
      }
      await saveTask(repo, task);
      saved++;
      console.log(`  saved ${task.id} (${task.type}, ${task.size}): ${c.subject}`);
    }
    if (!saved && checked >= 10) {
      throw new Error(`None of the first ${checked} changes worked. Check "setup" and "test" in ${DIR}/trial.yml.`);
    }
  }
  console.log(`\nSaved ${saved} task(s) after checking ${checked}.`);
  if (saved) console.log(`Next: edit each request in ${DIR}/tasks, then run "replaymill trial run".`);
}

/** What to say if someone stops the program now. */
let onStop: string | undefined;

/** A run that is done again still cost what its first try did. */
function withEarlierCost(now: RunResult, before: RunResult): RunResult {
  const known = [now.costUsd, before.costUsd].filter((c) => c !== undefined);
  return {
    ...now, charge: now.charge + before.charge,
    ...(known.length ? { costUsd: known.reduce((a, b) => a + b, 0) } : {}),
    ...(now.costUnknown || before.costUnknown ? { costUnknown: true } : {}),
  };
}

async function run(repo: string, args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      task: { type: "string", multiple: true }, attempts: { type: "string" }, parallel: { type: "string" },
      "max-total": { type: "string" }, yes: { type: "boolean" }, resume: { type: "boolean" },
    },
  });
  const config = await loadConfig(repo);
  const attempts = count(values.attempts, 1, "attempts");
  const parallel = count(values.parallel, 3, "parallel");
  if (values.resume && (values.task || values.attempts)) throw new UsageError("--resume does the runs of the latest trial, so it does not go with --task or --attempts.");
  const agentName = config.agent.type === "claude" ? `Claude Code, ${config.agent.model}` : `custom (${config.agent.command})`;
  const earlier = values.resume ? await latestResults(repo, () => true) : undefined;
  const todo = earlier && unfinished(earlier.results);
  if (values.resume) {
    if (!earlier?.results.planned) throw new Error("There is no trial to go on with. Start one without --resume.");
    if (!todo!.length) throw new Error("Every run of the latest trial has finished. Start a new one without --resume.");
    if (earlier.results.agent !== agentName) {
      throw new Error(`The latest trial used ${earlier.results.agent}, but trial.yml now says ${agentName}. Change it back, or start a new trial without --resume.`);
    }
  }
  const tasks = await loadTasks(repo, todo ? [...new Set(todo.map((r) => r.task))] : values.task);
  if (!tasks.length) throw new Error(`No tasks yet. Run "replaymill trial find" first.`);
  await checkTools(config, true);
  await cleanUp(config);

  const paid = config.agent.type === "claude";
  const perRun = config.budgetPerRunUsd * (paid && config.review ? 2 : 1);
  const jobs = todo?.map((r) => ({ task: tasks.find((t) => t.id === r.task)!, attempt: r.attempt }))
    ?? Array.from({ length: attempts }, (_, a) => tasks.map((task) => ({ task, attempt: a + 1 }))).flat();
  const maxTotal = values["max-total"] === undefined ? perRun * jobs.length : Number(values["max-total"]);
  if (!(maxTotal > 0)) throw new UsageError("--max-total must be a number above 0.");
  if (!paid && values["max-total"] !== undefined) {
    throw new UsageError("--max-total needs the claude agent, because the cost of a custom agent is unknown.");
  }

  const drafts = tasks.filter((t) => !t.reviewed);
  if (earlier) console.log(`Going on with the trial from ${earlier.results.startedAt}: ${jobs.length} of ${earlier.results.planned!.length} run(s) left. The limit below is for these.`);
  else console.log(`${jobs.length} run(s): ${tasks.length} task(s), ${attempts} attempt(s) each.`);
  if (paid) console.log(`Model: ${config.agent.model}. Limit: about $${Math.min(maxTotal, perRun * jobs.length).toFixed(2)} in total. Small tasks usually cost much less.`);
  else console.log("This uses your own agent command. Replaymill cannot see or limit what it costs.");
  if (drafts.length) console.log(`${drafts.length} request(s) are unedited drafts, which can make tasks unfair: ${drafts.map((t) => t.id).join(", ")}`);
  if (config.isolation === "local") console.log("Isolation is off. The project's code runs directly on this computer.");
  if (!values.yes) {
    if (!process.stdin.isTTY) throw new UsageError("Add --yes to start without a prompt.");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question("Start? [y/N] ");
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) return console.log("Nothing was run.");
  }

  const results: TrialResults = earlier?.results ?? {
    startedAt: new Date().toISOString(), agent: agentName, runs: [], skipped: 0,
    planned: jobs.map(({ task, attempt }) => ({ task: task.id, attempt })),
  };
  results.skipped = 0;
  delete results.skipReason;
  const outDir = earlier?.dir ?? await createResults(repo, results.startedAt);
  const save = saver(outDir, results);
  await save();
  onStop = `Stopped. The runs that finished are saved in ${relative(repo, outDir)}. Runs in progress were lost, and may have cost money. To do the rest, run "replaymill trial run --resume".`;
  // Money that is spent, or that a run in progress could still spend.
  let committed = 0;
  let errorsInARow = 0;
  await mapLimit(jobs, parallel, async ({ task, attempt }) => {
    const stop = errorsInARow >= 3 ? "3 runs in a row had errors"
      : paid && committed + perRun > maxTotal + 1e-9 ? "the spending limit was reached" : undefined;
    if (stop) {
      results.skipped++;
      results.skipReason ??= stop;
      return;
    }
    committed += perRun;
    let retried = 0;
    const r: RunResult = await runTask(repo, config, task, attempt, outDir, {
      // Adding what the failed try used keeps the whole reservation free for the next one.
      allow: (charge) => {
        if (committed + charge > maxTotal + 1e-9) return false;
        committed += charge;
        retried += charge;
        return true;
      },
    });
    committed += r.charge - perRun - retried;
    errorsInARow = r.status === "error" ? errorsInARow + 1 : 0;
    const before = results.runs.findIndex((o) => o.task === r.task && o.attempt === r.attempt);
    if (before < 0) results.runs.push(r);
    else results.runs[before] = withEarlierCost(r, results.runs[before]!);
    console.log(`  ${r.status.padEnd(6)} ${r.task} #${r.attempt}${r.costUsd === undefined ? "" : ` $${r.costUsd.toFixed(2)}`}${r.detail ? `: ${r.detail.replace(/\s+/g, " ").slice(0, 200)}` : ""}`);
    await save();
  });
  await save();
  onStop = undefined;
  console.log(`\n${report(results)}\nSaved in ${relative(repo, outDir)}`);
  if (unfinished(results).length) console.log(`To do the ${unfinished(results).length} run(s) that have no result, run "replaymill trial run --resume".`);
  if (results.runs.every((r) => r.status === "error")) process.exitCode = 1;
}

async function latest(repo: string, json: boolean) {
  const results = (await latestResults(repo))?.results;
  if (!results) throw new Error(`No results yet. Run "replaymill trial run" first.`);
  console.log(json ? JSON.stringify(results, null, 2) : report(results));
}

async function setup(repo: string, args: string[]) {
  const { values } = parseArgs({ args, options: { platform: { type: "string" } } });
  const choices = `--platform ${platformNames.join(" or --platform ")}`;
  if (values.platform !== undefined && !platformNames.includes(values.platform as PlatformName)) throw new UsageError(`Use ${choices}.`);
  const remote = (await git(["remote", "get-url", "origin"], { cwd: repo }).catch(() => "")).trim();
  const platform = values.platform as PlatformName | undefined ?? detectPlatform(remote);
  if (!platform) throw new UsageError(`The address of "origin" does not show whether it is GitHub or GitLab, and other platforms are not supported yet. Use ${choices}.`);
  const config = await loadConfig(repo);
  // The factory uses the same Claude Code version as the trial, so that an update cannot change it unnoticed.
  const version = (await exec("claude", ["--version"]).catch(() => undefined))?.stdout.match(/^\d+\.\d+\.\d+/)?.[0];
  const results = (await latestResults(repo))?.results;
  const { files, dir } = await writeFactory(repo, platform, config, version ?? "latest", results);
  console.log(`Wrote the factory:\n${files.map((f) => `  ${f}`).join("\n")}\n`);
  if (!results) console.log(`No trial results yet, so ${dir}/policy.md has no proven limits. Run "replaymill trial run" to get them.`);
  if (!version) console.log("Claude Code is not installed here, so the factory uses its latest version. Set CLAUDE_CODE_VERSION in factory.yml to pin it.");
  console.log(`Next: check ${dir}/policy.md, then follow "Turn it on" in ${dir}/README.md. Nothing runs until you do.`);
}

async function repoRoot(): Promise<string> {
  return (await git(["rev-parse", "--show-toplevel"]).catch((e: Error) => {
    throw /not a git repository/i.test(e.message) ? new Error("Run this inside a git repository.") : e;
  })).trim();
}

async function main() {
  const [area, command, ...args] = process.argv.slice(2);
  if (!area || area === "help" || area === "--help" || area === "-h") return console.log(HELP);
  if (area === "--version") {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    return console.log(pkg.version);
  }
  if (area === "setup") {
    const rest = process.argv.slice(3);
    if (rest.includes("--help")) return console.log(HELP);
    return setup(await repoRoot(), rest);
  }
  if (area !== "trial" || !["init", "find", "run", "report"].includes(command ?? "") ) throw new UsageError(HELP);
  if (args.includes("--help")) return console.log(HELP);
  const repo = await repoRoot();
  if (command === "init") {
    parseArgs({ args, options: {} });
    const { path, detected } = await initConfig(repo);
    console.log(`Wrote ${relative(repo, path)}${detected ? `, based on ${detected}` : ""}. Check "setup" and "test", then run "replaymill trial find".`);
  } else if (command === "find") await find(repo, args);
  else if (command === "run") await run(repo, args);
  else {
    const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
    await latest(repo, values.json ?? false);
  }
}

// Exiting also stops the agents and removes the working copies.
for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]] as const) {
  process.on(signal, () => {
    if (onStop) console.error(`\n${onStop}`);
    process.exit(code);
  });
}

main().catch((e: Error & { code?: string }) => {
  const usage = e instanceof UsageError || e.code?.startsWith("ERR_PARSE_ARGS");
  console.error(e.message);
  if (onStop) console.error(onStop);
  process.exit(usage ? 2 : 1);
});
