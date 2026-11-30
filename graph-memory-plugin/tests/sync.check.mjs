import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(__dirname, "..");
const distDir = path.join(pluginDir, "dist/graph-memory");
const cli = path.join(distDir, "cli.js");

function importModule(name) {
  return import(pathToFileURL(path.join(distDir, name)).href);
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

function write(root, rel, content) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

// Each "machine" is its own graph root, driven in its own process like the real agent.
function runCli(root, ...args) {
  const r = spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, GRAPH_MEMORY_ROOT: root, GRAPH_MEMORY_DAEMON: "" },
    encoding: "utf-8",
  });
  return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function runNode(root, code) {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, GRAPH_MEMORY_ROOT: root, DIST: distDir },
    encoding: "utf-8",
  });
  if (r.status !== 0) throw new Error(`node failed: ${r.stderr}`);
  return r.stdout.trim();
}

function gitRepo(dir, branch = "main") {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", branch);
  git(dir, "config", "user.name", "test");
  git(dir, "config", "user.email", "test@example.com");
}

/** bare remote + a home graph with one committed node, pushed by the home's first sync. */
function twoMachines() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "graph-sync-"));
  const remote = path.join(tmp, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const home = path.join(tmp, "home");
  gitRepo(home);
  write(home, "nodes/patterns/base.md", "---\ngist: base\n---\n# base\n");
  write(home, "MAP.md", "# MAP\n");
  write(home, ".gitignore", "/.buffer/\n/.jobs/\n/.sessions/\n/.active-projects/\n");
  git(home, "add", "-A");
  git(home, "commit", "-qm", "memory: base");
  git(home, "remote", "add", "origin", remote);
  return { tmp, remote, home, sat: path.join(tmp, "sat") };
}

// ---------- remote safety (pure) ----------

test("parseHostedRepo recognizes the public forges in every URL form", async () => {
  const { parseHostedRepo } = await importModule("sync.js");
  assert.deepEqual(parseHostedRepo("https://github.com/a/b.git"), { host: "github", repoPath: "a/b" });
  assert.deepEqual(parseHostedRepo("git@github.com:a/b.git"), { host: "github", repoPath: "a/b" });
  assert.deepEqual(parseHostedRepo("ssh://git@github.com/a/b"), { host: "github", repoPath: "a/b" });
  assert.deepEqual(parseHostedRepo("https://gitlab.com/g/sub/r.git"), { host: "gitlab", repoPath: "g/sub/r" });
  assert.deepEqual(parseHostedRepo("git@bitbucket.org:t/r.git"), { host: "bitbucket", repoPath: "t/r" });
  assert.equal(parseHostedRepo("devbox:repos/graph-memory.git"), null);
  assert.equal(parseHostedRepo("/srv/git/memory.git"), null);
  assert.equal(parseHostedRepo("https://git.example.com/a/b.git"), null);
});

const fakeFetch = (status, body) => async () => ({ status, json: async () => body });

test("a public forge repository is refused, with no way around it", async () => {
  const { assertRemoteIsPrivate } = await importModule("sync.js");
  await assert.rejects(
    assertRemoteIsPrivate("https://github.com/a/b.git", { remoteIsPrivate: true }, {}, fakeFetch(200, { private: false })),
    /PUBLIC github repository/,
  );
  await assert.rejects(
    assertRemoteIsPrivate("https://gitlab.com/a/b.git", { remoteIsPrivate: true }, {}, fakeFetch(200, {})),
    /PUBLIC gitlab repository/,
  );
});

test("a private forge repository is allowed; an unreachable forge needs a fresh private verdict", async () => {
  const { assertRemoteIsPrivate } = await importModule("sync.js");
  const url = "git@github.com:a/b.git";
  const ok = await assertRemoteIsPrivate(url, { remoteIsPrivate: false }, {}, fakeFetch(404, {}));
  assert.equal(ok.verdict, "private");
  const offline = async () => { throw new Error("offline"); };
  await assert.rejects(assertRemoteIsPrivate(url, { remoteIsPrivate: false }, {}, offline), /could not confirm/);
  const cached = await assertRemoteIsPrivate(url, { remoteIsPrivate: false }, { remoteVerdict: ok }, offline);
  assert.equal(cached.verdict, "private");
  const old = { ...ok, checkedAt: new Date(Date.now() - 48 * 3600e3).toISOString() };
  await assert.rejects(assertRemoteIsPrivate(url, { remoteIsPrivate: false }, { remoteVerdict: old }, offline), /could not confirm/);
});

test("a remote whose visibility can't be checked needs an explicit private declaration", async () => {
  const { assertRemoteIsPrivate } = await importModule("sync.js");
  await assert.rejects(assertRemoteIsPrivate("devbox:repos/m.git", { remoteIsPrivate: false }, {}), /--remote-is-private/);
  const ok = await assertRemoteIsPrivate("devbox:repos/m.git", { remoteIsPrivate: true }, {});
  assert.equal(ok.verdict, "private");
});

// ---------- end to end: home + satellite over a bare remote ----------

test("satellite captures and remember requests reach the home; main flows back", () => {
  const { tmp, remote, home, sat } = twoMachines();
  try {
    // Home: set up and push main.
    let r = runCli(home, "sync", "init", "--role", "home", "--machine", "home1", "--remote-is-private");
    assert.equal(r.status, 0, r.stderr);
    r = runCli(home, "sync", "run");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(git(remote, "rev-parse", "main"), git(home, "rev-parse", "main"));
    assert.match(fs.readFileSync(path.join(home, ".gitignore"), "utf-8"), /^\/\.sync\/$/m, ".sync/ is git-ignored");

    // Satellite: a clone of the remote.
    execFileSync("git", ["clone", "-q", remote, sat]);
    r = runCli(sat, "sync", "init", "--role", "satellite", "--machine", "sat1", "--remote-is-private");
    assert.equal(r.status, 0, r.stderr);

    // A session on the satellite: snapshot + traces + queued scribe job (what hooks produce).
    write(sat, ".buffer/snapshot_1.jsonl", '{"role":"user","text":"hello from the satellite"}\n');
    write(sat, ".sessions/sess-abc/tool-trace.jsonl", '{"tool":"Bash"}\n');
    write(sat, ".sessions/sess-abc/assistant-trace.jsonl", '{"text":"hi"}\n');
    runNode(sat, `
      const { enqueueJob } = await import(process.env.DIST + "/pipeline/job-queue.js");
      enqueueJob({ type: "scribe", payload: { snapshotPath: process.env.GRAPH_MEMORY_ROOT + "/.buffer/snapshot_1.jsonl", sessionId: "sess-abc", project: "acme/app" }, triggerSource: "test", idempotencyKey: "scribe:x" });
      enqueueJob({ type: "observer", payload: {}, triggerSource: "test", idempotencyKey: "observer:x" });
    `);
    // remember on the satellite is queued, not written; admin actions are refused.
    const remembered = JSON.parse(runNode(sat, `
      const { handleGraphMemory } = await import(process.env.DIST + "/tools.js");
      const a = await handleGraphMemory({ action: "remember", path: "patterns/from_sat", gist: "written on the satellite", content: "body" });
      const b = await handleGraphMemory({ action: "revert", path: "HEAD" });
      console.log(JSON.stringify({ a: a.content[0].text, aErr: !!a.isError, b: b.content[0].text, bErr: !!b.isError }));
    `));
    assert.equal(remembered.aErr, false);
    assert.match(remembered.a, /Queued "patterns\/from_sat" for the home/);
    assert.equal(fs.existsSync(path.join(sat, "nodes/patterns/from_sat.md")), false, "not written on the satellite");
    assert.equal(remembered.bErr, true);
    assert.match(remembered.b, /runs only on the sync home/);

    // Satellite ships both items to inbox/sat1 and retires its local jobs.
    r = runCli(sat, "sync", "run");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).shipped, 2);
    assert.ok(git(remote, "rev-parse", "inbox/sat1"));
    assert.equal(fs.readdirSync(path.join(sat, ".jobs/queued")).length, 0);
    assert.equal(fs.existsSync(path.join(sat, ".buffer/snapshot_1.jsonl")), false);

    // Home ingests: snapshot + traces + queued scribe job; the remember is applied; inbox deleted.
    r = runCli(home, "sync", "run");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).ingested, 2);
    const snaps = fs.readdirSync(path.join(home, ".buffer")).filter((f) => f.startsWith("snapshot_sat1_"));
    assert.equal(snaps.length, 1);
    assert.match(fs.readFileSync(path.join(home, ".buffer", snaps[0]), "utf-8"), /hello from the satellite/);
    assert.equal(fs.readFileSync(path.join(home, ".sessions/sess-abc/tool-trace.jsonl"), "utf-8"), '{"tool":"Bash"}\n');
    const queued = fs.readdirSync(path.join(home, ".jobs/queued")).map((f) => JSON.parse(fs.readFileSync(path.join(home, ".jobs/queued", f), "utf-8")));
    const scribe = queued.find((j) => j.type === "scribe");
    assert.ok(scribe, "scribe job queued on the home");
    assert.equal(scribe.payload.sessionId, "sess-abc");
    assert.equal(scribe.payload.project, "acme/app");
    assert.equal(scribe.payload.snapshotPath, path.join(home, ".buffer", snaps[0]));
    assert.match(fs.readFileSync(path.join(home, "nodes/patterns/from_sat.md"), "utf-8"), /written on the satellite/);
    assert.throws(() => git(remote, "rev-parse", "--verify", "-q", "inbox/sat1"), "inbox branch deleted after ingest");
    // The remembered node was committed right away (not left for the pipeline) and pushed in the same run.
    assert.equal(JSON.parse(r.stdout).pushed, true);
    assert.match(git(home, "log", "-1", "--format=%s"), /^memory: sync ingest - 1 remember\(s\) from sat1/);
    assert.ok(git(home, "ls-tree", "-r", "--name-only", "HEAD").split("\n").includes("nodes/patterns/from_sat.md"));
    assert.equal(git(remote, "rev-parse", "main"), git(home, "rev-parse", "main"));
    // The satellite sees it on its next run, before any pipeline commit on the home.
    r = runCli(sat, "sync", "run");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(sat, "nodes/patterns/from_sat.md")), "satellite has the node after one home run");
    // A pipeline worker's usual `git add -A && git commit` afterwards keeps it (the shared index was left behind, not reverted).
    write(home, "nodes/patterns/worker.md", "worker\n");
    git(home, "add", "-A");
    git(home, "commit", "-qm", "memory: worker after ingest");
    assert.ok(git(home, "ls-tree", "-r", "--name-only", "HEAD").split("\n").includes("nodes/patterns/from_sat.md"));
    assert.match(git(home, "show", "HEAD:nodes/patterns/from_sat.md"), /written on the satellite/);

    // A second home run ingests nothing new (ledger), even if the branch had survived.
    r = runCli(home, "sync", "run");
    assert.equal(JSON.parse(r.stdout).ingested, 0);

    // The home's pipeline commits; home pushes; satellite fast-forwards and sees the node.
    write(home, "nodes/patterns/later.md", "later\n");
    git(home, "add", "-A");
    git(home, "commit", "-qm", "memory: worker commit");
    r = runCli(home, "sync", "run");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).pushed, true);
    write(sat, "nodes/patterns/base.md", "---\ngist: base\naccess_count: 7\n---\n# base\n"); // read-side bookkeeping
    r = runCli(sat, "sync", "run");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(git(sat, "rev-parse", "HEAD"), git(home, "rev-parse", "HEAD"));
    assert.ok(fs.existsSync(path.join(sat, "nodes/patterns/from_sat.md")));
    assert.doesNotMatch(fs.readFileSync(path.join(sat, "nodes/patterns/base.md"), "utf-8"), /access_count/);

    // status reports sync with no warnings after a clean run.
    const status = JSON.parse(runCli(sat, "sync", "status").stdout);
    assert.equal(status.role, "satellite");
    assert.deepEqual(status.warnings, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("an abandoned satellite session ships with its real id and project; the satellite leaves .gitignore alone", () => {
  const { tmp, remote, home, sat } = twoMachines();
  try {
    assert.equal(runCli(home, "sync", "init", "--role", "home", "--machine", "home1", "--remote-is-private").status, 0);
    assert.equal(runCli(home, "sync", "run").status, 0);
    execFileSync("git", ["clone", "-q", remote, sat]);
    assert.equal(runCli(sat, "sync", "init", "--role", "satellite", "--machine", "sat1", "--remote-is-private").status, 0);
    const ignoreBefore = fs.readFileSync(path.join(sat, ".gitignore"), "utf-8");

    // A session killed mid-way: unrotated conversation buffer, 3h old, with traces and an active-project record.
    const sid = "dead-session-1";
    write(sat, `.buffer/conversation-${sid}.jsonl`, '{"text":"left behind"}\n');
    const old = (Date.now() - 3 * 3600e3) / 1000;
    fs.utimesSync(path.join(sat, `.buffer/conversation-${sid}.jsonl`), old, old);
    write(sat, `.sessions/${sid}/tool-trace.jsonl`, '{"tool":"Read"}\n');
    write(sat, `.active-projects/${sid}.json`, JSON.stringify({ name: "acme/app", gitRoot: "/x" }));
    // A live session (fresh buffer) must not be touched.
    write(sat, ".buffer/conversation-live-1.jsonl", '{"text":"still talking"}\n');

    let r = runCli(sat, "sync", "run");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).shipped, 1);
    assert.equal(JSON.parse(r.stdout).discarded, 0, "nothing tracked was modified on the satellite");
    assert.equal(fs.readFileSync(path.join(sat, ".gitignore"), "utf-8"), ignoreBefore, "shared .gitignore untouched");
    assert.match(fs.readFileSync(path.join(sat, ".git/info/exclude"), "utf-8"), /^\/\.sync\/$/m);
    assert.equal(fs.existsSync(path.join(sat, `.buffer/conversation-${sid}.jsonl`)), false);
    assert.ok(fs.existsSync(path.join(sat, ".buffer/conversation-live-1.jsonl")), "live buffer kept");

    r = runCli(home, "sync", "run");
    assert.equal(r.status, 0, r.stderr);
    const job = fs.readdirSync(path.join(home, ".jobs/queued"))
      .map((f) => JSON.parse(fs.readFileSync(path.join(home, ".jobs/queued", f), "utf-8")))
      .find((j) => j.type === "scribe");
    assert.equal(job.payload.sessionId, sid);
    assert.equal(job.payload.project, "acme/app");
    assert.equal(fs.readFileSync(path.join(home, `.sessions/${sid}/tool-trace.jsonl`), "utf-8"), '{"tool":"Read"}\n');

    // A second satellite run discards nothing (no .gitignore churn).
    r = runCli(sat, "sync", "run");
    assert.equal(JSON.parse(r.stdout).discarded, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the home commits handoffs, MAP and new nodes each run (not existing-node edits, not mid-job, never empty)", () => {
  const { tmp, remote, home, sat } = twoMachines();
  try {
    write(home, "WORKING.md", "# WORKING\nold\n");
    write(home, "working/projects/acme__app.md", "# handoff\nold\n");
    git(home, "add", "-A"); git(home, "commit", "-qm", "memory: seed context");
    assert.equal(runCli(home, "sync", "init", "--role", "home", "--machine", "home1", "--remote-is-private").status, 0);
    assert.equal(runCli(home, "sync", "run").status, 0);
    execFileSync("git", ["clone", "-q", remote, sat]);
    assert.equal(runCli(sat, "sync", "init", "--role", "satellite", "--machine", "sat1", "--remote-is-private").status, 0);

    // The pipeline updated context and wrote a new node; a recall touched an existing node.
    write(home, "WORKING.md", "# WORKING\nnew handoff\n");
    write(home, "working/projects/acme__app.md", "# handoff\nnew\n");
    write(home, "MAP.md", "# MAP\n- patterns/brand_new\n");
    write(home, "nodes/patterns/brand_new.md", "---\ngist: brand new\n---\n");
    write(home, "nodes/patterns/base.md", "---\ngist: base\naccess_count: 3\n---\n# base\n");

    // While a pipeline job runs: no context commit.
    write(home, ".jobs/running/librarian_1.json", "{}");
    const before = git(home, "rev-parse", "HEAD");
    let r = runCli(home, "sync", "run");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(git(home, "rev-parse", "HEAD"), before, "nothing committed mid-job");
    fs.rmSync(path.join(home, ".jobs/running/librarian_1.json"));

    // Idle: context + new node committed and pushed; the existing node's access-stat edit is not.
    r = runCli(home, "sync", "run");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).pushed, true);
    assert.match(git(home, "log", "-1", "--format=%s"), /^memory: sync context - handoffs, MAP, indexes \+ 1 new node\(s\)/);
    const changed = git(home, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean).sort();
    assert.deepEqual(changed, ["MAP.md", "WORKING.md", "nodes/patterns/brand_new.md", "working/projects/acme__app.md"]);
    assert.doesNotMatch(git(home, "show", "HEAD:nodes/patterns/base.md"), /access_count/);

    // Nothing new: no empty commit.
    const head = git(home, "rev-parse", "HEAD");
    r = runCli(home, "sync", "run");
    assert.equal(git(home, "rev-parse", "HEAD"), head);

    // The satellite gets the handoff and the new node on its next run.
    r = runCli(sat, "sync", "run");
    assert.equal(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(path.join(sat, "WORKING.md"), "utf-8"), /new handoff/);
    assert.match(fs.readFileSync(path.join(sat, "working/projects/acme__app.md"), "utf-8"), /new/);
    assert.ok(fs.existsSync(path.join(sat, "nodes/patterns/brand_new.md")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the home never pushes over a main it doesn't have, and says so", () => {
  const { tmp, remote, home } = twoMachines();
  try {
    assert.equal(runCli(home, "sync", "init", "--role", "home", "--machine", "home1", "--remote-is-private").status, 0);
    assert.equal(runCli(home, "sync", "run").status, 0);
    // Someone else pushes main.
    const other = path.join(tmp, "other");
    execFileSync("git", ["clone", "-q", remote, other]);
    git(other, "config", "user.name", "x"); git(other, "config", "user.email", "x@x");
    write(other, "nodes/patterns/rogue.md", "rogue\n");
    git(other, "add", "-A"); git(other, "commit", "-qm", "rogue"); git(other, "push", "-q", "origin", "main");
    const remoteTip = git(remote, "rev-parse", "main");
    git(home, "commit", "-q", "--allow-empty", "-m", "memory: local");
    const r = runCli(home, "sync", "run");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /has 1 commit\(s\) this home doesn't/);
    assert.equal(git(remote, "rev-parse", "main"), remoteTip, "remote main untouched");
    const status = JSON.parse(runCli(home, "sync", "status").stdout);
    assert.match(status.warnings[0], /last run failed/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a satellite with its own commits is left alone", () => {
  const { tmp, remote, home, sat } = twoMachines();
  try {
    runCli(home, "sync", "init", "--role", "home", "--machine", "home1", "--remote-is-private");
    runCli(home, "sync", "run");
    execFileSync("git", ["clone", "-q", remote, sat]);
    git(sat, "config", "user.name", "s"); git(sat, "config", "user.email", "s@s");
    runCli(sat, "sync", "init", "--role", "satellite", "--machine", "sat1", "--remote-is-private");
    write(sat, "nodes/patterns/local.md", "local\n");
    git(sat, "add", "-A"); git(sat, "commit", "-qm", "local");
    const before = git(sat, "rev-parse", "HEAD");
    const r = runCli(sat, "sync", "run");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /local commits not on origin\/main; not touching them/);
    assert.equal(git(sat, "rev-parse", "HEAD"), before);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sync refuses to run without a private declaration for an uncheckable remote", () => {
  const { tmp, home } = twoMachines();
  try {
    runCli(home, "sync", "init", "--role", "home", "--machine", "home1");
    const r = runCli(home, "sync", "run");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /refusing to push memory/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- branch + project detection ----------

test("CONFIG.git.branch follows the graph's branch; the graph root is not a project", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "graph-branch-"));
  try {
    const root = path.join(tmp, ".graph-memory");
    gitRepo(root, "master");
    git(root, "commit", "-q", "--allow-empty", "-m", "init");
    git(root, "remote", "add", "origin", "git@example.com:repos/graph-memory.git");
    const out = JSON.parse(runNode(root, `
      const { CONFIG } = await import(process.env.DIST + "/config.js");
      const { detectProject } = await import(process.env.DIST + "/project.js");
      console.log(JSON.stringify({ branch: CONFIG.git.branch, project: detectProject(process.env.GRAPH_MEMORY_ROOT).name }));
    `));
    assert.equal(out.branch, "master");
    assert.equal(out.project, "global");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a malformed sync section turns sync off instead of guessing", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "graph-sync-bad-"));
  try {
    const root = path.join(tmp, ".graph-memory");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, ".runtime-config.json"), JSON.stringify({
      mode: "manual", sync: { enabled: true, role: "home", remote: "origin; rm -rf /", machineId: "x", remoteIsPrivate: true },
    }));
    const out = runNode(root, `
      const { getSyncRole } = await import(process.env.DIST + "/sync.js");
      console.log(String(getSyncRole()));
    `);
    assert.equal(out, "null");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
