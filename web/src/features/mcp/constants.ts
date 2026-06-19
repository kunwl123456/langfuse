// Header used only by Langfuse's server-side in-app agent when it calls the
// Langfuse MCP endpoint with a temporary in-app-agent API key.
export const IN_APP_AGENT_MCP_RUN_SECRET_HEADER =
  "x-langfuse-in-app-agent-run-secret";

// Stores the per-run secret that proves a mutating MCP call belongs to an
// active server-created in-app agent run, not just to any in-app-agent key.
export const getInAppAgentMcpRunSecretRedisKey = (apiKeyId: string) =>
  `in-app-agent:mcp-run-secret:${apiKeyId}`;

// Stores the exact Mastra interrupt that the browser is allowed to resume once.
export const getInAppAgentPendingToolApprovalRedisKey = (params: {
  projectId: string;
  conversationId: string;
  toolCallId: string;
}) =>
  `in-app-agent:pending-tool-approval:${params.projectId}:${params.conversationId}:${params.toolCallId}`;
