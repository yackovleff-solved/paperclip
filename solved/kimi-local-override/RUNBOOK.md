# kimi_local override: rollout runbook

Ships the per-wake thinking-effort selector (fork PR #25, `effortByWakeReason`)
to the host without patching the npm-installed `paperclipai`. The adapter is
registered as an **external override** of the builtin `kimi_local` through
`~/.paperclip/adapter-plugins.json`. The builtin stays registered as the
fallback. Design: SOL-19537 proposal; task: SOL-19577.

## What is in the artifact

```
kimi-local-override-<buildHash>/
  package.json            exports ./dist/index.js, paperclipOverride {adapterType, baseRelease, sourceCommit, buildHash}
  build-info.json         same metadata + builtAt + dirty flag
  dist/index.js           wrapper: createServerAdapter() -> the builtin registry entry, field for field
  node_modules/@paperclipai/adapter-kimi-local/   the patched adapter, compiled with tsc
```

- The adapter is compiled from this branch: release `v2026.1012.0` (what the
  host runs) plus the #25 commit. `index.ts` and `effort.test.ts` are
  byte-identical to fork sync `26d70854`. Only the `execute.ts` plumbing is
  rebased, because upstream master has diverged. A build of the plain release
  source reproduces the host's `dist` byte for byte (`.js`/`.d.ts`).
- `@paperclipai/adapter-utils` and `picocolors` are **not** bundled. On
  install they are symlinked to the host's copies, so the adapter and the
  server share one module instance.
- **Upgrade safety:** `createServerAdapter()` throws if the host
  `adapter-utils` version differs from `baseRelease`. After `npm i -g
  paperclipai@<new>`, the server logs `Failed to dynamically load external
  adapter; skipping` and the builtin `kimi_local` serves runs. Effort routing
  falls back to the builtin behaviour until the override is rebuilt (or
  upstream ships the selector).

## Effort precedence (override build)

1. A per-issue override effort (`assigneeAdapterOverrides.adapterConfig.effort`
   that **differs** from the agent's own `adapterConfig.effort`).
2. `effortByWakeReason[<wake reason>]`.
3. The env pin `KIMI_MODEL_THINKING_EFFORT`.
4. The agent's `adapterConfig.effort`.

The effort is forwarded only for models with `support_efforts` (K3.1 Pro). The
run's command note shows the winner: `Set KIMI_MODEL_THINKING_EFFORT=<e> for
model <m> (source: <source>).`, where source is `issue override`,
`effortByWakeReason[<wake reason>]`, `env` or `adapterConfig.effort`. The builtin prints the same note **without**
`(source: …)`. That difference is how we tell which adapter served a run.

### Note (a): an issue override equal to the agent's own effort

The server shallow-merges the issue override into `adapterConfig`. The
adapter cannot tell "issue says high" from "agent says high" when both
values are equal. Such an override is classified as plain `config`, so a
matching `effortByWakeReason` entry or the env pin beats it. To force the
agent's own effort on one issue, set **both** in the same issue override:

```json
{ "adapterConfig": { "effort": "high", "effortByWakeReason": {} } }
```

The empty map hides the agent's map for that issue. Never put `env` in an issue
override: the shallow merge replaces the whole env object, including
`KIMI_CODE_HOME` and `HOME`. The same text is appended to the adapter's
`agentConfigurationDoc`, so it shows in the agent config UI.

### Note (b): CLI lane only

The ACP lane never forwards `KIMI_MODEL_THINKING_EFFORT`. Every agent that
relies on effort must have `adapterConfig.engine = "cli"`. lane-guard
`switch-lane.py` pins `engine: "cli"`, the env pin and `effortByWakeReason` on
a switch to the Kimi lane. Check an agent with:

```bash
node scripts/kimi-local-override.mjs check-agent --agent <agentId>
```

At the time of writing SD (`23fe3de8-…`) is on `claude_local`. Run
`check-agent` again after its next switch to Kimi, before reading any
effort evidence.

## Commands

All mutating commands are dry runs unless `--yes` is passed. Env:
`PAPERCLIP_API_URL`, `PAPERCLIP_BOARD_TOKEN` (instance admin, for
install/override/delete; never printed). `--paperclip-home` / `--host-root`
(or `PAPERCLIP_HOME` / `PAPERCLIP_HOST_ROOT`) default to what the systemd unit
`solved-paperclip.service` runs (`--service <unit>` to change, `--service none`
to skip): its `HOME`/`PAPERCLIP_HOME` and the package behind its `ExecStart`.
Agents run with another HOME and node, so do not rely on `~` or `npm root -g`.
The plan prints both resolved paths first.

| Command | Effect |
|---|---|
| `build [--out DIR]` | Refuses on uncommitted inputs, a branch not based on `v<baseRelease>`, or changes outside `packages/adapters/kimi-local/src`. Compiles and writes `out/kimi-local-override-<hash>/`. |
| `plan --artifact DIR` | Runs the pre-checks (below) and prints the action list. Changes nothing. |
| `apply --artifact DIR --yes` | Pre-checks → backup → copy → `POST /api/adapters/install` → post-check (auto-DELETE on failure) → `state.json`. |
| `rollback [--mode remove] --yes` | `DELETE /api/adapters/kimi_local`: builtin now, store record gone. **Durable.** Default. |
| `rollback --mode pause --yes` | `PATCH …/override {paused:true}`: builtin now. **Not persisted:** a server restart re-activates the override. `resume --yes` undoes it. |
| `rollback --mode restore-file --yes [--backup DIR]` | Offline: puts back the pre-apply `adapter-plugins.json` byte for byte (or deletes it if it did not exist). Takes effect on restart. Use when the API is down. |
| `status` | `state.json`, the store record and the live registry entry. |
| `verify --run <runId> [--expect-source S \| --expect-no-source]` | Reads the run's `adapter.invoke` event. Pass = the effort note carries `(source: …)`. |
| `check-agent --agent <id>` | `adapterType=kimi_local`, `engine=cli`, env pin, `effortByWakeReason`. |

Pre-checks (all must pass; exit 2 otherwise):

- Host `paperclipai`, `adapter-kimi-local`, `adapter-utils` versions are all `== baseRelease`.
- Host builtin does not already export `selectKimiThinkingEffort`. If it does,
  upstream has landed: the plan becomes "remove the override".
- Artifact hash matches its `build-info.json`; the artifact was not built dirty.
- Compiled adapter vs host builtin `dist`: only `index.js`, `index.d.ts`,
  `server/execute.js`, `server/acp.js` differ (tests and maps ignored). Any
  other difference means the build base drifted from the host release.
- Import smoke: the artifact is loaded in a child node process with the host's
  `adapter-utils` linked. `createServerAdapter()` must return `kimi_local`
  with the selector present.
- Store: there is no foreign external `kimi_local` (override it with
  `--replace-foreign`).
- API: `GET /api/adapters/kimi_local` is readable, and an admin token is set
  when applying.

Files: `<PAPERCLIP_HOME>/solved-adapter-overrides/kimi_local/<buildHash>/` (the
installed copy; a new directory per build, so a reinstall never hits the ESM
import cache), `state.json`, and `backups/<ts>/adapter-plugins.json` +
`backup-info.json` (sha256).

## Rollout (needs an owner card, prod host)

1. `git switch` to the merged commit and `pnpm install`, then run
   `solved/kimi-local-override/scripts/dev-link.sh`, then
   `node solved/kimi-local-override/scripts/kimi-local-override.mjs build`.
2. `… plan --artifact <dir>`: paste the output into the rollout issue.
3. `… apply --artifact <dir> --yes`. Expect `source=external
   overridePaused=false`.
4. `… check-agent --agent <each Kimi agent>`: `engine=cli`.
5. After the next K3.1 Pro run: `… verify --run <runId>`. Expect `(source: …)`.
   A heartbeat-timer wake should show `(source: effortByWakeReason[heartbeat_timer])`
   when the agent maps it.
6. Rollback drill (optional, low traffic): `rollback --mode pause --yes` →
   `verify --run <next> --expect-no-source` → `resume --yes`.

## After a Paperclip upgrade

`npm i -g paperclipai@<new>` keeps `~/.paperclip/adapter-plugins.json`, but
the factory guard makes the server skip the override (builtin serves; look
for `skipping` in the server log). Then:

- Upstream shipped the selector (`plan` says "override is not needed"):
  `rollback --yes`.
- Otherwise rebase the #25 commit onto `v<new>`, bump
  `paperclipOverride.baseRelease` in `package.json`, rebuild, `plan`,
  `apply --yes`, `verify`.
