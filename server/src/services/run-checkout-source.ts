import { sql } from "drizzle-orm";
import { heartbeatRuns } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";

/**
 * Server-minted context key recording which issue a run without a wake task
 * (timer heartbeat) checked out. Only the cross-issue influence limiter reads
 * it, as a fallback attribution source when `issueId`/`taskId` are empty.
 * The binding names the run that minted it: retries and other runs that copy
 * a predecessor's context never inherit its attribution.
 */
export const RUN_CHECKOUT_SOURCE_KEY = "checkoutSource";
export const RUN_CHECKOUT_SOURCE_VIA = "issue.checkout";
/** Constant key as a SQL literal (avoids the ambiguous `jsonb -> unknown` param). */
export const CHECKOUT_SOURCE_KEY_SQL = sql.raw(`'${RUN_CHECKOUT_SOURCE_KEY}'`);

export function readRunCheckoutSourceIssueId(contextSnapshot: unknown, runId: string): string | null {
  if (!contextSnapshot || typeof contextSnapshot !== "object" || Array.isArray(contextSnapshot)) return null;
  const binding = (contextSnapshot as Record<string, unknown>)[RUN_CHECKOUT_SOURCE_KEY];
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) return null;
  const { issueId, via, runId: boundRunId } = binding as Record<string, unknown>;
  if (via !== RUN_CHECKOUT_SOURCE_VIA || boundRunId !== runId) return null;
  if (typeof issueId !== "string" || !isUuidLike(issueId)) return null;
  return issueId;
}

/**
 * SQL value for writers that replace the whole run context from in-memory
 * state. The checkout binding is written mid-run by the checkout route, so the
 * in-memory copy never has it: keep whatever the row currently holds and never
 * take the key from the in-memory context.
 */
export function runContextSnapshotPreservingCheckoutSource(context: Record<string, unknown>) {
  const { [RUN_CHECKOUT_SOURCE_KEY]: _ignored, ...rest } = context;
  return sql`case
    when jsonb_typeof(${heartbeatRuns.contextSnapshot} -> ${CHECKOUT_SOURCE_KEY_SQL}) = 'object'
      then ${JSON.stringify(rest)}::jsonb || jsonb_build_object(${CHECKOUT_SOURCE_KEY_SQL}, ${heartbeatRuns.contextSnapshot} -> ${CHECKOUT_SOURCE_KEY_SQL})
    else ${JSON.stringify(rest)}::jsonb
  end`;
}
