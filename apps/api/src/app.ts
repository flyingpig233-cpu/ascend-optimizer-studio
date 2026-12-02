import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import { ZodError } from "zod";
import type { Settings } from "../../../packages/shared/src/config";
import { connectSupervisor } from "../../../packages/shared/src/ipc";
import type { SupervisorClient } from "../../../packages/shared/src/ipc";
import { openDatabase } from "./db/database";
import { Repository } from "./db/repository";
import { DomainError } from "./domain/errors";
import { auth } from "./http/auth";
import { opencodeGoRoutes } from "./http/opencode-go";
import { apiRoutes } from "./http/routes";
import { streamRoutes } from "./http/sse";
import { telemetryRoutes } from "./http/telemetry";

export function createApp(
  settings: Settings,
  options: {
    supervisor?: SupervisorClient;
    logger?: boolean;
    opencodeGoFetch?: typeof fetch;
    serveWeb?: boolean;
  } = {},
) {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 65536,
    requestTimeout: 30000,
  });
  const db = openDatabase(settings.database);
  const repo = new Repository(db);
  app.addHook("onClose", async () => db.close());
  app.addHook("onSend", async (_request, reply) => {
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer");
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError)
      return reply.code(400).send({
        error: "Invalid request",
        issues: error.issues.map(({ path, message }) => ({ path, message })),
      });
    if (error instanceof DomainError)
      return reply.code(error.statusCode).send({ error: error.message });
    if (
      typeof error === "object" &&
      error &&
      "statusCode" in error &&
      typeof error.statusCode === "number" &&
      error.statusCode >= 400 &&
      error.statusCode < 500
    )
      return reply.code(error.statusCode).send({
        error:
          error.statusCode === 413 ? "Request too large" : "Invalid request",
      });
    request.log.error({ err: error }, "request failed");
    return reply.code(500).send({ error: "Internal error" });
  });
  auth(app, settings);
  opencodeGoRoutes(app, settings, db, repo, options.opencodeGoFetch);
  const wake = streamRoutes(app, repo);
  telemetryRoutes(app, repo, wake);
  apiRoutes(
    app,
    repo,
    options.supervisor ?? connectSupervisor(settings.socket),
    settings,
    wake,
  );
  const staticDir = fileURLToPath(new URL("../../web/dist/", import.meta.url));
  if (options.serveWeb !== false && existsSync(staticDir + "index.html")) {
    app.register(fastifyStatic, { root: staticDir, wildcard: false });
    app.setNotFoundHandler((request, reply) => {
      if (
        request.method === "GET" &&
        !/^(\/api|\/internal|\/assets)(\/|$)/.test(request.url) &&
        request.headers.accept?.includes("text/html")
      )
        return reply.sendFile("index.html");
      return reply.code(404).send({ error: "Route not found" });
    });
  } else
    app.setNotFoundHandler((_request, reply) =>
      reply.code(404).send({ error: "Route not found" }),
    );
  return { app, repo };
}
