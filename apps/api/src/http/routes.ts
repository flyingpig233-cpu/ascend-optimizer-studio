import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  identifier,
  studioConfig,
  defaultConfig,
} from "../../../../packages/shared/src/config";
import type { Settings } from "../../../../packages/shared/src/config";
import { lifecycleCommand } from "../../../../packages/shared/src/ipc";
import type { SupervisorClient } from "../../../../packages/shared/src/ipc";
import schema from "../../../../packages/contracts/telemetry-v1.schema.json" with { type: "json" };
import type { Repository } from "../db/repository";
import { DomainError } from "../domain/errors";
import { Lifecycle } from "../domain/lifecycle";

const pageShape = {
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(500))
    .default(50),
  offset: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().nonnegative().max(1000000))
    .default(0),
};
const pageQuery = z.strictObject(pageShape);
type Page = z.infer<typeof pageQuery>;
const idPath = z.object({ id: identifier });
const date = z.iso
  .datetime()
  .transform((value) => new Date(value).toISOString());
const dateRange = { from: date.optional(), to: date.optional() };
const runCommands = z.discriminatedUnion("command", [
  z.strictObject({ command: lifecycleCommand }),
  z.strictObject({ command: z.literal("rollback"), experiment_id: identifier }),
]);
const withDates = (value: { from?: string; to?: string }) =>
  !value.from || !value.to || value.from <= value.to;
const expand = (page: Page) => ({ limit: page.limit + 1, offset: page.offset });
function paginated<T>(items: T[], page: Page) {
  const more = items.length > page.limit;
  return {
    items: more ? items.slice(0, page.limit) : items,
    next_offset: more ? page.offset + page.limit : null,
  };
}
function found<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null)
    throw new DomainError(404, label + " not found");
  return value;
}

export function apiRoutes(
  app: FastifyInstance,
  repo: Repository,
  supervisor: SupervisorClient,
  settings: Settings,
  wake: () => void,
) {
  const lifecycle = new Lifecycle(repo, supervisor, settings, wake);
  let recovery: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  app.addHook("onListen", async () => {
    timer = setInterval(() => {
      recovery ??= lifecycle
        .reconcile()
        .catch((error) => {
          app.log.error({ err: error }, "queued run dispatch failed");
        })
        .finally(() => {
          recovery = undefined;
        });
    }, 1500).unref();
  });
  app.addHook("preClose", async () => {
    clearInterval(timer);
    await recovery;
  });
  const getId = (request: FastifyRequest) => idPath.parse(request.params).id;
  const runId = (request: FastifyRequest) =>
    found(repo.getRun(getId(request)), "Run").id;
  const experiment = async (request: FastifyRequest) =>
    found(await repo.findExperiment(getId(request)), "Experiment");
  const metric = z.enum(schema.definitions.metricName.enum);
  const eventType = z.enum(schema.properties.event_type.enum);

  app.register(
    async (api) => {
      api.get("/system/health", async () => {
        const state = await supervisor({ action: "health" });
        return {
          status: state.ok ? "ok" : "degraded",
          database: "ready",
          supervisor: state.ok ? "ready" : "unavailable",
          mode: settings.mode,
          cdistgrad_auto_devices: settings.cdistGradAutoDevices,
          timestamp: new Date().toISOString(),
        };
      });
      api.get("/dashboard/overview", async (request) => {
        const { run_id } = z
          .strictObject({ run_id: identifier.optional() })
          .parse(request.query);
        if (run_id) found(repo.getRun(run_id), "Run");
        return { ...(await repo.getOverview(run_id)), mode: settings.mode };
      });
      api.get("/devices", async (request) => {
        const p = pageQuery.parse(request.query);
        return paginated(await repo.listDevices(expand(p)), p);
      });
      api.get("/runs", (request) => {
        const p = pageQuery.parse(request.query);
        return paginated(repo.listRuns(expand(p)), p);
      });
      api.post("/runs", async (request, reply) => {
        const { config } = z
          .strictObject({ config: studioConfig.optional() })
          .parse(request.body ?? {});
        const run = await lifecycle.start(config ?? repo.getConfig());
        return reply
          .code(201)
          .header("Location", "/api/v1/runs/" + run.id)
          .send(run);
      });
      api.get("/runs/:id", (request) =>
        found(repo.getRun(getId(request)), "Run"),
      );
      api.post("/runs/:id/commands", async (request, reply) => {
        const id = runId(request);
        const body = runCommands.parse(request.body);
        if (body.command === "rollback") {
          const target = found(
            await repo.getExperiment(id, body.experiment_id),
            "Experiment",
          );
          const result = repo.ingest({
            schema_version: 1,
            event_id: randomUUID(),
            sequence: 1,
            timestamp: new Date().toISOString(),
            run_id: id,
            iteration_id: target.iteration_id,
            experiment_id: target.id,
            event_type: "best_version.rolled_back",
            level: "warn",
            payload: { reason: "Operator selected an accepted ancestor" },
          });
          wake();
          return reply.code(202).send({ run_id: id, cursor: result.cursor });
        }
        return reply.code(202).send(await lifecycle.control(id, body.command));
      });
      api.get("/runs/:id/events", async (request) => {
        const id = runId(request);
        const { q, level, type, ...p } = z
          .strictObject({
            ...pageShape,
            q: z.string().trim().min(1).max(120).optional(),
            level: z.enum(schema.definitions.level.enum).optional(),
            type: eventType.optional(),
          })
          .parse(request.query);
        return paginated(
          await repo.listEvents(id, expand(p), { q, level, type }),
          p,
        );
      });
      api.get("/runs/:id/iterations", async (request) => {
        const id = runId(request);
        const p = pageQuery.parse(request.query);
        return paginated(await repo.listIterations(id, expand(p)), p);
      });
      api.get("/runs/:id/experiments", async (request) => {
        const id = runId(request);
        const { iteration_id, ...p } = z
          .strictObject({ ...pageShape, iteration_id: identifier.optional() })
          .parse(request.query);
        return paginated(
          await repo.listExperiments(id, expand(p), iteration_id),
          p,
        );
      });
      api.get("/runs/:id/artifacts", async (request) => {
        const id = runId(request);
        const p = pageQuery.parse(request.query);
        return paginated(await repo.listArtifacts(id, expand(p)), p);
      });
      api.get("/runs/:id/benchmarks", async (request) => {
        const id = runId(request);
        const { experiment_id, shape, from, to, ...p } = z
          .strictObject({
            ...pageShape,
            experiment_id: identifier.optional(),
            shape: z
              .string()
              .regex(/^\[[0-9]+(?:,[0-9]+){0,7}\]$/)
              .max(100)
              .optional(),
            ...dateRange,
          })
          .refine(withDates, "from must precede to")
          .parse(request.query);
        return paginated(
          await repo.listBenchmarks(id, expand(p), {
            experimentId: experiment_id,
            shape,
            from,
            to,
          }),
          p,
        );
      });
      api.get("/experiments/:id", experiment);
      api.get("/experiments/:id/diff", async (request) => {
        const current = await experiment(request);
        const { against } = z
          .strictObject({ against: identifier.optional() })
          .parse(request.query);
        const originalId = against ?? current.parent_experiment_id;
        const original = originalId
          ? found(
              await repo.getExperiment(current.run_id, originalId),
              "Comparison experiment",
            )
          : null;
        return {
          original: original?.source_snapshot ?? "",
          modified: current.source_snapshot ?? "",
          language: current.language ?? "text",
          original_id: original?.id ?? null,
          modified_id: current.id,
        };
      });
      api.get("/experiments/:id/artifacts", async (request) => {
        const current = await experiment(request);
        const p = pageQuery.parse(request.query);
        return paginated(
          await repo.listArtifacts(current.run_id, expand(p), current.id),
          p,
        );
      });
      api.get("/runs/:id/evolution", async (request) => {
        const id = runId(request);
        const p = pageQuery.parse(request.query);
        const { experiments, ...tree } = found(
          await repo.getEvolution(id, expand(p)),
          "Run",
        );
        return { ...tree, experiments: paginated(experiments, p) };
      });
      api.get(
        "/runs/:id/artifacts/:artifactId/download",
        async (request, reply) => {
          const id = runId(request);
          const { artifactId } = z
            .object({ artifactId: identifier })
            .parse(request.params);
          const artifact = found(
            await repo.getArtifact(id, artifactId),
            "Artifact",
          );
          const filename =
            artifact.name
              .replace(/[^A-Za-z0-9._-]/g, "_")
              .replace(/^\.+/, "") || "artifact";
          return reply
            .header("Content-Disposition", `attachment; filename="${filename}"`)
            .header("ETag", '"' + artifact.sha256 + '"')
            .header("X-Content-Type-Options", "nosniff")
            .type("application/octet-stream")
            .send(artifact.content);
        },
      );
      api.get("/metrics/latest", async (request) => {
        const { device_id, name, ...p } = z
          .strictObject({
            ...pageShape,
            device_id: identifier.optional(),
            name: metric.optional(),
          })
          .parse(request.query);
        return paginated(
          await repo.listLatestMetrics(device_id, expand(p), name),
          p,
        );
      });
      api.get("/metrics/query", async (request) => {
        const { device_id, name, from, to, source, ...p } = z
          .strictObject({
            ...pageShape,
            device_id: identifier.optional(),
            name: metric.optional(),
            source: z.enum(schema.definitions.source.enum).optional(),
            ...dateRange,
          })
          .refine(withDates, "from must precede to")
          .parse(request.query);
        return paginated(
          await repo.listMetricSamples(device_id, expand(p), name, {
            from,
            to,
            source,
          }),
          p,
        );
      });
      api.get("/config", () => repo.getConfig());
      api.put("/config", (request) =>
        repo.putConfig(studioConfig.parse(request.body)),
      );
      api.get("/config/defaults", () => defaultConfig);
    },
    { prefix: "/api/v1" },
  );
}
