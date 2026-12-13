import { and, count, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, heartbeatRuns } from "@paperclipai/db";
import { isUuidLike, issueWriteDenialResponse } from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { logger } from "../middleware/logger.js";
import {
  CHECKOUT_SOURCE_KEY_SQL,
  RUN_CHECKOUT_SOURCE_KEY,
  RUN_CHECKOUT_SOURCE_VIA,
  readRunCheckoutSourceIssueId,
} from "./run-checkout-source.js";

export const CROSS_ISSUE_INFLUENCE_LIMIT = 20;
export const CROSS_ISSUE_INFLUENCE_ENFORCE_AT = new Date("2026-08-11T00:00:00.000Z");

const CROSS_ISSUE_INFLUENCE_ACTIVITY = "issue.cross_issue_influence_observed";
const CROSS_ISSUE_INFLUENCE_REJECTED_ACTIVITY = "issue.cross_issue_influence_cap_rejected";

/**
 * Every kind shares one per-run counter. `interaction_resolution` covers the
 * issue-thread accept/reject/respond/verdict routes: an open `anyone` resolver
 * audience is not a licence to resolve, wake, and spawn suggested tasks across
 * the whole company from one run.
 */
export type CrossIssueInfluenceKind = "comment" | "update" | "interaction_resolution";

export type CrossIssueInfluenceDecision = {
  allowed: boolean;
  mode: "log_only" | "enforce";
  count: number;
  cap: number;
  enforceAt: string;
};

export function crossIssueInfluenceRunContextError() {
  // Copy comes from the shared issue-write denial contract (the open cross-task write design (failure UX))
  // so the agent reading this 403 is told the fix, not just the refusal.
  const { body } = issueWriteDenialResponse("cross_issue_influence_run_context_required");
  return forbidden(body.error, body.details);
}

function readRunSourceIssueId(contextSnapshot: unknown) {
  if (!contextSnapshot || typeof contextSnapshot !== "object" || Array.isArray(contextSnapshot)) return null;
  const context = contextSnapshot as Record<string, unknown>;
  for (const candidate of [context.issueId, context.taskId]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return null;
}

type RunCheckoutSourceInput = {
  companyId: string;
  runId: string;
  agentId: string;
  issueId: string;
};

export type RunCheckoutSourceBinding =
  | { bound: true; sourceIssueId: string }
  | { bound: false; reason: "invalid_run" | "primary_source" | "already_bound"; sourceIssueId: string | null };

/**
 * After a successful checkout, record the checked-out issue as the task source
 * of a run that started without one (timer heartbeat). Called only after the
 * checkout committed, so failed/409 checkouts never create attribution.
 *
 * The binding lives in its own namespaced key (RUN_CHECKOUT_SOURCE_KEY):
 * `issueId`, `taskId` and `source` keep their wake meaning for dispatch,
 * coalescing, runtime-service authz and chat routing. Only
 * observeCrossIssueInfluence reads the binding, as a fallback.
 *
 * Fails closed by not binding: a malformed/foreign/missing run, or a run that
 * is not `running` (a finished run id replayed in the header), stays unbound,
 * so its later cross-issue writes are refused by the limiter. The jsonb merge
 * is conditional on no binding for this run, so the first successful checkout
 * wins atomically and later or concurrent checkouts cannot reset it.
 */
export async function bindRunCheckoutSource(
  db: Db,
  input: RunCheckoutSourceInput & { now?: Date },
): Promise<RunCheckoutSourceBinding> {
  if (!isUuidLike(input.runId) || !isUuidLike(input.issueId)) {
    return { bound: false, reason: "invalid_run", sourceIssueId: null };
  }
  const runScope = and(
    eq(heartbeatRuns.id, input.runId),
    eq(heartbeatRuns.companyId, input.companyId),
    eq(heartbeatRuns.agentId, input.agentId),
  );
  const run = await db
    .select({ status: heartbeatRuns.status, contextSnapshot: heartbeatRuns.contextSnapshot })
    .from(heartbeatRuns)
    .where(runScope)
    .then((rows) => rows[0] ?? null);
  const context = run?.contextSnapshot as unknown;
  if (
    !run ||
    run.status !== "running" ||
    (context != null && (typeof context !== "object" || Array.isArray(context)))
  ) {
    return { bound: false, reason: "invalid_run", sourceIssueId: null };
  }
  const record = (context ?? {}) as Record<string, unknown>;
  // A present but non-string issueId/taskId is a malformed source, not an
  // empty one: never bind over it.
  if ([record.issueId, record.taskId].some((value) => value != null && value !== "" && typeof value !== "string")) {
    return { bound: false, reason: "invalid_run", sourceIssueId: null };
  }
  // Task-scoped runs keep their wake source untouched.
  const primarySourceIssueId = readRunSourceIssueId(record);
  if (primarySourceIssueId) {
    return { bound: false, reason: "primary_source", sourceIssueId: primarySourceIssueId };
  }

  const binding = {
    issueId: input.issueId,
    runId: input.runId,
    at: (input.now ?? new Date()).toISOString(),
    via: RUN_CHECKOUT_SOURCE_VIA,
  };
  const updated = await db
    .update(heartbeatRuns)
    .set({
      contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ [RUN_CHECKOUT_SOURCE_KEY]: binding })}::jsonb`,
      updatedAt: new Date(),
    })
    .where(and(
      runScope,
      eq(heartbeatRuns.status, "running"),
      // Absent, or copied from another run (retry): this run has not bound yet.
      sql`(${heartbeatRuns.contextSnapshot} -> ${CHECKOUT_SOURCE_KEY_SQL} ->> 'runId') is distinct from ${input.runId}`,
    ))
    .returning({ id: heartbeatRuns.id })
    .then((rows) => rows[0] ?? null);
  if (updated) return { bound: true, sourceIssueId: input.issueId };

  const current = await db
    .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
    .from(heartbeatRuns)
    .where(runScope)
    .then((rows) => rows[0] ?? null);
  const existing = readRunCheckoutSourceIssueId(current?.contextSnapshot, input.runId);
  return existing
    ? { bound: false, reason: "already_bound", sourceIssueId: existing }
    : { bound: false, reason: "invalid_run", sourceIssueId: null };
}

export function evaluateCrossIssueInfluenceLimit(input: {
  priorCount: number;
  now?: Date;
}): CrossIssueInfluenceDecision {
  const now = input.now ?? new Date();
  const mode = now >= CROSS_ISSUE_INFLUENCE_ENFORCE_AT ? "enforce" : "log_only";
  const nextCount = input.priorCount + 1;
  return {
    allowed: mode === "log_only" || nextCount <= CROSS_ISSUE_INFLUENCE_LIMIT,
    mode,
    count: nextCount,
    cap: CROSS_ISSUE_INFLUENCE_LIMIT,
    enforceAt: CROSS_ISSUE_INFLUENCE_ENFORCE_AT.toISOString(),
  };
}

/**
 * Atomically observes one cross-issue influence attempt for a heartbeat run.
 *
 * Locking the run row serializes concurrent attempts from the same run. The
 * observation is intentionally recorded before the route mutation: once the
 * rollout reaches enforcement, failures cannot be used to race or probe past
 * the fail-closed backstop.
 */
export async function observeCrossIssueInfluence(
  db: Db,
  input: {
    companyId: string;
    runId: string;
    agentId: string;
    responsibleUserId?: string | null;
    targetIssueId: string;
    targetIssueIdentifier?: string | null;
    kind: CrossIssueInfluenceKind;
    now?: Date;
  },
): Promise<CrossIssueInfluenceDecision | null> {
  // API-key callers control the run header. Reject malformed UUIDs before the
  // database can turn an untrusted identifier into a PostgreSQL cast error.
  if (!isUuidLike(input.runId)) throw crossIssueInfluenceRunContextError();

  return db.transaction(async (tx) => {
    const run = await tx
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        responsibleUserId: heartbeatRuns.responsibleUserId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.id, input.runId),
        eq(heartbeatRuns.companyId, input.companyId),
        eq(heartbeatRuns.agentId, input.agentId),
      ))
      .for("update")
      .then((rows) => rows[0] ?? null);
    if (
      !run ||
      run.companyId !== input.companyId ||
      run.agentId !== input.agentId
    ) {
      throw crossIssueInfluenceRunContextError();
    }

    // A timer run that started without a task is attributed to the issue it
    // checked out. The checkout binding is only a fallback: a primary wake
    // source always wins and is never rewritten.
    const sourceIssueId =
      readRunSourceIssueId(run.contextSnapshot) ?? readRunCheckoutSourceIssueId(run.contextSnapshot, input.runId);
    if (!sourceIssueId) throw crossIssueInfluenceRunContextError();
    if (
      sourceIssueId === input.targetIssueId ||
      (input.targetIssueIdentifier && sourceIssueId.toUpperCase() === input.targetIssueIdentifier.toUpperCase())
    ) {
      return null;
    }

    const priorCount = await tx
      .select({ count: count() })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, input.companyId),
        eq(activityLog.runId, input.runId),
        eq(activityLog.action, CROSS_ISSUE_INFLUENCE_ACTIVITY),
      ))
      .then((rows) => Number(rows[0]?.count ?? 0));
    const decision = evaluateCrossIssueInfluenceLimit({ priorCount, now: input.now });

    await tx.insert(activityLog).values({
      companyId: input.companyId,
      actorType: "agent",
      actorId: input.agentId,
      agentId: input.agentId,
      runId: input.runId,
      responsibleUserId: input.responsibleUserId ?? run.responsibleUserId ?? null,
      action: decision.allowed
        ? CROSS_ISSUE_INFLUENCE_ACTIVITY
        : CROSS_ISSUE_INFLUENCE_REJECTED_ACTIVITY,
      entityType: "issue",
      entityId: input.targetIssueId,
      details: {
        kind: input.kind,
        sourceIssueId,
        targetIssueId: input.targetIssueId,
        targetIssueIdentifier: input.targetIssueIdentifier ?? null,
        count: decision.count,
        cap: decision.cap,
        mode: decision.mode,
        enforceAt: decision.enforceAt,
        allowed: decision.allowed,
      },
    });

    const logContext = {
      event: "cross_issue_influence_cap",
      companyId: input.companyId,
      runId: input.runId,
      agentId: input.agentId,
      sourceIssueId,
      targetIssueId: input.targetIssueId,
      kind: input.kind,
      count: decision.count,
      cap: decision.cap,
      mode: decision.mode,
      enforceAt: decision.enforceAt,
      allowed: decision.allowed,
    };
    if (decision.allowed) {
      logger.info(logContext, "cross-issue influence observed");
    } else {
      logger.warn(logContext, "cross-issue influence cap exceeded");
    }

    return decision;
  });
}

export function crossIssueInfluenceLimitError(
  decision: CrossIssueInfluenceDecision,
  context: { actorLabel?: string | null; assigneeLabel?: string | null; issueIdentifier?: string | null } = {},
) {
  // The cap is a rate backstop, not a permission decision — the shared copy
  // contract says so explicitly, and names the next run as the way forward.
  const { body } = issueWriteDenialResponse("cross_issue_influence_cap_exceeded", {
    ...context,
    cap: decision.cap,
    count: decision.count,
    enforceAt: decision.enforceAt,
  });
  return {
    error: body.error,
    details: {
      ...body.details,
      cap: decision.cap,
      count: decision.count,
      mode: decision.mode,
      enforceAt: decision.enforceAt,
    },
  };
}
