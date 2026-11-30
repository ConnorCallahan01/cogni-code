/**
 * Multi-device sync for one graph across machines (git transport).
 *
 * One machine is the **home**: it runs the pipeline and is the only writer of the
 * graph's main branch. Any number of **satellites** read the graph and capture
 * sessions; they never push main.
 *
 * - Home `sync run`: fetch; ingest every satellite inbox branch (session captures
 *   become local snapshots plus queued scribe jobs, exactly what local hooks
 *   produce; queued `remember` requests are applied through the normal tool
 *   code); delete each fully ingested inbox branch (with a lease, so nothing
 *   a satellite added meanwhile is lost); push main if it is ahead. Main is
 *   never rebased, merged or forced: if the remote main has commits the home
 *   lacks, the run stops and reports it.
 * - Satellite `sync run`: package queued scribe captures and queued remember
 *   requests into its own `inbox/<machineId>` branch and push it (leased);
 *   then fast-forward its read copy to the remote main, discarding only
 *   read-side bookkeeping (access stats, regenerated files).
 *
 * Sync only ever runs host-side (CLI / launchd / systemd), never in the daemon
 * container, whose workers must not hold credentials for the remote.
 *
 * Remote safety: pushing memory to a public GitHub/GitLab/Bitbucket repository
 * is refused, with no override. For hosts whose visibility cannot be queried
 * (a bare repo over SSH, a local path, a self-hosted forge) the user must state
 * `sync.remoteIsPrivate: true` (`cogni-code sync init --remote-is-private`).
 */
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { execFileSync } from "child_process";
import { CONFIG } from "./config.js";
import { activityBus } from "./events.js";
import { mergeGraphGitignore } from "./git.js";
import { loadRuntimeConfig, type SyncRuntimeConfig } from "./runtime.js";
import { completeQueuedJob, enqueueJob, listJobs } from "./pipeline/job-queue.js";
import { getAssistantTracePath, getToolTracePath, getSessionTraceDir, sanitizeSessionId } from "./session-trace.js";
import { readActiveProject } from "./project.js";
import { safePath } from "./utils.js";

export type SyncRole = "home" | "satellite";

const INBOX_PREFIX = "inbox/";
const LEDGER_CAP = 5000;
const VERDICT_TTL_MS = 24 * 60 * 60 * 1000;
const STALE_AFTER_MS = 60 * 60 * 1000;

// ---------- paths & state ----------

export function syncPaths(graphRoot = CONFIG.paths.graphRoot) {
  const dir = path.join(graphRoot, ".sync");
  return {
    dir,
    state: path.join(dir, "state.json"),
    ledger: path.join(dir, "ingested.json"),
    outbox: path.join(dir, "outbox"),
  };
}

export interface SyncState {
  role?: SyncRole;
  machineId?: string;
  lastRunAt?: string;
  lastSuccessAt?: string;
  lastPushAt?: string;
  lastPullAt?: string;
  lastIngestAt?: string;
  lastContextCommitAt?: string;
  ahead?: number;
  behind?: number;
  outboxPending?: number;
  lastShipped?: number;
  lastIngested?: number;
  lastDiscarded?: string[];
  lastError?: string | null;
  lastErrorAt?: string | null;
  consecutiveFailures?: number;
  remoteVerdict?: { url: string; verdict: RemoteVisibility; checkedAt: string } | null;
}

export function readSyncState(graphRoot = CONFIG.paths.graphRoot): SyncState {
  try {
    return JSON.parse(fs.readFileSync(syncPaths(graphRoot).state, "utf-8")) as SyncState;
  } catch {
    return {};
  }
}

function writeSyncState(next: SyncState, graphRoot = CONFIG.paths.graphRoot): void {
  const p = syncPaths(graphRoot);
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.state, JSON.stringify(next, null, 2));
}

function readLedger(graphRoot: string): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(syncPaths(graphRoot).ledger, "utf-8"));
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeLedger(graphRoot: string, ids: string[]): void {
  fs.writeFileSync(syncPaths(graphRoot).ledger, JSON.stringify(ids.slice(-LEDGER_CAP)));
}

/** The sync settings for this machine, or null when sync is not set up/enabled. */
export function getSyncConfig(): SyncRuntimeConfig | null {
  const runtime = loadRuntimeConfig();
  return runtime.sync && runtime.sync.enabled ? runtime.sync : null;
}

export function getSyncRole(): SyncRole | null {
  try {
    return getSyncConfig()?.role ?? null;
  } catch {
    return null;
  }
}

/** Summary for `status`: settings plus the last run, with a warning when sync is failing or stale. */
export function getSyncStatus(): { summary: Record<string, unknown> | null; warnings: string[] } {
  const cfg = (() => { try { return getSyncConfig(); } catch { return null; } })();
  if (!cfg) return { summary: null, warnings: [] };
  const state = readSyncState();
  const warnings: string[] = [];
  if (state.lastError) warnings.push(`sync: last run failed (${state.consecutiveFailures ?? 1}x): ${state.lastError}`);
  const lastOk = state.lastSuccessAt ? Date.parse(state.lastSuccessAt) : 0;
  if (!lastOk) warnings.push("sync: no successful run yet");
  else if (Date.now() - lastOk > STALE_AFTER_MS) warnings.push(`sync: no successful run since ${state.lastSuccessAt}`);
  return {
    summary: {
      role: cfg.role,
      machineId: cfg.machineId,
      remote: cfg.remote,
      branch: CONFIG.git.branch,
      lastSuccessAt: state.lastSuccessAt ?? null,
      lastPushAt: state.lastPushAt ?? null,
      lastPullAt: state.lastPullAt ?? null,
      lastIngestAt: state.lastIngestAt ?? null,
      lastContextCommitAt: state.lastContextCommitAt ?? null,
      ahead: state.ahead ?? null,
      behind: state.behind ?? null,
      outboxPending: countOutbox(),
      lastError: state.lastError ?? null,
    },
    warnings,
  };
}

// ---------- git ----------

/** git on the graph repo, with hooks and fsmonitor off (same stance as git.ts). */
function git(args: string[], opts: { cwd?: string; env?: Record<string, string>; buffer?: false } = {}): string {
  return execFileSync("git", ["-c", `core.hooksPath=${os.devNull}`, "-c", "core.fsmonitor=false", ...args], {
    cwd: opts.cwd ?? CONFIG.paths.graphRoot,
    encoding: "utf-8",
    env: gitEnv(opts.env),
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 512 * 1024 * 1024,
  }).trimEnd();
}

function gitBuffer(args: string[], cwd = CONFIG.paths.graphRoot): Buffer {
  return execFileSync("git", ["-c", `core.hooksPath=${os.devNull}`, "-c", "core.fsmonitor=false", ...args], {
    cwd,
    env: gitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 512 * 1024 * 1024,
  });
}

function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes -o ConnectTimeout=15",
    ...extra,
  };
}

function tryGit(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): { ok: boolean; out: string; err: string } {
  try {
    return { ok: true, out: git(args, opts), err: "" };
  } catch (e: any) {
    return { ok: false, out: String(e.stdout ?? "").trim(), err: String(e.stderr ?? e.message ?? "").trim() };
  }
}

function remoteUrl(remote: string): string {
  return git(["remote", "get-url", remote]);
}

// ---------- remote safety ----------

export type RemoteVisibility = "public" | "private" | "unknown";

export interface HostedRepo {
  host: "github" | "gitlab" | "bitbucket";
  repoPath: string;
}

/** Recognize repositories on the big public forges; anything else is not "hosted". */
export function parseHostedRepo(url: string): HostedRepo | null {
  const m =
    url.match(/^(?:https?:\/\/|ssh:\/\/)?(?:[^@/]+@)?(github\.com|gitlab\.com|bitbucket\.org)(?::\d+)?[/:](.+?)(?:\.git)?\/?$/i);
  if (!m) return null;
  const host = m[1].toLowerCase();
  const repoPath = m[2].replace(/^\/+/, "");
  if (!repoPath.includes("/")) return null;
  return { host: host === "github.com" ? "github" : host === "gitlab.com" ? "gitlab" : "bitbucket", repoPath };
}

type Fetcher = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ status: number; json(): Promise<any> }>;

/**
 * Ask the forge, anonymously, whether the repository is public. A public repository is
 * visible without credentials; a 404 means private (or absent, which a push would also reveal).
 */
export async function checkHostedVisibility(repo: HostedRepo, fetcher: Fetcher = fetch as unknown as Fetcher): Promise<RemoteVisibility> {
  const url =
    repo.host === "github" ? `https://api.github.com/repos/${repo.repoPath}` :
    repo.host === "gitlab" ? `https://gitlab.com/api/v4/projects/${encodeURIComponent(repo.repoPath)}` :
    `https://api.bitbucket.org/2.0/repositories/${repo.repoPath}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetcher(url, { signal: ctrl.signal, headers: { "User-Agent": "cogni-code-sync" } });
    if (res.status === 404) return "private";
    if (res.status === 200) {
      const body = await res.json().catch(() => ({}));
      if (repo.host === "github") return body?.private === false ? "public" : body?.private === true ? "private" : "unknown";
      if (repo.host === "bitbucket") return body?.is_private === false ? "public" : body?.is_private === true ? "private" : "unknown";
      return "public"; // GitLab answers anonymous project reads only for public projects
    }
    return "unknown";
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * May this machine push memory to `url`? Public forge repositories: never. Forge
 * repositories whose visibility can't be read right now: only with a private verdict
 * from the last 24h. Everything else: only when the user declared it private.
 */
export async function assertRemoteIsPrivate(
  url: string,
  cfg: Pick<SyncRuntimeConfig, "remoteIsPrivate">,
  state: SyncState,
  fetcher?: Fetcher,
): Promise<SyncState["remoteVerdict"]> {
  const hosted = parseHostedRepo(url);
  const now = new Date().toISOString();
  if (!hosted) {
    if (cfg.remoteIsPrivate === true) return { url, verdict: "private", checkedAt: now };
    throw new Error(
      `refusing to push memory to ${url}: its visibility can't be checked automatically. ` +
        `If it is private (for example a bare repo on your own machine), run: cogni-code sync init --remote-is-private`,
    );
  }
  const verdict = await checkHostedVisibility(hosted, fetcher);
  if (verdict === "public") {
    throw new Error(`refusing to push memory to ${url}: it is a PUBLIC ${hosted.host} repository. Make it private or use a private remote.`);
  }
  if (verdict === "private") return { url, verdict, checkedAt: now };
  const cached = state.remoteVerdict;
  if (cached && cached.url === url && cached.verdict === "private" && Date.now() - Date.parse(cached.checkedAt) < VERDICT_TTL_MS) {
    return cached;
  }
  throw new Error(`refusing to push memory to ${url}: could not confirm the ${hosted.host} repository is private (no network?). Will retry.`);
}

// ---------- outbox (satellite) ----------

function newItemId(machineId: string): string {
  return `${machineId}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
}

function countOutbox(graphRoot = CONFIG.paths.graphRoot): number {
  try {
    return fs.readdirSync(syncPaths(graphRoot).outbox).filter((d) => fs.existsSync(path.join(syncPaths(graphRoot).outbox, d, "meta.json"))).length;
  } catch {
    return 0;
  }
}

interface ItemMeta {
  kind: "capture" | "remember";
  machineId: string;
  createdAt: string;
  sessionId?: string;
  project?: string;
  sourceJobId?: string;
  args?: Record<string, unknown>;
}

function writeOutboxItem(meta: ItemMeta, files: Record<string, string | Buffer> = {}): string {
  const id = newItemId(meta.machineId);
  const dir = path.join(syncPaths().outbox, id);
  const tmp = `${dir}.tmp`;
  fs.mkdirSync(tmp, { recursive: true });
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(tmp, name), data);
  fs.writeFileSync(path.join(tmp, "meta.json"), JSON.stringify(meta, null, 2));
  fs.renameSync(tmp, dir); // the item appears complete or not at all
  return id;
}

const REMEMBER_FIELDS = ["path", "gist", "content", "title", "tags", "confidence", "edges", "soma", "pinned", "project"] as const;

/** Satellite side of `remember`: queue the request for the home instead of writing the graph. */
export function queueRememberForHome(args: Record<string, unknown>): { id: string; machineId: string } {
  const cfg = getSyncConfig();
  if (!cfg || cfg.role !== "satellite") throw new Error("not a sync satellite");
  const picked: Record<string, unknown> = {};
  for (const k of REMEMBER_FIELDS) if (args[k] !== undefined) picked[k] = args[k];
  ensureSyncIgnored();
  const id = writeOutboxItem({ kind: "remember", machineId: cfg.machineId, createdAt: new Date().toISOString(), args: picked });
  return { id, machineId: cfg.machineId };
}

const STALE_CONVERSATION_MS = 2 * 60 * 60 * 1000; // same threshold as the daemon's scavenger

/**
 * A session that never ended cleanly (killed terminal, crash) leaves its
 * conversation buffer unrotated. On the home the daemon rescues it; a satellite
 * has no daemon, so sync does it here. Unlike the daemon's scavenger this keeps
 * the real session id (from the file name) and project, so the session's traces
 * travel with it, and it never deletes a buffer it failed to rotate.
 */
export function rotateStaleConversations(now = Date.now()): number {
  const bufferDir = CONFIG.paths.buffer;
  if (!fs.existsSync(bufferDir)) return 0;
  let rotated = 0;
  for (const file of fs.readdirSync(bufferDir)) {
    const m = file.match(/^conversation-([A-Za-z0-9_-]+)\.jsonl$/);
    if (!m) continue;
    const filePath = path.join(bufferDir, file);
    try {
      if (now - fs.statSync(filePath).mtimeMs < STALE_CONVERSATION_MS) continue;
      const content = fs.readFileSync(filePath, "utf-8").trim();
      if (!content) {
        fs.unlinkSync(filePath); // empty: nothing to lose
        continue;
      }
      const sessionId = m[1];
      const snapshotPath = path.join(bufferDir, `snapshot_${now}_${crypto.randomBytes(2).toString("hex")}.jsonl`);
      fs.writeFileSync(snapshotPath, content + "\n");
      const project = readActiveProject(sessionId)?.name;
      enqueueJob({
        type: "scribe",
        payload: { snapshotPath, sessionId, ...(project && project !== "global" ? { project } : {}) },
        triggerSource: "sync:satellite-stale-buffer",
        idempotencyKey: `scribe:${snapshotPath}`,
      });
      fs.unlinkSync(filePath); // only after the snapshot and its job exist
      rotated++;
    } catch (e: any) {
      activityBus.log("system:error", `sync: could not rotate stale buffer ${file}: ${e.message}`);
    }
  }
  return rotated;
}

/** Turn queued local scribe jobs into outbox capture items; retire jobs no satellite runs. */
function collectCaptures(cfg: SyncRuntimeConfig): void {
  rotateStaleConversations();
  const inOutbox = new Set<string>();
  const outbox = syncPaths().outbox;
  if (fs.existsSync(outbox)) {
    for (const d of fs.readdirSync(outbox)) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(outbox, d, "meta.json"), "utf-8")) as ItemMeta;
        if (m.sourceJobId) inOutbox.add(m.sourceJobId);
      } catch { /* incomplete item: ignore */ }
    }
  }
  for (const job of listJobs("queued")) {
    if (inOutbox.has(job.id)) continue;
    if (job.type !== "scribe") {
      completeQueuedJob(job, "satellite: the home machine runs the pipeline");
      continue;
    }
    const payload = job.payload as { snapshotPath?: string; sessionId?: string; project?: string };
    if (!payload.snapshotPath || !payload.sessionId || !fs.existsSync(payload.snapshotPath)) {
      completeQueuedJob(job, "satellite: snapshot missing, nothing to ship");
      continue;
    }
    const files: Record<string, Buffer> = { "snapshot.jsonl": fs.readFileSync(payload.snapshotPath) };
    const toolTrace = getToolTracePath(payload.sessionId);
    const assistantTrace = getAssistantTracePath(payload.sessionId);
    if (fs.existsSync(toolTrace)) files["tool-trace.jsonl"] = fs.readFileSync(toolTrace);
    if (fs.existsSync(assistantTrace)) files["assistant-trace.jsonl"] = fs.readFileSync(assistantTrace);
    writeOutboxItem(
      {
        kind: "capture",
        machineId: cfg.machineId,
        createdAt: new Date().toISOString(),
        sessionId: payload.sessionId,
        ...(payload.project ? { project: payload.project } : {}),
        sourceJobId: job.id,
      },
      files,
    );
  }
}

function inboxRef(machineId: string): string {
  return `refs/heads/${INBOX_PREFIX}${machineId}`;
}

/** Push every outbox item to this satellite's inbox branch. Returns how many were shipped. */
function shipOutbox(cfg: SyncRuntimeConfig): number {
  const outbox = syncPaths().outbox;
  const ids = fs.existsSync(outbox) ? fs.readdirSync(outbox).filter((d) => !d.endsWith(".tmp") && fs.existsSync(path.join(outbox, d, "meta.json"))).sort() : [];
  if (ids.length === 0) return 0;

  const ref = inboxRef(cfg.machineId);
  const remoteTip = (() => {
    const r = tryGit(["ls-remote", "--heads", cfg.remote, ref]);
    if (!r.ok) throw new Error(`could not reach ${cfg.remote}: ${r.err.split("\n")[0]}`);
    return r.out.split(/\s+/)[0] || "";
  })();
  if (remoteTip) git(["fetch", "-q", cfg.remote, ref]);

  const indexFile = path.join(os.tmpdir(), `cogni-sync-index-${process.pid}-${Date.now()}`);
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    if (remoteTip) git(["read-tree", remoteTip], { env });
    else git(["read-tree", "--empty"], { env });
    for (const id of ids) {
      const dir = path.join(outbox, id);
      for (const name of fs.readdirSync(dir)) {
        const sha = git(["hash-object", "-w", path.join(dir, name)]);
        git(["update-index", "--add", "--cacheinfo", `100644,${sha},items/${id}/${name}`], { env });
      }
    }
    const tree = git(["write-tree"], { env });
    const ident = {
      GIT_AUTHOR_NAME: "cogni-code sync", GIT_AUTHOR_EMAIL: `sync@${cfg.machineId}`,
      GIT_COMMITTER_NAME: "cogni-code sync", GIT_COMMITTER_EMAIL: `sync@${cfg.machineId}`,
    };
    const commit = git(["commit-tree", tree, ...(remoteTip ? ["-p", remoteTip] : []), "-m", `inbox: ${ids.length} item(s) from ${cfg.machineId}`], { env: ident });
    const push = tryGit(["push", "-q", `--force-with-lease=${ref}:${remoteTip}`, cfg.remote, `${commit}:${ref}`]);
    if (!push.ok) throw new Error(`inbox push rejected (will retry): ${push.err.split("\n")[0]}`);
  } finally {
    fs.rmSync(indexFile, { force: true });
  }

  // Shipped: retire the local copies and the queued jobs they came from.
  const queued = new Map(listJobs("queued").map((j) => [j.id, j]));
  for (const id of ids) {
    const dir = path.join(outbox, id);
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf-8")) as ItemMeta;
      const job = meta.sourceJobId ? queued.get(meta.sourceJobId) : undefined;
      if (job) {
        const snap = (job.payload as { snapshotPath?: string }).snapshotPath;
        if (snap) fs.rmSync(snap, { force: true });
        completeQueuedJob(job, `satellite: shipped to the home as ${id}`);
      }
    } catch { /* best effort */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return ids.length;
}

/** Fast-forward the satellite's read copy to the remote main. Never touches local commits. */
function refreshReadCopy(cfg: SyncRuntimeConfig, state: SyncState): void {
  const branch = CONFIG.git.branch;
  git(["fetch", "-q", cfg.remote, branch]);
  const target = git(["rev-parse", "FETCH_HEAD"]);
  const head = tryGit(["rev-parse", "HEAD"]);
  if (head.ok && head.out !== target) {
    const anc = tryGit(["merge-base", "--is-ancestor", head.out, target]);
    if (!anc.ok) throw new Error(`satellite has local commits not on ${cfg.remote}/${branch}; not touching them (a satellite should never commit)`);
  }
  const dirty = git(["status", "--porcelain", "--untracked-files=no"]).split("\n").filter(Boolean).map((l) => l.slice(3));
  if (head.ok && head.out === target && dirty.length === 0) return;
  git(["reset", "-q", "--hard", target]);
  state.lastDiscarded = dirty.slice(0, 50);
  state.lastPullAt = new Date().toISOString();
}

// ---------- home ----------

/** Write via a temp file + rename, so a daemon reading the same trace never sees half a file. */
function writeAtomic(dest: string, data: Buffer): void {
  const tmp = `${dest}.sync-${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, dest);
}

/** Copy one inbox item into this graph the way local capture would have. Throws on failure. */
async function ingestItem(tip: string, id: string, applyRemember: (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>): Promise<string | null> {
  const meta = JSON.parse(git(["show", `${tip}:items/${id}/meta.json`])) as ItemMeta;
  if (meta.kind === "remember") {
    const res = await applyRemember(meta.args || {});
    if (res.isError) throw new Error(`remember from ${meta.machineId} rejected: ${res.content?.[0]?.text ?? "error"}`);
    const nodeFile = safePath(CONFIG.paths.nodes, String(meta.args?.path ?? ""), ".md");
    return nodeFile ? path.relative(CONFIG.paths.graphRoot, nodeFile) : null;
  }
  if (meta.kind !== "capture" || !meta.sessionId) throw new Error(`unknown inbox item ${id}`);
  const sessionId = meta.sessionId;
  const traceDir = getSessionTraceDir(sessionId);
  fs.mkdirSync(traceDir, { recursive: true });
  for (const [name, dest] of [["tool-trace.jsonl", getToolTracePath(sessionId)], ["assistant-trace.jsonl", getAssistantTracePath(sessionId)]] as const) {
    const r = (() => { try { return gitBuffer(["show", `${tip}:items/${id}/${name}`]); } catch { return null; } })();
    if (r) writeAtomic(dest, r);
  }
  fs.mkdirSync(CONFIG.paths.buffer, { recursive: true });
  const machine = sanitizeSessionId(meta.machineId || "remote");
  const snapshotPath = path.join(CONFIG.paths.buffer, `snapshot_${machine}_${Date.now()}_${crypto.randomBytes(2).toString("hex")}.jsonl`);
  writeAtomic(snapshotPath, gitBuffer(["show", `${tip}:items/${id}/snapshot.jsonl`]));
  enqueueJob({
    type: "scribe",
    payload: { snapshotPath, sessionId, ...(meta.project ? { project: meta.project } : {}) },
    triggerSource: `sync:inbox:${meta.machineId}`,
    idempotencyKey: `scribe:${snapshotPath}`,
  });
  return null;
}

// What recall on another machine needs to find a node: the node plus the indexes and MAP.
const INDEX_FILES = [".index.json", "graph/.index.json", "MAP.md"];

/**
 * Commit the nodes that satellites' `remember` requests just wrote (plus the indexes
 * and MAP that recall reads) so they reach satellites on this run's push instead of
 * waiting for the next pipeline commit.
 *
 * Pipeline workers commit in this same repo at any time (`git add -A && git commit`),
 * so this never touches the shared index or takes index.lock: the commit is built in
 * a private index from HEAD plus the current file contents, and the branch moves only
 * via a compare-and-swap `update-ref` that fails if a worker committed meanwhile (then
 * it rebuilds on the new HEAD). The shared index is left behind HEAD for these paths;
 * the next worker's `git add -A` restages the same content, so nothing is reverted.
 */
export function commitIngestedNodes(nodeFiles: string[], source: string, attempts = 5): string | null {
  if (nodeFiles.length === 0) return null;
  return casCommit(
    [...new Set(nodeFiles), ...INDEX_FILES],
    `memory: sync ingest - ${nodeFiles.length} remember(s) from ${source}\n\n${nodeFiles.map((f) => `  + ${f}`).join("\n")}`,
    attempts,
    "could not commit ingested nodes: the branch kept moving (pipeline busy); they stay on disk and go out with the next pipeline commit",
  );
}

/**
 * Commit `relPaths` (current file contents; missing files skipped) on top of the
 * branch without touching the shared index: private index from HEAD, commit-tree,
 * then a compare-and-swap update-ref that fails if a worker committed meanwhile
 * (retried on the new HEAD). Returns the new commit, or null if nothing changed.
 */
function casCommit(relPaths: string[], message: string, attempts: number, failure: string): string | null {
  const paths = [...new Set(relPaths)].filter((p) => fs.existsSync(path.join(CONFIG.paths.graphRoot, p)));
  if (paths.length === 0) return null;
  const branchRef = `refs/heads/${CONFIG.git.branch}`;
  for (let i = 0; i < attempts; i++) {
    const head = git(["rev-parse", branchRef]);
    const indexFile = path.join(os.tmpdir(), `cogni-sync-commit-${process.pid}-${Date.now()}`);
    const env = { GIT_INDEX_FILE: indexFile };
    try {
      git(["read-tree", head], { env });
      for (const p of paths) {
        const sha = git(["hash-object", "-w", "--", p]);
        git(["update-index", "--add", "--cacheinfo", `100644,${sha},${p}`], { env });
      }
      const tree = git(["write-tree"], { env });
      if (tree === git(["rev-parse", `${head}^{tree}`])) return null; // already committed
      const commit = git(["commit-tree", tree, "-p", head, "-m", message], {
        env: { GIT_AUTHOR_NAME: "graph-memory", GIT_AUTHOR_EMAIL: "graph-memory@localhost", GIT_COMMITTER_NAME: "graph-memory", GIT_COMMITTER_EMAIL: "graph-memory@localhost" },
      });
      if (tryGit(["update-ref", "-m", "sync commit", branchRef, commit, head]).ok) return commit;
    } finally {
      fs.rmSync(indexFile, { force: true });
    }
  }
  throw new Error(failure);
}

// What sessions are injected with: handoffs, MAP, priors/soma/dreams context, indexes, the mental model.
const CONTEXT_FILES = ["WORKING.md", "MAP.md", "PRIORS.md", "SOMA.md", "DREAMS.md", ".index.json", ".archive-index.json", "graph/.index.json", "mind/model.json"];
const CONTEXT_DIRS = ["working"];

function listFiles(rel: string): string[] {
  const abs = path.join(CONFIG.paths.graphRoot, rel);
  if (!fs.existsSync(abs)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(path.relative(CONFIG.paths.graphRoot, p));
    }
  };
  walk(abs);
  return out;
}

/**
 * Home only: commit the context sessions are injected with (handoffs, MAP, indexes,
 * mental model) plus brand-new node files, so satellites get them on this run's push
 * instead of waiting for the pipeline's next commit. Edits to existing nodes are left
 * to the pipeline (its rewrites, and the access-stat churn every recall causes).
 * Skipped while any pipeline job is running, so a half-finished rewrite is never
 * committed. Returns the commit, or null when skipped or nothing changed.
 */
export function commitContextFiles(attempts = 5): string | null {
  try {
    if (fs.readdirSync(CONFIG.paths.jobsRunning).some((f) => f.endsWith(".json"))) return null;
  } catch { /* no queue dir: nothing running */ }
  const tracked = new Set(git(["ls-tree", "-r", "--name-only", "HEAD", "--", "nodes"]).split("\n").filter(Boolean));
  const newNodes = listFiles("nodes").filter((p) => p.endsWith(".md") && !tracked.has(p));
  const paths = [...CONTEXT_FILES, ...CONTEXT_DIRS.flatMap(listFiles), ...newNodes];
  return casCommit(
    paths,
    `memory: sync context - handoffs, MAP, indexes${newNodes.length ? ` + ${newNodes.length} new node(s)` : ""}`,
    attempts,
    "could not commit context files: the branch kept moving (pipeline busy); retrying next run",
  );
}

async function ingestInboxes(cfg: SyncRuntimeConfig): Promise<number> {
  const prefix = `refs/remotes/${cfg.remote}/${INBOX_PREFIX}`;
  const refs = git(["for-each-ref", "--format=%(refname) %(objectname)", prefix]).split("\n").filter(Boolean);
  if (refs.length === 0) return 0;
  const { applyRememberRequest } = await import("./tools.js");
  const ledger = readLedger(CONFIG.paths.graphRoot);
  const seen = new Set(ledger);
  let ingested = 0;
  const errors: string[] = [];
  const nodeFiles: string[] = [];
  const sources = new Set<string>();
  for (const line of refs) {
    const [refname, tip] = line.split(" ");
    const branch = refname.slice(`refs/remotes/${cfg.remote}/`.length);
    const ids = [...new Set(git(["ls-tree", "--name-only", `${tip}:items`]).split("\n").filter(Boolean))].sort();
    let branchOk = true;
    for (const id of ids) {
      if (seen.has(id)) continue;
      try {
        const nodeFile = await ingestItem(tip, id, applyRememberRequest);
        if (nodeFile) { nodeFiles.push(nodeFile); sources.add(branch.slice(INBOX_PREFIX.length)); }
        ledger.push(id);
        seen.add(id);
        writeLedger(CONFIG.paths.graphRoot, ledger);
        ingested++;
      } catch (e: any) {
        branchOk = false;
        errors.push(`${id}: ${e.message}`);
      }
    }
    if (branchOk) {
      // Leased delete: if the satellite pushed more since our fetch, keep the branch for next run.
      tryGit(["push", "-q", `--force-with-lease=refs/heads/${branch}:${tip}`, cfg.remote, `:refs/heads/${branch}`]);
    }
  }
  if (nodeFiles.length) commitIngestedNodes(nodeFiles, [...sources].join(", "));
  if (errors.length) throw new Error(`ingest failed for ${errors.length} item(s): ${errors[0]}`);
  return ingested;
}

/** Push main if ahead; refuse (loudly) if the remote has commits the home doesn't. */
function pushMain(cfg: SyncRuntimeConfig, state: SyncState): void {
  const branch = CONFIG.git.branch;
  const remoteRef = `refs/remotes/${cfg.remote}/${branch}`;
  const hasRemote = tryGit(["rev-parse", "--verify", "-q", remoteRef]).ok;
  if (!hasRemote) {
    git(["push", "-q", cfg.remote, `${branch}:refs/heads/${branch}`]);
    state.lastPushAt = new Date().toISOString();
    state.ahead = 0; state.behind = 0;
    return;
  }
  const [behind, ahead] = git(["rev-list", "--left-right", "--count", `${remoteRef}...${branch}`]).split(/\s+/).map(Number);
  state.ahead = ahead; state.behind = behind;
  if (behind > 0) {
    throw new Error(`${cfg.remote}/${branch} has ${behind} commit(s) this home doesn't; something else pushed main. Not pushing; resolve by hand.`);
  }
  if (ahead > 0) {
    git(["push", "-q", cfg.remote, `${branch}:refs/heads/${branch}`]);
    state.lastPushAt = new Date().toISOString();
    state.ahead = 0;
  }
}

// ---------- run ----------

/**
 * Make sure the runtime dir is git-ignored before anything lands in it. The home
 * owns the shared .gitignore; a satellite must not edit tracked files (its read
 * copy is reset to the home's main), so it ignores .sync/ in .git/info/exclude.
 */
export function ensureSyncIgnored(graphRoot = CONFIG.paths.graphRoot, role: SyncRole | null = getSyncRole()): void {
  if (role === "satellite") {
    const exclude = path.join(graphRoot, ".git", "info", "exclude");
    const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf-8") : "";
    if (!current.split("\n").includes("/.sync/")) {
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.writeFileSync(exclude, current + (current && !current.endsWith("\n") ? "\n" : "") + "/.sync/\n");
    }
  } else {
    mergeGraphGitignore(graphRoot);
  }
  fs.mkdirSync(syncPaths(graphRoot).outbox, { recursive: true });
}

export interface SyncRunResult {
  role: SyncRole;
  shipped?: number;
  ingested?: number;
  pushed?: boolean;
  pulled?: boolean;
  discarded?: number;
}

/** One sync pass for this machine's role. Records the outcome in .sync/state.json. */
export async function runSyncOnce(opts: { fetcher?: Fetcher } = {}): Promise<SyncRunResult> {
  const cfg = getSyncConfig();
  if (!cfg) throw new Error("sync is not set up on this machine (cogni-code sync init)");
  if (process.env.GRAPH_MEMORY_DAEMON === "1") throw new Error("sync must not run inside the daemon");
  const state: SyncState = { ...readSyncState(), role: cfg.role, machineId: cfg.machineId, lastRunAt: new Date().toISOString() };
  const result: SyncRunResult = { role: cfg.role };
  try {
    ensureSyncIgnored(CONFIG.paths.graphRoot, cfg.role);
    state.remoteVerdict = await assertRemoteIsPrivate(remoteUrl(cfg.remote), cfg, state, opts.fetcher);
    if (cfg.role === "satellite") {
      collectCaptures(cfg);
      result.shipped = shipOutbox(cfg);
      state.lastShipped = result.shipped;
      const before = state.lastPullAt;
      refreshReadCopy(cfg, state);
      result.pulled = state.lastPullAt !== before;
      result.discarded = result.pulled ? (state.lastDiscarded?.length ?? 0) : 0;
    } else {
      const fetch = tryGit(["fetch", "-q", "--prune", cfg.remote]);
      if (!fetch.ok) throw new Error(`could not fetch ${cfg.remote}: ${fetch.err.split("\n")[0]}`);
      state.lastPullAt = new Date().toISOString();
      result.ingested = await ingestInboxes(cfg);
      if (result.ingested) state.lastIngestAt = new Date().toISOString();
      state.lastIngested = result.ingested;
      if (commitContextFiles()) state.lastContextCommitAt = new Date().toISOString();
      const before = state.lastPushAt;
      pushMain(cfg, state);
      result.pushed = state.lastPushAt !== before;
    }
    state.outboxPending = countOutbox();
    state.lastSuccessAt = new Date().toISOString();
    state.lastError = null;
    state.lastErrorAt = null;
    state.consecutiveFailures = 0;
    writeSyncState(state);
    activityBus.log("system:info", `sync ${cfg.role}: ${JSON.stringify(result)}`);
    return result;
  } catch (e: any) {
    state.outboxPending = countOutbox();
    state.lastError = String(e.message || e).slice(0, 500);
    state.lastErrorAt = new Date().toISOString();
    state.consecutiveFailures = (state.consecutiveFailures ?? 0) + 1;
    writeSyncState(state);
    activityBus.log("system:error", `sync ${cfg.role} failed: ${state.lastError}`);
    throw e;
  }
}
