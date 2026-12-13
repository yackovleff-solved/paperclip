import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  CROSS_ISSUE_INFLUENCE_ENFORCE_AT,
  bindRunCheckoutSource,
  observeCrossIssueInfluence,
} from "../services/cross-issue-influence-limit.js";
import {
  RUN_CHECKOUT_SOURCE_KEY,
  runContextSnapshotPreservingCheckoutSource,
} from "../services/run-checkout-source.js";
import { mergeCoalescedContextSnapshot } from "../services/heartbeat.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("cross-issue influence limit PostgreSQL serialization", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-cross-issue-cap-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("allows exactly one of concurrent attempts 20 and 21", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const sourceIssueId = randomUUID();
    const targetIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `C${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "board-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Concurrent Coder",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      responsibleUserId: "board-user",
      contextSnapshot: { issueId: sourceIssueId },
    });
    await db.insert(activityLog).values(
      Array.from({ length: 18 }, () => ({
        companyId,
        actorType: "agent" as const,
        actorId: agentId,
        agentId,
        runId,
        action: "issue.cross_issue_influence_observed",
        entityType: "issue",
        entityId: targetIssueId,
      })),
    );

    const input = {
      companyId,
      runId,
      agentId,
      targetIssueId,
      targetIssueIdentifier: "CAP-2",
      kind: "comment" as const,
      now: CROSS_ISSUE_INFLUENCE_ENFORCE_AT,
    };
    // A comment, a PATCH, and an issue-thread interaction resolution race for the
    // last slot of the shared budget: the row lock must let exactly one of 19/20
    // through per attempt and fail the twenty-first closed.
    const decisions = await Promise.all([
      observeCrossIssueInfluence(db, input),
      observeCrossIssueInfluence(db, { ...input, kind: "update" }),
      observeCrossIssueInfluence(db, { ...input, kind: "interaction_resolution" }),
    ]);

    expect(decisions.map((decision) => decision?.allowed).sort()).toEqual([false, true, true]);
    expect(decisions.map((decision) => decision?.count).sort((a, b) => Number(a) - Number(b)))
      .toEqual([19, 20, 21]);

    const recorded = await db
      .select({ action: activityLog.action })
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.runId, runId)));
    expect(recorded.filter((row) => row.action === "issue.cross_issue_influence_observed")).toHaveLength(20);
    expect(recorded.filter((row) => row.action === "issue.cross_issue_influence_cap_rejected")).toHaveLength(1);
  });

  async function seedRun(
    contextSnapshot: Record<string, unknown> | null,
    options: { status?: string } = {},
  ) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `B${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Timer Coder",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: options.status ?? "running",
      contextSnapshot,
    });
    return { companyId, agentId, runId };
  }

  async function readContext(runId: string) {
    const [run] = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId));
    return (run?.contextSnapshot ?? null) as Record<string, any> | null;
  }

  it("binds an empty timer run once, in its own key, under concurrent checkouts", async () => {
    const { companyId, agentId, runId } = await seedRun({
      issueId: null,
      taskId: null,
      wakeReason: "timer",
      source: "chat:telegram",
    });
    const firstIssueId = randomUUID();
    const secondIssueId = randomUUID();

    const results = await Promise.all([
      bindRunCheckoutSource(db, { companyId, runId, agentId, issueId: firstIssueId }),
      bindRunCheckoutSource(db, { companyId, runId, agentId, issueId: secondIssueId }),
    ]);
    expect(results.filter((result) => result.bound)).toHaveLength(1);

    const context = await readContext(runId);
    const sourceIssueId = context?.[RUN_CHECKOUT_SOURCE_KEY]?.issueId;
    expect([firstIssueId, secondIssueId]).toContain(sourceIssueId);
    expect(context?.[RUN_CHECKOUT_SOURCE_KEY]?.via).toBe("issue.checkout");
    expect(results.every((result) => result.sourceIssueId === sourceIssueId)).toBe(true);
    // Wake scope and chat routing keep their meaning.
    expect(context).toMatchObject({ issueId: null, taskId: null, wakeReason: "timer", source: "chat:telegram" });

    // A later checkout cannot reset the original source.
    const later = await bindRunCheckoutSource(db, { companyId, runId, agentId, issueId: randomUUID() });
    expect(later).toEqual({ bound: false, reason: "already_bound", sourceIssueId });
    expect((await readContext(runId))?.[RUN_CHECKOUT_SOURCE_KEY]?.issueId).toBe(sourceIssueId);
  });

  it("treats the bound issue as own and a second issue as cross-issue from the original source", async () => {
    const { companyId, agentId, runId } = await seedRun({ wakeReason: "timer" });
    const boundIssueId = randomUUID();
    const secondIssueId = randomUUID();

    await expect(
      observeCrossIssueInfluence(db, { companyId, runId, agentId, targetIssueId: boundIssueId, kind: "comment" }),
    ).rejects.toMatchObject({ status: 403, details: { code: "cross_issue_influence_run_context_required" } });

    await bindRunCheckoutSource(db, { companyId, runId, agentId, issueId: boundIssueId });
    await bindRunCheckoutSource(db, { companyId, runId, agentId, issueId: secondIssueId });

    await expect(
      observeCrossIssueInfluence(db, { companyId, runId, agentId, targetIssueId: boundIssueId, kind: "comment" }),
    ).resolves.toBeNull();
    await expect(
      observeCrossIssueInfluence(db, { companyId, runId, agentId, targetIssueId: boundIssueId, kind: "update" }),
    ).resolves.toBeNull();
    const decision = await observeCrossIssueInfluence(db, {
      companyId,
      runId,
      agentId,
      targetIssueId: secondIssueId,
      kind: "comment",
    });
    expect(decision).toMatchObject({ allowed: true, count: 1 });

    const recorded = await db
      .select({ action: activityLog.action, details: activityLog.details })
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.runId, runId)));
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.details).toMatchObject({ sourceIssueId: boundIssueId, targetIssueId: secondIssueId });
  });

  it("keeps task-scoped runs on their wake source and never binds them", async () => {
    const taskIssueId = randomUUID();
    const { companyId, agentId, runId } = await seedRun({ issueId: taskIssueId, wakeReason: "assignment" });
    const result = await bindRunCheckoutSource(db, { companyId, runId, agentId, issueId: randomUUID() });
    expect(result).toEqual({ bound: false, reason: "primary_source", sourceIssueId: taskIssueId });
    expect(await readContext(runId)).toEqual({ issueId: taskIssueId, wakeReason: "assignment" });
  });

  it.each([
    "finished run replayed",
    "foreign agent",
    "foreign company",
    "malformed source",
    "malformed run id",
    "malformed issue id",
  ] as const)("does not bind for %s, so later writes fail closed", async (label) => {
    const { companyId, agentId, runId } = await seedRun(
      label === "malformed source" ? { issueId: 42 } : { wakeReason: "timer" },
      { status: label === "finished run replayed" ? "succeeded" : "running" },
    );
    const issueId = randomUUID();
    const result = await bindRunCheckoutSource(db, {
      companyId: label === "foreign company" ? randomUUID() : companyId,
      runId: label === "malformed run id" ? "not-a-uuid" : runId,
      agentId: label === "foreign agent" ? randomUUID() : agentId,
      issueId: label === "malformed issue id" ? "SOL-1" : issueId,
    });
    expect(result).toMatchObject({ bound: false, reason: "invalid_run", sourceIssueId: null });
    expect((await readContext(runId))?.[RUN_CHECKOUT_SOURCE_KEY]).toBeUndefined();
    await expect(
      observeCrossIssueInfluence(db, { companyId, runId, agentId, targetIssueId: issueId, kind: "comment" }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("survives whole-context writes from executeRun after the bind", async () => {
    const { companyId, agentId, runId } = await seedRun({ wakeReason: "timer" });
    // executeRun's in-memory context predates the checkout.
    const inMemoryContext: Record<string, unknown> = { wakeReason: "timer" };
    const boundIssueId = randomUUID();
    await bindRunCheckoutSource(db, { companyId, runId, agentId, issueId: boundIssueId });

    // Same shape as the runtime-services / post-adapter writes in heartbeat.ts.
    inMemoryContext.paperclipRuntimeServices = [{ id: "svc", url: "http://127.0.0.1:1" }];
    inMemoryContext[RUN_CHECKOUT_SOURCE_KEY] = { issueId: randomUUID(), via: "issue.checkout" };
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: runContextSnapshotPreservingCheckoutSource(inMemoryContext), updatedAt: new Date() })
      .where(eq(heartbeatRuns.id, runId));

    const context = await readContext(runId);
    expect(context?.paperclipRuntimeServices).toEqual([{ id: "svc", url: "http://127.0.0.1:1" }]);
    expect(context?.[RUN_CHECKOUT_SOURCE_KEY]?.issueId).toBe(boundIssueId);
    await expect(
      observeCrossIssueInfluence(db, { companyId, runId, agentId, targetIssueId: boundIssueId, kind: "update" }),
    ).resolves.toBeNull();
  });

  it("keeps the binding when a wake coalesces into the running run from a stale read", async () => {
    const { companyId, agentId, runId } = await seedRun({ wakeReason: "timer" });
    // The coalescing path read the running row before the checkout bound it.
    const staleExisting = { wakeReason: "timer" };
    const boundIssueId = randomUUID();
    await bindRunCheckoutSource(db, { companyId, runId, agentId, issueId: boundIssueId });

    const merged = mergeCoalescedContextSnapshot(staleExisting, {
      wakeReason: "issue_commented",
      [RUN_CHECKOUT_SOURCE_KEY]: { issueId: randomUUID(), via: "issue.checkout" },
    });
    expect(merged[RUN_CHECKOUT_SOURCE_KEY]).toBeUndefined();
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: runContextSnapshotPreservingCheckoutSource(merged), updatedAt: new Date() })
      .where(eq(heartbeatRuns.id, runId));

    expect((await readContext(runId))?.[RUN_CHECKOUT_SOURCE_KEY]?.issueId).toBe(boundIssueId);
  });

  it("ignores a binding copied from another run (retry) until this run checks out", async () => {
    const { companyId, agentId, runId } = await seedRun({ wakeReason: "timer" });
    const predecessorIssueId = randomUUID();
    // Retry paths copy the predecessor's whole context into the new run.
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          wakeReason: "timer",
          [RUN_CHECKOUT_SOURCE_KEY]: { issueId: predecessorIssueId, runId: randomUUID(), via: "issue.checkout" },
        },
      })
      .where(eq(heartbeatRuns.id, runId));

    await expect(
      observeCrossIssueInfluence(db, { companyId, runId, agentId, targetIssueId: predecessorIssueId, kind: "comment" }),
    ).rejects.toMatchObject({ status: 403, details: { code: "cross_issue_influence_run_context_required" } });

    const ownIssueId = randomUUID();
    await expect(
      bindRunCheckoutSource(db, { companyId, runId, agentId, issueId: ownIssueId }),
    ).resolves.toEqual({ bound: true, sourceIssueId: ownIssueId });
    expect((await readContext(runId))?.[RUN_CHECKOUT_SOURCE_KEY]).toMatchObject({ issueId: ownIssueId, runId });
    await expect(
      observeCrossIssueInfluence(db, { companyId, runId, agentId, targetIssueId: ownIssueId, kind: "update" }),
    ).resolves.toBeNull();
  });

  it("never takes the binding from in-memory context when the row has none", async () => {
    const { runId } = await seedRun({ wakeReason: "timer" });
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: runContextSnapshotPreservingCheckoutSource({
          wakeReason: "timer",
          [RUN_CHECKOUT_SOURCE_KEY]: { issueId: randomUUID(), via: "issue.checkout" },
        }),
      })
      .where(eq(heartbeatRuns.id, runId));
    expect(await readContext(runId)).toEqual({ wakeReason: "timer" });
  });
});
