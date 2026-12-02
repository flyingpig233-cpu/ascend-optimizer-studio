export const openCodeGoConfigPath = "/config/llm/opencode-go";
export const openCodeGoModelPrefix = "opencode-go/";
export const openCodeGoPlanPath = "/internal/v1/agent/opencode-go/plan";
export const openCodeGoKeyMaxLength = 1024;
export const agentModelMaxLength = 120;

export type OpenCodeGoConnection = {
  credential_source: "none" | "stored" | "environment";
};

export type OpenCodeGoModel = { id: string; name: string };

export type OpenCodeGoUsage = Record<
  "rolling" | "weekly" | "monthly",
  { status: "ok" | "rate-limited"; percent: number; resetsAt: string }
>;
