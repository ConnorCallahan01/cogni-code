import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { CONFIG } from "./config.js";
import { saveRuntimeConfig, loadRuntimeConfig } from "./runtime.js";
import { ensureSyncIgnored, getSyncStatus, runSyncOnce, syncPaths } from "./sync.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Sync is configured only from the command line, where the user sees and approves
// it: the graph_memory tool can't point memory at a remote or change a machine's role.

const USAGE = `Usage: cogni-code sync <command>

  init --role home|satellite [--remote <name>] [--machine <id>] [--remote-is-private]
        Set this machine's role. One machine is the home (runs the pipeline, the only
        writer of the graph's branch); others are satellites (read copy, captures and
        remember requests shipped to the home). <name> is a git remote already added to
        the graph repo (default origin). --remote-is-private is required for remotes whose
        visibility can't be checked (a bare repo over SSH, a local path, self-hosted);
        public GitHub/GitLab/Bitbucket repositories are always refused.
  run                   One sync pass for this machine's role (what the agent runs)
  status                Show sync settings, last run, and warnings
  install-agent [--interval <seconds>]
                        Run 'sync run' on a timer, host-side (launchd on macOS, a systemd
                        user timer on Linux). Default interval 300.
  uninstall-agent       Remove that timer
  disable               Turn sync off on this machine (keeps the remote and role)`;

function flagValue(argv: string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
  }
  return undefined;
}

function defaultMachineId(): string {
  return os.hostname().toLowerCase().replace(/\.local$/, "").replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "machine";
}

function agentSlug(): string {
  return path.basename(CONFIG.paths.graphRoot).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "graph-memory";
}

export async function runSync(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    return;
  }

  if (cmd === "init") {
    const role = flagValue(rest, "--role");
    if (role !== "home" && role !== "satellite") {
      console.error(`cogni-code sync init: --role home|satellite is required\n\n${USAGE}`);
      process.exit(1);
    }
    const remote = flagValue(rest, "--remote") || "origin";
    const machineId = flagValue(rest, "--machine") || defaultMachineId();
    try {
      execFileSync("git", ["remote", "get-url", remote], { cwd: CONFIG.paths.graphRoot, stdio: "pipe" });
    } catch {
      console.error(`cogni-code sync init: the graph repo at ${CONFIG.paths.graphRoot} has no git remote "${remote}". Add it first: git -C ${CONFIG.paths.graphRoot} remote add ${remote} <url>`);
      process.exit(1);
    }
    const saved = saveRuntimeConfig({
      sync: { enabled: true, role, remote, machineId, remoteIsPrivate: rest.includes("--remote-is-private") },
    });
    ensureSyncIgnored(CONFIG.paths.graphRoot, role);
    console.log(`sync: this machine is the ${role} (${saved.sync!.machineId}), remote "${remote}".`);
    console.log(role === "home"
      ? "Next: cogni-code sync run   (then: cogni-code sync install-agent)"
      : "Next: cogni-code sync run   (then: cogni-code sync install-agent). This machine's memory writes now go to the home.");
    return;
  }

  if (cmd === "run") {
    try {
      const result = await runSyncOnce();
      console.log(JSON.stringify(result));
    } catch (e: any) {
      console.error(`cogni-code sync: ${e.message}`);
      process.exit(1);
    }
    return;
  }

  if (cmd === "status") {
    const { summary, warnings } = getSyncStatus();
    if (!summary) {
      console.log("sync: not set up on this machine (cogni-code sync init --help)");
      return;
    }
    console.log(JSON.stringify({ ...summary, warnings }, null, 2));
    return;
  }

  if (cmd === "disable") {
    const current = loadRuntimeConfig().sync;
    if (!current) {
      console.log("sync: not set up on this machine");
      return;
    }
    saveRuntimeConfig({ sync: { enabled: false } });
    console.log("sync: disabled on this machine (the agent, if installed, now exits without doing anything)");
    return;
  }

  if (cmd === "install-agent") {
    const interval = Number(flagValue(rest, "--interval") || 300);
    if (!Number.isInteger(interval) || interval < 60 || interval > 86400) {
      console.error("cogni-code sync install-agent: --interval must be 60..86400 seconds");
      process.exit(1);
    }
    installAgent(interval);
    return;
  }

  if (cmd === "uninstall-agent") {
    uninstallAgent();
    return;
  }

  console.error(`cogni-code sync: unknown command ${cmd}\n\n${USAGE}`);
  process.exit(1);
}

function agentCommand(): { node: string; cli: string; env: Record<string, string>; log: string } {
  const cli = path.join(__dirname, "cli.js");
  const nodeDir = path.dirname(process.execPath);
  const pathEnv = [nodeDir, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(":");
  fs.mkdirSync(syncPaths().dir, { recursive: true });
  return {
    node: process.execPath,
    cli,
    env: { GRAPH_MEMORY_ROOT: CONFIG.paths.graphRoot, PATH: pathEnv, HOME: os.homedir() },
    log: path.join(syncPaths().dir, "agent.log"),
  };
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function installAgent(interval: number): void {
  const a = agentCommand();
  const slug = agentSlug();
  if (process.platform === "darwin") {
    const label = `com.cogni-code.sync.${slug}`;
    const plist = path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
    const env = Object.entries(a.env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n");
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key><array><string>${xml(a.node)}</string><string>${xml(a.cli)}</string><string>sync</string><string>run</string></array>
  <key>EnvironmentVariables</key><dict>
${env}
  </dict>
  <key>StartInterval</key><integer>${interval}</integer>
  <key>RunAtLoad</key><true/>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(a.log)}</string>
  <key>StandardErrorPath</key><string>${xml(a.log)}</string>
</dict>
</plist>
`);
    const uid = String(process.getuid?.() ?? "");
    spawnSync("launchctl", ["bootout", `gui/${uid}/${label}`], { stdio: "ignore" });
    const r = spawnSync("launchctl", ["bootstrap", `gui/${uid}`, plist], { encoding: "utf-8" });
    if (r.status !== 0) {
      console.error(`cogni-code sync install-agent: launchctl bootstrap failed: ${r.stderr}`);
      process.exit(1);
    }
    console.log(`sync agent: ${label}, every ${interval}s (log: ${a.log})`);
    return;
  }
  if (process.platform === "linux") {
    const unit = `cogni-code-sync-${slug}`;
    const dir = path.join(os.homedir(), ".config", "systemd", "user");
    fs.mkdirSync(dir, { recursive: true });
    const env = Object.entries(a.env).map(([k, v]) => `Environment=${k}=${v.replace(/[\n\\"]/g, "")}`).join("\n");
    fs.writeFileSync(path.join(dir, `${unit}.service`), `[Unit]
Description=cogni-code memory sync (${CONFIG.paths.graphRoot})

[Service]
Type=oneshot
${env}
ExecStart=${a.node} ${a.cli} sync run
StandardOutput=append:${a.log}
StandardError=append:${a.log}
Nice=10
`);
    fs.writeFileSync(path.join(dir, `${unit}.timer`), `[Unit]
Description=Run cogni-code memory sync every ${interval}s

[Timer]
OnBootSec=1min
OnUnitActiveSec=${interval}s

[Install]
WantedBy=timers.target
`);
    for (const args of [["daemon-reload"], ["enable", "--now", `${unit}.timer`], ["start", `${unit}.service`]]) {
      const r = spawnSync("systemctl", ["--user", ...args], { encoding: "utf-8" });
      if (r.status !== 0 && args[0] !== "start") {
        console.error(`cogni-code sync install-agent: systemctl --user ${args.join(" ")} failed: ${r.stderr}`);
        process.exit(1);
      }
    }
    console.log(`sync agent: ${unit}.timer, every ${interval}s (log: ${a.log})`);
    return;
  }
  console.error(`cogni-code sync install-agent: not supported on ${process.platform}; run 'cogni-code sync run' on a schedule yourself`);
  process.exit(1);
}

function uninstallAgent(): void {
  const slug = agentSlug();
  if (process.platform === "darwin") {
    const label = `com.cogni-code.sync.${slug}`;
    spawnSync("launchctl", ["bootout", `gui/${process.getuid?.()}/${label}`], { stdio: "ignore" });
    fs.rmSync(path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`), { force: true });
    console.log(`sync agent removed: ${label}`);
    return;
  }
  if (process.platform === "linux") {
    const unit = `cogni-code-sync-${slug}`;
    spawnSync("systemctl", ["--user", "disable", "--now", `${unit}.timer`], { stdio: "ignore" });
    const dir = path.join(os.homedir(), ".config", "systemd", "user");
    fs.rmSync(path.join(dir, `${unit}.timer`), { force: true });
    fs.rmSync(path.join(dir, `${unit}.service`), { force: true });
    spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
    console.log(`sync agent removed: ${unit}`);
    return;
  }
  console.log("sync: no agent to remove on this platform");
}
