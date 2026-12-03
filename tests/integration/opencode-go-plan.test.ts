import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app";
import { defaultConfig, settings } from "../../packages/shared/src/config";
import type { StudioConfig } from "../../packages/shared/src/config";
import { workerTelemetryToken } from "../../packages/shared/src/credentials";
import { openCodeGoPlanPath } from "../../packages/shared/src/llm";
import {
  cdistGradAutoOperator,
  cdistGradCompileOperator,
  cdistGradCompilerSlot,
} from "../../packages/shared/src/workloads";
import { fixtureGoKey, fixtureGoModel } from "../support/opencode-go";

const model = "opencode-go/" + fixtureGoModel.id;
const proposal = {
  strategy: "ascendc-t1024-b8",
  hypothesis: "Use 1024-element tiles and distribute them across eight blocks.",
  steps: ["Use the same input shapes and measure synchronized latency."],
};
const page = { limit: 20, offset: 0 };

const originalBody =
  "    Sub(diffLocal, x1Local, x2Local, m);\n    Mul(diffLocal, diffLocal, gradLocal, m);\n";
const generatedPlan = {
  body: "    Sub(diffLocal, x1Local, x2Local, m);\n    Muls(diffLocal, diffLocal, grad, m);\n",
  hypothesis: "A scalar multiply may avoid loading a broadcast buffer.",
  steps: ["Compile the changed function for the pinned target."],
};
const codegenConfig = {
  operator: cdistGradCompileOperator,
  device_id: cdistGradCompilerSlot,
  agent_model: "opencode-go/deepseek-v4.1-flash",
  auto_promote: false,
  benchmark: {
    ...defaultConfig.benchmark,
    dtype: "float32",
    shapes: [[1, 3, 17, 8]],
  },
} satisfies Partial<StudioConfig>;

const automaticPlan = {
  body: "Sub(diff, x1Row, x2Row, count); Duplicate(distBroad, distVal, count); Div(localGrad, diff, distBroad, count); Axpy(accum, localGrad, gradVal, count);",
  hypothesis: "Axpy may save an intermediate vector instruction.",
  steps: ["Compare each workload to FP64 before timing."],
};

function eventFor(runId: string, sequence: number) {
  return {
    schema_version: 1,
    event_id: `${runId}_event_${sequence}`,
    sequence,
    run_id: runId,
    timestamp: "2026-12-02T10:00:00.000Z",
    level: "info",
  } as const;
}

async function fixture(
  proposed = proposal,
  ending?: { content: string | null; finish_reason?: string },
) {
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
            content: ending
              ? ending.content
              : "```json\n" + JSON.stringify(proposed) + "\n```",
          },
          finish_reason: ending?.finish_reason,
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
      overrides: Partial<StudioConfig> = {},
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
          ...overrides,
        },
        mode,
      );
    },
    request(
      id: string,
      bearer = workerTelemetryToken(opts.telemetryToken, id),
      payload: { iteration: number; source?: string } = { iteration: 2 },
    ) {
      return studio.app.inject({
        method: "POST",
        url: openCodeGoPlanPath,
        headers: { authorization: `Bearer ${bearer}`, "x-studio-run-id": id },
        payload,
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
            PYTHONPATH: [resolve("python"), resolve("integrations/ict")].join(
              delimiter,
            ),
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

it.each([
  [
    "float32",
    "reuse-single-x2-chunk",
    ["coalesced-x2-dma", "bounded-div", "reuse-single-x2-chunk"],
  ],
  ["float16", "batched-fp16-dma", ["batched-fp16-dma"]],
] as const)(
  "selects a measured ICT recipe for %s using OpenCode Go",
  async (dtype, strategy, options) => {
    const plan = {
      strategy,
      hypothesis: "Test the DMA change on the configured shapes.",
      steps: ["Compare both seeds against FP64."],
    };
    const fx = await fixture(plan, {
      content: JSON.stringify(plan),
      finish_reason: "stop",
    });
    try {
      const run = fx.run("go_cdistgrad", defaultConfig.max_tokens, "ascend", {
        operator: "cdistgrad",
        agent_model: "opencode-go/deepseek-v4.1-flash",
        benchmark: {
          ...defaultConfig.benchmark,
          dtype,
          shapes: [[1, 3, 17, 8]],
        },
      });
      await fx.launch(run.id);
      expect(fx.requests).toHaveLength(1);
      expect(fx.requests[0]!.body).toMatchObject({
        response_format: { type: "json_object" },
        thinking: { type: "disabled" },
      });
      const context = JSON.parse(fx.requests[0]!.body.messages[1]!.content);
      expect(context).toMatchObject({
        incumbent: "baseline",
        hardware: { device_model: "Ascend910B3", cann_version: "9.1.0-beta.3" },
        benchmark: { dtype, shapes: [[1, 3, 17, 8]] },
        trials: [{ strategy: "baseline", status: "ACCEPTED", latency_us: 20 }],
      });
      expect(
        context.candidates.map(
          ({ strategy }: { strategy: string }) => strategy,
        ),
      ).toEqual(options);
      const trials = await fx.repo().listExperiments(run.id, page);
      expect(trials.find((trial) => trial.strategy === strategy)).toMatchObject(
        { status: "ACCEPTED", speedup: 2 },
      );
      expect(fx.repo().getRun(run.id)).toMatchObject({
        status: "COMPLETED",
        llm_calls: 1,
        completed_iterations: 2,
      });
    } finally {
      await fx.close();
    }
  },
  10000,
);

it("does not apply a Go recipe from a different ICT dtype", async () => {
  const fx = await fixture({ ...proposal, strategy: "coalesced-x2-dma" });
  try {
    const run = fx.run(
      "cross_dtype_recipe",
      defaultConfig.max_tokens,
      "ascend",
      {
        operator: "cdistgrad",
        benchmark: {
          ...defaultConfig.benchmark,
          dtype: "float16",
          shapes: [[1, 3, 17, 8]],
        },
      },
    );
    await expect(fx.launch(run.id)).rejects.toMatchObject({ code: 78 });
    const trials = await fx.repo().listExperiments(run.id, page);
    expect(trials.map(({ strategy }) => strategy)).toEqual(["baseline"]);
    expect(fx.requests).toHaveLength(1);
  } finally {
    await fx.close();
  }
}, 10000);

it("reports a truncated Go plan without calling inference again or building a candidate", async () => {
  const fx = await fixture(proposal, {
    content: null,
    finish_reason: "length",
  });
  try {
    const run = fx.run("truncated_plan");
    await expect(fx.launch(run.id)).rejects.toMatchObject({ code: 78 });
    expect((await fx.request(run.id)).json()).toMatchObject({
      plan: null,
      error:
        "OpenCode Go reached the output-token limit before returning a complete plan",
      usage: { llm_calls: 1 },
    });
    const trials = await fx.repo().listExperiments(run.id, page);
    expect(trials.map(({ strategy }) => strategy)).toEqual(["baseline"]);
    expect(fx.requests).toHaveLength(1);
  } finally {
    await fx.close();
  }
}, 10000);

it("generates code before a measurement, scopes and replays the receipt, and waits for the prior iteration", async () => {
  const fx = await fixture(undefined, {
    content:
      "```json\n" +
      JSON.stringify({
        ...generatedPlan,
        body: `\`\`\`cpp\n${generatedPlan.body}\n\`\`\``,
      }) +
      "\n```",
  });
  try {
    const run = fx.run(
      "go_compile",
      defaultConfig.max_tokens,
      "ascend",
      codegenConfig,
    );
    const request = (iteration: number, bearer?: string) =>
      fx.request(run.id, bearer, { iteration, source: originalBody });

    expect((await request(1)).statusCode).toBe(409);
    fx.repo().ingest({
      ...eventFor(run.id, 1),
      event_type: "run.started",
      payload: { mode: "ascend" },
    });
    expect((await request(1, "test-telemetry")).statusCode).toBe(401);
    expect(
      (await fx.request(run.id, undefined, { iteration: 1 })).statusCode,
    ).toBe(400);
    expect(
      (
        await fx.request(run.id, undefined, {
          iteration: 1,
          source: "é".repeat(6500),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await request(1, workerTelemetryToken("test-telemetry", "another-run")))
        .statusCode,
    ).toBe(401);
    expect((await request(2)).statusCode).toBe(409);
    expect(fx.requests).toHaveLength(0);

    const first = await request(1);
    const receipt = {
      plan: generatedPlan,
      usage: { tokens: 192, llm_calls: 1, retries: 0 },
    };
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual(receipt);
    const [call] = fx.requests;
    expect(call).toMatchObject({
      session: run.id,
      body: {
        model: "deepseek-v4.1-flash",
        response_format: { type: "json_object" },
        thinking: { type: "disabled" },
        max_completion_tokens: 4096,
      },
    });
    expect(JSON.parse(call!.body.messages[1]!.content)).toEqual({
      iteration: 1,
      objective: run.config.objective,
      shapes: codegenConfig.benchmark.shapes,
      tolerance: run.config.tolerance,
      original_body: originalBody,
    });
    expect(JSON.stringify(call!.body)).not.toContain(fixtureGoKey);
    expect(await fx.repo().listExperiments(run.id, page)).toEqual([]);
    expect(fx.repo().getRun(run.id)).toMatchObject({
      baseline_experiment_id: null,
      completed_iterations: 0,
      current_iteration_id: null,
    });

    const iterationId = "compile_iteration_1";
    fx.repo().ingest({
      ...eventFor(run.id, 2),
      event_type: "iteration.started",
      iteration_id: iterationId,
      payload: { number: 1 },
    });
    await fx.restart();
    expect((await request(1)).json()).toEqual(receipt);
    expect((await request(2)).statusCode).toBe(409);
    expect(fx.requests).toHaveLength(1);

    fx.repo().ingest({
      ...eventFor(run.id, 3),
      event_type: "iteration.completed",
      iteration_id: iterationId,
      payload: {},
    });
    expect((await request(2)).json()).toEqual({
      plan: generatedPlan,
      usage: { tokens: 384, llm_calls: 2, retries: 0 },
    });
    expect(fx.requests).toHaveLength(2);
  } finally {
    await fx.close();
  }
}, 10000);

it("keeps source out of recipe planning and still requires a measured baseline", async () => {
  const fx = await fixture();
  try {
    const run = fx.run("go_recipe_only", defaultConfig.max_tokens, "ascend", {
      ...codegenConfig,
      device_id: "ascend-0",
      operator: "cdistgrad",
    });
    const iterationId = "recipe_iteration_1";
    fx.repo().ingest({
      ...eventFor(run.id, 1),
      event_type: "run.started",
      payload: { mode: "ascend" },
    });
    fx.repo().ingest({
      ...eventFor(run.id, 2),
      event_type: "iteration.started",
      iteration_id: iterationId,
      payload: { number: 1 },
    });
    fx.repo().ingest({
      ...eventFor(run.id, 3),
      event_type: "iteration.completed",
      iteration_id: iterationId,
      payload: {},
    });
    expect(
      (
        await fx.request(run.id, undefined, {
          iteration: 2,
          source: originalBody,
        })
      ).statusCode,
    ).toBe(400);
    const missingBaseline = await fx.request(run.id);
    expect(missingBaseline.statusCode).toBe(409);
    expect(missingBaseline.json().error).toContain("measured baseline");
    expect(fx.requests).toHaveLength(0);
  } finally {
    await fx.close();
  }
});

it.each([
  {
    name: "a recipe",
    content: JSON.stringify(proposal),
    finish_reason: "stop",
  },
  {
    name: "a function wrapper",
    content: JSON.stringify({
      ...generatedPlan,
      body: "void ComputeForJ() { return; }",
    }),
    finish_reason: "stop",
  },
  {
    name: "a truncated completion",
    content: JSON.stringify(generatedPlan),
    finish_reason: "length",
  },
])("discards $name without returning code or retrying", async (ending) => {
  const fx = await fixture(undefined, ending);
  try {
    const run = fx.run(
      "bad_codegen",
      defaultConfig.max_tokens,
      "ascend",
      codegenConfig,
    );
    fx.repo().ingest({
      ...eventFor(run.id, 1),
      event_type: "run.started",
      payload: { mode: "ascend" },
    });
    const request = () =>
      fx.request(run.id, undefined, { iteration: 1, source: originalBody });
    const response = await request();
    expect(response.statusCode).toBe(200);
    const receipt = response.json();
    expect(receipt).toEqual({
      plan: null,
      usage: { tokens: 192, llm_calls: 1, retries: 0 },
      error: expect.stringContaining("OpenCode Go"),
    });
    expect((await request()).json()).toEqual(receipt);
    expect(fx.requests).toHaveLength(1);
  } finally {
    await fx.close();
  }
});

it("generates from the committed measured incumbent, including after a failed trial and restart", async () => {
  const fx = await fixture(undefined, {
    content: JSON.stringify(automaticPlan),
  });
  try {
    const run = fx.run("go_auto", defaultConfig.max_tokens, "ascend", {
      ...codegenConfig,
      operator: cdistGradAutoOperator,
      device_id: "ascend-3",
      max_iterations: 4,
    });
    let sequence = 0;
    const event = () => eventFor(run.id, ++sequence);
    fx.repo().ingest({
      ...event(),
      event_type: "run.started",
      payload: { mode: "ascend" },
    });
    const ask = (iteration: number) =>
      fx.request(run.id, undefined, { iteration });
    expect((await ask(2)).statusCode).toBe(409);
    expect(fx.requests).toHaveLength(0);

    function trial(
      number: number,
      parent: string | null,
      body: string,
      latency?: number,
    ) {
      const iteration_id = `iteration-${number}`;
      const experiment_id = `trial-${number}`;
      const context = { iteration_id, experiment_id };
      const write = fx.repo().ingest.bind(fx.repo());
      write({
        ...event(),
        iteration_id,
        event_type: "iteration.started",
        payload: { number },
      });
      write({
        ...event(),
        ...context,
        event_type: "experiment.started",
        payload: {
          parent_experiment_id: parent,
          strategy: parent ? `generated-${number}` : "baseline",
          description: "Planner fixture",
        },
      });
      write({
        ...event(),
        ...context,
        event_type: "code.changed",
        payload: {
          snapshot: `// outside ComputeForJ\n__aicore__ inline void CdistGradP2<T>::ComputeForJ(int64_t j)\n{\n${body}\n}\n\ntemplate <typename T>\nvoid Untouched();\n`,
          language: "cpp",
        },
      });
      write({
        ...event(),
        ...context,
        event_type: "build.started",
        payload: {},
      });
      write({
        ...event(),
        ...context,
        event_type: "build.completed",
        payload: {
          passed: latency !== undefined,
          summary: "Fixture compiler result",
        },
      });
      if (latency === undefined) {
        write({
          ...event(),
          ...context,
          event_type: "experiment.rejected",
          payload: { reason: "The candidate did not compile" },
        });
      } else {
        write({
          ...event(),
          ...context,
          event_type: "correctness.completed",
          payload: {
            passed: true,
            max_abs_error: 0,
            max_rel_error: 0,
            summary: "Fixture reference matched",
          },
        });
        write({
          ...event(),
          ...context,
          event_type: "benchmark.started",
          payload: {},
        });
        write({
          ...event(),
          ...context,
          event_type: "benchmark.completed",
          payload: {
            source: "ascend",
            results: [
              {
                shape: run.config.benchmark.shapes[0]!,
                dtype: "float32",
                latency_us: latency,
                throughput: 1000,
                warmup_count: run.config.benchmark.warmup_count,
                repeat_count: run.config.benchmark.repeat_count,
                device_model: "Ascend910B3",
                cann_version: "9.1.0-beta.3",
              },
            ],
          },
        });
        write({
          ...event(),
          ...context,
          event_type: "experiment.accepted",
          payload: { reason: "Fixture measured improvement" },
        });
      }
      write({
        ...event(),
        iteration_id,
        event_type: "iteration.completed",
        payload: {},
      });
      return experiment_id;
    }

    const baseline = trial(1, null, originalBody, 20);
    expect(
      (
        await fx.request(run.id, undefined, {
          iteration: 2,
          source: "uncommitted alternative",
        })
      ).statusCode,
    ).toBe(400);
    const first = await ask(2);
    expect(first.statusCode).toBe(200);
    expect(first.json().plan).toEqual(automaticPlan);
    const context = (call: number) =>
      JSON.parse(fx.requests[call]!.body.messages[1]!.content);
    expect(context(0)).toMatchObject({
      incumbent: {
        strategy: "baseline",
        latency_us: 20,
        compute_for_j: originalBody.trim(),
      },
      hardware: { device_model: "Ascend910B3", cann_version: "9.1.0-beta.3" },
    });
    expect(JSON.stringify(context(0))).not.toContain("outside ComputeForJ");
    trial(2, baseline, "Sub(diff, x1Row, x2Row, count);\n");
    await fx.restart();
    expect((await ask(2)).json()).toEqual(first.json());
    expect(fx.requests).toHaveLength(1);

    expect((await ask(3)).json().plan).toEqual(automaticPlan);
    expect(context(1)).toMatchObject({
      incumbent: { strategy: "baseline" },
      trials: [
        {
          strategy: "generated-2",
          status: "REJECTED",
          reason: "The candidate did not compile",
        },
        { strategy: "baseline", status: "ACCEPTED" },
      ],
    });
    const rendered = `if (distVal == 0.0f) return;\n${automaticPlan.body}`;
    trial(3, baseline, rendered, 10);
    expect((await ask(4)).json().plan).toEqual(automaticPlan);
    expect(context(2)).toMatchObject({
      incumbent: {
        strategy: "generated-3",
        latency_us: 10,
        compute_for_j: rendered,
      },
    });
    expect(fx.repo().getRun(run.id)?.best_experiment_id).toBeNull();
  } finally {
    await fx.close();
  }
}, 10000);
