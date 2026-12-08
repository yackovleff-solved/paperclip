// Offline tests of the deploy script: a temp PAPERCLIP_HOME, a fake host
// install and an in-process fake of the adapter routes. Nothing touches the
// real host or server.
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diffDist, hashArtifact, readEffortNote } from "./kimi-local-override.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "kimi-local-override.mjs");
const RELEASE = "2026.1012.0";
const ADMIN_TOKEN = "board-secret-token-0123456789";
const AGENT_TOKEN = "agent-secret-token-9876543210";
const SAME = ["server/index.js", "server/parse.js", "ui/index.js", "cli/index.js"];

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function makeHost(root, { version = RELEASE, selector = false } = {}) {
  write(path.join(root, "package.json"), JSON.stringify({ name: "paperclipai", version }));
  const scope = path.join(root, "node_modules", "@paperclipai");
  write(path.join(scope, "adapter-utils", "package.json"), JSON.stringify({ name: "@paperclipai/adapter-utils", version }));
  write(path.join(root, "node_modules", "picocolors", "package.json"), "{}");
  const dist = path.join(scope, "adapter-kimi-local", "dist");
  write(path.join(scope, "adapter-kimi-local", "package.json"), JSON.stringify({ name: "@paperclipai/adapter-kimi-local", version }));
  write(path.join(dist, "index.js"), selector ? "export function selectKimiThinkingEffort() {}\n" : "export const type = 'kimi_local';\n");
  write(path.join(dist, "server", "execute.js"), "// builtin execute\n");
  for (const rel of SAME) write(path.join(dist, rel), `// ${rel}\n`);
}

function makeArtifact(dir, { tamper = false, extraDelta = false } = {}) {
  const dist = path.join(dir, "node_modules", "@paperclipai", "adapter-kimi-local", "dist");
  write(path.join(dist, "index.js"), "export function selectKimiThinkingEffort() {}\n");
  write(path.join(dist, "server", "execute.js"), "// patched execute\n");
  write(path.join(dist, "index.test.js"), "// tests differ, ignored\n");
  for (const rel of SAME) write(path.join(dist, rel), extraDelta && rel === "ui/index.js" ? "// drift\n" : `// ${rel}\n`);
  write(path.join(dir, "dist", "index.js"), "export function createServerAdapter() {}\n");
  const buildHash = hashArtifact(dir);
  write(
    path.join(dir, "build-info.json"),
    JSON.stringify({ adapterType: "kimi_local", baseRelease: RELEASE, sourceCommit: "91e6e7e6c", dirty: false, buildHash, builtAt: "2026-12-08T00:00:00Z" }),
  );
  write(path.join(dir, "package.json"), JSON.stringify({ name: "@solved/paperclip-adapter-kimi-local-override", version: `${RELEASE}-solved.${buildHash}` }));
  if (tamper) write(path.join(dir, "dist", "index.js"), "// changed after build\n");
  return buildHash;
}

/** Minimal fake of routes/adapters.ts: install/override/delete write the same store file the server does. */
function startFakeApi(storePath) {
  const state = { source: "builtin", paused: false, requests: [], events: [], agent: null, failInstall: false };
  const readStore = () => (fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, "utf-8")) : []);
  const writeStore = (records) => fs.writeFileSync(storePath, JSON.stringify(records, null, 2));
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      state.requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      const send = (status, json) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(json));
      };
      const isAdmin = req.headers.authorization === `Bearer ${ADMIN_TOKEN}`;
      if (req.method === "GET" && req.url === "/api/adapters/kimi_local") {
        return send(200, {
          type: "kimi_local",
          source: state.source,
          overriddenBuiltin: state.source === "external",
          overridePaused: state.paused,
          version: state.source === "external" ? "x" : undefined,
        });
      }
      if (req.method === "POST" && req.url === "/api/adapters/install") {
        if (!isAdmin) return send(403, { error: "admin" });
        if (state.failInstall) return send(500, { error: "boom" });
        const records = readStore().filter((r) => r.type !== "kimi_local");
        records.push({ packageName: body.packageName, localPath: body.packageName, version: "x", type: "kimi_local", installedAt: "now" });
        writeStore(records);
        state.source = "external";
        state.paused = false;
        return send(201, { type: "kimi_local", packageName: body.packageName, version: "x" });
      }
      if (req.method === "PATCH" && req.url === "/api/adapters/kimi_local/override") {
        if (!isAdmin) return send(403, { error: "admin" });
        state.paused = Boolean(body.paused);
        return send(200, { type: "kimi_local", paused: state.paused });
      }
      if (req.method === "DELETE" && req.url === "/api/adapters/kimi_local") {
        if (!isAdmin) return send(403, { error: "admin" });
        if (state.source !== "external") return send(403, { error: "builtin" });
        writeStore(readStore().filter((r) => r.type !== "kimi_local"));
        state.source = "builtin";
        state.paused = false;
        return send(200, { type: "kimi_local", removed: true });
      }
      if (req.method === "GET" && req.url.startsWith("/api/heartbeat-runs/")) return send(200, state.events);
      if (req.method === "GET" && req.url.startsWith("/api/agents/")) return state.agent ? send(200, state.agent) : send(404, {});
      return send(404, { error: "not found" });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, state, url: `http://127.0.0.1:${server.address().port}` })));
}

function run(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr, all: stdout + stderr });
    });
  });
}

let tmp;
let api;
let env;
let home;
let hostRoot;
let artifact;
let storePath;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kimi-override-test-"));
  home = path.join(tmp, "paperclip-home");
  hostRoot = path.join(tmp, "host", "paperclipai");
  artifact = path.join(tmp, "artifact");
  storePath = path.join(home, "adapter-plugins.json");
  fs.mkdirSync(home, { recursive: true });
  makeHost(hostRoot);
  api = await startFakeApi(storePath);
  env = {
    PAPERCLIP_HOME: home,
    PAPERCLIP_HOST_ROOT: hostRoot,
    PAPERCLIP_API_URL: api.url,
    PAPERCLIP_BOARD_TOKEN: ADMIN_TOKEN,
    PAPERCLIP_API_KEY: AGENT_TOKEN,
  };
});

afterEach(async () => {
  await new Promise((resolve) => api.server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
});

const mutations = () => api.state.requests.filter((r) => r.method !== "GET");
const ARGS = (cmd, ...rest) => [cmd, "--artifact", artifact, "--skip-import-smoke", ...rest];

describe("plan / dry run", () => {
  it("passes the pre-checks and changes nothing", async () => {
    const hash = makeArtifact(artifact);
    const preexisting = JSON.stringify([{ type: "hermes_local", packageName: "x" }]);
    fs.writeFileSync(storePath, preexisting);
    const res = await run(ARGS("plan"), env);
    expect(res.code, res.all).toBe(0);
    expect(res.stdout).toContain(`build hash ${hash} matches`);
    expect(res.stdout).toContain("compiled adapter == host builtin except index.js, server/execute.js");
    expect(res.stdout).toContain("DRY RUN");
    expect(mutations()).toEqual([]);
    expect(fs.readFileSync(storePath, "utf-8")).toBe(preexisting);
    expect(fs.existsSync(path.join(home, "solved-adapter-overrides"))).toBe(false);
  });

  it("apply without --yes is a dry run", async () => {
    makeArtifact(artifact);
    const res = await run(ARGS("apply"), env);
    expect(res.code, res.all).toBe(0);
    expect(res.stdout).toContain("DRY RUN");
    expect(mutations()).toEqual([]);
    expect(fs.existsSync(storePath)).toBe(false);
  });

  it("refuses when the host runs another release", async () => {
    makeHost(hostRoot, { version: "2026.1101.0" });
    makeArtifact(artifact);
    const res = await run(ARGS("apply", "--yes"), env);
    expect(res.code).toBe(2);
    expect(res.stdout).toContain("paperclipai 2026.1101.0 != build base 2026.1012.0");
    expect(mutations()).toEqual([]);
  });

  it("refuses an artifact changed after build", async () => {
    makeArtifact(artifact, { tamper: true });
    const res = await run(ARGS("apply", "--yes"), env);
    expect(res.code).toBe(2);
    expect(res.stdout).toMatch(/build hash \w+ != recorded/);
    expect(mutations()).toEqual([]);
  });

  it("refuses an adapter build that differs from the builtin beyond the patch", async () => {
    makeArtifact(artifact, { extraDelta: true });
    const res = await run(ARGS("plan"), env);
    expect(res.code).toBe(2);
    expect(res.stdout).toContain("unexpected=[ui/index.js]");
  });

  it("refuses to replace a foreign kimi_local override", async () => {
    makeArtifact(artifact);
    fs.writeFileSync(storePath, JSON.stringify([{ type: "kimi_local", packageName: "someone-else", localPath: "/opt/other" }]));
    const res = await run(ARGS("apply", "--yes"), env);
    expect(res.code).toBe(2);
    expect(res.stdout).toContain("foreign external kimi_local");
    expect(mutations()).toEqual([]);
  });

  it("plans removal once the upstream adapter carries the selector", async () => {
    makeHost(hostRoot, { selector: true });
    makeArtifact(artifact);
    fs.writeFileSync(storePath, JSON.stringify([{ type: "kimi_local", packageName: "p", localPath: path.join(home, "solved-adapter-overrides", "kimi_local", "old") }]));
    const res = await run(ARGS("apply", "--yes"), env);
    expect(res.stdout).toContain("override is not needed");
    expect(res.stdout).toContain("rollback --mode remove --yes");
    expect(api.state.requests.filter((r) => r.method === "POST")).toEqual([]);
  });
});

describe("apply", () => {
  it("backs up the store, installs a copy by local path and records state", async () => {
    const hash = makeArtifact(artifact);
    const before = JSON.stringify([{ type: "hermes_local", packageName: "keep-me" }], null, 2);
    fs.writeFileSync(storePath, before);
    const res = await run(ARGS("apply", "--yes"), env);
    expect(res.code, res.all).toBe(0);
    expect(res.stdout).toContain(`APPLIED ${hash}`);

    const installDir = path.join(home, "solved-adapter-overrides", "kimi_local", hash);
    const install = api.state.requests.find((r) => r.method === "POST");
    expect(install.body).toEqual({ packageName: installDir, isLocalPath: true });
    expect(install.auth).toBe(`Bearer ${ADMIN_TOKEN}`);
    expect(fs.realpathSync(path.join(installDir, "node_modules", "@paperclipai", "adapter-utils"))).toBe(
      fs.realpathSync(path.join(hostRoot, "node_modules", "@paperclipai", "adapter-utils")),
    );

    const state = JSON.parse(fs.readFileSync(path.join(home, "solved-adapter-overrides", "kimi_local", "state.json"), "utf-8"));
    expect(state).toMatchObject({ buildHash: hash, installDir, baseRelease: RELEASE, previousRecord: null });
    expect(fs.readFileSync(path.join(state.backupDir, "adapter-plugins.json"), "utf-8")).toBe(before);
    expect(JSON.parse(fs.readFileSync(storePath, "utf-8")).map((r) => r.type)).toEqual(["hermes_local", "kimi_local"]);
  });

  it("leaves the store alone when the server rejects the install", async () => {
    makeArtifact(artifact);
    api.state.failInstall = true;
    const res = await run(ARGS("apply", "--yes"), env);
    expect(res.code).toBe(2);
    expect(res.stdout).toContain("HTTP 500");
    expect(fs.existsSync(storePath)).toBe(false);
  });

  it("never prints the API tokens", async () => {
    makeArtifact(artifact);
    const outputs = [await run(ARGS("apply", "--yes"), env), await run(["status"], env), await run(["rollback", "--yes"], env)];
    for (const res of outputs) {
      expect(res.all).not.toContain(ADMIN_TOKEN);
      expect(res.all).not.toContain(AGENT_TOKEN);
    }
  });
});

describe("rollback", () => {
  async function applied() {
    makeArtifact(artifact);
    fs.writeFileSync(storePath, JSON.stringify([{ type: "hermes_local", packageName: "keep-me" }]));
    const res = await run(ARGS("apply", "--yes"), env);
    expect(res.code, res.all).toBe(0);
    api.state.requests.length = 0;
  }

  it("dry-runs by default", async () => {
    await applied();
    const res = await run(["rollback"], env);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("DRY RUN");
    expect(mutations()).toEqual([]);
    expect(api.state.source).toBe("external");
  });

  it("remove: DELETE restores the builtin and drops the store record", async () => {
    await applied();
    const res = await run(["rollback", "--yes"], env);
    expect(res.code, res.all).toBe(0);
    expect(mutations().map((r) => r.method)).toEqual(["DELETE"]);
    expect(api.state.source).toBe("builtin");
    expect(JSON.parse(fs.readFileSync(storePath, "utf-8")).map((r) => r.type)).toEqual(["hermes_local"]);
  });

  it("remove is idempotent when nothing is installed", async () => {
    const res = await run(["rollback", "--yes"], env);
    expect(res.code, res.all).toBe(0);
    expect(res.stdout).toContain("no external kimi_local registered");
  });

  it("pause: builtin serves again, then resume re-activates", async () => {
    await applied();
    const res = await run(["rollback", "--mode", "pause", "--yes"], env);
    expect(res.code, res.all).toBe(0);
    expect(res.stdout).toContain("overridePaused=true");
    expect(mutations()[0]).toMatchObject({ method: "PATCH", body: { paused: true } });
    const resumed = await run(["resume", "--yes"], env);
    expect(resumed.code, resumed.all).toBe(0);
    expect(api.state.paused).toBe(false);
  });

  it("restore-file: puts back the exact pre-apply store", async () => {
    makeArtifact(artifact);
    const before = '[\n  {"type": "hermes_local", "packageName": "keep-me"}\n]\n';
    fs.writeFileSync(storePath, before);
    expect((await run(ARGS("apply", "--yes"), env)).code).toBe(0);
    expect(fs.readFileSync(storePath, "utf-8")).not.toBe(before);
    const res = await run(["rollback", "--mode", "restore-file", "--yes"], env);
    expect(res.code, res.all).toBe(0);
    expect(fs.readFileSync(storePath, "utf-8")).toBe(before);
    expect(res.stdout).toContain("restart");
  });

  it("restore-file: removes the store when it did not exist before apply", async () => {
    makeArtifact(artifact);
    expect((await run(ARGS("apply", "--yes"), env)).code).toBe(0);
    expect(fs.existsSync(storePath)).toBe(true);
    const res = await run(["rollback", "--mode", "restore-file", "--yes"], env);
    expect(res.code, res.all).toBe(0);
    expect(fs.existsSync(storePath)).toBe(false);
  });

  it("restore-file: refuses a corrupted backup", async () => {
    makeArtifact(artifact);
    fs.writeFileSync(storePath, "[]");
    expect((await run(ARGS("apply", "--yes"), env)).code).toBe(0);
    const state = JSON.parse(fs.readFileSync(path.join(home, "solved-adapter-overrides", "kimi_local", "state.json"), "utf-8"));
    fs.writeFileSync(path.join(state.backupDir, "adapter-plugins.json"), "[{}]");
    const res = await run(["rollback", "--mode", "restore-file", "--yes"], env);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("does not match its recorded sha256");
  });
});

describe("verify", () => {
  const invoke = (notes) => ({ eventType: "adapter.invoke", payload: { adapterType: "kimi_local", commandNotes: notes, env: { PAPERCLIP_WAKE_REASON: "issue_assigned" } } });

  it("passes when the effort note carries the source suffix", async () => {
    api.state.events = [{ eventType: "run.started" }, invoke(["Set KIMI_MODEL_THINKING_EFFORT=high for model kimi-code/k3.1-pro (source: effortByWakeReason[issue_assigned])."])];
    const res = await run(["verify", "--run", "r1", "--expect-source", "effortByWakeReason[issue_assigned]"], env);
    expect(res.code, res.all).toBe(0);
    expect(res.stdout).toContain("override served the run: effort=high source=effortByWakeReason[issue_assigned]");
    expect(api.state.requests[0].auth).toBe(`Bearer ${ADMIN_TOKEN}`);
  });

  it("fails on the builtin's plain note", async () => {
    api.state.events = [invoke(["Set KIMI_MODEL_THINKING_EFFORT=low for model kimi-code/k3.1-pro."])];
    const res = await run(["verify", "--run", "r1"], env);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("builtin adapter served this run");
  });

  it("after rollback, --expect-no-source accepts the plain note", async () => {
    api.state.events = [invoke(["Set KIMI_MODEL_THINKING_EFFORT=low for model kimi-code/k3.1-pro."])];
    expect((await run(["verify", "--run", "r1", "--expect-no-source"], env)).code).toBe(0);
  });

  it("fails without a kimi_local invoke event", async () => {
    api.state.events = [{ eventType: "adapter.invoke", payload: { adapterType: "claude_local" } }];
    expect((await run(["verify", "--run", "r1"], env)).code).toBe(1);
  });

  it("parses notes", () => {
    expect(readEffortNote({ commandNotes: ["x", "Set KIMI_MODEL_THINKING_EFFORT=medium for model kimi-code/k3.1-pro (source: env)."] })).toMatchObject({
      effort: "medium",
      source: "env",
    });
    expect(readEffortNote({ commandNotes: ["nothing"] })).toBeNull();
  });
});

describe("check-agent", () => {
  it("passes a CLI-lane kimi agent", async () => {
    api.state.agent = {
      name: "SD",
      adapterType: "kimi_local",
      adapterConfig: { engine: "cli", model: "kimi-code/k3.1-pro", env: { KIMI_MODEL_THINKING_EFFORT: { type: "plain", value: "high" } }, effortByWakeReason: { heartbeat_timer: "low" } },
    };
    const res = await run(["check-agent", "--agent", "a1"], env);
    expect(res.code, res.all).toBe(0);
    expect(res.stdout).toContain("KIMI_MODEL_THINKING_EFFORT=high");
  });

  it("fails an agent without engine=cli", async () => {
    api.state.agent = { name: "SD", adapterType: "kimi_local", adapterConfig: { model: "kimi-code/k3.1-pro" } };
    const res = await run(["check-agent", "--agent", "a1"], env);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("pin engine=cli");
  });
});

describe("dist diff", () => {
  it("ignores tests and source maps", () => {
    const a = path.join(tmp, "a");
    const b = path.join(tmp, "b");
    write(path.join(a, "x.js"), "1");
    write(path.join(b, "x.js"), "1");
    write(path.join(b, "x.test.js"), "t");
    write(path.join(b, "x.js.map"), "m");
    expect(diffDist(a, b)).toEqual({ onlyHost: [], onlyBuild: [], changed: [] });
  });
});
