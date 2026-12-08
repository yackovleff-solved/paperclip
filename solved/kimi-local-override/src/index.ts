/**
 * External override of the builtin `kimi_local` adapter.
 *
 * The server loads this package from `~/.paperclip/adapter-plugins.json`
 * (POST /api/adapters/install with isLocalPath) and registers the module it
 * returns under `kimi_local`. The builtin stays registered as the fallback, so
 * PATCH /api/adapters/kimi_local/override {paused:true} or DELETE
 * /api/adapters/kimi_local restores it without a restart.
 *
 * The object mirrors the builtin entry in the server registry
 * (server/src/adapters/registry.ts, `kimiLocalAdapter`) field for field. The
 * only behavioural difference is the bundled adapter build, which carries the
 * per-wake thinking-effort selector (`effortByWakeReason`).
 *
 * `@paperclipai/adapter-utils` is NOT bundled: the installed package links it
 * to the host's own copy, so the adapter and the server share one module
 * instance. The build was compiled against one release; if the host runs a
 * different adapter-utils (an `npm i -g paperclipai` upgrade), the factory
 * throws, the server logs "Failed to dynamically load external adapter;
 * skipping", and the builtin keeps serving kimi_local.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSandboxNpmInstallCommand, type ServerAdapterModule } from "@paperclipai/adapter-utils";
import {
  execute,
  listKimiSkills,
  sessionCodec,
  syncKimiSkills,
  testEnvironment,
} from "@paperclipai/adapter-kimi-local/server";
import {
  agentConfigurationDoc as baseAgentConfigurationDoc,
  models,
  type,
} from "@paperclipai/adapter-kimi-local";

export const OVERRIDE_PACKAGE_NAME = "@solved/paperclip-adapter-kimi-local-override";

export interface OverrideBuildInfo {
  adapterType: string;
  baseRelease: string;
  sourceCommit?: string;
  buildHash?: string;
}

/**
 * Appended to the adapter's own configuration doc so operators editing an
 * agent see the rollout caveats of this override (SOL-19537 verdict notes).
 */
export const OVERRIDE_CONFIGURATION_NOTES = `
Override notes (${OVERRIDE_PACKAGE_NAME}):
- This kimi_local is an external override of the builtin adapter. Pausing it (PATCH /api/adapters/kimi_local/override {"paused": true}) restores the builtin, which ignores effortByWakeReason and effort on K3.1 Pro.
- Effort selection works on the CLI lane only. Pin engine=cli on every agent that relies on effort or effortByWakeReason; the ACP lane never forwards KIMI_MODEL_THINKING_EFFORT.
- A per-issue override is detected as assigneeAdapterOverrides.adapterConfig.effort that differs from the agent's stored adapterConfig.effort. An override equal to the agent's own effort is treated as plain effort: a matching effortByWakeReason entry beats it, and an env KIMI_MODEL_THINKING_EFFORT pin beats it. When an issue must force the agent's own effort, also set effortByWakeReason: {} in the same override (the server merges the override shallowly, so the empty map hides the agent's map for that issue).
- Never put env in an issue override: the shallow merge replaces the whole env object, including KIMI_CODE_HOME and HOME.
`;

function readConfiguredCommand(config: Record<string, unknown>, fallback: string): string {
  const value = typeof config.command === "string" ? config.command.trim() : "";
  return value.length > 0 ? value : fallback;
}

function hasPathSeparator(command: string): boolean {
  return command.includes("/") || command.includes("\\");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** Same as the server registry's buildNpmRuntimeCommandSpec (not exported there). */
export function buildNpmRuntimeCommandSpec(
  config: Record<string, unknown>,
  fallbackCommand: string,
  packageName: string,
) {
  const command = readConfiguredCommand(config, fallbackCommand);
  const canSelfInstall = !hasPathSeparator(command) && command === fallbackCommand;
  const installLine = buildSandboxNpmInstallCommand(packageName);
  return {
    command,
    detectCommand: command,
    installCommand: canSelfInstall
      ? `if ! command -v ${shellQuote(command)} >/dev/null 2>&1; then ${installLine}; fi`
      : null,
  };
}

/**
 * Refuse to load against an adapter-utils release other than the one the
 * bundled adapter was compiled with. A throw here makes the server skip the
 * override and keep the builtin.
 */
export function assertHostCompatible(build: OverrideBuildInfo, hostAdapterUtilsVersion: string | null): void {
  if (build.adapterType !== type) {
    throw new Error(`${OVERRIDE_PACKAGE_NAME}: build is for adapter type "${build.adapterType}", expected "${type}".`);
  }
  if (!hostAdapterUtilsVersion) {
    throw new Error(`${OVERRIDE_PACKAGE_NAME}: cannot read the host @paperclipai/adapter-utils version; refusing to override ${type}.`);
  }
  if (hostAdapterUtilsVersion !== build.baseRelease) {
    throw new Error(
      `${OVERRIDE_PACKAGE_NAME}: built for Paperclip ${build.baseRelease}, but the host runs @paperclipai/adapter-utils ${hostAdapterUtilsVersion}. ` +
        `Rebuild the override for the new release or remove it; the builtin ${type} stays active.`,
    );
  }
}

/** The adapter module, with no host checks. Exported for tests. */
export function buildKimiLocalOverrideAdapter(build: OverrideBuildInfo): ServerAdapterModule {
  const buildLabel = [build.baseRelease, build.sourceCommit?.slice(0, 12), build.buildHash].filter(Boolean).join(" ");
  return {
    type,
    runtimeToolDelivery: "environment",
    execute,
    testEnvironment,
    acp: {
      agentId: "kimi",
      skillsMode: "ephemeral",
      prerequisites: {
        nodeRange: ">=20.0.0",
        packages: ["@moonshot-ai/kimi-code"],
      },
    },
    listSkills: listKimiSkills,
    syncSkills: syncKimiSkills,
    sessionCodec,
    supportsToolRefreshOnResume: true,
    models,
    supportsLocalAgentJwt: true,
    supportsInstructionsBundle: true,
    instructionsPathKey: "instructionsFilePath",
    requiresMaterializedRuntimeSkills: true,
    getRuntimeCommandSpec: (config: Record<string, unknown>) =>
      buildNpmRuntimeCommandSpec(config, "kimi", "@moonshot-ai/kimi-code"),
    agentConfigurationDoc: `${baseAgentConfigurationDoc}${OVERRIDE_CONFIGURATION_NOTES}- Build: ${buildLabel}\n`,
  };
}

function findPackageRoot(fromFile: string): string | null {
  let dir = path.dirname(fromFile);
  for (;;) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Build metadata from this package's own package.json (`paperclipOverride`). */
export function readOwnBuildInfo(): OverrideBuildInfo {
  const root = findPackageRoot(fileURLToPath(import.meta.url));
  const pkg = root ? readJson(path.join(root, "package.json")) : null;
  const meta = (pkg?.paperclipOverride ?? {}) as Partial<OverrideBuildInfo>;
  return {
    adapterType: typeof meta.adapterType === "string" ? meta.adapterType : "",
    baseRelease: typeof meta.baseRelease === "string" ? meta.baseRelease : "",
    sourceCommit: typeof meta.sourceCommit === "string" ? meta.sourceCommit : undefined,
    buildHash: typeof meta.buildHash === "string" ? meta.buildHash : undefined,
  };
}

/** Version of the adapter-utils this module actually resolves (the host's, once installed). */
export function readResolvedAdapterUtilsVersion(): string | null {
  try {
    const entry = fileURLToPath(import.meta.resolve("@paperclipai/adapter-utils"));
    const root = findPackageRoot(entry);
    const version = root ? readJson(path.join(root, "package.json"))?.version : null;
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

/** Entry point the server's plugin loader calls. */
export function createServerAdapter(): ServerAdapterModule {
  const build = readOwnBuildInfo();
  assertHostCompatible(build, readResolvedAdapterUtilsVersion());
  return buildKimiLocalOverrideAdapter(build);
}
