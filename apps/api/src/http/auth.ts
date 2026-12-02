import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Settings } from "../../../../packages/shared/src/config";
import { identifier } from "../../../../packages/shared/src/config";
import {
  telemetryScopeHeader,
  workerTelemetryToken,
} from "../../../../packages/shared/src/credentials";
import { openCodeGoPlanPath } from "../../../../packages/shared/src/llm";
import { DomainError } from "../domain/errors";

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}
function matches(request: FastifyRequest, expected: string) {
  const supplied = request.headers.authorization;
  return (
    typeof supplied === "string" &&
    supplied.startsWith("Bearer ") &&
    timingSafeEqual(digest(supplied.slice(7)), digest(expected))
  );
}
export function auth(app: FastifyInstance, settings: Settings) {
  app.addHook("onRequest", async (request) => {
    const url = request.routeOptions.url;
    const planning = url === openCodeGoPlanPath;
    if (planning || url?.startsWith("/internal/v1/telemetry/")) {
      const scope = request.headers[telemetryScopeHeader];
      const valid =
        scope === undefined
          ? !planning && matches(request, settings.telemetryToken)
          : typeof scope === "string" &&
            identifier.safeParse(scope).success &&
            matches(
              request,
              workerTelemetryToken(settings.telemetryToken, scope),
            );
      if (!valid)
        throw new DomainError(
          401,
          planning
            ? "Run-scoped worker credential required"
            : "Invalid telemetry credential",
        );
      return;
    }
    if (!url?.startsWith("/api/v1/")) return;
    if (!matches(request, settings.operatorToken))
      throw new DomainError(401, "Operator credential required");
    if (request.method !== "GET" && request.method !== "HEAD") {
      const origin = request.headers.origin;
      if (
        origin &&
        (origin === "null" || URL.parse(origin)?.host !== request.host)
      ) {
        // Vite rewrites neither Host nor Origin; production uses a same-origin proxy.
        throw new DomainError(403, "Cross-origin mutations are not allowed");
      }
      if (request.headers["sec-fetch-site"] === "cross-site")
        throw new DomainError(403, "Cross-site mutations are not allowed");
    }
  });
}
