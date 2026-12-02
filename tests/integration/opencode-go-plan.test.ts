import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app";
import { defaultConfig, settings } from "../../packages/shared/src/config";
import { workerTelemetryToken } from "../../packages/shared/src/credentials";
import { openCodeGoPlanPath } from "../../packages/shared/src/llm";
import { fixtureGoKey, fixtureGoModel } from "../support/opencode-go";

const model = "opencode-go/" + fixtureGoModel.id;
const proposal = {
  strategy: "ascendc-t1024-b8",
  hypothesis: "Use 1024-element tiles and distribute them across eight blocks.",
  steps: ["Use the same input shapes and measure synchronized latency."],
};
const page = { limit: 20, offset: 0 };

async function fixture(proposed = proposal) {
  const root = mkdtempSync(join(tmpdir(), "studio-go-plan-"));
  const opts = settings({
    STUDIO_MODE: "ascend",
    STUDIO_DATA: root,
    STUDIO_OPERATOR_TOKEN: "test-operator",
    STUDIO_TELEMETRY_TOKEN: "test-telemetry",
    STUDIO_OPENCODE_GO_API_KEY: fixtureGoKey,
  });
  const requests: {
    session: string | null;
    body: {
      model: string;
      messages: { content: string }[];
      max_completion_tokens: number;
    };
  }[] = [];
  const fetchGo: typeof fetch = async (url, init) => {
    expect(url).toBe(
      "https://opencode.ai/inference/go/openai/v1/chat/completions",
    );
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${fixtureGoKey}`);
    requests.push({
      session: headers.get("x-opencode-session"),
      body: JSON.parse(String(init?.body)),
    });
    return Response.json({
      choices: [
        {
          message: {
            content: "```json\n" + JSON.stringify(proposed) + "\n```",
          },
        },
      ],
      usage: { prompt_tokens: 150, completion_tokens: 42 },
    });
  };
  const appOptions = { opencodeGoFetch: fetchGo, serveWeb: false };
  let studio = createApp(opts, appOptions);
  let base = await studio.app.listen({ host: "127.0.0.1", port: 0 });
  const python =
    process.env.STUDIO_PYTHON ??
    (existsSync(".venv/bin/python") ? resolve(".venv/bin/python") : "python3");
  return {
    root,
    requests,
    repo: () => studio.repo,
    run(
      id: string,
      maxTokens = defaultConfig.max_tokens,
      mode: "ascend" | "fake" = "ascend",
    ) {
      mkdirSync(join(root, id));
      return studio.repo.createRun(
        id,
        {
          ...defaultConfig,
          device_id: mode === "ascend" ? "ascend-0" : "fake-0",
          agent_model: model,
          max_iterations: 2,
          max_tokens: maxTokens,
        },
        mode,
      );
    },
    request(
      id: string,
      bearer = workerTelemetryToken(opts.telemetryToken, id),
    ) {
      return studio.app.inject({
        method: "POST",
        url: openCodeGoPlanPath,
        headers: { authorization: `Bearer ${bearer}`, "x-studio-run-id": id },
        payload: { iteration: 2 },
      });
    },
    launch(id: string, interrupt = "") {
      const run = studio.repo.getRun(id)!;
      return promisify(execFile)(
        python,
        [resolve("tests/support/opencode-go-worker.py")],
        {
          timeout: 6000,
          env: {
            ...process.env,
            PYTHONPATH: resolve("python"),
            STUDIO_RUN_ID: id,
            STUDIO_RUN_CONFIG: JSON.stringify(run.config),
            STUDIO_WORK_DIR: join(root, id),
            STUDIO_HEARTBEAT_FILE: "heartbeat.json",
            STUDIO_TELEMETRY_URL: base,
            STUDIO_TELEMETRY_TOKEN: workerTelemetryToken(
              opts.telemetryToken,
              id,
            ),
            STUDIO_TEST_INTERRUPT: interrupt,
            STUDIO_OPENCODE_GO_API_KEY: undefined,
          },
        },
      );
    },
    async restart() {
      await studio.app.close();
      studio = createApp(opts, appOptions);
      base = await studio.app.listen({ host: "127.0.0.1", port: 0 });
    },
    async close() {
      await studio.app.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

it("uses the captured model and measured lineage, then replays its plan across API and Worker restarts", async () => {
  const fx = await fixture();
  try {
    const run = fx.run("go_evolution");
    fx.repo().putConfig({
      ...defaultConfig,
      agent_model: "opencode-go/another-default",
    });
    expect((await fx.request(run.id, "test-telemetry")).statusCode).toBe(401);
    expect(
      (
        await fx.request(
          run.id,
          workerTelemetryToken("test-telemetry", "different-run"),
        )
      ).statusCode,
    ).toBe(401);
    expect((await fx.request(run.id)).statusCode).toBe(409);
    expect(fx.requests).toHaveLength(0);

    await expect(fx.launch(run.id, "after-plan")).rejects.toMatchObject({
      code: 72,
    });
    const [request] = fx.requests;
    expect(request).toMatchObject({
      session: run.id,
      body: { model: fixtureGoModel.id, max_completion_tokens: 1024 },
    });
    expect(JSON.parse(request!.body.messages[1]!.content)).toMatchObject({
      incumbent: "baseline",
      trials: [{ strategy: "baseline", status: "ACCEPTED", latency_us: 20 }],
      hardware: { device_model: "Ascend fixture", cann_version: "9.0.0" },
      candidates: expect.arrayContaining([
        { strategy: proposal.strategy, tile_elements: 1024, max_blocks: 8 },
      ]),
    });
    expect(JSON.stringify(request!.body)).not.toContain(fixtureGoKey);

    await fx.restart();
    await expect(fx.launch(run.id, "during-build")).rejects.toMatchObject({
      code: 73,
    });
    await fx.launch(run.id);
    expect(fx.requests).toHaveLength(1);
    expect(fx.repo().getRun(run.id)).toMatchObject({
      status: "COMPLETED",
      completed_iterations: 2,
      tokens: 192,
      llm_calls: 1,
    });
    const iterations = await fx.repo().listIterations(run.id, page);
    expect(
      iterations.find(({ iteration_number }) => iteration_number === 2),
    ).toMatchObject({
      hypothesis: proposal.hypothesis,
      plan: expect.arrayContaining([`Model: ${model}`, ...proposal.steps]),
    });
    const experiments = await fx.repo().listExperiments(run.id, page);
    const candidate = experiments.find(
      ({ strategy }) => strategy === proposal.strategy,
    );
    expect(candidate).toMatchObject({ status: "ACCEPTED", speedup: 2 });
    const stored = await fx.repo().findExperiment(candidate!.id);
    expect(stored?.language).toBe("cpp");
    expect(stored?.source_snapshot).toBe(
      readFileSync(
        join(fx.root, run.id, "candidates", candidate!.id, "candidate.asc"),
        "utf8",
      ),
    );
  } finally {
    await fx.close();
  }
}, 10000);

it("does not call inference for Fake or an insufficient budget, and does not apply an unsupported proposal", async () => {
  const fx = await fixture({ ...proposal, strategy: "unregistered-strategy" });
  try {
    const fake = fx.run("fake_go", defaultConfig.max_tokens, "fake");
    expect((await fx.request(fake.id)).statusCode).toBe(409);
    const low = fx.run("no_budget", 1);
    await fx.launch(low.id);
    expect(fx.repo().getRun(low.id)).toMatchObject({
      status: "COMPLETED",
      completed_iterations: 1,
      llm_calls: 0,
    });
    expect(fx.requests).toHaveLength(0);

    const invalid = fx.run("invalid_plan");
    await expect(fx.launch(invalid.id)).rejects.toMatchObject({ code: 78 });
    const failure = JSON.parse(
      readFileSync(join(fx.root, invalid.id, "failed.json"), "utf8"),
    );
    expect(failure).toMatchObject({
      reason: "OpenCode Go did not return a valid supported optimization plan",
    });
    const experiments = await fx.repo().listExperiments(invalid.id, page);
    expect(experiments.map(({ strategy }) => strategy)).toEqual(["baseline"]);
    expect((await fx.request(invalid.id)).json()).toMatchObject({
      plan: null,
      error: "OpenCode Go did not return a valid supported optimization plan",
      usage: { tokens: 192, llm_calls: 1 },
    });
    expect(fx.requests).toHaveLength(1);
  } finally {
    await fx.close();
  }
}, 10000);

it("rejects a generated candidate with incorrect output without measuring or promoting it", async () => {
  const fx = await fixture();
  try {
    const run = fx.run("invalid_ascendc_output");
    await fx.launch(run.id, "incorrect");
    const candidates = await fx.repo().listExperiments(run.id, page);
    const seed = candidates.find(({ strategy }) => strategy === "baseline");
    const native = candidates.find(
      ({ strategy }) => strategy === proposal.strategy,
    );
    expect(native).toMatchObject({
      status: "REJECTED",
      build_passed: true,
      correctness: { passed: false },
    });
    expect((await fx.repo().findExperiment(native!.id))?.benchmarks).toEqual(
      [],
    );
    expect(fx.repo().getRun(run.id)?.best_experiment_id).toBe(seed?.id);
    expect(fx.requests).toHaveLength(1);
  } finally {
    await fx.close();
  }
}, 10000);
