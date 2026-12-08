import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateAdapterLoginCapability } from "@paperclipai/adapter-utils";
import * as kimiServer from "@paperclipai/adapter-kimi-local/server";
import * as kimiRoot from "@paperclipai/adapter-kimi-local";
import {
  OVERRIDE_CONFIGURATION_NOTES,
  assertHostCompatible,
  buildKimiLocalOverrideAdapter,
  createServerAdapter,
  readOwnBuildInfo,
  readResolvedAdapterUtilsVersion,
} from "./index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const BUILD = { adapterType: "kimi_local", baseRelease: "2026.1012.0", sourceCommit: "91e6e7e6c0ffee00", buildHash: "abc123" };

/** Top-level keys of the builtin kimi_local entry in the server registry source. */
function builtinRegistryKeys(): string[] {
  const source = fs.readFileSync(path.join(REPO_ROOT, "server/src/adapters/registry.ts"), "utf-8");
  const start = source.indexOf("const kimiLocalAdapter: ServerAdapterModule = {");
  expect(start).toBeGreaterThan(-1);
  const body = source.slice(start, source.indexOf("\n};\n", start));
  return [...body.matchAll(/^ {2}([A-Za-z]+):/gm)].map((m) => m[1]);
}

/** What server/src/adapters/plugin-loader.ts validateAdapterModule() checks. */
function loaderValidate(mod: Record<string, unknown>) {
  expect(typeof mod.createServerAdapter).toBe("function");
  const adapter = (mod.createServerAdapter as () => { type?: string })();
  expect(adapter?.type).toBeTruthy();
  validateAdapterLoginCapability(adapter);
  return adapter;
}

describe("kimi_local override registration", () => {
  it("registers under kimi_local with the patched adapter", () => {
    const adapter = buildKimiLocalOverrideAdapter(BUILD);
    expect(adapter.type).toBe("kimi_local");
    expect(adapter.execute).toBe(kimiServer.execute);
    expect(adapter.testEnvironment).toBe(kimiServer.testEnvironment);
    expect(adapter.sessionCodec).toBe(kimiServer.sessionCodec);
    expect(adapter.models).toBe(kimiRoot.models);
    expect(typeof (kimiRoot as Record<string, unknown>).selectKimiThinkingEffort).toBe("function");
  });

  it("mirrors every field of the builtin registry entry except host-filled sessionManagement", () => {
    const adapter = buildKimiLocalOverrideAdapter(BUILD) as unknown as Record<string, unknown>;
    const builtin = builtinRegistryKeys();
    expect(builtin).toContain("execute");
    const expected = builtin.filter((key) => key !== "sessionManagement").sort();
    expect(Object.keys(adapter).sort()).toEqual(expected);
    expect(adapter.runtimeToolDelivery).toBe("environment");
    expect(adapter.instructionsPathKey).toBe("instructionsFilePath");
    expect(adapter.acp).toEqual({
      agentId: "kimi",
      skillsMode: "ephemeral",
      prerequisites: { nodeRange: ">=20.0.0", packages: ["@moonshot-ai/kimi-code"] },
    });
  });

  it("builds the same runtime command spec as the builtin", () => {
    const adapter = buildKimiLocalOverrideAdapter(BUILD);
    const spec = adapter.getRuntimeCommandSpec!({});
    expect(spec.command).toBe("kimi");
    expect(spec.installCommand).toContain("command -v 'kimi'");
    expect(spec.installCommand).toContain("@moonshot-ai/kimi-code");
    expect(adapter.getRuntimeCommandSpec!({ command: "/opt/kimi" }).installCommand).toBeNull();
  });

  it("documents the rollout caveats and the build in agentConfigurationDoc", () => {
    const doc = buildKimiLocalOverrideAdapter(BUILD).agentConfigurationDoc!;
    expect(doc.startsWith(kimiRoot.agentConfigurationDoc)).toBe(true);
    expect(doc).toContain(OVERRIDE_CONFIGURATION_NOTES);
    expect(doc).toContain("effortByWakeReason: {}");
    expect(doc).toContain("engine=cli");
    expect(doc).toContain("Build: 2026.1012.0 91e6e7e6c0ff abc123");
  });

  it("passes the plugin loader's module validation", () => {
    const adapter = loaderValidate({ createServerAdapter: () => buildKimiLocalOverrideAdapter(BUILD) });
    expect(adapter.type).toBe("kimi_local");
  });
});

describe("host compatibility guard", () => {
  it("accepts the release it was built for", () => {
    expect(() => assertHostCompatible(BUILD, "2026.1012.0")).not.toThrow();
  });

  it("refuses another adapter-utils release so the builtin keeps serving", () => {
    expect(() => assertHostCompatible(BUILD, "2026.1101.0")).toThrow(/built for Paperclip 2026\.1012\.0.*2026\.1101\.0/);
  });

  it("refuses when the host version cannot be read", () => {
    expect(() => assertHostCompatible(BUILD, null)).toThrow(/cannot read/);
  });

  it("refuses a build made for another adapter type", () => {
    expect(() => assertHostCompatible({ ...BUILD, adapterType: "codex_local" }, "2026.1012.0")).toThrow(/codex_local/);
  });

  it("createServerAdapter() reads its own metadata and throws in the dev tree (workspace adapter-utils is not a release)", () => {
    expect(readOwnBuildInfo()).toMatchObject({ adapterType: "kimi_local", baseRelease: "2026.1012.0" });
    const devVersion = readResolvedAdapterUtilsVersion();
    expect(devVersion).toBeTruthy();
    expect(devVersion).not.toBe("2026.1012.0");
    // The loader turns this throw into "skipping", leaving the builtin registered.
    expect(() => loaderValidate({ createServerAdapter })).toThrow(/built for Paperclip 2026\.1012\.0/);
  });
});
