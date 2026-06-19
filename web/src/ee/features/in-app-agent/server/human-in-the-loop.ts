import { EventType } from "@ag-ui/core";
import { z } from "zod";

import { getInAppAgentPendingToolApprovalRedisKey } from "@/src/features/mcp/constants";
import { InvalidRequestError } from "@langfuse/shared";
import { redis } from "@langfuse/shared/src/server";
import {
  type AgUiEvent,
  type InAppAgentToolApprovalRequest,
  type ResumeForwardedProps,
} from "@/src/ee/features/in-app-agent/schema";

const IN_APP_AGENT_MCP_RUN_SECRET_TTL_SECONDS = 60 * 60;

const PendingToolApprovalSchema = z.object({
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  runId: z.string().min(1),
  argsFingerprint: z.string(),
});

const MastraSuspendEventSchema = z.object({
  type: z.literal("mastra_suspend"),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  args: z.unknown().optional(),
  runId: z.string().min(1),
});

export async function storePendingToolApproval(params: {
  projectId: string;
  conversationId: string;
  approvalRequest: InAppAgentToolApprovalRequest;
}) {
  if (!redis) {
    return;
  }

  await redis.setex(
    getInAppAgentPendingToolApprovalRedisKey({
      projectId: params.projectId,
      conversationId: params.conversationId,
      toolCallId: params.approvalRequest.toolCallId,
    }),
    IN_APP_AGENT_MCP_RUN_SECRET_TTL_SECONDS,
    createPendingToolApprovalJson(params.approvalRequest),
  );
}

// Check early, before stream setup, so malformed or forged resume payloads fail
// without starting another model/tool execution attempt.
export async function validatePendingToolApproval(params: {
  projectId: string;
  conversationId: string;
  forwardedProps: ResumeForwardedProps;
}) {
  if (!redis) {
    throw new InvalidRequestError("Invalid forwarded props");
  }

  const approvalRequest = params.forwardedProps.command.resume.approvalRequest;
  const value = await redis.get(
    getInAppAgentPendingToolApprovalRedisKey({
      projectId: params.projectId,
      conversationId: params.conversationId,
      toolCallId: approvalRequest.toolCallId,
    }),
  );

  if (value !== createPendingToolApprovalJson(approvalRequest)) {
    throw new InvalidRequestError("Invalid forwarded props");
  }
}

// Atomically consume before stream setup so a pending approval can start at most
// one resumed tool call attempt.
export async function consumeAndValidatePendingToolApproval(params: {
  projectId: string;
  conversationId: string;
  forwardedProps: ResumeForwardedProps;
}) {
  if (!redis) {
    throw new InvalidRequestError("Invalid forwarded props");
  }

  const approvalRequest = params.forwardedProps.command.resume.approvalRequest;
  const consumeResult = await redis.eval(
    `
local value = redis.call("GET", KEYS[1])
if value == ARGV[1] then
  redis.call("DEL", KEYS[1])
  return 1
end
return 0
`,
    1,
    getInAppAgentPendingToolApprovalRedisKey({
      projectId: params.projectId,
      conversationId: params.conversationId,
      toolCallId: approvalRequest.toolCallId,
    }),
    createPendingToolApprovalJson(approvalRequest),
  );

  if (consumeResult !== 1) {
    throw new InvalidRequestError("Invalid forwarded props");
  }
}

export function parseInAppAgentInterruptEvent(
  event: AgUiEvent,
): InAppAgentToolApprovalRequest | undefined {
  if (event.type !== EventType.CUSTOM || event.name !== "on_interrupt") {
    return undefined;
  }

  const value = event.value;
  const interrupt =
    typeof value === "string" ? safeJsonParse(value) : (value as unknown);
  const parsedInterrupt = MastraSuspendEventSchema.safeParse(interrupt);

  return parsedInterrupt.success
    ? { ...parsedInterrupt.data, type: "tool_approval_request" }
    : undefined;
}

function createPendingToolApprovalJson(
  approvalRequest: InAppAgentToolApprovalRequest,
): string {
  // Persist only the stable approval identity, including a sorted-JSON argument
  // fingerprint, so approved calls cannot be replayed with changed arguments.
  return JSON.stringify(
    PendingToolApprovalSchema.parse({
      toolCallId: approvalRequest.toolCallId,
      toolName: approvalRequest.toolName,
      runId: approvalRequest.runId,
      argsFingerprint: stableJsonStringify(approvalRequest.args),
    }),
  );
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function stableJsonStringify(value: unknown): string {
  return JSON.stringify(sortJsonValue(value)) ?? "undefined";
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nestedValue]) => [key, sortJsonValue(nestedValue)]),
    );
  }

  return value;
}
