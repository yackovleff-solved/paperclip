import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { RUN_CHECKOUT_SOURCE_KEY } from "../services/run-checkout-source.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres timer checkout attribution tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

/**
 * Route-level regression for SOL-18365: a timer heartbeat run starts without a
 * task, checks out its assigned issue, then comments and updates it. Real
 * routes, real services, real database — the source is bound by the checkout
 * route itself, not seeded into the run context.
 */
describeEmbeddedPostgres("timer run checkout attribution (routes + postgres)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-timer-checkout-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    const cleanups = [
      () => db.delete(issueComments),
      () => db.delete(activityLog),
      () => db.delete(agentWakeupRequests),
      () => db.delete(issues),
      () => db.delete(heartbeatRuns),
      () => db.delete(companyMemberships),
      () => db.delete(agents),
      () => db.delete(companies),
    ];
    for (const cleanup of cleanups) await cleanup().catch(() => undefined);
  });

  afterAll(async () => {
    await db.$client.end();
    await tempDb?.cleanup();
  });

  function app(companyId: string, agentId: string, runId: string) {
    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      (req as any).actor = { type: "agent", source: "agent_key", companyId, agentId, runId };
      next();
    });
    testApp.use("/api", issueRoutes(db, {} as any, {}));
    testApp.use(errorHandler);
    return testApp;
  }

  let sequence = 0;

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const prefix = `T${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Timer Company",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Timer Analyst",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    const issueIds: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const issueId = randomUUID();
      sequence += 1;
      await db.insert(issues).values({
        id: issueId,
        companyId,
        identifier: `${prefix}-${sequence}`,
        title: `Assigned issue ${sequence}`,
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
      });
      issueIds.push(issueId);
    }
    const runId = await seedTimerRun(companyId, agentId);
    return { companyId, agentId, runId, ownIssueId: issueIds[0]!, otherIssueId: issueIds[1]! };
  }

  async function seedTimerRun(companyId: string, agentId: string, status = "running") {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "timer",
      triggerDetail: "system",
      status,
      contextSnapshot: { wakeReason: "heartbeat_timer" },
    });
    return runId;
  }

  async function runContext(runId: string) {
    const [run] = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId));
    return run?.contextSnapshot as Record<string, any> | null;
  }

  it("lets a timer run checkout, then comment and update its own issue with run attribution", async () => {
    const { companyId, agentId, runId, ownIssueId } = await seed();
    const http = app(companyId, agentId, runId);

    // Before checkout the run has no source: own-issue writes fail closed.
    const early = await request(http).post(`/api/issues/${ownIssueId}/comments`).send({ body: "too early" });
    expect(early.status, JSON.stringify(early.body)).toBe(403);
    expect(early.body.details?.code).toBe("cross_issue_influence_run_context_required");
    expect(early.body.details?.sanctionedPath ?? JSON.stringify(early.body)).toContain("checkout");

    const checkout = await request(http)
      .post(`/api/issues/${ownIssueId}/checkout`)
      .send({ agentId, expectedStatuses: ["todo"] });
    expect(checkout.status, JSON.stringify(checkout.body)).toBe(200);
    const context = await runContext(runId);
    expect(context?.[RUN_CHECKOUT_SOURCE_KEY]).toMatchObject({ issueId: ownIssueId, via: "issue.checkout" });
    expect(context?.issueId).toBeUndefined();
    expect(context?.source).toBeUndefined();

    const comment = await request(http).post(`/api/issues/${ownIssueId}/comments`).send({ body: "progress" });
    expect(comment.status, JSON.stringify(comment.body)).toBe(201);
    const patch = await request(http).patch(`/api/issues/${ownIssueId}`).send({ status: "done" });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);

    const activity = await db
      .select({ action: activityLog.action, runId: activityLog.runId, agentId: activityLog.agentId })
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityId, ownIssueId)));
    const actions = activity.map((row) => row.action);
    expect(actions).toEqual(expect.arrayContaining(["issue.comment_added", "issue.updated"]));
    expect(actions.filter((action) => action.startsWith("issue.cross_issue_influence"))).toEqual([]);
    for (const row of activity) {
      expect(row).toMatchObject({ runId, agentId });
    }
  }, 30_000);

  it("counts a second issue as cross-issue against the original checkout source", async () => {
    const { companyId, agentId, runId, ownIssueId, otherIssueId } = await seed();
    const http = app(companyId, agentId, runId);

    expect((await request(http).post(`/api/issues/${ownIssueId}/checkout`)
      .send({ agentId, expectedStatuses: ["todo"] })).status).toBe(200);
    // A second checkout in the same run must not reset the source.
    expect((await request(http).post(`/api/issues/${otherIssueId}/checkout`)
      .send({ agentId, expectedStatuses: ["todo"] })).status).toBe(200);
    expect((await runContext(runId))?.[RUN_CHECKOUT_SOURCE_KEY]?.issueId).toBe(ownIssueId);

    const comment = await request(http).post(`/api/issues/${otherIssueId}/comments`).send({ body: "cross" });
    expect(comment.status, JSON.stringify(comment.body)).toBe(201);

    const influence = await db
      .select({ details: activityLog.details })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.runId, runId),
        eq(activityLog.action, "issue.cross_issue_influence_observed"),
      ));
    expect(influence).toHaveLength(1);
    expect(influence[0]?.details).toMatchObject({ sourceIssueId: ownIssueId, targetIssueId: otherIssueId, count: 1 });
  }, 30_000);

  it("does not bind on a 409 checkout or for a replayed finished run", async () => {
    const { companyId, agentId, runId, ownIssueId, otherIssueId } = await seed();

    // 409: the issue is not in an expected status.
    const conflict = await request(app(companyId, agentId, runId))
      .post(`/api/issues/${ownIssueId}/checkout`)
      .send({ agentId, expectedStatuses: ["backlog"] });
    expect(conflict.status, JSON.stringify(conflict.body)).toBe(409);
    expect((await runContext(runId))?.[RUN_CHECKOUT_SOURCE_KEY]).toBeUndefined();
    const denied = await request(app(companyId, agentId, runId))
      .post(`/api/issues/${ownIssueId}/comments`)
      .send({ body: "after 409" });
    expect(denied.status).toBe(403);

    // A finished run id replayed in the header never gains a source.
    const finishedRunId = await seedTimerRun(companyId, agentId, "succeeded");
    await request(app(companyId, agentId, finishedRunId))
      .post(`/api/issues/${otherIssueId}/checkout`)
      .send({ agentId, expectedStatuses: ["todo"] });
    expect((await runContext(finishedRunId))?.[RUN_CHECKOUT_SOURCE_KEY]).toBeUndefined();
    const replayed = await request(app(companyId, agentId, finishedRunId))
      .post(`/api/issues/${otherIssueId}/comments`)
      .send({ body: "replayed" });
    expect(replayed.status).toBe(403);
  }, 30_000);
});
