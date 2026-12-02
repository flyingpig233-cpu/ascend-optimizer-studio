import { localCredential } from "./credentials";
import { resolve } from "node:path";
import { z } from "zod";
import { agentModelMaxLength } from "./llm";

export const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

export function isDeviceForMode(id: string, mode: "fake" | "ascend") {
  return mode === "ascend"
    ? /^ascend-(0|[1-9][0-9]{0,9})$/.test(id)
    : id !== "host" && !id.startsWith("ascend-");
}

export const studioConfig = z.strictObject({
  operator: z.string().trim().min(1).max(120),
  objective: z.string().trim().min(1).max(2000),
  device_id: identifier,
  max_iterations: z.number().int().min(1).max(1000),
  max_runtime_seconds: z.number().int().min(1).max(86400),
  max_tokens: z.number().int().min(1).max(100000000),
  benchmark: z.strictObject({
    shapes: z
      .array(z.array(z.number().int().min(1).max(2147483647)).min(1).max(8))
      .min(1)
      .max(32),
    dtype: z.enum(["float16", "float32", "bfloat16"]),
    warmup_count: z.number().int().min(0).max(1000),
    repeat_count: z.number().int().min(1).max(10000),
  }),
  tolerance: z.strictObject({
    atol: z.number().min(0).max(1),
    rtol: z.number().min(0).max(1),
  }),
  agent_model: z.string().trim().min(1).max(agentModelMaxLength),
  auto_promote: z.boolean(),
});
export type StudioConfig = z.infer<typeof studioConfig>;
export const defaultConfig: StudioConfig = {
  operator: "vector-add",
  objective:
    "Reduce vector-add kernel latency without losing numerical accuracy",
  device_id: "fake-0",
  max_iterations: 3,
  max_runtime_seconds: 900,
  max_tokens: 50000,
  benchmark: {
    shapes: [[4096], [16384]],
    dtype: "float16",
    warmup_count: 5,
    repeat_count: 30,
  },
  tolerance: { atol: 0.001, rtol: 0.001 },
  agent_model: "fake-agent",
  auto_promote: true,
};
const loopback = new Set(["127.0.0.1", "::1", "localhost"]);
export function settings(env: NodeJS.ProcessEnv = process.env) {
  const root = resolve(env.STUDIO_DATA ?? "data");
  const host = env.STUDIO_HOST ?? "127.0.0.1";
  const port = z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .parse(env.STUDIO_PORT ?? 4317);
  const mode = z.enum(["fake", "ascend"]).parse(env.STUDIO_MODE ?? "fake");
  const localDemo =
    mode === "fake" &&
    loopback.has(host) &&
    !env.STUDIO_OPERATOR_TOKEN &&
    !env.STUDIO_TELEMETRY_TOKEN;
  const operatorToken = localDemo
    ? localCredential(root, "operator")
    : env.STUDIO_OPERATOR_TOKEN;
  const telemetryToken = localDemo
    ? localCredential(root, "telemetry")
    : env.STUDIO_TELEMETRY_TOKEN;
  if (!operatorToken || !telemetryToken || operatorToken === telemetryToken)
    throw new Error(
      "Set distinct STUDIO_OPERATOR_TOKEN and STUDIO_TELEMETRY_TOKEN outside the local fake demo",
    );
  return {
    root,
    host,
    port,
    mode,
    operatorToken,
    telemetryToken,
    opencodeGoApiKey: env.STUDIO_OPENCODE_GO_API_KEY,
    database: resolve(root, "studio.sqlite"),
    artifacts: resolve(root, "runs"),
    socket: resolve(env.STUDIO_SOCKET ?? resolve(root, "supervisor.sock")),
    telemetryUrl: env.STUDIO_TELEMETRY_URL ?? `http://127.0.0.1:${port}`,
  };
}
export type Settings = ReturnType<typeof settings>;
