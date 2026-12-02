import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { validateEvent } from "../../../../packages/contracts/src/index";
import type { EventType } from "../../../../packages/contracts/src/index";
import { telemetryScopeHeader } from "../../../../packages/shared/src/credentials";
import type { Repository } from "../db/repository";
import { DomainError } from "../domain/errors";

const artifactUpload = z.strictObject({
  event: z.unknown(),
  content_base64: z.string().max(1398104),
});
export function telemetryRoutes(
  app: FastifyInstance,
  repo: Repository,
  wake: () => void,
) {
  const paths: Record<string, EventType | undefined> = {
    events: undefined,
    metrics: "metric.updated",
    heartbeat: "agent.heartbeat",
    artifacts: "artifact.registered",
  };
  const dedicated = new Set(Object.values(paths));
  for (const [endpoint, type] of Object.entries(paths)) {
    app.post(
      `/internal/v1/telemetry/${endpoint}`,
      { bodyLimit: endpoint === "artifacts" ? 1450000 : 600000 },
      async (request, reply) => {
        let event: unknown = request.body;
        let content: Buffer | undefined;
        if (endpoint === "artifacts") {
          const upload = artifactUpload.parse(request.body);
          event = upload.event;
          content = Buffer.from(upload.content_base64, "base64");
          if (
            content.length > 1048576 ||
            content.toString("base64") !== upload.content_base64
          )
            throw new DomainError(400, "Invalid artifact bytes");
        }
        if (!validateEvent(event)) {
          const firstError = validateEvent.errors
            ?.filter(
              (error) => error.keyword !== "const" && error.keyword !== "oneOf",
            )
            .at(0);
          throw new DomainError(
            400,
            firstError
              ? `Invalid telemetry event: ${firstError.instancePath} ${firstError.message}`
              : "Invalid telemetry event",
          );
        }
        if (type ? event.event_type !== type : dedicated.has(event.event_type))
          throw new DomainError(
            400,
            "Event type does not match telemetry endpoint",
          );
        if (event.event_type === "best_version.rolled_back")
          throw new DomainError(403, "Rollback requires operator control");
        const scope = request.headers[telemetryScopeHeader];
        if (typeof scope === "string") {
          if (
            event.event_type === "metric.updated" ||
            event.event_type === "device.updated"
          ) {
            const run = repo.getRun(scope);
            if (
              !run ||
              run.device_id !== event.payload.device_id ||
              run.mode !== event.payload.source
            )
              throw new DomainError(403, "Device is outside telemetry scope");
          } else if (scope !== event.run_id)
            throw new DomainError(403, "Run is outside telemetry scope");
        }
        const result = repo.ingest(event, content);
        if (!result.duplicate) wake();
        return reply.code(result.duplicate ? 200 : 201).send(result);
      },
    );
  }
}
