# Changelog

## [4.3.2] (2026-12-16) — Security updates for the plugin and Docker workers

### Security

- Updated cross-spawn, Hono and its Node adapter in the plugin. The Docker image now includes Claude Code 2.1.251 and Pi 1.9.0 with patched worker dependencies.
- Update the package on each machine. On the pipeline host, rebuild the image with `bin/docker-build.sh` and recreate the idle daemon with `bin/docker-start.sh` to apply the worker updates.

## [4.3.1] (2026-11-30) — The Docker daemon on a Linux host leaves files the user can write

### Fixed

- **On a Linux host, the daemon container left root-owned files in the graph, and session captures stopped being queued.** The container ran as root. Docker Desktop (macOS, Windows) maps file ownership back to the host user, but native Docker on Linux keeps real uids, so `.jobs/`, `.logs/` and `.skillforge/` became root-owned and the host user's hooks failed with `EACCES` when they queued a scribe job. On Linux, with a non-root user, the container now runs as the host user (`--user uid:gid`) with no capabilities and a `/tmp` that user can write. Before it starts, a one-off helper hands back anything an earlier root container or credential import left root-owned: files under the graph owned by uid 0, and the auth volume. The opencode and pi credential imports write as the host user too. Docker Desktop is unchanged: root with only `DAC_OVERRIDE` and `FOWNER`. `GRAPH_MEMORY_DOCKER_AS_HOST_USER=1|0` forces either mode. Restart the daemon (`bin/docker-start.sh`) to apply; no image rebuild is needed.

## [4.3.0] (2026-11-30) — One memory on several machines

### Added

- **`cogni-code sync`: share one graph between machines over git.** One machine is the home: it runs the pipeline and is the only machine that commits to the graph's branch. Satellites read a synced copy. Their session captures and `remember` requests travel to the home on a temporary `inbox/<machine>` branch. The home turns captures into queued scribe jobs, applies and commits `remember` immediately, deletes the inbox branch with a lease (so nothing a satellite added in the meantime is lost), and pushes. Each home run also commits the context sessions are injected with (handoffs, MAP, indexes, the mental model, new nodes), so satellites don't wait for the next pipeline commit. Commands: `sync init`, `run`, `status`, `install-agent`, `uninstall-agent`, `disable`. See "Using one memory on several machines" in the README.
- **Sync never fights the pipeline.** Its commits are built in a private index and land through a compare-and-swap branch update, so they never take the repository's index lock and never overwrite a worker's commit. The home never rebases, merges or force-pushes; if the remote branch has commits it lacks, it stops and says so.
- **Memory is never pushed to a public repository.** Public GitHub, GitLab and Bitbucket remotes are refused with no override; other remotes must be declared private with `--remote-is-private`.
- **Satellites rescue sessions that never ended cleanly.** A conversation buffer idle for two hours is rotated into a capture with its real session id and project, and the buffer is deleted only once its capture and job exist.
- `graph_memory status` reports sync state and warns when sync is failing or stale.

### Fixed

- **Auto-push always pushed `main`.** The branch was hardcoded, so a graph on `master` (git's default on many installs) failed every push, visible only in the activity log. Git now uses the graph's own branch.
- **The graph repository was detected as a project.** With a remote configured, sessions started inside the graph directory were filed under a project named after the remote and grew working files. The graph root is now always the global context.

## [4.2.6] (2026-10-23) — Dependencies with security fixes, in the package and the daemon image

### Security

- **body-parser 2.3.0 → 2.4.0** ([GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828), high). Trailing bytes after a compressed request body could tie up the server. It comes in through the MCP SDK's `express`, which only its HTTP transport uses. cogni-code's MCP server uses stdio, so the parser never ran, but the shrinkwrap pinned the vulnerable version for every install.
- **fast-uri 3.1.8 → 3.1.9** ([GHSA-w74x-v6f9-j3xg](https://github.com/advisories/GHSA-w74x-v6f9-j3xg), [GHSA-wjr9-j795-jxcr](https://github.com/advisories/GHSA-wjr9-j795-jxcr), moderate; two low). It comes in through the MCP SDK's `ajv`, which resolves URIs in cogni-code's own tool schemas, not in anything a caller sends.
- **undici 8.10.2 → 8.12.3 in the daemon image** ([GHSA-xjj6-f33q-929c](https://github.com/advisories/GHSA-xjj6-f33q-929c), high; two moderate). `@earendil-works/pi-coding-agent` pins undici 8.10.2 exactly in every release up to 1.4.0, so `docker/worker-clis` now overrides it. pi is the only worker CLI that uses it. Rebuild the image to pick it up.

## [4.2.5] (2026-10-23) — Dependencies with security fixes

### Security

- **zod 4.6.5 → 4.6.7** ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), high). zod could exhaust memory while validating an oversized constrained collection. The MCP server validates every `graph_memory` call's arguments with zod, so an oversized call from the agent could stall it.
- **ip-address 10.7.3 → 10.7.4** ([GHSA-rxp7-6hxx-x8q5](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5), moderate). Parsing an IPv6 zone identifier took quadratic time. It comes in through the MCP SDK's `express-rate-limit`, which only its HTTP transport uses; cogni-code's MCP server uses stdio, so the slow path was never reached.

## [4.2.4] (2026-10-22) — Each turn's final answer is captured as its own

### Fixed

- **A Claude Code answer was captured with the previous turn's time, and reached the assistant trace a turn late.** Claude Code often runs the Stop hook before it writes the turn's final message to the transcript, and the hook took the newest final there, the previous turn's. In the conversation buffer, about half of all answers carried the previous answer's timestamp, so they sorted before their own prompts. In `assistant-trace.jsonl`, each final arrived one turn late, so a session's last answer usually never got there and the daily brief missed it. The hook now accepts only a final after the transcript's latest user line. Without one, it stamps its own time and records the final it was handed, and the transcript's copy is skipped when a later turn syncs it.

## [4.2.3] (2026-10-22) — Captures redact secrets in JSON

### Security

- **A secret under a quoted name reached the captures.** Redaction caught `API_KEY=…` and `api_key: …` but not `"API_KEY": "…"`, because the closing quote after the name stood between it and the colon. A session that printed a JSON config holding a key, such as an MCP server's `environment` block in `opencode.json`, captured the key as-is for the pipeline workers to read. Names may now sit behind a quote, plain or JSON-escaped, so JSON and Python dicts are redacted like shell and YAML. Counts such as `"input_tokens": 1234` are still left alone.

## [4.2.2] (2026-10-21) — Rebuilding the daemon image after an upgrade picks up every changed file

### Fixed

- **An image rebuilt after upgrading could keep files from the previous version.** npm installs every file with the same 1985 timestamp, and Docker's build-context transfer skips a file whose size and timestamp it has already seen, even with `--no-cache`. After an in-place upgrade, any file whose size hadn't changed reached the image with its old contents. `bin/docker-build.sh` now builds from a temporary copy of the package stamped with the current time, so every file is sent fresh; `docker-bootstrap.sh` builds through it. Images built from a git clone were not affected (checkout and build timestamps differ).

## [4.2.1] (2026-10-21) — The daemon image builds from the npm package again

### Fixed

- **`bin/docker-build.sh` failed for every npm install.** 4.2.0's image installs its packages with `npm ci` from the lockfile, but npm never publishes `package-lock.json`, so the build only worked from a clone. The lockfile is now `npm-shrinkwrap.json`, which npm does publish. A test checks that every file the image copies is in the npm package.

### Changed

- Because the lockfile ships as `npm-shrinkwrap.json`, `npm install -g cogni-code` now installs the exact dependency versions each release was tested with, instead of resolving its version ranges at install time.

## [4.2.0] (2026-10-21) — The daemon container contains its workers

### Security

- **Workers can no longer change what the host acts on.** Pipeline workers run with their harness's permission checks off and write the graph, and the files that steer the host sat in that same writable mount. `bin/docker-start.sh` now mounts `.runtime-config.json` (which the docker scripts eval), the pipeline `.env`, and the graph's `.git/config` and `.git/hooks` read-only over the writable graph. The image is read-only, root keeps only `DAC_OVERRIDE` and `FOWNER` (what it needs for files the host user owns on Linux), and `no-new-privileges` is set. The start script creates an empty, mode-600 `.env` when there is none, so a worker can't create one to redirect the next worker's provider. `docker-bootstrap.sh` starts the container through `docker-start.sh`, so the flags live in one place.
- **The graph's own git runs no hooks or fsmonitor command.** A hook or `core.fsmonitor` command planted in the graph's `.git` ran as the user on the next commit. Status warns, and the daemon logs at start, when the graph's `.git` has hooks or program-running settings (`core.fsmonitor`, `core.sshCommand`, filters, aliases, ...) that graph-memory never creates, since a shell prompt's `git status` there would still run them.
- **Credential imports copy only what the harness needs.** The opencode import writes a fresh container config (model, provider definitions) instead of copying all of `~/.config/opencode`; the pi import copies `agent/auth.json`, `settings.json`, and `models.json` instead of all of `~/.pi`, sessions included. Both copy through the daemon image instead of pulling an unpinned `alpine`, and the opencode config goes through a private temp file instead of a fixed `/tmp` path.
- **The image is pinned.** The base image by digest (Dependabot proposes bumps), the plugin's packages with `npm ci` from the lockfile, and opencode by the release's own checksums.

### Added

- **Local-model pipeline credentials.** Workers read a pipeline-scoped `~/.graph-memory/.env` whose values win over the ambient environment, and the opencode import carries the host's `provider` block and uses the configured `workerModel` verbatim, so a local OpenAI-compatible endpoint works in Docker mode. See `docs/local-model-pipeline.md` and `/memory-switch-harness`.

### Fixed

- The image build fetched `opencode-linux-amd64`, which opencode doesn't publish (its x86_64 build is `x64`), so it failed on x86_64 hosts.
- The graph's auto-commit staged a fixed list of paths, and git refuses the whole add over one missing path, so a new graph (no `SOMA.md`, `DREAMS.md`, or archive index yet) never committed. It now stages the paths that exist.

### Upgrading

- Rebuild the image and restart the daemon (`bin/docker-build.sh`, then `bin/docker-stop.sh && bin/docker-start.sh`). Restart again after editing `.env` or the runtime config: the container sees them read-only.
- In manual mode workers run as you, with your access; nothing contains them.

## [4.1.0] (2026-10-21) — Agent-written guardrails are labeled, captures redact secrets by value

### Security

- **Guardrails and pins an agent saves are labeled.** One `remember` call put its gist in every later session's Anti-Patterns, or its body under "Follow these procedures exactly", with nothing saying an agent had just written it. `remember` now marks what it writes `written_via: graph_memory`, and session start loads those anti-patterns and pins under their own "unreviewed, saved by an agent session" headings, framed as information rather than instructions, apart from the ones the pipeline produced. A reviewed node an agent rewrites through `remember` moves under the heading too. Nodes saved before this release carry no mark.
- **Captures redact secrets by value.** Redaction looked only at object key names, so a token pasted into a prompt, printed by `env`, or sent in an `Authorization` header reached the buffers and traces that pipeline workers read. Every captured line is now redacted before it is written: provider token formats (Anthropic, OpenAI, GitHub, GitLab, Slack, AWS, Google, npm, Notion), JWTs, private key blocks, `Bearer`/`Basic` credentials, and secret-named assignments such as `GITHUB_TOKEN=…` or `password: …`. This covers the Claude Code hooks and the opencode and pi extensions.
- **The `graph_memory` permission rule allows read-only actions only.** The Codex `PreToolUse` rule allowed every action; it now allows recall, search, read_node, list_edges, read_dream, status, and history, and leaves anything that writes to the user. Reinstalling (`cogni-code install --codex` or `bin/install-codex.sh`) replaces the old rule.
- **`compress` takes only a project with a lens.** Its `project` argument went into the compressor worker's prompt as text.
- **A remote with a `..` owner can't move graph directories.** A cloned repo whose origin was `git@host:../nodes.git` made the project name a path, and the next hook renamed the graph's `nodes/` into `lenses/`.
- **The pi extension no longer reads files named by skillforge manifests.** Manifests are worker-written, and the extension injected whatever file one named into every prompt; real (v2) manifests never used it.
- **The graph root is closed to other accounts** (mode 0700): a new graph starts that way, and session start tightens an existing one.

### Fixed

- `bin/install-codex.sh` and `bin/install-opencode.sh` no longer replace a `hooks.json` or `opencode.json` they can't parse; they stop and say so, as the TypeScript installers have since 3.7.3.
- The opencode extension loaded pinned nodes from every project; it now uses the shared loader, which loads only the current project's pins.

## [4.0.0] (2026-10-21) — Setup leaves the memory tool, Notion sync is retired, and runtime config can't run commands

### Security

- **A runtime config value could run commands on the host.** Every `bin/docker-*.sh` evals what `runtime-env.sh` prints, and those values were double-quoted with `JSON.stringify`, which leaves `$(…)` and backticks live. `.runtime-config.json` sits in the graph root that container workers can write, and the `configure_runtime` tool action wrote it too, so one edited field ran as the user the next time a docker script started. Values are now single-quoted. Every field is checked against its shape: a bad value is refused on save, and dropped for its default on load with a warning naming the field. The auth volume must be a named volume, not a host path, and the scripts mount the graph root the host resolves, not the one the file names.
- **Setup is CLI-only.** `graph_memory` no longer has `initialize`, which re-pointed every later session at any directory, `configure_runtime`, or `bootstrap`, which overwrote `CLAUDE.md`/`AGENTS.md` in any directory a caller named, `~/.claude/CLAUDE.md` included. They are `cogni-code init [--graph-root <path>]` and `cogni-code configure-runtime` now, run where the user sees and approves them; `/memory-onboard`, `/memory-switch-harness`, and the onboarder use them. The daemon's own project-doc bootstrap is unchanged.

### Removed

- **Notion sync**: outbound mirroring, inbound edits, the three-way merge, consolidation, the Notion task list at session start, the `notion_*` tool actions and job types, the `/notion-*` commands, and the steward agents. Its webhook receiver was the package's only network listener: it took a new signing key from any unauthenticated request, checked no signature when no secret was set, and the docker scripts published its port on every interface. Inbound deltas could also write any existing file on disk.
- The daemon image no longer installs the Notion CLI (`curl | bash`), the docker scripts no longer pass a Notion token or publish port 3100, and the unused `docker/start.sh`, which hard-coded a Notion workspace ID, is gone.

### Upgrading

- A `graph_memory` call with `initialize`, `configure_runtime`, `bootstrap`, or a `notion_*` action now returns "Unknown action"; run the CLI commands above instead.
- Rebuild and restart the Docker daemon (`bin/docker-build.sh`, then `bin/docker-stop.sh && bin/docker-start.sh`) so the container drops the published port and the Notion settings.
- Existing `.notion-*` files in a graph stay untracked and are otherwise ignored. A Notion job still queued fails as an unknown job type.

## [3.8.0] (2026-10-20) — Sessions open side by side in one project keep their own handoff

### Changed

- **Two sessions in one project were handed each other's work** — a project had one WORKING handoff, showing whichever session's work was captured last, and the prompt hook re-sent it to every session in the project each time it changed. With two sessions open, each was re-sent the other's "Now" as its own handoff, and a new session's "pick up where we left off" resumed work still running in another window. WORKING is now put together for the session reading it. A session's own work leads ("**From:** this session"). A new session picks up from the most recent session that is no longer open. Other sessions open in the project are listed under "Also open in this project" with their task and the files they're editing, marked as not this session's to pick up.
- **A session is re-sent WORKING only when its own work changes.** When another session in the project opens or closes, it gets the updated list of open sessions instead, and another session's progress sends nothing.
- A session counts as open while it has been active in the last 2 hours: each prompt marks it active, and session end removes it. A session whose terminal was closed without ending stops counting after 2 hours.
- Codex, pi, and opencode session starts build WORKING the same way. The `working/projects/*.md` file on disk is the project-level view: the latest closed session's handoff plus the sessions open when it was written.

## [3.7.7] (2026-10-20) — Global dreamers and librarians no longer pile up

### Fixed

- **Every global librarian queued another dreamer** — after a librarian finishes, the daemon queues a dreamer only if none is already queued or running for that scope, and an auditor does the same for the librarian. For global work the check asked for a job whose project is `"global"`, but a global job's project reads back as no project, so the check never matched. Each global librarian added a dreamer regardless: eleven global dreamers were active at once, holding all six worker slots, recombining the same input into duplicate dreams, and keeping the lower-priority daily brief waiting for eight hours. Global librarians were duplicated the same way. Project comparisons in the job queue now treat no project, an empty one, and `"global"` as the same scope.

## [3.7.6] (2026-10-19) — The initialized check honors `GRAPH_MEMORY_ROOT`

### Fixed

- **A graph set with `GRAPH_MEMORY_ROOT` counted as not initialized** — everything else finds the graph root from `GRAPH_MEMORY_ROOT` first, then `~/.graph-memory-config.yml`, then `~/.graph-memory`, but the initialized check read only the pointer file. A hook run with `GRAPH_MEMORY_ROOT` and no pointer file exited with "Memory not initialized", and the daemon container, which has no pointer file, re-ran graph setup on every start (harmless, since setup only creates what's missing). The check now uses the same root. `cogni-code install` still treats a graph as existing only when the pointer file names it, so a first install writes the pointer and `--graph-root` is honored.

## [3.7.5] (2026-10-19) — Session start fits Claude Code's hook limit, pinned nodes scoped to their project

### Fixed

- **Claude Code sessions saw only the first 2,000 characters of memory** — Claude Code caps a hook's output at 10,000 characters and replaces anything longer with a 2,000-character preview the agent isn't told to read. On a mature graph session start emitted over 30,000 characters, so sessions got the guardrails and WORKING and nothing else: pinned procedures, the MAP, the mental model, and dreams never arrived. Session start now adds sections in priority order and stops under the cap: guardrails, WORKING, pinned nodes, the mental model's style and preferences, the project model, the MAP (which fills what's left, keeping fewer entries per category and listing this project's nodes first), then dreams. "Pick Up" is skipped when WORKING already lists those items.
- **`status` reported installed worker CLIs as missing** — the Docker auth probes ran `bash -lc`, and a login shell resets `PATH`, dropping `/opt/worker-clis/node_modules/.bin`, where codex, claude, and pi have lived since 3.7.2. `status` showed `codex: command not found` for a working codex fallback, and `bin/docker-codex-login.sh` and `bin/docker-codex-auth-status.sh` couldn't find codex either. The probes and every `bin/docker-*` helper now use `bash -c`.
- **Background refreshes re-sent SOMA mid-session** — when the librarian rewrote `SOMA.md` or `PRIORS.md`, the next prompt carried the whole file (about 8,000 characters), though session start no longer loads either. Mid-session refreshes now cover only what session start injects: WORKING and a MAP notice.

### Changed

- **Pinned nodes are project-scoped** — a pinned node auto-loads only in sessions of its own `project`; one without a project loads nowhere (it used to load in every project). A rule that holds everywhere belongs in the mental model's guardrails. `remember` refuses `pinned=true` without a `project` and can now set the project on an existing node that has none, and `status` lists pinned nodes with no project. Pinned nodes take at most about a third of session-start context, each is cut to its first 1,500 characters (the rule, ahead of its dated updates), and any that don't fit are named so the agent reads them.

Before upgrading, give every pinned node a `project` (add it to the node's frontmatter), or it stops auto-loading.

## [3.7.4] (2026-10-08) — Offline jobs wait instead of failing, pi worker fixed

### Fixed

- **Jobs failed for good when the machine was offline** — a worker that couldn't reach its provider (Mac asleep, Wi-Fi off) failed its job permanently, and a failed scribe job's session snapshot is swept four hours later, so that session never made it into memory. When the last worker attempt fails because it couldn't connect (opencode `Cannot connect to API` or `Connection reset by server`; codex `workspace routing discovery failed`, `stream disconnected before completion: error sending request`, or a token refresh that couldn't reach the server) or because opencode's database was locked, the job goes back in the queue instead: it retries after 2, 4, 8, and 16 minutes, then every 30 minutes, up to 24 times, without spending one of its attempts. A queued job keeps its snapshot. Rejected credentials still fail at once.
- **A chain job that threw kept its project's chain lock** — when an auditor, librarian, or dreamer worker timed out, the job failed without releasing the project's chain lock, so that project's next chain waited for the lock to expire (30 minutes). The lock is now released whenever the worker throws, as it already was on a non-zero exit.
- **The pi worker never ran** — the pi adapter passed `--color never`, which pi doesn't accept, so every pi job exited with `Error: Unknown option: --color` before reaching a model. It sets `NO_COLOR=1` instead.
- **`npm test` wrote to the real activity log** — the opencode session-pruner test imported the plugin without a temporary graph root, so each run appended its fake "Pruned N opencode pipeline session(s)" results to `~/.graph-memory/.logs/activity.jsonl`. Every test process now gets a throwaway graph root unless the test sets its own.

### Changed

- **pi in the Docker image is `@earendil-works/pi-coding-agent` 1.0.4** — `@mariozechner/pi-coding-agent` is deprecated and was the source of all six open Dependabot alerts on the image's worker-CLI lockfile (`extract-zip`, `basic-ftp`, and pi itself; only `basic-ftp` had a patched release). The worker lockfile drops from 214 to 162 packages and `npm audit` reports none. The plugin's optional pi peer dependency and the pi extension's type import use the new package name.
- Dependabot no longer opens major-version PRs for the dashboard's `js-yaml` (same YAML 1.2 frontmatter migration as the plugin) or `vite` (it has to move with `@vitejs/plugin-react`, whose 4.x line peers on vite 7 and below).

## [3.7.3] (2026-10-07) — Installer never replaces a config it can't parse

### Fixed

- **`cogni-code install` could wipe a harness config** — every installer read its target config with `JSON.parse`, treated any parse failure as "no config yet", and wrote a fresh file containing only the cogni-code entry. opencode accepts comments and trailing commas, so a hand-edited `~/.config/opencode/opencode.json` lost every other MCP server (this happened on upgrade to 3.7.2). Codex `hooks.json`, pi `settings.json`, and Claude Code's `settings.json` (in the no-`claude`-CLI fallback) had the same hazard. Configs are now read with a parser that tells "missing" from "unreadable" and accepts comments and trailing commas. A file that exists but can't be parsed, or whose comments a rewrite would drop, is left unchanged, and the installer prints the exact entry to add by hand. opencode's config isn't rewritten at all when the `graph-memory` entry is already correct, and `opencode.jsonc` is recognized.

If an earlier `cogni-code install` replaced your `~/.config/opencode/opencode.json`, restore your other `mcp` entries from a backup or your shell history.

## [3.7.2] (2026-10-06) — Pinned worker CLIs, Node 24, chain-lock fixes

### Fixed

- **A daemon restart could drop the job that was running** — chain locks record the daemon's pid, which is always 1 in Docker, so a lock left by a daemon stopped mid-chain looked current to its replacement, and the requeued job was skipped. The daemon now clears every chain lock at startup; it is the only lock holder, and nothing is running yet.
- **A blocked chain-lock attempt freed the lock it was blocked by** — when a chain lock was held, the acquire path deleted the lock file before reporting it as held, so the next job could start a second chain alongside the first. Held locks are now left in place.
- **The container healthcheck only checked for `codex`** — it now checks that the configured primary and fallback worker CLIs are installed.

### Changed

- **Worker CLIs in the Docker image are pinned, dependencies included** — codex 0.160.1, pi 0.73.1, and Claude Code 2.1.197 install with `npm ci` from `docker/worker-clis/package-lock.json`, so their transitive dependencies are fixed too. opencode 1.18.35 and the Notion CLI 0.23.19 are pinned by version (`--build-arg` to override). These are the versions the 3.7.x pipeline was verified on. Before, every rebuild pulled the newest release of everything: today one rebuild failed outright because a minutes-old AWS SDK release (`@aws-sdk/client-bedrock-runtime@3.1147.0`, pulled in through pi) wasn't downloadable yet.
- **Node 24** for the Docker image and the release workflow (Node 20 reached end of life in April 2026).
- The release workflow runs one release at a time, so back-to-back merges no longer race to publish the same version.

## [3.7.1] (2026-10-06) — Graph commits restored in Docker, runtime state out of history, compress action fixed

### Fixed

- **Docker workers couldn't commit the graph** — the auditor, compressor, dreamer, and librarian prompts end with `git add -A && git commit`, but the daemon image never installed git, so a graph could go weeks without a commit. Codex workers reported the missing binary and finished; opencode workers burned their whole timeout trying to install a substitute, and the daemon then reran the job on the fallback harness. The image now ships git with the `graph-memory` identity and marks `/graph-memory` a safe directory (required on Linux hosts, where the bind mount keeps the host uid). Prompts now report a failed commit and move on instead of improvising.
- **The graph repo tracked runtime state** — the old `.gitignore` only covered `.buffer/` and `.deltas/`, so job files, pipeline and activity logs, and raw conversation captures (`.sessions/`) ended up in history, and Notion tokens or a graph-root `.env` would have too. graph-memory now maintains a full ignore list, keeping your own lines. **On upgrade, the daemon makes one commit, "stop tracking runtime state (N files)", at startup.** It untracks those files, leaves them on disk, and doesn't rewrite history.
- **`graph_memory(action="compress")` failed with "require is not defined"** and never queued the compressor.
- **opencode's session database grew without bound** — workers run opencode in the graph root, which is a git repo the daemon writes to constantly. opencode's snapshot tracking diffed it and re-stored those diffs with every message update (up to 16 MB per update), so one Docker install's database reached 68 GB, 93% of it in that event log. Pipeline workers now run with `snapshot: false` (passed through `OPENCODE_CONFIG_CONTENT`, which merges with your opencode config; an explicit `snapshot` setting there still wins). The daemon now also prunes it (below).
- **opencode pipeline sessions are pruned** — nothing in graph-memory reads opencode's session database (worker outputs land in the graph root and `.pipeline-logs/`), so every six hours, while no worker is running, the daemon deletes pipeline sessions (those in the graph root) older than 7 days through `opencode session delete`, at most 100 per pass. It runs `VACUUM` once a quarter of the file is free, since freed pages are reused anyway. Sessions in any other directory are never touched. For an already-large database the quickest one-time cleanup is to stop the daemon, move `opencode.db*` aside, and restart: opencode creates a fresh database, and its credentials (`auth.json`) and config are separate files.
- **Heavy jobs timed out on slower worker models** — compressor 10 → 20 min, auditor 20 → 30 min. On opencode with glm-5.3-flash the compressor timed out on every run, and each timeout reran the whole job on the fallback.

### Changed

- Setup docs and the onboarding flow give the Docker container its own codex login instead of importing a host ChatGPT login (follow-up to 3.7.0).

## [3.7.0] (2026-10-06) — Detect revoked Docker worker logins, fix scribe node paths, resolve all Dependabot alerts

### Fixed

- **Docker codex workers failed every job while reporting "Logged in"** — `docker-bootstrap.sh` / `docker-codex-import-host-auth.sh` copied the host's ChatGPT `auth.json` into the container. OpenAI rotates that refresh token, so the host's first refresh revoked the container's copy: every codex worker then exited within seconds on a 401, while `codex login status` (which only checks that the file exists) kept every health surface green. The daemon now recognizes the harness's own credential-rejection errors at the end of a failed run, records them in `.jobs/worker-auth.json`, appends the remedy to the job log, and skips that harness for an hour wherever another attempt can run (a job is never failed untried). The next success clears the record. If you hit this, give the container its own login: `bin/docker-codex-login.sh` (device code) or `OPENAI_API_KEY=... bin/docker-codex-login-api-key.sh`.
- **Scribe read node files at the wrong path on some worker models** — MAP.md lists node ids (`preferences/decision_style`), but nothing stated that the file is `nodes/<id>.md`. glm-5.3-flash read `<root>/<id>.md` and skipped existing-node context in 4 of 6 runs. The MAP header and scribe prompt now state the mapping (0 of 6 in an A/B on the same model).

### Changed

- **`docker-codex-import-host-auth.sh` refuses to copy a ChatGPT login**, since its rotating refresh token can't be shared; API-key logins still copy. Override with `GRAPH_MEMORY_ALLOW_SHARED_CODEX_AUTH=1`. Bootstrap now prints why the import was skipped, and `docker-auth-check.sh`, `/memory-status`, `/memory-switch-harness`, and the README recommend the container's own login.
- **`docker-codex-auth-status.sh` proves credentials with one minimal live request** instead of trusting `codex login status`; the login and import scripts finish by running it. `codexAuth` in status reports `ready: false` with the evidence while a rejection is recorded.

### Security

- **All 46 open Dependabot alerts resolved** — `npm audit` reports 0 vulnerabilities across the plugin, dashboard, site, and root. For the published package: `simple-git` 3 → 4 (command-execution advisories; v4 also strips ambient `GIT_*` environment variables from git child processes, which nothing in the plugin relies on), plus `hono`, `fast-uri`, `ip-address`, `js-yaml`, and `qs` through `@modelcontextprotocol/sdk`.
- The memory dashboard drops `gray-matter` (and its js-yaml 3 / sprintf-js chain) for the same js-yaml 4 frontmatter helper the plugin uses.

## [3.6.1] (2026-08-11) — Fix Claude Code plugin registration, add pi installer

### Fixed

- **Claude Code installs collected no memory** — Claude Code 2.1.x ignores plugins registered the way the installer did it (a `~/.claude/plugins/graph-memory` symlink plus a hand-written `graph-memory@local` registry entry, never enabled, naming a marketplace that doesn't exist), so hooks and the plugin MCP server silently never loaded. Installs only *looked* healthy because command files were copied into `~/.claude/commands/`. The installer now registers the package as a real plugin: `claude plugin marketplace add` → `install` → `update` (the package's own `.claude-plugin/marketplace.json` makes it a directory marketplace named `cogni-code`), with a direct config-file fallback mirroring the same records when the `claude` CLI isn't on PATH. If you hit this, update and re-run: `npm i -g cogni-code && cogni-code install`, then restart Claude Code.
- **`.claude-plugin/plugin.json` failed current plugin schema validation** — `author` must be an object, the legacy `{name, description, file}` arrays for commands/agents/skills are rejected, and an explicit `hooks` field now collides with the auto-discovered `hooks/hooks.json`. The manifest is reduced to name/version/description/author/mcpServers; commands, agents, skills, and hooks load via directory auto-discovery.
- **Installer cleans up artifacts from earlier versions** — the legacy symlink, `graph-memory@local` registry/enablement entries, hooks and user-scope MCP servers written directly into `~/.claude/settings.json` / `~/.claude.json`, and duplicate command links (only files verifiably ours: symlinks into the package, or byte-identical copies).

### Added

- **pi installer** — `cogni-code install` now detects pi (`~/.pi/agent`) and registers the extension package via `pi install`, with a direct `settings.json` fallback; stale registrations (dead Node-version paths, legacy `npm:graph-memory` specs) are removed. New `--pi` flag.
- Release-surface tests now enforce the current plugin schema and that `plugin.json` version matches `package.json` (Claude Code refreshes its plugin cache by version, so a forgotten bump would ship stale code). New installer test suites cover the Claude Code and pi fallback paths, idempotency, and legacy cleanup.

### Changed

- `bin/install.sh` is now a thin wrapper: build, then delegate to the same `cogni-code install --claude` code path (single registration implementation; the old direct hook/MCP settings writes are gone).

## [3.6.0] (2026-08-11) — PATH-independent installs, install verification, Codex slash commands

### Fixed

- **MCP startup failures in Codex and OpenCode for nvm/fnm/volta users** — harnesses spawn MCP servers and hooks with a sanitized `PATH`, so the bare `cogni-code` command the installer registered failed with `No such file or directory` / `Executable not found in $PATH` when node wasn't installed system-wide. The installer now registers absolute `node` + `cli.js` paths resolved at install time. If you hit this, update and re-run: `npm i -g cogni-code && cogni-code install`.
- Reinstalls and installer switches (npm ↔ repo scripts) now replace stale hook entries instead of duplicating them.

### Added

- **Post-install verification** — `cogni-code install` spawns the exact registered MCP command with a sanitized `PATH` and requires a real MCP initialize handshake before reporting success; failures print the command and remediation steps.
- **Codex slash commands** — `cogni-code install --codex` copies the plugin's commands into `~/.codex/prompts/`, so `/memory-onboard`, `/memory-status`, etc. work in Codex.
- `@anthropic-ai/claude-code` in the Docker worker image, so `claude` works as a pipeline worker or fallback in the container.

### Changed

- Docker image consumes prebuilt `dist/` (built on the host) instead of compiling TypeScript in the container; added `.dockerignore`.
- Dependency updates resolving all `npm audit` findings (0 vulnerabilities): `@modelcontextprotocol/sdk` (hono path-traversal/ReDoS chain), `js-yaml` (quadratic CPU in `!!omap`, CVE-2026-59870), `fast-uri` (host confusion), `ip-address` (SSRF misclassification), `body-parser` (DoS).

## [3.5.2] (2026-07-20) — Remove gray-matter, eliminate supply-chain alerts

### Changed

- **Replaced gray-matter with internal frontmatter parser** — the 20-line `frontmatter.ts` module uses the already-present `js-yaml` dependency, providing the same `matter()` / `matter.stringify()` API. gray-matter hadn't been updated since 2022 and bundled 5 deprecated transitive dependencies (argparse, sprintf-js, extend-shallow, is-extendable, kind-of) plus a vulnerable `js-yaml@3.14.2`. The published package now has **zero vulnerabilities** and a cleaner Socket supply-chain profile.

### Removed

- **gray-matter** — no longer a dependency. All 5 deprecated transitive deps eliminated.
- **js-yaml@3.14.2** (transitive via gray-matter) — the duplicate vulnerable copy is gone. Single `js-yaml@4.3.0` remains.

## [3.5.1] (2026-07-16) — Fix UNDICI warning suppression

### Fixed

- **UNDICI warning now actually suppressed** — the v3.5.0 fix lived in `node-env.sh`, which is only sourced by shell wrapper scripts. The actual entry points (`cli.js`, `mcp-server.js`, `daemon.js`) run as direct Node processes that never source the wrapper. New `suppress-warnings.ts` module overrides `process.emit` to filter `ExperimentalWarning`, imported as the first line in all three entry points. Works regardless of invocation method (shebang, direct `node`, Claude Code subprocess, `npx`).

## [3.5.0] (2026-07-16) — Direct-API worker + agent UX improvements

### Added

- **`api` worker provider** — a fifth worker harness that calls the Anthropic Messages API directly via `fetch` (zero new dependencies). No subprocess, no CLI binary, no Docker required. Pipeline stages (scribe, auditor, librarian, dreamer) run as in-process HTTP calls.
  - Respects the full Anthropic env-var surface: `ANTHROPIC_API_KEY` (`x-api-key` header), `ANTHROPIC_AUTH_TOKEN` (`Authorization: Bearer`), and `ANTHROPIC_BASE_URL` for credential proxy routing. Falls back to `~/.claude/.credentials.json`.
  - **Subscription-compatible**: in containerized agent setups like NanoClaw (OneCLI Agent Vault), the API worker routes through the existing credential proxy — subscription access, no API billing.
  - Auto-activates when Anthropic credentials are present and no CLI harness binary is on PATH.
  - Install with `cogni-code install --docker --worker api`. When Docker is absent but credentials are set, the installer configures manual mode with the API worker and prints daemon startup instructions.

### Changed

- **Batch validation for `remember`** — missing `path` and `gist` are now reported together with an example payload, instead of one field at a time. Saves one round trip per missing field for agents calling the tool programmatically.

### Fixed

- **UNDICI experimental proxy warning suppressed** — every CLI invocation no longer prints Node's `ExperimentalWarning: ... is an experimental feature` to stderr. Feature-tested before applying `--disable-warning=ExperimentalWarning` in `NODE_OPTIONS`, so it is safe on Node 18.

### Docs

- **README** — new "No Docker? Direct API Mode" section with auth-env-var table. EACCES workaround (`npm install cogni-code && npx cogni-code install`) in Quick Start.
- **Site docs** — install, pipeline, and harnesses pages updated for the `api` worker.

## [3.4.4] (2026-07-15) — Point npm homepage & README at cognicode.app

### Changed

- **Homepage & README now link the docs site** — `package.json` `homepage` and the shipped README point to the new documentation & landing site at [cognicode.app](https://cognicode.app). No functional changes to the plugin.

## [3.4.3] (2026-07-14) — Fix CI publish ordering

### Fixed

- **CI release workflow ordering** — npm publish now runs *before* GitHub Release creation. Previously, a failed npm publish left a stale tag that blocked all future workflow runs. Now if npm publish fails, no tag is created and the next run retries cleanly.

## [3.4.2] (2026-07-14) — Fix CI npm publish authentication

### Fixed

- **CI npm publish authentication** — the Trusted Publishing (OIDC) approach handled provenance signing but not authentication. Restored `NODE_AUTH_TOKEN` env var with `NPM_TOKEN` secret for publish authentication. Provenance attestation (`--provenance`) is retained.

## [3.4.1] (2026-07-14) — README fix + CI npm auto-publish

### Fixed

- **README stale reference** — Harness Adapters section listed Codex as "MCP only, degraded mode" (fixed to "hooks + MCP" after the 3.3.0 first-class promotion).

### Changed

- **CI auto-publish via npm Trusted Publishing** — the release workflow now publishes to npm automatically when a new version lands on master, using OIDC-based Trusted Publishing (no long-lived token secret). Adds SLSA provenance attestation on every publish.

## [3.4.0] (2026-07-14) — npm Package (cogni-code) + CLI Dispatcher

### Added

- **npm package as `cogni-code`** — the plugin is now distributable via `npm install -g cogni-code` with automatic updates (`npm update -g cogni-code` updates all hooks immediately since they call the `cogni-code` CLI, not absolute file paths).
  - New CLI dispatcher (`src/graph-memory/cli.ts`) with subcommands: `install`, `hook <event>`, `mcp`, `status`, `--version`. The `bin` field now points here instead of the raw MCP server.
  - New install modules (`src/graph-memory/install/`) — Node-based harness detection + registration for Codex, Claude Code, and OpenCode. Auto-detects installed harnesses or accepts `--claude`/`--codex`/`--opencode`/`--all` flags.
  - Hook registrations use `cogni-code hook <event>` commands instead of absolute `.sh` paths, so code updates propagate without re-running install.
  - MCP registered as `command = "cogni-code", args = ["mcp"]` — version-independent.
  - Claude Code install symlinks the package into `~/.claude/plugins/` so the existing manifest handles hooks/MCP/commands/discovery.
  - Codex install merges hooks into `~/.codex/hooks.json` using CLI commands, including the `PreCompact` compaction-boundary flush.
  - `--docker` flag configures Docker daemon mode: detects Docker/Podman, saves runtime config, and runs `docker-bootstrap.sh` to build the image, start the container, and import worker auth. Auto-detects worker provider (codex/claude/opencode) or accepts `--worker <provider>`.
  - Graph initialization: auto-detects existing graph via `~/.graph-memory-config.yml` pointer, preserves on re-install/update, or initializes new at `~/.graph-memory/` (or custom `--graph-root <path>`).

### Changed

- **Package name `graph-memory` → `cogni-code`** — npm package name and CLI command updated. The MCP tool name remains `graph_memory` (what the LLM calls) and the Claude Code plugin manifest name remains `graph-memory` (for existing-install compatibility).
- **`postinstall` → `prepare`** — standard npm lifecycle: builds on git clone and before publish, but not when installed as a dependency by consumers (dist ships pre-built).
- **`peerDependenciesMeta`** — pi and typebox peer deps marked optional so non-pi installs don't show warnings.
- **`files` whitelist** — added `CHANGELOG.md`.
- **`engines.node`** — requires Node 18+.
- **README** — updated with npm install instructions, Codex support, and CLI usage.

## [3.3.0] (2026-07-14) — Codex CLI First-Class Harness Support

### Added

- **Codex CLI as a first-class harness** — Codex now gets the same automatic memory operation as Claude Code and OpenCode: session-start context injection (mental model, MAP, pinned nodes, WORKING), ambient auto-recall on each prompt, conversation capture for the scribe pipeline, and the full `graph_memory` tool surface. Promotes Codex out of the degraded-mode stub (`codex.ts` no-oped everything and `isDegradedMode("codex")` returned `true`).
  - Codex CLI added lifecycle hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`) with an stdin/stdout contract compatible with the existing Claude Code hook handlers, so the same hook scripts power both harnesses.
  - New `bin/install-codex.sh` registers the MCP server in `~/.codex/config.toml`, merges lifecycle hooks into `~/.codex/hooks.json`, and handles Windows parity (node-direct hook commands when bash.exe can't run the `.sh` wrappers).
  - New `hooks/hooks-codex.json` source-of-truth for the Codex hook registration. Since Codex has no `SessionEnd` event, the `PreCompact` hook (matcher `manual|auto`) serves as the compaction-boundary flush trigger — it flushes the conversation buffer to a snapshot and queues scribe + observer right before context gets compressed. `SessionStart` already matches `compact` as a source, so context re-injection fires automatically after compaction.
  - New `templates/CODEX-memory-section.md` for AGENTS.md.
  - New `src/hooks/on-pre-compact.ts` + `bin/on-pre-compact.sh` — a synchronous, flush-only hook (no session-state cleanup) purpose-built for the Codex compaction boundary.
  - Codex added to the Skillforge harness adapters (`~/.codex/prompts`).

### Changed

- **`isDegradedMode()` now always returns `false`** — no harness runs in degraded mode. Codex's `ADAPTER_CONFIGS.supportsHooks` corrected to `true`; project doc filename corrected from `AGENT.md` to `AGENTS.md` (Codex's canonical name).

## [3.2.0] (2026-07-09) — Worker Fallback, Windows/Podman Support & Doc Corrections

### Added

- **User-selectable fallback worker** — the daemon now retries a failed or timed-out pipeline worker on a user-configured fallback harness/model (`fallbackProvider`/`fallbackModel`, set via `configure_runtime`), so a primary provider hitting a usage limit no longer drops the job. Fallback triggers on any worker failure, since usage-limit stalls surface as silent timeouts rather than usage-limit text. `/memory-switch-harness`, `/memory-onboard`, and the onboarder agent now prompt for both primary and fallback provider + model.
- **Native Windows (Git Bash) support** — the installer now uses an unprivileged directory junction (`mklink /J`) for the plugin link and content-synced copies for slash commands (plain `ln -s` silently degrades to copies / frozen snapshots without admin rights), and registers **node-direct** hook and MCP commands by resolving node's absolute path — bare `bash.exe` spawned by a non-Git-Bash process has no Git `usr/bin` on PATH and couldn't even run `dirname`, so the `.sh` wrappers failed before reaching node. Adds `session-end-launcher.ts`, a pure-Node equivalent of the detached session-end consolidation. Verified on Windows 11 (Git Bash + Podman 5.6.1).
- **Podman container-engine fallback** — `runtime-env.sh` detects `docker` or `podman` on PATH and, for Podman, emits a `docker()` forwarding function so every `docker-*.sh` script runs unmodified; `docker-bootstrap.sh` / `docker-start.sh` auto-start the Podman machine (it doesn't self-start like Docker Desktop); and `getRuntimeStatus()` resolves the same engine and reports it as `docker.state.engine`, so onboarding no longer claims no container runtime exists when only Podman is installed.

### Fixed

- **Notion batching regression** — restored `groupIntoBatches()` and the `notionSync.maxBatchSize` default (30), both dropped as collateral in an earlier Docker commit; fixes two stale tests.
- **README missing `/skill-install`** — added to the plugin command table (fixes the release-surface test).
- **Duplicate hook re-registration on Windows reinstall** — re-registration now replaces this plugin's stale entries for the same event/matcher instead of appending duplicates.
- **Corrupted Windows paths** — `fs.realpathSync` backslash paths are normalized to forward slashes before hitting a shell, and `docker-healthcheck.sh` doubles the container-path leading slash so MSYS doesn't rewrite it to a Windows path.
- **CRLF line endings breaking shell scripts** — added `.gitattributes` normalizing text files to LF (Windows checkouts had drifted to CRLF, showing 27 perpetually-"modified" `bin/*.sh` files); `.bat`/`.ps1` keep CRLF.
- **Over-broad gitignore** — anchored the `graph/` and `graph-memory/` ignore patterns to the repo root so they match only the local data directories, not source under `graph-memory-plugin/src/graph-memory/` (which had silently ignored new source files there).

### Changed

- **Graph budget raised** — `maxNodesBeforePrune` 300 → 3000 and `maxMapTokens` 12000 → 16000, so the graph holds far more nodes before pruning.
- **Docs corrected: observer & compressor are active** — README, SPEC, CLAUDE.md, and pipeline-audit-notes claimed these stages were "rolled back / not active" and gated behind a `GRAPH_MEMORY_V3` flag that does not exist in code. They actually run by default, ungated; only dreamer-v3 / dreamer-models remains unwired.
- **Plugin manifest version synced** — `.claude-plugin/plugin.json` was stale at 3.0.0 and now tracks `package.json`.

## [3.1.0] (2026-06-25) — Version Label Cleanup

### Fixed

- **Extension mental model injection was dead** — both `extensions/graph-memory.ts` (pi) and `extensions/graph-memory-opencode.ts` imported `hasV3Data`/`buildV3Context` from `session-start-context.js`, but those exports were renamed to `hasMentalModelData`/`buildSessionStartContext` during the earlier naming cleanup. The broken imports silently resolved to `undefined`, so mental model injection never fired in either extension. Fixed to use correct export names.

### Changed

- **All version labels removed** — v2/v3/v4 labels removed from source code, extensions, tests, and docs. File names and function names now describe function, not version history.
- **Whisper fallback removed from extensions** — extensions no longer read `mind/whisper.txt` as a fallback. Model.json is the single mental model source.
- **`buildV2Injection` → `buildFallbackInjection`** — renamed across all adapters.
- **`GRAPH_MEMORY_V3` env var removed** — was referenced in docs/tests but never read by source code.
- **`tests/v3-pipeline.check.mjs` → `tests/pipeline.check.mjs`** — test names and module paths updated.
- **`scripts/migrate-v2-to-v3.ts` → `scripts/migrate-mental-model.ts`** — renamed.

## [3.0.1] (2026-05-29) — Lifecycle Audit Hardening

### Daemon Crash Resilience (P0 fixes)

The daemon main loop had no catch block — any tick-level error permanently killed the daemon. Three compounding bugs made this likely:

1. **Tick housekeeping wrapped in try/catch** — `scavengeStaleBuffers()`, `cleanupOrphanSnapshots()`, `reconcileProjectWorkingBacklog()`, and all other tick functions now run inside a try/catch so a single file I/O error doesn't terminate the daemon.
2. **Per-file I/O guarded** — `scavengeStaleBuffers()` and `cleanupOrphanSnapshots()` wrapped each file iteration in try/catch (TOCTOU race: file deleted between `readdirSync` and subsequent `statSync`/`readFileSync`).
3. **Outer daemon catch added** — safety net catch block added to the daemon loop so fatal errors log and clean up instead of crashing silently.

### Ambient Recall Deduplication

`STOPWORDS`, pattern arrays (`EXPLICIT_MEMORY_PATTERNS`, `CONTINUITY_PATTERNS`, `PREFERENCE_PATTERNS`, `REPO_OPERATING_CONTEXT_PATTERNS`), `pathCategory()`, `categoryGateWeight()`, `countMatches()`, and the full `ambientRecall()` function extracted from three files into `src/graph-memory/scoring.ts`:

- `src/hooks/on-user-message.ts` — ~175 lines removed, imports from shared module
- `extensions/graph-memory.ts` (pi) — ~110 lines removed, thin `doAmbientRecall()` wrapper
- `extensions/graph-memory-opencode.ts` — ~80 lines removed, preserves `detectCurrentProject()` and `_updateLastAccessed` post-processing

### v2/v3 Merge Completion

- Observer `upsert_node` redirected from `CONFIG.paths.v3Graph` to `CONFIG.paths.nodes`
- Diverged `graph/` directory archived to `archive/v3-graph-backup/`
- Whisper injected as prefix before v2 context at session start (not gated by `hasV3Data()`)
- `GRAPH_MEMORY_V3=1` added to Docker environment

### Pipeline Hardening

- **Worker timeouts increased** — scribe 5→10m, auditor 12→20m, librarian 20→25m, dreamer 8→15m
- **Pipeline log rotation** — 30-day default, cleans `.log` and `.meta.json` files
- **Session pruning** — 14-day max age on session directories
- **WORKING.md regeneration** — runs after every scribe completion
- **`processJob()` default case** — unknown job types now throw instead of silently marking as done
- **Scribe payload validation** — required fields (`snapshotPath`, `sessionId`) checked before processing
- **`toWorkerPath()` null guard** — handles undefined input without crashing

### Type Safety Fixes

- **`truncate()` type guard** — handles non-string frontmatter gists that caused `text.replace is not a function`
- **`extractFirstParagraph()` type guard** — handles non-string content
- **Index entry gist** — uses `truncate()` instead of raw `.slice()` with cast, preventing crashes on non-string gists

### Dashboard

- Removed dead `ActivityPanel.tsx` (332 lines, never imported)
- CORS origin configurable via `MEMORY_DASHBOARD_CORS_ORIGIN` env var (default: `localhost:5173`)

### Notion Sync

- Webhook secret externalized to `${NOTION_WEBHOOK_SECRET}` env var in config
- Docker passthrough configured in `docker-start.sh`
- Webhook server starts when Notion sync is enabled (no longer requires secret to be set)
- Port 3100 exposed in Docker
- `skipInbound` configurable in config.yml (default: false)

### Dead Code Removed

- `src/graph-memory/pipeline/spawn.ts`
- `src/graph-memory/pipeline/observer.ts` (shell, logic in `observer-tools.ts`)
- `src/graph-memory/pipeline/compressor.ts` (shell, logic in `compressor-tools.ts`)

### Configuration

- `plugin.json` updated to v3.0.0 with all 7 commands and 9 agents registered
- `install.sh` symlinks all 12 commands
- `.gitignore` updated: `.DS_Store`, `graph-memory/`, `.env` patterns

### Edges Parsing Hardening

- **`Array.isArray` guard on `edges`/`anti_edges`** — auditor crashed when a node had non-array `edges` (single YAML object missing target). Replaced all `parsed.data.edges || []` with `Array.isArray` check across preflight, observer-tools, graph-ops, graph-index, mechanical-apply, and librarian. Same for `anti_edges`.
- **Daemon steward isolation** — try/catch around each steward so one failing steward doesn't block others.
- **execNtn env var injection** — injects `NOTION_API_TOKEN` into Docker container ntn calls, fixing keychain priority issue.

---

## 3.0.0 (2026-05-15) — Notion Sync Pipeline + Dashboard Enhancements

### Notion Sync Pipeline (new)

Two-way sync between graph-memory and a Notion workspace. Disk is agent-readable source of truth; Notion is a human-readable presentation layer ("Company Database of My Mind").

**Outbound sync:**
- Knowledge nodes grouped into wiki pages by category (patterns, architecture, preferences, archive, etc.)
- Decisions and briefs become database rows in dedicated databases
- Each project gets its own Notion page with project-specific content
- Chunked sync: 100 items per batch, sorted by confidence (highest first), daemon auto-enqueues next batch
- State file (`.notion-sync-state.json`) tracks page IDs, content hashes, and sync timestamps
- Diff-based: only changed items are synced

**Inbound sync:**
- Detects human edits in Notion pages and database rows
- Creates observations and deltas (never direct node mutations)
- Preserves the agent as the authority for graph structure

**Three-way merge:**
- When both graph and Notion have changed, human intent wins
- Agent information is preserved as callouts in the merged content
- Merge conflicts logged for review

**Consolidation:**
- Merges batched wiki-group pages into single category pages
- Archives the source batched pages after merge
- Reduces workspace page count (e.g. 63→31 pages in production)

**Infrastructure:**
- `notion-cli.ts` — CLI adapter wrapping `ntn` for all Notion API calls
- `notion-sync.ts` — State I/O, diff building, sync plan types, plan execution
- `notion-inbound.ts` — Inbound edit detection and merge I/O
- `notion-setup.ts` — Workspace setup with schema-aware property configuration
- `daemon.ts` — Job dispatch (`notion_sync`, `notion_inbound`, `notion_merge`), daily trigger
- `job-schema.ts` — `NotionSyncJobPayload` with `batchIndex` for chunked sync
- MCP actions: `notion_setup`, `notion_sync`, `notion_consolidate`
- Slash commands for Claude Code and OpenCode: `/notion-setup`, `/notion-sync`, `/notion-consolidate`
- Agent instructions: `agents/memory-notion-sync.md`, `agents/memory-notion-inbound.md`, `agents/memory-notion-merge.md`
- Uses Notion API v2026-03-11 with data sources for property management
- Design spec: `docs/notion-sync-spec.md`
- 48 tests in `tests/notion-sync.check.mjs`

### Dashboard Enhancements

- **Skills viewer** — new Skills section on the landing page with a card grid showing all generated skills (name, score, project, source node, refresh count). Click any card to expand and read the full slash command markdown content.
- **Notion Sync pipeline step** — step 7 in the pipeline flow diagram with purple accent. Pipeline cutoffs show sync status (enabled/disabled, last sync time, page/row counts, in-flight state, next scheduled sync hour).
- **Skills content endpoint** — `GET /api/skills/:name/content` reads the actual command file from the project directory.
- **Dashboard resilience** — `readAllJobs` now handles unknown job types with dynamic fallback instead of crashing.

### Pipeline Resilience Fixes

- Observer `processObserverOutputs` failed on stale observation files from prior runs — files are now unlinked after error
- `appendSessionLog` threw ENOENT for project names with `/` — parent directories are now ensured
- `normalizeBullet` in working update threw `text.replace is not a function` on non-string values — now guarded
- Decay archival stalled by over-broad category protection — archive targets are no longer skipped
- `reconcileProjectWorkingBacklog()` re-processed scribe jobs with invalid project paths (`private/tmp`) — now skips projects starting with `private/`, `tmp/`, or `/`

---

## 2.4.0 (2026-05-14) — Mental Model Architecture + Pipeline Improvements

### Mental Model System (folded into v2 pipeline)

Replaced `PRIORS.md` + `SOMA.md` with a structured JSON mental model. The v2 pipeline (`scribe → auditor → librarian → dreamer`) remains the active pipeline, but session-start injection now reads from the mental model instead of the old two-file approach.

**Global model** (`mind/model.json`):
- Cognitive style, decision patterns, preferences, guardrails, emotional profile, relational notes
- Companion `mind/whisper.txt` — pre-generated ~300-token injection paragraph
- `mind/observations.jsonl` — append-only observation feed

**Project models** (`lenses/{project}/`):
- Per-project tech stack, conventions, procedures, guardrails, active work, open threads
- Per-project `whisper.txt` and `observations.jsonl`
- Archivable and restorable via lens manager

**Session logs** (`sessions/{project}.jsonl`):
- Per-session records of shipped work, decisions, blocked items, open threads, next-session hints
- Auto-compaction: full detail < 3 days, summary 3–7 days, decisions-only 7–30 days, pruned > 30 days

### Merged Session Start

Session-start now uses a tiered injection strategy:

1. **If `GRAPH_MEMORY_V3=1` and whisper data exists** — injects from compressed whispers (~1,100 tokens total: global whisper ~400, project whisper ~500, session logs ~200, guardrails ~150)
2. **Otherwise (default)** — injects from `mind/model.json` + MAP + WORKING + PINNED + DREAMS, replacing the old PRIORS/SOMA with the structured mental model

Both paths share the same underlying data (`mind/model.json`). The v3 whisper path is a further compression that can be enabled when ready.

### Pipeline Infrastructure — Observer & Compressor (active)

The observer and compressor stages run by default as part of the pipeline (there is no `GRAPH_MEMORY_V3` gate — they are enqueued unconditionally by the daemon and harness extensions). The v2 scribe → auditor → librarian → dreamer chain remains the proven core; observer/compressor augment it.

- **Observer** — single LLM pass producing observations, session logs, and node upserts. Active; enqueued on scribe/buffer thresholds.
- **Compressor** — folds observations into mental models, generates whisper paragraphs. Active; enqueued after observer runs.
- **Dreamer V3 / dreamer-models** — creative recombination against compressed models. Present in code but **not wired** as a runnable job; the active dreamer is the v2 project-chain dreamer.

Reliability of the LLM-backed stages depends on the configured worker harness. If a worker fails or times out (e.g. a provider usage limit), the daemon automatically retries the job on the configured fallback worker (`fallbackProvider`/`fallbackModel`).

### Pipeline Prompt Improvements

All four v2 pipeline agent prompts were rewritten:
- **Scribe**: Captures "true memory" (evolving opinions, frustrations, contradictions, half-formed ideas) not just hard facts. Added `mark_stale` delta type.
- **Auditor**: Added stale/contradictory node detection as highest priority. Added noise/bloat candidates section.
- **Librarian**: Prune-over-preserve philosophy. Handles stale nodes as second priority (after PRIORS compression). Rewrite-over-append approach.
- **Dreamer**: Unchanged (already good).

### Harness Adapter System

- `types.ts` — `HarnessAdapter` interface with `HarnessType`, `AdapterConfig`, `SessionStartResult`
- `claude-code.ts`, `opencode.ts`, `pi.ts`, `codex.ts` — harness-specific adapters
- `factory.ts` — adapter instantiation
- `shared.ts` — shared adapter logic

Each adapter declares capabilities (hooks, plugin events, MCP) and project doc filename.

### Project Document Bootstrapping

New `pipeline/bootstrap.ts` auto-generates project docs (CLAUDE.md / AGENT.md) from mental models:

- Reads global model, project model, observations, anti-patterns
- Generates structured sections (mental model, inject flow, project working)
- Preserves custom `<!-- custom start -->` / `<!-- custom end -->` sections
- Detects drift between current model state and existing doc content

### v3 Graph Index

New `pipeline/graph-index-v3.ts` replaces flat JSON array with Map-keyed structure:

- O(1) path lookups, category and project filtering
- Incremental add/remove without full rebuild
- Lazy load with mtime-based cache invalidation
- Anti-pattern queries for guardrail injection

### Key Files in WORKING Handoff

`project-working.ts` now extracts `keyFiles` from tool traces — files that were edited or created during a session. These appear in a new `## Files` section of per-project WORKING handoff, priming the next session with the most relevant file paths.

### YAML Frontmatter Repair

New `pipeline/yaml-repair.ts` handles real-world malformation patterns in node frontmatter:

- Unquoted colons in title/gist values
- Duplicated mapping keys
- Extra/missing trailing quotes on date values
- Bad indentation

### Dashboard Redesign

Complete dashboard overhaul (`memory-dashboard/`):

- **2-column layout** — main content + persistent activity rail with real-time SSE
- **Architecture view** — mental model inspector with global model, project models, whisper preview, inject flow diagram
- **Session replay** — per-session event timeline with tool traces and delta previews
- **Memory health** — 4-metric health grid (node count, avg confidence, coverage, staleness)
- **Dream actions** — accept/reject buttons for pending dream fragments
- **Node editing** — inline edit form for gist, content, confidence, tags
- **Pipeline status** — compact flow diagram showing v2 + v3 pipeline state
- New API endpoints: `/api/model`, `/api/startup-context`, `/api/project-working`, `/api/events` (SSE)
- New job types in dashboard: `observer`, `compressor`, `dreamer_v3`, `bootstrap_project_doc`

### Pipeline Improvements

- Pipeline concurrency raised from 1 to 4 (`daemonConcurrency: 4`)
- Stale worker reaping at 5 minutes (was implicit)
- Session cap at 5 with replace-over-append merge (was append-only)
- New job types: `observer`, `compressor`, `bootstrap_project_doc`, `dreamer_v3`

### Migration Script

New `scripts/migrate-v2-to-v3.ts` for migrating existing v2 graph data:

- Reads all active nodes, high-confidence ones feed into global and project models
- Generates whisper paragraphs from model content
- Builds v3 graph index from node files
- Supports dry-run (`npx tsx ...`) and apply (`--apply`) modes

### Other Changes

- **Impeccable skill** bundled (`.agents/skills/impeccable/`) with 30+ design reference docs and live browser tooling
- **Agent instructions** updated: scribe, auditor, librarian, dreamer v3, observer, compressor, working-updater
- **OpenCode extension** updated for v3 adapter support
- **Pi extension** updated for v3 adapter support
- `SPEC.md` and `AGENT.md` added for architecture documentation
- `skills-lock.json` for reproducible skill installations

---

## 2026-05-10 — Phase 5: Automation & Project Isolation

### Automatic decay on daemon tick
- `runDecay()` now runs on every daemon tick when no graph-level job (auditor/librarian/dreamer) is in progress
- If any nodes decay or archive, `regenerateCoreContextFiles()` fires automatically to keep MAP in sync
- First tick decayed 388 nodes and rebuilt MAP (166 entries from 771 nodes)

### Mechanical dream reinforcement
- `reinforceDreams()` in `tools.ts`: when a node is accessed via recall/search/read_node, any pending dream referencing that node gets +0.05 confidence and `reinforcement_sessions` incremented
- Called from `updateLastAccessed()` so all access paths trigger it
- New event type: `graph:dream_reinforced`

### Scribe default confidence raised to 0.6
- New nodes now start at 0.6 confidence (was 0.5)
- Updated in both `mechanical-apply.ts` and scribe prompt examples
- Reduces low-confidence noise creation

### Skillforge threshold lowered
- `scoreThreshold` lowered from 0.65 to 0.55
- More nodes should surface as skillforge candidates

### Project isolation cleanup
- Merged duplicate project names: `keel3/oliver` → `Keel3/keel3_oliver_demo`, `keel3/keel3_oliver_demo` (lowercase) → `Keel3/keel3_oliver_demo`, `ConnorCallahan01/cogni-code` → `agent_memory`
- Renamed working files for `ConnorCallahan01/cogni-code` → `agent_memory`
- Dashboard `deriveProjects()` now only shows projects with WORKING files — stale projects with only nodes no longer appear in the chip strip

### Roadmap rewrite
- Replaced the Phase 1–4 roadmap with a current-state document reflecting completed work, remaining issues (R1–R4), and Phase 5 implementation plan
- All 5 phases (1–5) now complete; deferred items documented separately

---

## 2026-05-08 — Phase 1–4: Token Budget, Quality, Dashboard

### Phase 1: Stop the bleeding
- Score-based PRIORS truncation in `graph-ops.ts` (generality, conciseness, specificity scoring)
- 15k total injection budget in `session-start.ts` (split: 4k global + 11k project)
- Pinned node budget enforcement (3k total, respects both pinned and session budgets)
- Orphan snapshot cleanup in daemon tick (>4hrs, no active job) — cleaned 193 on first run
- Token accounting in `/api/health` with per-layer counts, budgets, overBudget flag

### Phase 2: Quality over quantity
- `decay_rate: 0.05` on all new nodes (scribe template + all code paths)
- Auditor mechanically adds `decay_rate: 0.05` to nodes missing it; `decay.ts` falls back to 0.05
- Archive threshold 0.10 → 0.20 in config
- Dream promotion 0.5/3 sessions → 0.4/2 sessions
- Librarian PRIORS compression (Step 2): compresses verbose entries, demotes project-specific to nodes
- One-time data cleanup: PRIORS compressed 28,925 → 574 tokens, 43/58 stale pinned nodes unpinned

### Phase 3: Operational
- Project-aware MAP injection: `buildProjectMAP()` in session-start — top 8 project + 2 other per category
- Project detection never falls back to "global" — `deriveProjectName()` uses `parent/base` from cwd
- Access tracking on `search`, `listEdges`, and connected nodes from `recall`
- Health score: 8 factors (node coverage 15, staleness 15, orphans 10, MAP 10, PRIORS 15, pinned 15, low-confidence 10, budget 10 = 100)
- Pipeline stats (scribe/auditor/librarian/dreamer/skillforge job counts) in health endpoint

### Phase 4: Intelligence
- Cross-session dedup in `mechanical-apply.ts` — `findSimilarNode()` checks gist word overlap >50% within category
- Project-first dashboard with auto-select, per-project scoping, injection budget in top bar

### Dashboard
- Complete CSS rewrite with OKLCH light theme design system
- App.tsx: project-first nav (top bar switcher), 4 views, persistent activity rail
- BriefView, GraphExplorer, ContextView, SessionReplay implemented
- ActivityPanel: persistent 300px right rail with Pipeline, Skills, Jobs, Health, Dreams, Audit, Events
- Memory health: GET `/api/health` with 8-factor score, token accounting, pipeline stats
- Dreams: POST accept/reject endpoints + action buttons
- Node editing via PUT `/api/node/:path` + inline form
