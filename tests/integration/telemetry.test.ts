import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app";
import { defaultConfig, settings } from "../../packages/shared/src/config";
import {
  telemetryScopeHeader,
  workerTelemetryToken,
} from "../../packages/shared/src/credentials";
import type { TelemetryEvent } from "../../packages/contracts/src/index";

const run_id = "run_test";
const token = "telemetry-secret";
function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "studio-api-"));
  const opts = settings({
    STUDIO_DATA: root,
    STUDIO_TELEMETRY_TOKEN: token,
    STUDIO_OPERATOR_TOKEN: "operator-secret",
  });
  const supervisor = async () => ({ ok: true, status: "running" }) as const;
  const opened = createApp(opts, { supervisor, serveWeb: false });
  opened.repo.createRun(run_id, defaultConfig, "fake");
  return {
    ...opened,
    opts,
    close: async () => {
      await opened.app.close();
      rmSync(root, { recursive: true });
    },
  };
}
const timestamp = "2026-12-02T10:00:00.000Z";
const base = { schema_version: 1, timestamp, level: "info", run_id } as const;
const start = {
  ...base,
  event_id: "evt_1",
  sequence: 1,
  event_type: "run.started",
  payload: { mode: "fake" },
} satisfies TelemetryEvent;
const telemetryHeaders = { authorization: "Bearer " + token };
const operatorHeaders = { authorization: "Bearer operator-secret" };

it("separates operator from telemetry credentials, validates payload and deduplicates delivery", async () => {
  const fx = makeFixture();
  try {
    const url = "/internal/v1/telemetry/events";
    const submit = (
      payload: unknown,
      headers: Record<string, string> = telemetryHeaders,
    ) =>
      fx.app.inject({
        method: "POST",
        url,
        payload: JSON.stringify(payload),
        headers: { ...headers, "content-type": "application/json" },
      });
    expect((await submit(start, operatorHeaders)).statusCode).toBe(401);
    const scope = {
      authorization: "Bearer " + workerTelemetryToken(token, run_id),
      [telemetryScopeHeader]: run_id,
    };
    expect(
      (await submit({ ...start, run_id: "other" }, scope)).statusCode,
    ).toBe(403);
    expect(
      (await submit(start, { ...scope, [telemetryScopeHeader]: "other" }))
        .statusCode,
    ).toBe(401);
    for (const headers of [undefined, scope, telemetryHeaders]) {
      const denied = await fx.app.inject({
        method: "PUT",
        url: "/api/v1/config",
        headers,
        payload: { ...defaultConfig, max_iterations: 17 },
      });
      expect(denied.statusCode).toBe(401);
    }
    expect(fx.repo.getConfig().max_iterations).toBe(
      defaultConfig.max_iterations,
    );
    expect(
      (
        await fx.app.inject({
          method: "POST",
          url: "/api/v1/runs",
          headers: operatorHeaders,
          payload: { config: { ...defaultConfig, device_id: "ascend-0" } },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await submit({ ...start, payload: { mode: "fake", extra: true } }))
        .statusCode,
    ).toBe(400);
    const accepted = await submit(start, scope);
    expect(accepted.statusCode).toBe(201);
    expect((await submit(start)).json()).toEqual({
      cursor: accepted.json().cursor,
      duplicate: true,
    });
    expect(
      (await submit({ ...start, timestamp: "2026-12-02T10:00:01Z" }))
        .statusCode,
    ).toBe(409);
    expect(
      (await fx.app.inject({ url: "/api/v1/runs", headers: telemetryHeaders }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await fx.app.inject({
          url: "/api/v1/runs/" + run_id,
          headers: operatorHeaders,
        })
      ).json().status,
    ).toBe("RUNNING");
    expect(
      (
        await fx.app.inject({
          url: "/api/v1/runs?limit=0",
          headers: operatorHeaders,
        })
      ).statusCode,
    ).toBe(400);

    const content = Buffer.from("agent report");
    const artifact = {
      ...base,
      event_id: "evt_2",
      sequence: 2,
      event_type: "artifact.registered",
      payload: {
        artifact_id: "report",
        name: "report.txt",
        kind: "agent",
        media_type: "text/plain",
        size: content.length,
        sha256: createHash("sha256").update(content).digest("hex"),
      },
    } satisfies TelemetryEvent;
    const artifacts = "/internal/v1/telemetry/artifacts";
    const upload = async (content_base64: string) =>
      fx.app.inject({
        method: "POST",
        url: artifacts,
        headers: telemetryHeaders,
        payload: { event: artifact, content_base64 },
      });
    expect((await upload("../xyz")).statusCode).toBe(400);
    expect((await upload(content.toString("base64"))).statusCode).toBe(201);
    const download = await fx.app.inject({
      url: `/api/v1/runs/${run_id}/artifacts/report/download`,
      headers: operatorHeaders,
    });
    expect(download.headers["content-disposition"]).toBe(
      'attachment; filename="report.txt"',
    );
    expect(download.rawPayload).toEqual(content);
  } finally {
    await fx.close();
  }
});

it("resumes the committed SSE cursor across an API restart and emits live arrivals", async () => {
  const fx = makeFixture();
  const url = "/internal/v1/telemetry/events";
  const post = (app: typeof fx.app, event: TelemetryEvent) =>
    app.inject({
      method: "POST",
      url,
      headers: telemetryHeaders,
      payload: event,
    });
  let second: typeof fx.app | undefined;
  async function stream(app: typeof fx.app, cursor?: number) {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const abort = new AbortController();
    const response = await fetch(address + "/api/v1/stream", {
      headers: {
        ...operatorHeaders,
        ...(cursor === undefined ? {} : { "last-event-id": String(cursor) }),
      },
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]),
    });
    expect(response.ok).toBe(true);
    const reader = response.body!.getReader();
    let buffer = "";
    const decoder = new TextDecoder();
    return {
      abort: () => abort.abort(),
      async next() {
        while (!buffer.includes("\n\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("SSE ended unexpectedly");
          buffer += decoder.decode(chunk.value, { stream: true });
        }
        const end = buffer.indexOf("\n\n");
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        return frame;
      },
    };
  }
  try {
    const feed = await stream(fx.app);
    expect(await feed.next()).toMatch(/id: 0/);
    const first = await post(fx.app, start);
    expect(first.statusCode).toBe(201);
    expect(await feed.next()).toContain('"event_id":"evt_1"');
    feed.abort();
    await fx.app.close();
    second = createApp(fx.opts, { serveWeb: false }).app;
    const iteration = {
      ...base,
      event_id: "evt_2",
      sequence: 2,
      iteration_id: "iter_1",
      event_type: "iteration.started",
      payload: { number: 1 },
    } satisfies TelemetryEvent;
    expect((await post(second, iteration)).statusCode).toBe(201);
    const reconnected = await stream(second, first.json().cursor);
    expect(await reconnected.next()).toContain("event: ready");
    expect(await reconnected.next()).toContain('"event_id":"evt_2"');
    const phase = {
      ...base,
      event_id: "evt_3",
      sequence: 3,
      iteration_id: "iter_1",
      event_type: "agent.phase.changed",
      payload: { phase: "ANALYZING" },
    } satisfies TelemetryEvent;
    expect((await post(second, phase)).statusCode).toBe(201);
    expect(await reconnected.next()).toContain('"event_id":"evt_3"');
    reconnected.abort();
  } finally {
    await second?.close();
    await fx.close();
  }
});
