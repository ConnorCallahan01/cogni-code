import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { CONFIG } from "./config.js";
import { authRemediation, readAuthRejection } from "./pipeline/worker-auth.js";

export type GraphMemoryRuntimeMode = "manual" | "docker";

export interface RepoMountConfig {
  hostPath: string;
  containerPath: string;
  mode: "ro" | "rw";
}

export type WorkerProvider = "codex" | "claude" | "pi" | "opencode" | "api";

export interface DockerRuntimeConfig {
  enabled: boolean;
  workerProvider: WorkerProvider;
  workerModel?: string;
  fallbackProvider?: WorkerProvider;
  fallbackModel?: string;
  image: string;
  containerName: string;
  authVolume: string;
  graphRootInContainer: string;
  authPathInContainer: string;
  memoryLimit: string;
  cpuLimit: string;
  repoMounts: RepoMountConfig[];
}

/**
 * Multi-device sync for this machine (see sync.ts). Lives here, in the git-ignored,
 * per-machine runtime config, because the role differs per machine; the daemon
 * container only ever sees this file read-only.
 */
export interface SyncRuntimeConfig {
  enabled: boolean;
  role: "home" | "satellite";
  /** git remote *name* in the graph repo (its URL stays in .git/config) */
  remote: string;
  /** names this machine's inbox branch: inbox/<machineId> */
  machineId: string;
  /** required for remotes whose visibility can't be queried (bare repo over SSH, local path, self-hosted) */
  remoteIsPrivate: boolean;
}

export interface GraphMemoryRuntimeConfig {
  mode: GraphMemoryRuntimeMode;
  createdAt: string;
  updatedAt: string;
  graphRoot: string;
  docker: DockerRuntimeConfig;
  sync?: SyncRuntimeConfig;
}

export type RuntimeConfigPatch = Omit<Partial<GraphMemoryRuntimeConfig>, "docker" | "sync"> & {
  docker?: Partial<DockerRuntimeConfig>;
  sync?: Partial<SyncRuntimeConfig>;
};

const SYNC_FIELD_SHAPES: Record<string, RegExp> = {
  remote: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  machineId: /^[a-z0-9][a-z0-9-]{0,39}$/,
};

interface CommandResult {
  ok: boolean;
  stdout?: string;
  stderr?: string;
  error?: string;
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "graph-memory";
}

function resolveDefaultWorkerProvider(): WorkerProvider {
  // Prefer what's already on PATH, falling back to codex
  const which = (cmd: string) => {
    const r = spawnSync("which", [cmd], { stdio: ["ignore", "pipe", "ignore"] });
    return r.status === 0;
  };
  if (which("opencode")) return "opencode";
  if (which("codex")) return "codex";
  if (which("claude")) return "claude";
  // No CLI binary on PATH — if API credentials exist, use the direct-API worker.
  // Checks both ANTHROPIC_API_KEY (direct) and ANTHROPIC_AUTH_TOKEN (proxy).
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return "api";
  return "codex";
}

function defaultDockerConfig(graphRoot: string): DockerRuntimeConfig {
  const suffix = slugify(path.basename(graphRoot));
  return {
    enabled: true,
    workerProvider: resolveDefaultWorkerProvider(),
    image: "graph-memory-daemon:local",
    containerName: `graph-memory-daemon-${suffix}`,
    authVolume: `graph-memory-auth-${suffix}`,
    graphRootInContainer: "/graph-memory",
    authPathInContainer: "/graph-memory-auth",
    memoryLimit: "6g",
    cpuLimit: "6.0",
    repoMounts: [],
  };
}

const WORKER_PROVIDERS: readonly WorkerProvider[] = ["codex", "claude", "pi", "opencode", "api"];

// These values reach a shell (bin/docker-*.sh eval runtime-env.sh's output) and
// `docker run` arguments, and the file sits in the graph root, which container
// workers can write. Each one has to keep its shape.
const DOCKER_FIELD_SHAPES: Record<string, RegExp> = {
  image: /^[A-Za-z0-9][A-Za-z0-9._\/:@-]*$/,
  containerName: /^[A-Za-z0-9][A-Za-z0-9_.-]*$/,
  // A named volume only: a path here would bind-mount that host directory.
  authVolume: /^[A-Za-z0-9][A-Za-z0-9_.-]*$/,
  graphRootInContainer: /^\/[A-Za-z0-9._\/-]*$/,
  authPathInContainer: /^\/[A-Za-z0-9._\/-]*$/,
  memoryLimit: /^\d+(\.\d+)?[bkmgBKMG]?$/,
  cpuLimit: /^\d+(\.\d+)?$/,
};

export function invalidRuntimeFields(config: RuntimeConfigPatch): string[] {
  const invalid: string[] = [];
  if (config.mode !== undefined && config.mode !== "manual" && config.mode !== "docker") invalid.push("mode");
  const docker = (config.docker || {}) as Record<string, unknown>;
  for (const [field, shape] of Object.entries(DOCKER_FIELD_SHAPES)) {
    const value = docker[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || !shape.test(value) || value.split("/").includes("..")) {
      invalid.push(`docker.${field}`);
    }
  }
  for (const field of ["workerProvider", "fallbackProvider"]) {
    const value = docker[field];
    if (value !== undefined && !WORKER_PROVIDERS.includes(value as WorkerProvider)) invalid.push(`docker.${field}`);
  }
  if (config.sync !== undefined) {
    const sync = (config.sync || {}) as Record<string, unknown>;
    if (sync.role !== undefined && sync.role !== "home" && sync.role !== "satellite") invalid.push("sync.role");
    for (const [field, shape] of Object.entries(SYNC_FIELD_SHAPES)) {
      const value = sync[field];
      if (value !== undefined && (typeof value !== "string" || !shape.test(value))) invalid.push(`sync.${field}`);
    }
    for (const field of ["enabled", "remoteIsPrivate"]) {
      if (sync[field] !== undefined && typeof sync[field] !== "boolean") invalid.push(`sync.${field}`);
    }
  }
  return invalid;
}

export function defaultRuntimeConfig(graphRoot = CONFIG.paths.graphRoot): GraphMemoryRuntimeConfig {
  const timestamp = new Date().toISOString();
  return {
    mode: "manual",
    createdAt: timestamp,
    updatedAt: timestamp,
    graphRoot,
    docker: defaultDockerConfig(graphRoot),
  };
}

export function loadRuntimeConfig(): GraphMemoryRuntimeConfig {
  const configPath = CONFIG.paths.runtimeConfig;
  if (!fs.existsSync(configPath)) {
    return defaultRuntimeConfig();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8")) as Partial<GraphMemoryRuntimeConfig>;
    const defaults = defaultRuntimeConfig(parsed.graphRoot || CONFIG.paths.graphRoot);
    const loaded: GraphMemoryRuntimeConfig = {
      ...defaults,
      ...parsed,
      docker: {
        ...defaults.docker,
        ...(parsed.docker || {}),
        repoMounts: parsed.docker?.repoMounts || defaults.docker.repoMounts,
      },
    };
    // A value out of shape is never used, and never dropped quietly either:
    // the warning is how a tampered file gets noticed.
    for (const field of invalidRuntimeFields(loaded)) {
      const key = field.replace(/^docker\./, "");
      if (field.startsWith("sync.")) {
        // A malformed sync section turns sync off rather than guessing at a remote or role.
        delete loaded.sync;
        process.stderr.write(`cogni-code: ignoring invalid ${field} in ${configPath}; sync disabled\n`);
        continue;
      }
      if (field === "mode") loaded.mode = defaults.mode;
      else if (key === "fallbackProvider") delete loaded.docker.fallbackProvider;
      else (loaded.docker as unknown as Record<string, unknown>)[key] = (defaults.docker as unknown as Record<string, unknown>)[key];
      process.stderr.write(`cogni-code: ignoring invalid ${field} in ${configPath}; using the default\n`);
    }
    return loaded;
  } catch {
    return defaultRuntimeConfig();
  }
}

export function saveRuntimeConfig(next: RuntimeConfigPatch): GraphMemoryRuntimeConfig {
  const invalid = invalidRuntimeFields(next);
  if (invalid.length > 0) {
    throw new Error(`Invalid runtime config: ${invalid.join(", ")}`);
  }
  const current = loadRuntimeConfig();
  const { sync: nextSync, ...nextRest } = next;
  const mergedSync = nextSync ? { ...(current.sync || {}), ...nextSync } as SyncRuntimeConfig : current.sync;
  const merged: GraphMemoryRuntimeConfig = {
    ...current,
    ...nextRest,
    docker: {
      ...current.docker,
      ...(next.docker || {}),
      repoMounts: next.docker?.repoMounts || current.docker.repoMounts,
    },
    ...(mergedSync ? { sync: mergedSync } : {}),
    updatedAt: new Date().toISOString(),
  };
  if (mergedSync) {
    const invalidMerged = invalidRuntimeFields({ sync: mergedSync });
    if (invalidMerged.length > 0) throw new Error(`Invalid runtime config: ${invalidMerged.join(", ")}`);
  }

  if (!fs.existsSync(CONFIG.paths.graphRoot)) {
    fs.mkdirSync(CONFIG.paths.graphRoot, { recursive: true });
  }
  fs.writeFileSync(CONFIG.paths.runtimeConfig, JSON.stringify(merged, null, 2));
  return merged;
}

export function ensureRuntimeConfig(): GraphMemoryRuntimeConfig {
  if (!fs.existsSync(CONFIG.paths.runtimeConfig)) {
    return saveRuntimeConfig(defaultRuntimeConfig());
  }
  return loadRuntimeConfig();
}

function commandExists(cmd: string): boolean {
  const check =
    process.platform === "win32"
      ? spawnSync("where", [cmd], { stdio: "ignore" })
      : spawnSync("command", ["-v", cmd], { stdio: "ignore", shell: true });
  return check.status === 0;
}

let cachedContainerEngine: "docker" | "podman" | null | undefined;

// Podman is a drop-in, CLI-compatible replacement for every primitive the
// docker-*.sh scripts and the calls below use (run/exec/cp/build/inspect) —
// prefer docker if present, otherwise use podman rather than reporting no
// container runtime at all.
export function resolveContainerEngine(): "docker" | "podman" | null {
  if (cachedContainerEngine !== undefined) return cachedContainerEngine;
  if (commandExists("docker")) cachedContainerEngine = "docker";
  else if (commandExists("podman")) cachedContainerEngine = "podman";
  else cachedContainerEngine = null;
  return cachedContainerEngine;
}

function runCommand(command: string, args: string[]): CommandResult {
  const result = spawnSync(command, args, {
    encoding: "utf-8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stdout = result.stdout?.trim?.() || "";
  const stderr = result.stderr?.trim?.() || "";
  if (result.status === 0) {
    return { ok: true, stdout, stderr };
  }

  return {
    ok: false,
    stdout,
    stderr,
    error: result.error?.message || `Command exited with status ${result.status ?? "unknown"}`,
  };
}

function getDockerState(runtime: GraphMemoryRuntimeConfig): Record<string, unknown> | null {
  const engine = resolveContainerEngine();
  if (!engine) {
    return {
      available: false,
      error: "neither docker nor podman found on PATH",
    };
  }

  const dockerCheck = runCommand(engine, ["--version"]);
  if (!dockerCheck.ok) {
    return {
      available: false,
      engine,
      error: dockerCheck.error || dockerCheck.stderr || `${engine} not available`,
    };
  }

  const inspect = runCommand(engine, [
    "inspect",
    runtime.docker.containerName,
    "--format",
    "{{json .State}}",
  ]);

  if (!inspect.ok || !inspect.stdout) {
    return {
      available: true,
      engine,
      present: false,
      error: inspect.stderr || inspect.error || "container missing",
    };
  }

  try {
    const state = JSON.parse(inspect.stdout) as Record<string, unknown>;
    return {
      available: true,
      engine,
      present: true,
      ...state,
    };
  } catch {
    return {
      available: true,
      engine,
      present: true,
      raw: inspect.stdout,
    };
  }
}

// Auth probes run `bash -c`, never a login shell: /etc/profile resets PATH and
// drops the image's /opt/worker-clis/node_modules/.bin, where codex, claude,
// and pi live, so a login-shell probe reports an installed CLI as missing.
function getCodexAuthState(runtime: GraphMemoryRuntimeConfig, dockerState: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!dockerState || dockerState.available !== true || dockerState.present !== true || dockerState.Running !== true) {
    return null;
  }

  const auth = runCommand((dockerState.engine as string) || "docker", [
    "exec",
    "-e", `HOME=${runtime.docker.authPathInContainer}`,
    runtime.docker.containerName,
    "bash",
    "-c",
    "codex login status",
  ]);

  if (!auth.ok) {
    return {
      ready: false,
      error: auth.stderr || auth.error || "codex auth unavailable",
    };
  }

  const output = auth.stdout || auth.stderr || "";

  // `codex login status` only checks that auth.json exists — it still says
  // "Logged in" after OpenAI revokes the refresh token. A rejection recorded by
  // a failed worker run is the stronger signal until a run or re-login clears it.
  const rejected = readAuthRejection(CONFIG.paths.graphRoot, "codex");
  if (rejected) {
    return {
      ready: false,
      status: output,
      rejected,
      error: `codex credentials were rejected by a worker run at ${rejected.detectedAt} (see ${rejected.logFile}); ${authRemediation("codex")}`,
    };
  }

  return {
    ready: /Logged in/i.test(output),
    status: output,
  };
}

function getOpenCodeAuthState(runtime: GraphMemoryRuntimeConfig, dockerState: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!dockerState || dockerState.available !== true || dockerState.present !== true || dockerState.Running !== true) {
    return null;
  }

  const auth = runCommand((dockerState.engine as string) || "docker", [
    "exec",
    "-e", `HOME=${runtime.docker.authPathInContainer}`,
    runtime.docker.containerName,
    "bash",
    "-c",
    'cat "$HOME/.local/share/opencode/auth.json" 2>/dev/null || for f in "$HOME/.config/opencode/config.json" "$HOME/.config/opencode/opencode.json" "$HOME/.config/opencode/opencode.jsonc"; do [ -f "$f" ] && cat "$f" && break; done',
  ]);

  if (!auth.ok || !auth.stdout) {
    return {
      ready: false,
      error: auth.stderr || auth.error || "opencode auth unavailable",
    };
  }

  const hasKey = /"key"|"token"|"apiKey"|"api_key"|"apiKeyId"/i.test(auth.stdout);
  return {
    ready: hasKey,
    status: hasKey ? "opencode auth is ready" : "config exists but no provider credentials found",
  };
}

function getClaudeAuthState(runtime: GraphMemoryRuntimeConfig, dockerState: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!dockerState || dockerState.available !== true || dockerState.present !== true || dockerState.Running !== true) {
    return null;
  }

  const auth = runCommand((dockerState.engine as string) || "docker", [
    "exec",
    "-e", `HOME=${runtime.docker.authPathInContainer}`,
    runtime.docker.containerName,
    "bash",
    "-c",
    "claude auth status",
  ]);

  if (!auth.ok) {
    return {
      ready: false,
      error: auth.stderr || auth.error || "claude auth unavailable",
    };
  }

  const output = auth.stdout || auth.stderr || "";
  return {
    ready: /"loggedIn"\s*:\s*true/i.test(output),
    status: output,
  };
}

export function getRuntimeStatus(): Record<string, unknown> {
  const runtime = loadRuntimeConfig();
  let daemonState: Record<string, unknown> | null = null;
  try {
    if (fs.existsSync(CONFIG.paths.daemonState)) {
      daemonState = JSON.parse(fs.readFileSync(CONFIG.paths.daemonState, "utf-8")) as Record<string, unknown>;
    }
  } catch {
    daemonState = null;
  }

  const dockerState = runtime.mode === "docker" ? getDockerState(runtime) : null;
  const codexAuth = runtime.mode === "docker" ? getCodexAuthState(runtime, dockerState) : null;
  const opencodeAuth = runtime.mode === "docker" ? getOpenCodeAuthState(runtime, dockerState) : null;
  const claudeAuth = runtime.mode === "docker" ? getClaudeAuthState(runtime, dockerState) : null;

  return {
    mode: runtime.mode,
    graphRoot: runtime.graphRoot,
    docker: runtime.mode === "docker" ? {
      enabled: runtime.docker.enabled,
      workerProvider: runtime.docker.workerProvider,
      workerModel: runtime.docker.workerModel || null,
      fallbackProvider: runtime.docker.fallbackProvider || null,
      fallbackModel: runtime.docker.fallbackModel || null,
      image: runtime.docker.image,
      containerName: runtime.docker.containerName,
      authVolume: runtime.docker.authVolume,
      graphRootInContainer: runtime.docker.graphRootInContainer,
      authPathInContainer: runtime.docker.authPathInContainer,
      repoMountCount: runtime.docker.repoMounts.length,
      memoryLimit: runtime.docker.memoryLimit,
      cpuLimit: runtime.docker.cpuLimit,
      state: dockerState,
      codexAuth,
      opencodeAuth,
      claudeAuth,
    } : null,
    daemonState,
    daemonLockPresent: fs.existsSync(CONFIG.paths.daemonLock),
  };
}
