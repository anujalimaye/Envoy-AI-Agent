// Contract between the API (producer) and the worker (consumer) for the
// BullMQ "agent-run" queue. Lives in @envoy/shared so neither app needs to
// import from the other.

export const AGENT_RUN_QUEUE = "agent-run";

export interface AgentRunJobData {
  runId: string;
  inboundMessageId: string;
}

// Plain object literal — no bullmq import here so packages/shared stays
// runtime-dep-free. BullMQ accepts this shape structurally as JobsOptions.
export const defaultAgentRunJobOptions = {
  attempts: 3,
  backoff: { type: "exponential" as const, delay: 2_000 },
  removeOnComplete: { age: 24 * 3600, count: 1_000 },
  removeOnFail: { age: 7 * 24 * 3600 },
} as const;
