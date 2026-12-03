import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { createApp } from "../../apps/api/src/app";
import { defaultConfig, settings } from "../../packages/shared/src/config";
import { workerTelemetryToken } from "../../packages/shared/src/credentials";
import {
  fixtureGoFetch,
  fixtureGoKey,
  fixtureGoModel,
} from "../support/opencode-go";
import { startStudio } from "../support/studio";

const runId = "dashboard_fixture";
const play = promisify(execFile);

async function fixture(
  authenticated = false,
  appOptions?: Parameters<typeof createApp>[1],
  env: NodeJS.ProcessEnv = {},
) {
  const root = mkdtempSync(join(tmpdir(), "studio-browser-"));
  const workspace = mkdtempSync(join(root, "worker-"));
  const opts = settings({
    STUDIO_DATA: root,
    ...(authenticated
      ? {
          STUDIO_OPERATOR_TOKEN: "e2e-operator",
          STUDIO_TELEMETRY_TOKEN: "e2e-telemetry",
        }
      : {}),
    ...env,
  });
  const { app, repo } = createApp(opts, appOptions);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const run = () => {
    const row = repo.createRun(
      runId,
      { ...defaultConfig, max_iterations: 1 },
      "fake",
    );
    const python =
      process.env.STUDIO_PYTHON ??
      (existsSync(".venv/bin/python")
        ? resolve(".venv/bin/python")
        : "python3");
    return play(python, ["-m", "agent.fake_agent"], {
      cwd: workspace,
      timeout: 8000,
      env: {
        ...process.env,
        PYTHONPATH: resolve("python"),
        STUDIO_RUN_ID: row.id,
        STUDIO_RUN_CONFIG: JSON.stringify(row.config),
        STUDIO_WORK_DIR: workspace,
        STUDIO_HEARTBEAT_FILE: join(workspace, "heartbeat.json"),
        STUDIO_FAKE_STEP_SECONDS: "0.016",
        STUDIO_TELEMETRY_URL: address,
        STUDIO_TELEMETRY_TOKEN: workerTelemetryToken(
          opts.telemetryToken,
          row.id,
        ),
      },
    });
  };
  return {
    address,
    run,
    operatorToken: opts.operatorToken,
    close: async () => {
      await app.close();
      rmSync(root, { recursive: true });
    },
  };
}

test("renders an actual worker's telemetry without reloading and navigates responsive views", async ({
  page,
}) => {
  const fx = await fixture();
  try {
    await page.goto(fx.address);
    await page.getByLabel("Operator token").fill(fx.operatorToken);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Overview", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("No optimization runs yet")).toBeVisible();
    await expect(page.getByLabel("Live feed")).toBeVisible();
    await fx.run();
    await expect(
      page.getByRole("heading", { name: defaultConfig.objective }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Latest Experiments" }),
    ).toBeVisible();
    await expect(
      page.locator(".objective-state").getByText("COMPLETED", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("SIMULATION", { exact: true })).toBeVisible();
    await expect(page.locator("canvas").first()).toBeVisible();

    const nav = page.getByRole("navigation", { name: "Main navigation" });
    for (const section of [
      "Agent Live",
      "Experiments",
      "Performance",
      "Evolution",
      "Devices",
      "Logs & Artifacts",
      "Configuration",
    ]) {
      await nav.getByRole("link", { name: section, exact: true }).click();
      await expect(
        page.getByRole("heading", { name: section, exact: true, level: 1 }),
      ).toBeVisible();
      await expect(
        page.getByText("Request failed", { exact: true }),
      ).toHaveCount(0);
    }
    await nav.getByRole("link", { name: "Experiments", exact: true }).click();
    await page
      .getByRole("row")
      .filter({ hasText: "unrolled" })
      .getByRole("link")
      .first()
      .click();
    await expect(page.locator(".monaco-diff-editor")).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Benchmark evidence" }),
    ).toBeVisible();
    const download = page.waitForEvent("download");
    await page
      .getByRole("region", { name: "Registered artifacts" })
      .getByRole("button", { name: /download/i })
      .first()
      .click();
    expect(await (await download).failure()).toBeNull();

    await nav.getByRole("link", { name: "Evolution", exact: true }).click();
    await page
      .getByRole("button", { name: "Roll back to this version" })
      .click();
    await page.getByRole("button", { name: "Confirm rollback" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "Rollback accepted" }),
    ).toBeVisible();
    await page.setViewportSize({ width: 390, height: 820 });
    await expect(
      nav.getByRole("link", { name: "Overview", exact: true }),
    ).toBeVisible();
    await nav.getByRole("link", { name: "Overview", exact: true }).click();
    await expect(page.locator(".metric-grid")).toBeVisible();
    expect(
      await page.locator("body").evaluate((node) => node.scrollWidth),
    ).toBeLessThanOrEqual(390);
  } finally {
    await fx.close();
  }
});

test("prompts for an operator token on an authenticated installation", async ({
  page,
}) => {
  const fx = await fixture(true);
  try {
    await page.goto(fx.address);
    await expect(
      page.getByRole("heading", { name: "Connect to Studio" }),
    ).toBeVisible();
    await page.getByLabel("Operator token").fill("wrong");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("did not accept");
    await page.getByLabel("Operator token").fill("e2e-operator");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Overview", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Live feed")).toBeVisible();
  } finally {
    await fx.close();
  }
});

test("controls an isolated worker and restores live updates after the backend restarts", async ({
  page,
}) => {
  test.setTimeout(20000);
  const fx = await startStudio({ fakeStep: "0.16", serveWeb: true });
  try {
    await page.goto(fx.base + "/configuration");
    await page.getByLabel("Operator token").fill(fx.operatorToken);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    const objective = page.getByRole("textbox", {
      name: "Objective",
      exact: true,
    });
    await objective.fill("Saved optimization defaults");
    await page
      .getByRole("button", { name: "Save defaults", exact: true })
      .click();
    await expect(page.getByText("Default configuration saved.")).toBeVisible();
    await objective.fill("Start with the current form only");
    await page.getByRole("button", { name: "Start run", exact: true }).click();
    const pause = page.getByRole("button", { name: "Pause", exact: true });
    const resume = page.getByRole("button", { name: "Resume", exact: true });
    await expect(pause).toBeEnabled();
    expect(fx.repo().getConfig().objective).toBe("Saved optimization defaults");
    const [run] = fx.repo().listRuns({ limit: 1, offset: 0 });
    expect(run?.objective).toBe("Start with the current form only");
    await pause.click();
    await expect(resume).toBeEnabled();

    await fx.stopBackend();
    await expect(
      page.getByText("Live updates disconnected", { exact: false }),
    ).toBeVisible();
    const replay = page.waitForResponse(
      (response) =>
        response.ok() &&
        response.url().endsWith("/api/v1/stream") &&
        Number(response.request().headers()["last-event-id"]) > 0,
    );
    await fx.startBackend();
    await replay;
    await expect(page.getByLabel("Live feed")).toBeVisible();
    await expect(resume).toBeEnabled();
    await resume.click();
    await expect(pause).toBeEnabled();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(
      page.locator(".ops-current-run").getByText("STOPPED", { exact: true }),
    ).toBeVisible();
  } finally {
    await fx.close();
  }
});

test("configures OpenCode Go, persists the selected model and removes the key", async ({
  page,
}) => {
  const fx = await fixture(true, { opencodeGoFetch: fixtureGoFetch });
  try {
    await page.goto(fx.address + "/configuration");
    await page.getByLabel("Operator token").fill(fx.operatorToken);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    const key = page.getByLabel("OpenCode Go API key");
    await key.fill("oc_sk_revoked_fixture");
    await page.getByRole("button", { name: "Verify and save key" }).click();
    await expect(
      page.getByText("OpenCode Go rejected the API key."),
    ).toBeVisible();
    await expect(
      page.getByText("Not connected", { exact: true }),
    ).toBeVisible();

    await key.fill(fixtureGoKey);
    await page.getByRole("button", { name: "Verify and save key" }).click();
    await expect(page.getByText("Key stored on server")).toBeVisible();
    await expect(key).toHaveValue("");
    await expect(page.getByText("100% used · Limit reached")).toBeVisible();

    const provider = page.getByRole("combobox", { name: "Model provider" });
    const model = page.getByRole("combobox", {
      name: "Agent model",
      exact: true,
    });
    const modelId = "opencode-go/" + fixtureGoModel.id;
    await provider.selectOption({ label: "OpenCode Go" });
    await model.selectOption(modelId);
    await page
      .getByRole("button", { name: "Save defaults", exact: true })
      .click();
    await expect(page.getByText("Default configuration saved.")).toBeVisible();

    await page.reload();
    await expect(provider).toHaveValue("go");
    await expect(model).toHaveValue(modelId);
    await expect(key).toHaveValue("");
    await page.getByRole("button", { name: "Check usage" }).click();
    await expect(
      page.getByText("Go subscription access verified."),
    ).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Remove key" }).click();
    await expect(
      page.getByText("Not connected", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Check usage" })).toHaveCount(
      0,
    );
    await expect(model).toHaveValue(modelId);
  } finally {
    await fx.close();
  }
});

test("starts an automatic CdistGrad run with a reserved device and Go model", async ({
  page,
}) => {
  const fx = await fixture(
    true,
    { opencodeGoFetch: fixtureGoFetch },
    {
      STUDIO_MODE: "ascend",
      STUDIO_CDISTGRAD_AUTO_DEVICES: "ascend-3,ascend-5",
    },
  );
  try {
    await page.goto(fx.address + "/configuration");
    await page.getByLabel("Operator token").fill(fx.operatorToken);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page
      .getByRole("button", { name: "Optimize CdistGrad automatically" })
      .click();
    const device = page.getByRole("combobox", { name: "Reserved device" });
    await expect(device.getByRole("option")).toHaveText([
      "ascend-3",
      "ascend-5",
    ]);
    await device.selectOption("ascend-5");
    const agentModel = "opencode-go/" + fixtureGoModel.id;
    await page
      .getByRole("combobox", { name: "Agent model" })
      .selectOption(agentModel);
    const response = page.waitForResponse(
      (reply) =>
        new URL(reply.url()).pathname === "/api/v1/runs" &&
        reply.request().method() === "POST",
    );
    await page
      .getByRole("button", { name: "Start automatic optimization" })
      .click();
    const started = await response;
    expect(started.status()).toBe(201);
    expect(await started.json()).toMatchObject({
      operator: "cdistgrad-auto",
      device_id: "ascend-5",
      config: {
        auto_promote: true,
        agent_model: agentModel,
        benchmark: {
          dtype: "float32",
          shapes: [
            [1, 3, 17, 8],
            [1, 3, 5123, 7],
          ],
        },
      },
    });
    await expect(page.getByText(/Run queued and selected/)).toBeVisible();
  } finally {
    await fx.close();
  }
});
