import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Settings } from "../../../../packages/shared/src/config";
import {
  agentModelMaxLength,
  openCodeGoConfigPath,
  openCodeGoKeyMaxLength,
  openCodeGoModelPrefix,
} from "../../../../packages/shared/src/llm";
import type {
  OpenCodeGoConnection,
  OpenCodeGoModel,
  OpenCodeGoUsage,
} from "../../../../packages/shared/src/llm";
import type { StudioDatabase } from "../db/database";
import type { Repository } from "../db/repository";
import { DomainError } from "../domain/errors";
import { completion, openCodeGoPlanRoute } from "./opencode-go-plan";

const upstream = "https://opencode.ai/inference/go/v1/";
const path = "/api/v1" + openCodeGoConfigPath;
const keySchema = z
  .string()
  .trim()
  .min(1)
  .max(openCodeGoKeyMaxLength)
  .regex(/^[!-~]+$/, "Use an OpenCode API key without whitespace");
const save = z.strictObject({ api_key: keySchema });
const catalog = z.object({
  data: z.array(
    z.object({
      id: z
        .string()
        .regex(/^\S+$/)
        .max(agentModelMaxLength - openCodeGoModelPrefix.length),
      name: z.string().optional(),
      type: z.string().optional(),
    }),
  ),
});
const meter = z.object({
  status: z.enum(["ok", "rate-limited"]),
  percent: z.number().int().min(0).max(100),
  resetsAt: z.iso.datetime({ offset: true }),
});
const allowance = z.object({
  usage: z.object({ rolling: meter, weekly: meter, monthly: meter }),
}) satisfies z.ZodType<{ usage: OpenCodeGoUsage }>;

type Endpoint = "models" | "usage" | "plan";
type Credential = {
  source: OpenCodeGoConnection["credential_source"];
  key?: string;
};

function storedKey(file: string) {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
  try {
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function replaceKey(file: string, key: string) {
  const temp = file + "." + randomUUID();
  try {
    writeFileSync(temp, key, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function upstreamError(status: number, endpoint: Endpoint) {
  if (status === 401)
    return new DomainError(422, "OpenCode Go rejected the API key.");
  if (status === 403)
    return new DomainError(
      422,
      {
        usage:
          "This API key does not have access to an OpenCode Go subscription.",
        models:
          "This API key does not have access to the OpenCode Go model catalog.",
        plan: "OpenCode Go denied access to the configured model or subscription.",
      }[endpoint],
    );
  if (status === 429)
    return new DomainError(
      429,
      "OpenCode Go rate-limited the request. Try again later.",
    );
  return new DomainError(502, `OpenCode Go returned HTTP ${status}.`);
}

export function opencodeGoRoutes(
  app: FastifyInstance,
  settings: Settings,
  database: StudioDatabase,
  repo: Repository,
  fetchGo: typeof fetch = fetch,
) {
  const file = join(settings.root, ".opencode-go-token");
  const environmentKey = settings.opencodeGoApiKey?.trim() || undefined;

  function credential(): Credential {
    if (environmentKey !== undefined)
      return { source: "environment", key: environmentKey };
    const key = storedKey(file);
    return key === undefined ? { source: "none" } : { source: "stored", key };
  }

  function requireEditable() {
    if (environmentKey !== undefined)
      throw new DomainError(
        409,
        "The OpenCode Go API key is managed by the server environment.",
      );
  }

  async function requestGo<T>(
    endpoint: Endpoint,
    schema: z.ZodType<T>,
    key?: string,
    call?: { runId: string; body: object },
  ) {
    const headers = new Headers({
      Accept: "application/json",
      "User-Agent": "AscendOptimizerStudio/1.0",
    });
    if (key !== undefined) {
      const parsed = keySchema.safeParse(key);
      if (!parsed.success)
        throw new DomainError(
          422,
          "The configured OpenCode Go API key is invalid.",
        );
      headers.set("Authorization", "Bearer " + parsed.data);
    }
    if (call) {
      headers.set("Content-Type", "application/json");
      headers.set("x-opencode-session", call.runId);
    }
    const signal = AbortSignal.timeout(call ? 25_000 : 6000);
    let body: unknown;
    try {
      const url = call
        ? "https://opencode.ai/inference/go/openai/v1/chat/completions"
        : upstream + endpoint;
      const response = await fetchGo(url, {
        headers,
        signal,
        redirect: "error",
        ...(call ? { method: "POST", body: JSON.stringify(call.body) } : {}),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw upstreamError(response.status, endpoint);
      }
      body = await response.json();
    } catch (error) {
      if (error instanceof DomainError) throw error;
      if (signal.aborted)
        throw new DomainError(504, "OpenCode Go did not respond in time.");
      throw new DomainError(
        502,
        "OpenCode Go did not return a usable response.",
      );
    }
    const decoded = schema.safeParse(body);
    if (!decoded.success)
      throw new DomainError(
        502,
        "OpenCode Go returned an unexpected response.",
      );
    return decoded.data;
  }

  app.register(async (routes) => {
    routes.addHook("onRequest", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });
    routes.get(
      path,
      (): OpenCodeGoConnection => ({
        credential_source: credential().source,
      }),
    );
    routes.put(path, async (request) => {
      requireEditable();
      const { api_key } = save.parse(request.body);
      const { usage } = await requestGo("usage", allowance, api_key);
      replaceKey(file, api_key);
      return { credential_source: "stored" as const, usage };
    });
    routes.delete(path, (): OpenCodeGoConnection => {
      requireEditable();
      rmSync(file, { force: true });
      return { credential_source: "none" };
    });
    routes.get(path + "/models", async () => {
      const { data } = await requestGo("models", catalog, credential().key);
      const models = new Map<string, OpenCodeGoModel>();
      for (const { id, name, type } of data) {
        if (type === undefined || type === "chat")
          models.set(id, { id, name: name?.trim() || id });
      }
      return [...models.values()].sort((a, b) => a.name.localeCompare(b.name));
    });
    routes.get(path + "/usage", async () => {
      const { key } = credential();
      if (key === undefined)
        throw new DomainError(409, "Connect an OpenCode Go API key first.");
      const { usage } = await requestGo("usage", allowance, key);
      return usage;
    });
    openCodeGoPlanRoute(routes, database, repo, () => {
      const { key } = credential();
      if (key === undefined)
        throw new DomainError(
          409,
          "Connect an OpenCode Go API key in Configuration before planning",
        );
      return (runId, body) =>
        requestGo("plan", completion, key, { runId, body });
    });
  });
}
