import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultConfig, settings, studioConfig } from "./config";
describe("runtime configuration", () => {
  it("starts a localhost fake setup and validates the default persisted configuration", () => {
    const root = mkdtempSync(join(tmpdir(), "studio-settings-"));
    try {
      const opts = settings({ STUDIO_DATA: root });
      expect(opts.host).toBe("127.0.0.1");
      const reopened = settings({ STUDIO_DATA: root });
      for (const kind of ["telemetry", "operator"] as const) {
        const token = `${kind}Token` as const;
        expect(opts[token]).toMatch(/^[a-f0-9]{64}$/);
        expect(reopened[token]).toBe(opts[token]);
        expect(statSync(join(root, `.${kind}-token`)).mode & 0o777).toBe(0o600);
      }
      expect(opts.operatorToken).not.toBe(opts.telemetryToken);
    } finally {
      rmSync(root, { recursive: true });
    }
    expect(studioConfig.parse(defaultConfig).benchmark.shapes).toEqual([
      [4096],
      [16384],
    ]);
  });
  it("requires independent credentials on remotely reachable listeners", () => {
    expect(() => settings({ STUDIO_HOST: "0.0.0.0" })).toThrow();
    expect(() =>
      settings({ STUDIO_TELEMETRY_TOKEN: "only-provider-token" }),
    ).toThrow();
    expect(() =>
      settings({
        STUDIO_HOST: "0.0.0.0",
        STUDIO_OPERATOR_TOKEN: "same",
        STUDIO_TELEMETRY_TOKEN: "same",
      }),
    ).toThrow();
    expect(
      settings({
        STUDIO_HOST: "0.0.0.0",
        STUDIO_OPERATOR_TOKEN: "one",
        STUDIO_TELEMETRY_TOKEN: "two",
      }).telemetryToken,
    ).toBe("two");
  });
});
