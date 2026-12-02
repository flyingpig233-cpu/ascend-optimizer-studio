import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app";
import { settings } from "../../packages/shared/src/config";
import {
  fixtureGoFetch,
  fixtureGoKey,
  fixtureGoModel,
  fixtureGoUsage,
  noSubscriptionKey,
} from "../support/opencode-go";

const path = "/api/v1/config/llm/opencode-go";
const headers = { authorization: "Bearer test-operator" };
const withRoot = (root: string, goKey?: string) =>
  settings({
    STUDIO_DATA: root,
    STUDIO_OPERATOR_TOKEN: "test-operator",
    STUDIO_TELEMETRY_TOKEN: "test-telemetry",
    STUDIO_OPENCODE_GO_API_KEY: goKey,
  });

it("uses the workspace catalog and preserves a valid write-only key across restarts and failed rotation", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-go-test-"));
  const file = join(root, ".opencode-go-token");
  const options = withRoot(root);
  const start = () =>
    createApp(options, { opencodeGoFetch: fixtureGoFetch, serveWeb: false });
  let app = start().app;
  try {
    expect((await app.inject({ url: path })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          url: path,
          headers: { authorization: "Bearer test-telemetry" },
        })
      ).statusCode,
    ).toBe(401);
    expect((await app.inject({ url: path, headers })).json()).toEqual({
      credential_source: "none",
    });
    expect(
      (await app.inject({ url: path + "/usage", headers })).statusCode,
    ).toBe(409);
    expect(
      (await app.inject({ url: path + "/models", headers })).json(),
    ).toEqual([
      fixtureGoModel,
      { id: "public-preview", name: "public-preview" },
    ]);
    const malformed = await app.inject({
      method: "PUT",
      url: path,
      headers,
      payload: { api_key: "line\nbreak" },
    });
    expect(malformed.statusCode).toBe(400);
    expect(existsSync(file)).toBe(false);

    const stored = await app.inject({
      method: "PUT",
      url: path,
      headers,
      payload: { api_key: fixtureGoKey },
    });
    expect(stored.statusCode).toBe(200);
    expect(stored.headers["cache-control"]).toBe("no-store");
    expect(stored.json()).toEqual({
      credential_source: "stored",
      usage: fixtureGoUsage,
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(
      (await app.inject({ url: "/api/v1/config", headers })).body,
    ).not.toContain(fixtureGoKey);

    const bad = await app.inject({
      method: "PUT",
      url: path,
      headers,
      payload: { api_key: noSubscriptionKey },
    });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error).toContain(
      "does not have access to an OpenCode Go subscription",
    );
    expect(bad.body).not.toContain(noSubscriptionKey);

    await app.close();
    app = start().app;
    expect((await app.inject({ url: path, headers })).json()).toEqual({
      credential_source: "stored",
    });
    expect(
      (await app.inject({ url: path + "/models", headers })).json(),
    ).toEqual([fixtureGoModel]);
    expect(
      (await app.inject({ url: path + "/usage", headers })).json(),
    ).toEqual(fixtureGoUsage);
    const removed = await app.inject({ method: "DELETE", url: path, headers });
    expect(removed.json()).toEqual({ credential_source: "none" });
    expect(existsSync(file)).toBe(false);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps environment credentials read-only and rejects malformed provider metadata", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-go-env-"));
  const fetchGo: typeof fetch = async (url, init) =>
    String(url).endsWith("/models")
      ? Response.json({
          data: [{ name: "Missing model ID" }],
          secret: fixtureGoKey,
        })
      : fixtureGoFetch(url, init);
  const { app } = createApp(withRoot(root, fixtureGoKey), {
    opencodeGoFetch: fetchGo,
    serveWeb: false,
  });
  try {
    expect((await app.inject({ url: path, headers })).json()).toEqual({
      credential_source: "environment",
    });
    expect(
      (
        await app.inject({
          method: "PUT",
          url: path,
          headers,
          payload: { api_key: "replacement" },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (await app.inject({ method: "DELETE", url: path, headers })).statusCode,
    ).toBe(409);
    expect(
      (await app.inject({ url: path + "/usage", headers })).json(),
    ).toEqual(fixtureGoUsage);
    const invalid = await app.inject({ url: path + "/models", headers });
    expect(invalid.statusCode).toBe(502);
    expect(invalid.body).not.toContain(fixtureGoKey);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
