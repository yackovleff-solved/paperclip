#!/usr/bin/env node
// Guarded build / deploy / rollback for the kimi_local external override.
//
//   build                         compile the patched adapter + wrapper into an artifact dir
//   plan        [--artifact DIR]  pre-checks and the action list; changes nothing (default)
//   apply       --artifact DIR    same as plan; with --yes it backs up, installs, post-checks
//   rollback    [--mode M]        M = remove (default, durable) | pause (instant, until restart)
//                                 | restore-file (offline: put back the backed-up store file)
//   resume                        undo a pause
//   status                        state file, store record, live registry entry
//   verify      --run ID          read a run's adapter.invoke notes for the effort source suffix
//   check-agent --agent ID        engine=cli, env pin, effortByWakeReason of one agent
//
// Mutating commands are dry runs unless --yes is passed. The API token is read
// from PAPERCLIP_BOARD_TOKEN (mutations need an instance admin) and is never
// printed. Exit codes: 0 ok, 1 verification failed, 2 a guard refused, 3 usage.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(SCRIPT_DIR, "..");
const PACKAGE_JSON = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, "package.json"), "utf-8"));
const PACKAGE_NAME = PACKAGE_JSON.name;
const ADAPTER_TYPE = PACKAGE_JSON.paperclipOverride.adapterType;
const BASE_RELEASE = PACKAGE_JSON.paperclipOverride.baseRelease;
const KIMI_PACKAGE = "@paperclipai/adapter-kimi-local";
const UTILS_PACKAGE = "@paperclipai/adapter-utils";
// Files of the compiled adapter that the selector patch changes. Every other
// compiled file must be byte-identical to the host's builtin, which proves the
// build base is the release the host runs.
const EXPECTED_DIST_DELTA = ["index.d.ts", "index.js", "server/acp.js", "server/execute.js"];
const REQUIRED_DIST_DELTA = ["index.js", "server/execute.js"];
// Source paths the build branch may change relative to the release tag.
const ALLOWED_SOURCE_PREFIXES = ["packages/adapters/kimi-local/src/", "solved/"];
const SELECTOR_MARKER = "selectKimiThinkingEffort";
const EFFORT_NOTE = /KIMI_MODEL_THINKING_EFFORT=(\S+) for model (\S+)(?: \(source: ([^)]+)\))?/;

class GuardError extends Error {}
class UsageError extends Error {}

// ---------------------------------------------------------------------------
// args / env
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const [command = "plan", ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) throw new UsageError(`unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { command, flags };
}

/** Package root and PAPERCLIP_HOME of the systemd unit that runs the server, if any. */
function serviceDefaults(unit) {
  try {
    const out = execFileSync("systemctl", ["show", unit, "-p", "ExecStart", "-p", "Environment"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const bin = out.match(/ExecStart=\{ path=(\S+)/)?.[1];
    const envLine = out.match(/^Environment=(.*)$/m)?.[1] ?? "";
    const envVar = (name) => envLine.match(new RegExp(`(?:^| )${name}=(\\S+)`))?.[1];
    let hostRoot = null;
    if (bin && fs.existsSync(bin)) {
      let dir = path.dirname(fs.realpathSync(bin));
      while (dir !== path.dirname(dir)) {
        if (readJsonOrNull(path.join(dir, "package.json"))?.name === "paperclipai") {
          hostRoot = dir;
          break;
        }
        dir = path.dirname(dir);
      }
    }
    const home = envVar("PAPERCLIP_HOME") ?? (envVar("HOME") ? path.join(envVar("HOME"), ".paperclip") : null);
    return { hostRoot, paperclipHome: home };
  } catch {
    return { hostRoot: null, paperclipHome: null };
  }
}

function npmGlobalRoot() {
  try {
    const root = execFileSync("npm", ["root", "-g"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (root) return path.join(root, "paperclipai");
  } catch {
    // fall through
  }
  return path.join(os.homedir(), ".npm-global", "lib", "node_modules", "paperclipai");
}

function resolveContext(flags) {
  // Flag > env > the systemd unit running the server > this user's defaults.
  // Agents run with a different HOME and node than the service, so the unit
  // is the reliable source on the host.
  const needService = !(flags["paperclip-home"] ?? process.env.PAPERCLIP_HOME) || !(flags["host-root"] ?? process.env.PAPERCLIP_HOST_ROOT);
  const service = needService && flags.service !== "none" ? serviceDefaults(String(flags.service ?? "solved-paperclip.service")) : {};
  const paperclipHome = path.resolve(
    String(flags["paperclip-home"] ?? process.env.PAPERCLIP_HOME ?? service.paperclipHome ?? path.join(os.homedir(), ".paperclip")),
  );
  const hostRoot = path.resolve(String(flags["host-root"] ?? process.env.PAPERCLIP_HOST_ROOT ?? service.hostRoot ?? npmGlobalRoot()));
  const apiUrl = String(flags["api-url"] ?? process.env.PAPERCLIP_API_URL ?? "").replace(/\/+$/, "");
  const overridesDir = path.join(paperclipHome, "solved-adapter-overrides", ADAPTER_TYPE);
  return {
    flags,
    yes: flags.yes === true,
    paperclipHome,
    hostRoot,
    hostScope: path.join(hostRoot, "node_modules", "@paperclipai"),
    storePath: path.join(paperclipHome, "adapter-plugins.json"),
    overridesDir,
    statePath: path.join(overridesDir, "state.json"),
    apiUrl,
    adminToken: process.env.PAPERCLIP_BOARD_TOKEN ?? "",
    readToken: process.env.PAPERCLIP_BOARD_TOKEN || process.env.PAPERCLIP_API_KEY || "",
  };
}

// ---------------------------------------------------------------------------
// output
// ---------------------------------------------------------------------------

function line(tag, message) {
  process.stdout.write(`[${tag}] ${message}\n`);
}

function header(title) {
  process.stdout.write(`\n== ${title}\n`);
}

class Checks {
  constructor() {
    this.failed = [];
  }
  ok(message) {
    line("ok", message);
  }
  info(message) {
    line("info", message);
  }
  fail(message) {
    this.failed.push(message);
    line("FAIL", message);
  }
}

// ---------------------------------------------------------------------------
// files
// ---------------------------------------------------------------------------

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}

function readJsonOrNull(file) {
  try {
    return readJson(file);
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Relative paths of regular files under dir, sorted; symlinks are skipped. */
function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

/** Hash of the artifact content; package.json and build-info.json carry the hash, so they are excluded. */
function hashArtifact(dir) {
  const hash = crypto.createHash("sha256");
  for (const rel of listFiles(dir)) {
    if (rel === "package.json" || rel === "build-info.json") continue;
    if (rel.startsWith("node_modules/") && !rel.startsWith(`node_modules/${KIMI_PACKAGE}/`)) continue;
    hash.update(rel);
    hash.update("\0");
    hash.update(fs.readFileSync(path.join(dir, rel)));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

const isCompiledFile = (rel) => (rel.endsWith(".js") || rel.endsWith(".d.ts")) && !/\.test\.(js|d\.ts)$/.test(rel);

/** Compare compiled .js/.d.ts (tests excluded) of two dist trees. */
function diffDist(hostDist, buildDist) {
  const host = new Set(listFiles(hostDist).filter(isCompiledFile));
  const build = new Set(listFiles(buildDist).filter(isCompiledFile));
  const onlyHost = [...host].filter((rel) => !build.has(rel));
  const onlyBuild = [...build].filter((rel) => !host.has(rel));
  const changed = [...host]
    .filter((rel) => build.has(rel))
    .filter((rel) => !fs.readFileSync(path.join(hostDist, rel)).equals(fs.readFileSync(path.join(buildDist, rel))));
  return { onlyHost, onlyBuild, changed: changed.sort() };
}

function copyTree(src, dest, filter = () => true) {
  fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true, filter: (from) => filter(from) });
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

// ---------------------------------------------------------------------------
// host / store / api
// ---------------------------------------------------------------------------

function hostVersions(ctx) {
  const read = (dir) => readJsonOrNull(path.join(dir, "package.json"))?.version ?? null;
  return {
    paperclipai: read(ctx.hostRoot),
    kimi: read(path.join(ctx.hostScope, "adapter-kimi-local")),
    utils: read(path.join(ctx.hostScope, "adapter-utils")),
  };
}

function hostHasSelector(ctx) {
  try {
    return fs.readFileSync(path.join(ctx.hostScope, "adapter-kimi-local", "dist", "index.js"), "utf-8").includes(SELECTOR_MARKER);
  } catch {
    return false;
  }
}

function readStore(ctx) {
  if (!fs.existsSync(ctx.storePath)) return { exists: false, records: [] };
  const parsed = readJson(ctx.storePath);
  return { exists: true, records: Array.isArray(parsed) ? parsed : [] };
}

function isOurRecord(ctx, record) {
  return Boolean(record?.localPath) && path.resolve(record.localPath).startsWith(ctx.overridesDir + path.sep);
}

async function api(ctx, method, route, body, { admin = false } = {}) {
  if (!ctx.apiUrl) throw new GuardError("PAPERCLIP_API_URL is not set");
  const token = admin ? ctx.adminToken : ctx.readToken;
  if (!token) throw new GuardError(admin ? "PAPERCLIP_BOARD_TOKEN is not set (instance admin needed)" : "no API token set");
  const res = await fetch(`${ctx.apiUrl}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, json, text: text.slice(0, 500) };
}

function describeAdapter(info) {
  if (!info) return "not registered";
  const parts = [`source=${info.source}`];
  if (info.overridePaused !== undefined) parts.push(`overridePaused=${info.overridePaused}`);
  if (info.version) parts.push(`version=${info.version}`);
  if (info.isLocalPath) parts.push("localPath");
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------

function git(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf-8" }).trim();
}

function kimiPublishManifest(version) {
  // Mirrors the published @paperclipai/adapter-kimi-local manifest (dist exports).
  const entry = (sub) => ({ types: `./dist/${sub}.d.ts`, import: `./dist/${sub}.js` });
  return {
    name: KIMI_PACKAGE,
    version,
    license: "MIT",
    type: "module",
    exports: {
      ".": entry("index"),
      "./server": entry("server/index"),
      "./ui": entry("ui/index"),
      "./cli": entry("cli/index"),
    },
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
  };
}

function build(ctx) {
  const repo = git(PACKAGE_DIR, ["rev-parse", "--show-toplevel"]);
  const tsc = path.resolve(String(ctx.flags.tsc ?? path.join(repo, "node_modules", ".bin", "tsc")));
  const outRoot = path.resolve(String(ctx.flags.out ?? path.join(PACKAGE_DIR, "out")));
  const releaseTag = `v${BASE_RELEASE}`;
  const checks = new Checks();

  header("source");
  const sourceCommit = git(repo, ["rev-parse", "HEAD"]);
  checks.info(`repo ${repo} @ ${sourceCommit}`);
  const dirty = git(repo, ["status", "--porcelain", "--", "packages", "solved/kimi-local-override/src", "solved/kimi-local-override/package.json"]);
  if (dirty && ctx.flags["allow-dirty"] !== true) checks.fail(`uncommitted changes in build inputs:\n${dirty}`);
  else if (dirty) checks.info("building a dirty tree (--allow-dirty); the artifact records dirty=true");
  else checks.ok("build inputs are committed");
  try {
    git(repo, ["merge-base", "--is-ancestor", releaseTag, "HEAD"]);
    checks.ok(`HEAD descends from ${releaseTag}`);
  } catch {
    checks.fail(`HEAD does not descend from ${releaseTag} (fetch tags, or this branch is not based on the host release)`);
  }
  let touched = [];
  try {
    touched = git(repo, ["diff", "--name-only", releaseTag, "HEAD"]).split("\n").filter(Boolean);
  } catch {
    // reported above
  }
  const foreign = touched.filter((rel) => !ALLOWED_SOURCE_PREFIXES.some((prefix) => rel.startsWith(prefix)));
  if (foreign.length > 0) checks.fail(`files outside the kimi-local adapter differ from ${releaseTag}: ${foreign.join(", ")}`);
  else checks.ok(`only kimi-local src (and solved/) differ from ${releaseTag} (${touched.length} file(s))`);
  if (checks.failed.length > 0) throw new GuardError("build refused");

  header("compile");
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "kimi-override-build-"));
  try {
    const kimiOut = path.join(staging, "node_modules", KIMI_PACKAGE);
    execFileSync(tsc, ["-p", path.join(repo, "packages/adapters/kimi-local"), "--outDir", path.join(staging, "kimi-dist")], { stdio: "inherit" });
    copyTree(path.join(staging, "kimi-dist"), path.join(kimiOut, "dist"), (from) => !/\.test\.(js|d\.ts)(\.map)?$/.test(from));
    fs.rmSync(path.join(staging, "kimi-dist"), { recursive: true, force: true });
    writeJson(path.join(kimiOut, "package.json"), kimiPublishManifest(BASE_RELEASE));
    execFileSync(tsc, ["-p", PACKAGE_DIR, "--outDir", path.join(staging, "dist")], { stdio: "inherit" });
    checks.ok("tsc: adapter + wrapper compiled");

    const buildHash = hashArtifact(staging);
    const buildInfo = {
      package: PACKAGE_NAME,
      adapterType: ADAPTER_TYPE,
      baseRelease: BASE_RELEASE,
      sourceCommit,
      dirty: Boolean(dirty),
      buildHash,
      builtAt: new Date().toISOString(),
    };
    writeJson(path.join(staging, "build-info.json"), buildInfo);
    writeJson(path.join(staging, "package.json"), {
      name: PACKAGE_NAME,
      version: `${BASE_RELEASE}-solved.${buildHash}`,
      private: true,
      type: "module",
      exports: { ".": "./dist/index.js" },
      paperclipOverride: { adapterType: ADAPTER_TYPE, baseRelease: BASE_RELEASE, sourceCommit, buildHash },
    });
    const artifact = path.join(outRoot, `kimi-local-override-${buildHash}`);
    fs.rmSync(artifact, { recursive: true, force: true });
    fs.mkdirSync(outRoot, { recursive: true });
    copyTree(staging, artifact);
    checks.ok(`artifact ${artifact}`);
    checks.info(`buildHash ${buildHash}`);
    return artifact;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// plan (pre-checks)
// ---------------------------------------------------------------------------

function linkHostDeps(ctx, dir) {
  const scope = path.join(dir, "node_modules", "@paperclipai");
  fs.mkdirSync(scope, { recursive: true });
  const utilsLink = path.join(scope, "adapter-utils");
  fs.rmSync(utilsLink, { force: true, recursive: true });
  fs.symlinkSync(path.join(ctx.hostScope, "adapter-utils"), utilsLink);
  const picocolors = path.join(ctx.hostRoot, "node_modules", "picocolors");
  const picoLink = path.join(dir, "node_modules", "picocolors");
  fs.rmSync(picoLink, { force: true, recursive: true });
  fs.symlinkSync(picocolors, picoLink);
}

function importSmoke(ctx, artifact) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kimi-override-smoke-"));
  try {
    const dir = path.join(tmp, "pkg");
    copyTree(artifact, dir);
    linkHostDeps(ctx, dir);
    const probe = `
      const mod = await import(${JSON.stringify(path.join(dir, "dist", "index.js"))});
      if (typeof mod.createServerAdapter !== "function") throw new Error("no createServerAdapter export");
      const adapter = mod.createServerAdapter();
      const kimi = await import(${JSON.stringify(path.join(dir, "node_modules", KIMI_PACKAGE, "dist", "index.js"))});
      console.log(JSON.stringify({
        type: adapter.type,
        execute: typeof adapter.execute,
        selector: typeof kimi.${SELECTOR_MARKER},
        k31: kimi.modelSupportsEffort("kimi-code/k3.1-pro"),
      }));`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return JSON.parse(out.trim().split("\n").pop());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function preChecks(ctx, { artifact, requireApi }) {
  const checks = new Checks();
  const result = { checks, upstreamLanded: false, currentRecord: null, adapterInfo: null, buildInfo: null };

  header("host");
  const versions = hostVersions(ctx);
  checks.info(`host root ${ctx.hostRoot}; PAPERCLIP_HOME ${ctx.paperclipHome}`);
  for (const [label, version] of [
    ["paperclipai", versions.paperclipai],
    [KIMI_PACKAGE, versions.kimi],
    [UTILS_PACKAGE, versions.utils],
  ]) {
    if (version === BASE_RELEASE) checks.ok(`${label} ${version} == build base ${BASE_RELEASE}`);
    else checks.fail(`${label} ${version ?? "(missing)"} != build base ${BASE_RELEASE}: rebuild the override for this release or remove it`);
  }
  result.upstreamLanded = hostHasSelector(ctx);
  if (result.upstreamLanded) checks.info(`builtin ${KIMI_PACKAGE} already exports ${SELECTOR_MARKER}: the override is not needed`);
  else checks.ok(`builtin ${KIMI_PACKAGE} has no ${SELECTOR_MARKER}: override still needed`);

  if (artifact) {
    header("artifact");
    const buildInfo = readJsonOrNull(path.join(artifact, "build-info.json"));
    result.buildInfo = buildInfo;
    if (!buildInfo) {
      checks.fail(`no build-info.json in ${artifact}`);
    } else {
      checks.info(`${artifact}`);
      checks.info(`source ${buildInfo.sourceCommit}${buildInfo.dirty ? " (dirty)" : ""}, base ${buildInfo.baseRelease}, built ${buildInfo.builtAt}`);
      const actual = hashArtifact(artifact);
      if (actual === buildInfo.buildHash) checks.ok(`build hash ${actual} matches the recorded hash`);
      else checks.fail(`build hash ${actual} != recorded ${buildInfo.buildHash}: artifact changed after build`);
      if (buildInfo.dirty) checks.fail("artifact was built from a dirty tree; rebuild from a commit");
      if (buildInfo.baseRelease !== BASE_RELEASE) checks.fail(`artifact base ${buildInfo.baseRelease} != ${BASE_RELEASE}`);
    }
    const delta = diffDist(path.join(ctx.hostScope, "adapter-kimi-local", "dist"), path.join(artifact, "node_modules", KIMI_PACKAGE, "dist"));
    const unexpected = delta.changed.filter((rel) => !EXPECTED_DIST_DELTA.includes(rel));
    const missing = REQUIRED_DIST_DELTA.filter((rel) => !delta.changed.includes(rel));
    if (delta.onlyHost.length || delta.onlyBuild.length || unexpected.length) {
      checks.fail(
        `compiled adapter differs from the host builtin beyond the patch: only-host=[${delta.onlyHost}] only-build=[${delta.onlyBuild}] unexpected=[${unexpected}]`,
      );
    } else if (missing.length) {
      checks.fail(`compiled adapter lacks the patch (unchanged: ${missing.join(", ")})`);
    } else {
      checks.ok(`compiled adapter == host builtin except ${delta.changed.join(", ")}`);
    }
    if (ctx.flags["skip-import-smoke"] === true) {
      checks.info("import smoke skipped (--skip-import-smoke)");
    } else {
      try {
        const smoke = importSmoke(ctx, artifact);
        if (smoke.type === ADAPTER_TYPE && smoke.execute === "function" && smoke.selector === "function" && smoke.k31) {
          checks.ok(`import smoke against host ${UTILS_PACKAGE}: createServerAdapter() -> ${smoke.type}, selector present, k3.1-pro effort-capable`);
        } else {
          checks.fail(`import smoke returned ${JSON.stringify(smoke)}`);
        }
      } catch (err) {
        const text = String(err.stderr || err.message);
        const reason = text.split("\n").find((l) => /Error/.test(l)) ?? text.trim().split("\n")[0];
        checks.fail(`import smoke failed: ${reason.trim()}`);
      }
    }
  }

  header("store");
  const store = readStore(ctx);
  checks.info(`${ctx.storePath}: ${store.exists ? `${store.records.length} record(s): ${store.records.map((r) => r.type).join(", ") || "-"}` : "absent"}`);
  result.currentRecord = store.records.find((r) => r.type === ADAPTER_TYPE) ?? null;
  if (!result.currentRecord) checks.ok(`no external ${ADAPTER_TYPE} record`);
  else if (isOurRecord(ctx, result.currentRecord)) checks.info(`our ${ADAPTER_TYPE} override is recorded: ${result.currentRecord.localPath}`);
  else if (ctx.flags["replace-foreign"] === true) checks.info(`foreign ${ADAPTER_TYPE} record ${result.currentRecord.packageName} will be replaced (--replace-foreign)`);
  else checks.fail(`a foreign external ${ADAPTER_TYPE} is installed (${result.currentRecord.packageName}); pass --replace-foreign to replace it`);

  header("api");
  if (!ctx.apiUrl || !ctx.readToken) {
    if (requireApi) checks.fail("PAPERCLIP_API_URL / token not set");
    else checks.info("API not configured: live registry check skipped");
  } else {
    try {
      const res = await api(ctx, "GET", `/api/adapters/${ADAPTER_TYPE}`);
      if (res.ok) {
        result.adapterInfo = res.json;
        checks.ok(`GET /api/adapters/${ADAPTER_TYPE}: ${describeAdapter(res.json)}`);
      } else if (res.status === 403 && !ctx.adminToken && !requireApi) {
        checks.info(`GET /api/adapters/${ADAPTER_TYPE} -> 403: the adapter routes need an instance admin (PAPERCLIP_BOARD_TOKEN); live check skipped in the dry run`);
      } else {
        checks.fail(`GET /api/adapters/${ADAPTER_TYPE} -> HTTP ${res.status}`);
      }
    } catch (err) {
      checks.fail(`API unreachable: ${err.message}`);
    }
    if (requireApi && !ctx.adminToken) checks.fail("PAPERCLIP_BOARD_TOKEN is not set (instance admin needed for install/override)");
  }
  return result;
}

function installDirFor(ctx, buildInfo) {
  return path.join(ctx.overridesDir, buildInfo.buildHash);
}

async function plan(ctx, { applying }) {
  const artifact = ctx.flags.artifact ? path.resolve(String(ctx.flags.artifact)) : null;
  if (!artifact && !applying) line("info", "no --artifact: checking host and store only");
  if (!artifact && applying) throw new UsageError("apply needs --artifact DIR");
  const pre = await preChecks(ctx, { artifact, requireApi: applying && ctx.yes });

  header("plan");
  if (pre.upstreamLanded) {
    line("plan", pre.currentRecord ? `remove the override: node ${path.relative(process.cwd(), fileURLToPath(import.meta.url))} rollback --mode remove --yes` : "nothing to do");
  } else if (artifact && pre.buildInfo) {
    const installDir = installDirFor(ctx, pre.buildInfo);
    line("plan", `1. back up ${ctx.storePath} -> ${path.join(ctx.overridesDir, "backups", "<timestamp>")}`);
    line("plan", `2. copy artifact -> ${installDir}; link ${UTILS_PACKAGE} and picocolors to the host copies`);
    line("plan", `3. POST /api/adapters/install {"packageName":"${installDir}","isLocalPath":true}`);
    line("plan", `4. post-check: GET /api/adapters/${ADAPTER_TYPE} source=external overridePaused=false; store record localPath=${installDir}`);
    line("plan", `5. write ${ctx.statePath}`);
    line("plan", "6. after the next Kimi run: verify --run <runId> (expects '(source: ...)' in the effort note)");
    line("plan", "rollback: rollback --yes (DELETE, durable) | rollback --mode pause --yes (instant, lost on restart) | rollback --mode restore-file --yes (offline, then restart)");
  }
  if (pre.checks.failed.length > 0) {
    line("result", `REFUSED: ${pre.checks.failed.length} check(s) failed`);
    throw new GuardError("pre-checks failed");
  }
  line("result", applying && ctx.yes ? "pre-checks passed" : "DRY RUN: pre-checks passed, nothing changed (add --yes to apply)");
  return pre;
}

// ---------------------------------------------------------------------------
// apply / rollback
// ---------------------------------------------------------------------------

function backupStore(ctx) {
  const dir = path.join(ctx.overridesDir, "backups", timestamp());
  fs.mkdirSync(dir, { recursive: true });
  const existed = fs.existsSync(ctx.storePath);
  if (existed) fs.copyFileSync(ctx.storePath, path.join(dir, "adapter-plugins.json"));
  writeJson(path.join(dir, "backup-info.json"), {
    storePath: ctx.storePath,
    existed,
    sha256: existed ? sha256(fs.readFileSync(ctx.storePath)) : null,
    takenAt: new Date().toISOString(),
  });
  return { dir, existed };
}

async function apply(ctx) {
  const pre = await plan(ctx, { applying: true });
  if (!ctx.yes) return;
  if (pre.upstreamLanded) {
    line("result", "upstream adapter already has the selector; not installing");
    return;
  }
  const artifact = path.resolve(String(ctx.flags.artifact));
  const installDir = installDirFor(ctx, pre.buildInfo);

  header("apply");
  const backup = backupStore(ctx);
  line("ok", `backup ${backup.dir} (store ${backup.existed ? "copied" : "was absent"})`);
  if (!fs.existsSync(installDir)) copyTree(artifact, installDir);
  linkHostDeps(ctx, installDir);
  if (hashArtifact(installDir) !== pre.buildInfo.buildHash) throw new GuardError(`installed copy hash mismatch in ${installDir}`);
  line("ok", `installed files ${installDir}`);

  const res = await api(ctx, "POST", "/api/adapters/install", { packageName: installDir, isLocalPath: true }, { admin: true });
  if (!res.ok) {
    line("FAIL", `POST /api/adapters/install -> HTTP ${res.status} ${res.text}`);
    line("info", "the server did not register the override; the store backup is untouched");
    throw new GuardError("install failed");
  }
  line("ok", `POST /api/adapters/install -> ${res.status} type=${res.json?.type} version=${res.json?.version}`);

  const state = {
    appliedAt: new Date().toISOString(),
    buildHash: pre.buildInfo.buildHash,
    sourceCommit: pre.buildInfo.sourceCommit,
    baseRelease: BASE_RELEASE,
    installDir,
    backupDir: backup.dir,
    previousRecord: pre.currentRecord,
  };
  writeJson(ctx.statePath, state);

  const post = await postCheckInstalled(ctx, installDir);
  if (!post) {
    line("FAIL", "post-check failed: rolling back (DELETE)");
    await rollback({ ...ctx, flags: { ...ctx.flags, mode: "remove" } });
    throw new GuardError("post-check failed, rolled back");
  }
  line("result", `APPLIED ${pre.buildInfo.buildHash}; next: verify --run <id of the next kimi_local run>`);
}

async function postCheckInstalled(ctx, installDir) {
  const res = await api(ctx, "GET", `/api/adapters/${ADAPTER_TYPE}`);
  const info = res.json;
  const record = readStore(ctx).records.find((r) => r.type === ADAPTER_TYPE);
  const good =
    res.ok &&
    info?.source === "external" &&
    info?.overridePaused !== true &&
    record?.localPath &&
    path.resolve(record.localPath) === installDir;
  line(good ? "ok" : "FAIL", `post-check: ${describeAdapter(info)}; store localPath=${record?.localPath ?? "-"}`);
  return good;
}

async function rollback(ctx) {
  const mode = String(ctx.flags.mode ?? "remove");
  const state = readJsonOrNull(ctx.statePath);
  header(`rollback (${mode})`);
  if (!["remove", "pause", "restore-file"].includes(mode)) throw new UsageError(`unknown --mode ${mode}`);
  if (!ctx.yes) {
    if (mode === "remove") line("plan", `DELETE /api/adapters/${ADAPTER_TYPE}: builtin restored now, store record removed (durable)`);
    if (mode === "pause") line("plan", `PATCH /api/adapters/${ADAPTER_TYPE}/override {"paused":true}: builtin restored now; NOT persisted, a restart re-activates the override`);
    if (mode === "restore-file") {
      line("plan", `restore ${ctx.storePath} from ${state?.backupDir ?? "(no state.json: pass --backup DIR)"}; takes effect on the next server restart`);
    }
    line("result", "DRY RUN: nothing changed (add --yes)");
    return;
  }
  if (mode === "pause") {
    const res = await api(ctx, "PATCH", `/api/adapters/${ADAPTER_TYPE}/override`, { paused: true }, { admin: true });
    if (!res.ok) throw new GuardError(`PATCH override -> HTTP ${res.status} ${res.text}`);
    const info = (await api(ctx, "GET", `/api/adapters/${ADAPTER_TYPE}`)).json;
    if (info?.overridePaused !== true) throw new GuardError(`still active: ${describeAdapter(info)}`);
    line("ok", `paused: ${describeAdapter(info)} (builtin serves new runs; re-run with --mode remove to make it survive a restart)`);
    return;
  }
  if (mode === "remove") {
    const res = await api(ctx, "DELETE", `/api/adapters/${ADAPTER_TYPE}`, undefined, { admin: true });
    if (!res.ok && res.status !== 403 && res.status !== 404) throw new GuardError(`DELETE -> HTTP ${res.status} ${res.text}`);
    if (!res.ok) line("info", `DELETE -> HTTP ${res.status}: no external ${ADAPTER_TYPE} registered`);
    const info = (await api(ctx, "GET", `/api/adapters/${ADAPTER_TYPE}`)).json;
    const record = readStore(ctx).records.find((r) => r.type === ADAPTER_TYPE);
    if (info?.source !== "builtin" || record) throw new GuardError(`not rolled back: ${describeAdapter(info)}; store record ${record ? "present" : "absent"}`);
    line("ok", `removed: ${describeAdapter(info)}; no ${ADAPTER_TYPE} record in the store`);
    return;
  }
  const backupDir = path.resolve(String(ctx.flags.backup ?? state?.backupDir ?? ""));
  const info = readJsonOrNull(path.join(backupDir, "backup-info.json"));
  if (!info) throw new GuardError(`no backup-info.json in ${backupDir}`);
  if (info.existed) {
    const saved = fs.readFileSync(path.join(backupDir, "adapter-plugins.json"));
    if (sha256(saved) !== info.sha256) throw new GuardError("backup file does not match its recorded sha256");
    fs.writeFileSync(ctx.storePath, saved);
    line("ok", `restored ${ctx.storePath} from ${backupDir}`);
  } else {
    fs.rmSync(ctx.storePath, { force: true });
    line("ok", `removed ${ctx.storePath} (it did not exist before apply)`);
  }
  line("info", "the running server keeps its in-memory registry: restart it (or also run --mode pause) for this to take effect");
}

async function resume(ctx) {
  header("resume");
  if (!ctx.yes) {
    line("plan", `PATCH /api/adapters/${ADAPTER_TYPE}/override {"paused":false}`);
    line("result", "DRY RUN: nothing changed (add --yes)");
    return;
  }
  const res = await api(ctx, "PATCH", `/api/adapters/${ADAPTER_TYPE}/override`, { paused: false }, { admin: true });
  if (!res.ok) throw new GuardError(`PATCH override -> HTTP ${res.status} ${res.text}`);
  line("ok", describeAdapter((await api(ctx, "GET", `/api/adapters/${ADAPTER_TYPE}`)).json));
}

async function status(ctx) {
  header("status");
  const state = readJsonOrNull(ctx.statePath);
  line("info", state ? `state: ${state.buildHash} from ${state.sourceCommit} applied ${state.appliedAt}` : `no ${ctx.statePath}`);
  const record = readStore(ctx).records.find((r) => r.type === ADAPTER_TYPE);
  line("info", record ? `store: ${record.packageName} localPath=${record.localPath ?? "-"} version=${record.version ?? "-"}` : `store: no ${ADAPTER_TYPE} record`);
  if (ctx.apiUrl && ctx.readToken) {
    const res = await api(ctx, "GET", `/api/adapters/${ADAPTER_TYPE}`);
    line("info", `live: ${res.ok ? describeAdapter(res.json) : `HTTP ${res.status}`}`);
  }
}

// ---------------------------------------------------------------------------
// verify / check-agent
// ---------------------------------------------------------------------------

/** Pull the effort note out of an adapter.invoke payload. */
function readEffortNote(payload) {
  const notes = Array.isArray(payload?.commandNotes) ? payload.commandNotes : [];
  for (const note of notes) {
    const match = typeof note === "string" ? note.match(EFFORT_NOTE) : null;
    if (match) return { note, effort: match[1], model: match[2], source: match[3] ?? null };
  }
  return null;
}

async function verify(ctx) {
  const runId = ctx.flags.run;
  if (typeof runId !== "string") throw new UsageError("verify needs --run RUN_ID");
  header(`verify run ${runId}`);
  const res = await api(ctx, "GET", `/api/heartbeat-runs/${runId}/events`);
  if (!res.ok) throw new GuardError(`GET events -> HTTP ${res.status}`);
  const events = Array.isArray(res.json) ? res.json : (res.json?.events ?? []);
  const invoke = events.find((e) => e.eventType === "adapter.invoke" && e.payload?.adapterType === ADAPTER_TYPE);
  if (!invoke) {
    line("FAIL", `no ${ADAPTER_TYPE} adapter.invoke event in run ${runId}`);
    return 1;
  }
  const wake = invoke.payload?.env?.PAPERCLIP_WAKE_REASON ?? invoke.payload?.context?.wakeReason ?? "-";
  const found = readEffortNote(invoke.payload);
  line("info", `wakeReason=${wake}`);
  if (!found) {
    line("FAIL", "no KIMI_MODEL_THINKING_EFFORT note: effort was not forwarded (ACP lane, or a model without support_efforts)");
    return 1;
  }
  line("info", `note: ${found.note}`);
  const expectSource = ctx.flags["expect-source"];
  if (ctx.flags["expect-no-source"] === true) {
    if (found.source) {
      line("FAIL", `source suffix present (${found.source}): the override is still serving runs`);
      return 1;
    }
    line("ok", "plain note without a source suffix: the builtin served this run");
    return 0;
  }
  if (!found.source) {
    line("FAIL", "no '(source: ...)' suffix: the builtin adapter served this run, not the override");
    return 1;
  }
  if (typeof expectSource === "string" && found.source !== expectSource) {
    line("FAIL", `source ${found.source} != expected ${expectSource}`);
    return 1;
  }
  line("ok", `override served the run: effort=${found.effort} source=${found.source}`);
  return 0;
}

async function checkAgent(ctx) {
  const agentId = ctx.flags.agent;
  if (typeof agentId !== "string") throw new UsageError("check-agent needs --agent AGENT_ID");
  header(`agent ${agentId}`);
  const res = await api(ctx, "GET", `/api/agents/${agentId}`);
  if (!res.ok) throw new GuardError(`GET agent -> HTTP ${res.status}`);
  const agent = res.json ?? {};
  const config = agent.adapterConfig ?? {};
  const checks = new Checks();
  checks.info(`${agent.name ?? agentId}: adapterType=${agent.adapterType} model=${config.model ?? "-"}`);
  if (agent.adapterType !== ADAPTER_TYPE) checks.fail(`adapterType is ${agent.adapterType}, not ${ADAPTER_TYPE} (agent is on another lane)`);
  if (config.engine === "cli") checks.ok("engine=cli (effort is forwarded on the CLI lane only)");
  else checks.fail(`engine=${config.engine ?? "(unset -> ACP default)"}: effort and effortByWakeReason have no effect; pin engine=cli`);
  const rawPin = config.env?.KIMI_MODEL_THINKING_EFFORT;
  const pin = typeof rawPin === "object" && rawPin !== null ? rawPin.value : rawPin;
  checks.info(`env KIMI_MODEL_THINKING_EFFORT=${pin ?? "(unset)"} (unmatched wakes use this)`);
  if (pin && pin !== "high") checks.info(`pin is "${pin}", not "high": implementation wakes will run at ${pin}`);
  const byWake = config.effortByWakeReason;
  if (byWake && typeof byWake === "object") checks.info(`effortByWakeReason ${JSON.stringify(byWake)}`);
  else checks.info("no effortByWakeReason: the override changes nothing for this agent");
  return checks.failed.length > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main(argv) {
  const { command, flags } = parseArgs(argv);
  const ctx = resolveContext(flags);
  switch (command) {
    case "build":
      build(ctx);
      return 0;
    case "plan":
      await plan(ctx, { applying: false });
      return 0;
    case "apply":
      await apply(ctx);
      return 0;
    case "rollback":
      await rollback(ctx);
      return 0;
    case "resume":
      await resume(ctx);
      return 0;
    case "status":
      await status(ctx);
      return 0;
    case "verify":
      return verify(ctx);
    case "check-agent":
      return checkAgent(ctx);
    default:
      throw new UsageError(`unknown command ${command}`);
  }
}

export { diffDist, hashArtifact, readEffortNote };

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      if (err instanceof GuardError) {
        process.stderr.write(`refused: ${err.message}\n`);
        process.exit(2);
      }
      if (err instanceof UsageError) {
        process.stderr.write(`usage: ${err.message}\n`);
        process.exit(3);
      }
      process.stderr.write(`${err.stack ?? err}\n`);
      process.exit(2);
    },
  );
}
