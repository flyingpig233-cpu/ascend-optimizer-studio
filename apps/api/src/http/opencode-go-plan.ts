import type { FastifyInstance } from "fastify";
import { z } from "zod";
import ict from "../../../../integrations/ict/cdistgrad-recipes.json" with { type: "json" };
import tuning from "../../../../python/agent/ascendc/vector_add_recipes.json" with { type: "json" };
import { identifier } from "../../../../packages/shared/src/config";
import { telemetryScopeHeader } from "../../../../packages/shared/src/credentials";
import {
  openCodeGoModelPrefix,
  openCodeGoPlanPath,
} from "../../../../packages/shared/src/llm";
import {
  cdistGradAutoOperator,
  cdistGradCompileOperator,
} from "../../../../packages/shared/src/workloads";
import type { StudioDatabase } from "../db/database";
import type { Repository } from "../db/repository";
import { DomainError } from "../domain/errors";

export const completion = z.object({
  choices: z.array(
    z.object({
      message: z.object({ content: z.string().nullable() }),
      finish_reason: z.string().nullish(),
    }),
  ),
  usage: z.object({
    prompt_tokens: z.int().nonnegative(),
    completion_tokens: z.int().nonnegative(),
  }),
});

type Message = { role: "system" | "user"; content: string };
type CompletionBody = {
  model: string;
  messages: Message[];
  max_completion_tokens: number;
  stream: false;
  response_format?: { type: "json_object" };
  thinking?: { type: "disabled" };
};
type Complete = (
  runId: string,
  body: CompletionBody,
) => Promise<z.infer<typeof completion>>;
const planInput = z.strictObject({ iteration: z.int().min(2).max(1000) });
const codegenBodyLimit = 12 * 1024;
// Leave room for the HTTP receipt envelope under the worker's 32 KiB cap.
const codegenPlanLimit = 30 * 1024;
const bareBody = z
  .string()
  .min(1)
  .max(codegenBodyLimit)
  .refine(
    (body) =>
      Buffer.byteLength(body) <= codegenBodyLimit &&
      body.trim().length > 0 &&
      !body.trimStart().startsWith("{") &&
      !body.includes("\0") &&
      !/^\s*(?:#|```)/m.test(body) &&
      !/\bComputeForJ\s*\(/.test(body),
    "Expected bounded ComputeForJ body statements without a wrapper",
  );
const codegenInput = z.strictObject({
  iteration: z.int().min(1).max(1000),
  source: bareBody,
});
const publicPlan = {
  hypothesis: z.string().trim().min(1).max(1000),
  steps: z.array(z.string().trim().min(1).max(500)).min(1).max(6),
};
const proposal = z.strictObject({ strategy: z.string(), ...publicPlan });
const codegenProposal = z.strictObject({
  body: bareBody,
  ...publicPlan,
  steps: publicPlan.steps.max(3),
});
const computeForJStart =
  "\n__aicore__ inline void CdistGradP2<T>::ComputeForJ(int64_t j)\n{\n";
const computeForJEnd = "\n}\n\ntemplate <typename T>";
const automaticInstructions =
  'Generate a new AscendC UB vector program for CdistGrad p=2 FullM FP32, using the measured incumbent and trial results. Return exactly one JSON object: {"body":"vector calls", "hypothesis":"predicted benefit", "steps":["FP64 check then time each shape"]}. ' +
  "Write only 1–12 semicolon-terminated calls: Add/Sub/Mul/Div(dst,a,b,count), Muls(dst,src,scalar,count), Duplicate(dst,scalar,count), Axpy(accum,src,scalar,count). " +
  "x1Row and x2Row are read-only. diff, localGrad, tmp and distBroad are writable scratch; initialize each before reading it. accum is initialized, and the final call must write it. Axpy source must differ from accum. Scalars: gradVal, distVal, 0.0f, 1.0f, -1.0f. " +
  "Studio owns all indexing, fixed UB lengths and the zero-distance guard. Use ASCII spaces or line breaks between tokens. Do not emit declarations, control flow, comments or any other C++. Produce a new sequence rather than copying the incumbent. " +
  "Example body: Sub(diff, x1Row, x2Row, count); Duplicate(distBroad, distVal, count); Div(localGrad, diff, distBroad, count); Axpy(accum, localGrad, gradVal, count); Do not claim measured gains.";
type Plan = z.infer<typeof proposal> | z.infer<typeof codegenProposal>;
type Usage = { tokens: number; llm_calls: number; retries: number };
type Receipt = {
  plan: Plan | null;
  usage?: Usage;
  error?: string;
};
type Trial = {
  id: string;
  strategy: string;
  status: string;
  latency_us: number | null;
  reason: string | null;
};
type MeasuredTrial = Pick<Trial, "id" | "strategy" | "latency_us"> & {
  source_snapshot: string;
};

const vectorAddRecipes = tuning.tile_elements.flatMap((tile_elements) =>
  tuning.max_blocks.map((max_blocks) => ({
    strategy: `ascendc-t${tile_elements}-b${max_blocks}`,
    tile_elements,
    max_blocks,
  })),
);

function ictCandidates(variants: { name: string; description: string }[]) {
  return variants
    .filter(({ name }) => name !== "baseline")
    .map(({ name, description }) => ({ strategy: name, description }));
}

const cdistGradRecipes = {
  float16: ictCandidates(ict.variants.float16),
  float32: ictCandidates(ict.variants.float32),
};

function jsonText(content: string) {
  const text = content.trim();
  return /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)?.[1] ?? text;
}

function decodePlan(content: string | null | undefined, options: string[]) {
  const text = content ?? "";
  let value: unknown;
  try {
    value = JSON.parse(jsonText(text));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  const parsed = proposal.safeParse(value);
  return parsed.success && options.includes(parsed.data.strategy)
    ? parsed.data
    : null;
}

function decodeCodegen(
  content: string | null | undefined,
  source: string,
): Pick<Receipt, "plan" | "error"> {
  const invalid = (detail: string) => ({
    plan: null,
    error: `OpenCode Go code generation: ${detail}`,
  });
  if (!content || Buffer.byteLength(content) > codegenPlanLimit)
    return invalid("missing or oversized JSON response");
  let value: unknown;
  try {
    value = JSON.parse(jsonText(content));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return invalid("response is not a JSON object");
  }
  if (
    value &&
    typeof value === "object" &&
    "body" in value &&
    typeof value.body === "string"
  ) {
    const fenced = /^```(?:cpp|c\+\+|c)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(
      value.body.trim(),
    );
    if (fenced) value = { ...value, body: fenced[1] };
  }
  const parsed = codegenProposal.safeParse(value);
  if (!parsed.success)
    return invalid(
      "expected replacement body statements, a hypothesis and 1–3 text steps",
    );
  if (parsed.data.body.trim() === source.trim())
    return invalid("replacement body is unchanged");
  if (Buffer.byteLength(JSON.stringify(parsed.data)) > codegenPlanLimit)
    return invalid("plan is too large");
  return { plan: parsed.data };
}

export function openCodeGoPlanRoute(
  app: FastifyInstance,
  database: StudioDatabase,
  repo: Repository,
  connect: () => Complete,
) {
  const { sqlite } = database;
  const read = sqlite.prepare(
    "SELECT response FROM opencode_go_plans WHERE run_id = ? AND iteration = ?",
  );
  const previous = sqlite.prepare(
    "SELECT response FROM opencode_go_plans WHERE run_id = ? AND iteration < ? ORDER BY iteration DESC LIMIT 1",
  );
  const reserve = sqlite.prepare(
    "INSERT INTO opencode_go_plans (run_id, iteration) VALUES (?, ?)",
  );
  const save = sqlite.prepare(
    "UPDATE opencode_go_plans SET response = ? WHERE run_id = ? AND iteration = ?",
  );
  const experiments =
    sqlite.prepare(`SELECT id, strategy, status, latency_us, reason FROM experiments
    WHERE run_id = ? ORDER BY created_cursor DESC LIMIT ?`);
  const measuredIncumbent =
    sqlite.prepare(`SELECT id, strategy, latency_us, source_snapshot
    FROM experiments WHERE run_id = ? AND status = 'ACCEPTED'
    ORDER BY created_cursor DESC LIMIT 1`);
  const hardware = sqlite.prepare(
    "SELECT device_model, cann_version FROM benchmark_results WHERE experiment_id = ? LIMIT 1",
  );
  const inFlight = new Map<string, Promise<Receipt>>();

  app.post(openCodeGoPlanPath, async (request): Promise<Receipt> => {
    const runId = identifier.parse(request.headers[telemetryScopeHeader]);
    const run = repo.getRun(runId);
    if (!run) throw new DomainError(404, "Run not found");
    const offline = run.operator === cdistGradCompileOperator;
    const automatic = run.operator === cdistGradAutoOperator;
    const generated = offline || automatic;
    const { iteration, source: offlineSource } = offline
      ? codegenInput.parse(request.body)
      : { ...planInput.parse(request.body), source: undefined };
    const configured = run.config.agent_model;
    const model = configured.startsWith(openCodeGoModelPrefix)
      ? configured.slice(openCodeGoModelPrefix.length)
      : "";
    const dtype = run.config.benchmark.dtype;
    const ictRun = run.operator === "cdistgrad";
    const recipes =
      run.operator === "vector-add"
        ? vectorAddRecipes
        : ictRun && dtype !== "bfloat16"
          ? cdistGradRecipes[dtype]
          : [];
    if (
      run.mode !== "ascend" ||
      (generated ? dtype !== "float32" : !recipes.length) ||
      !/^\S+$/.test(model)
    )
      throw new DomainError(
        409,
        "This run is not configured for supported OpenCode Go planning",
      );
    if (run.status !== "RUNNING" || iteration > run.config.max_iterations)
      throw new DomainError(
        409,
        "Planning requires a running Ascend run within its iteration budget",
      );

    const key = `${runId}/${iteration}`;
    const pending = inFlight.get(key);
    if (pending) return pending;
    const cached = read.get(runId, iteration);
    if (cached) {
      if (typeof cached.response !== "string")
        throw new DomainError(
          409,
          "An interrupted OpenCode Go request has no saved result; it will not be charged again automatically",
        );
      return JSON.parse(cached.response) as Receipt;
    }
    if (
      run.current_iteration_id !== null ||
      run.completed_iterations !== iteration - 1
    )
      throw new DomainError(
        409,
        "Planning requires the preceding iteration to be committed",
      );
    let source = offlineSource;
    let messages: Message[];
    let options: string[] = [];
    if (automatic) {
      const incumbent = measuredIncumbent.get(runId) as
        | MeasuredTrial
        | undefined;
      if (!incumbent || run.baseline_experiment_id === null)
        throw new DomainError(
          409,
          "Automatic generation requires a correctness-verified measured baseline",
        );
      const header = incumbent.source_snapshot;
      const start = header.indexOf(computeForJStart);
      const end = header.indexOf(
        computeForJEnd,
        start + computeForJStart.length,
      );
      if (start < 0 || end < 0)
        throw new DomainError(
          409,
          "Measured incumbent has no ComputeForJ body",
        );
      source = header.slice(start + computeForJStart.length, end).trim();
      const history = experiments.all(runId, 4) as Trial[];
      messages = [
        { role: "system", content: automaticInstructions },
        {
          role: "user",
          content: JSON.stringify({
            iteration,
            objective: run.config.objective,
            benchmark: run.config.benchmark,
            tolerance: run.config.tolerance,
            hardware: hardware.get(incumbent.id),
            incumbent: {
              strategy: incumbent.strategy,
              latency_us: incumbent.latency_us,
              compute_for_j: source,
            },
            trials: history.map(({ strategy, status, latency_us, reason }) => ({
              strategy,
              status,
              latency_us,
              reason,
            })),
          }),
        },
      ];
    } else if (source !== undefined) {
      messages = [
        {
          role: "system",
          content:
            'Generate one new optimization candidate for the pinned AscendC CdistGrad p=2 FullM FP32 device function ComputeForJ. Replace only its body, preserving its inputs, outputs, and p=2 behavior. Use only device code and the surrounding function\'s existing context. Return exactly one JSON object with this layout (example values are not an implementation): {"body":"replacement C++ statements", "hypothesis":"A predicted benefit", "steps":["Compile the pinned target offline"]}. Supply complete body statements and 1 to 3 concise text steps. Do not return the function declaration, enclosing braces, a full header, preprocessing directives, host code, commands, tools, markdown, private reasoning, or claims about measured results. Studio will only compile the candidate; it will not run it or check its numerical accuracy or performance.',
        },
        {
          role: "user",
          content: JSON.stringify({
            iteration,
            objective: run.config.objective,
            shapes: run.config.benchmark.shapes,
            tolerance: run.config.tolerance,
            original_body: source,
          }),
        },
      ];
    } else {
      const history = experiments.all(runId, recipes.length + 4) as Trial[];
      const incumbent = history.find((trial) => trial.status === "ACCEPTED");
      if (!incumbent || run.baseline_experiment_id === null)
        throw new DomainError(
          409,
          "Planning requires a correctness-verified measured baseline",
        );
      const attempted = new Set(history.map(({ strategy }) => strategy));
      const candidates = recipes.filter(
        ({ strategy }) => !attempted.has(strategy),
      );
      if (!candidates.length) return { plan: null };
      options = candidates.map(({ strategy }) => strategy);
      const task = ictRun
        ? "Plan one packaged ICT p=2 FullM CdistGrad direct-kernel recipe using the measured evidence. Shapes are [B,P,R,M]. Explain why the recipe may help the configured workloads. Studio builds the selected recipe and checks FP64 agreement before timing."
        : "Plan one generated AscendC vector-add kernel using the measured evidence. Studio renders the selected tile_elements and max_blocks into the source. Explain the chosen tile or block count.";
      const example = ictRun
        ? ` JSON format example (use the actual chosen strategy ID): ${JSON.stringify(
            {
              strategy: options[0],
              hypothesis: "This recipe may reduce transfers for these shapes.",
              steps: ["Check FP64 agreement before timing each shape."],
            },
          )}`
        : "";
      messages = [
        {
          role: "system",
          content:
            task +
            " Choose a strategy ID only from candidates. Return only JSON with strategy, a brief public hypothesis, and 1 to 3 concise validation steps. Describe expected effects as hypotheses, not measured gains. Do not output code, commands, or private reasoning." +
            example,
        },
        {
          role: "user",
          content: JSON.stringify({
            objective: run.config.objective,
            benchmark: run.config.benchmark,
            tolerance: run.config.tolerance,
            hardware: hardware.get(incumbent.id),
            incumbent: incumbent.strategy,
            trials: history.map(({ strategy, status, latency_us, reason }) => ({
              strategy,
              status,
              latency_us,
              reason,
            })),
            candidates,
          }),
        },
      ];
    }
    const last = previous.get(runId, iteration);
    const prior =
      typeof last?.response === "string"
        ? (JSON.parse(last.response) as Receipt).usage
        : undefined;
    const tokens = prior?.tokens ?? 0;
    // Reserve at least one token per serialized input byte plus provider framing.
    const reserveTokens = Buffer.byteLength(JSON.stringify(messages)) + 128;
    const max = Math.min(
      generated ? 4096 : ictRun ? 2048 : 1024,
      run.config.max_tokens - tokens - reserveTokens,
    );
    if (max < (generated ? 512 : 192)) return { plan: null };
    const jsonOutput = generated || ictRun;

    const complete = connect();
    reserve.run(runId, iteration);
    const work = (async (): Promise<Receipt> => {
      const usage = {
        tokens,
        llm_calls: (prior?.llm_calls ?? 0) + 1,
        retries: 0,
      };
      let result: Receipt;
      try {
        const response = await complete(runId, {
          model,
          messages,
          max_completion_tokens: max,
          stream: false,
          ...(jsonOutput ? { response_format: { type: "json_object" } } : {}),
          ...(jsonOutput && model.startsWith("deepseek-")
            ? { thinking: { type: "disabled" } }
            : {}),
        });
        usage.tokens +=
          response.usage.prompt_tokens + response.usage.completion_tokens;
        const choice = response.choices[0];
        const generatedReply =
          source !== undefined && (choice?.finish_reason ?? "stop") === "stop"
            ? decodeCodegen(choice?.message.content, source)
            : null;
        const plan =
          source === undefined
            ? decodePlan(choice?.message.content, options)
            : (generatedReply?.plan ?? null);
        result =
          usage.tokens > run.config.max_tokens
            ? { plan: null, usage }
            : plan
              ? { plan, usage }
              : {
                  plan: null,
                  usage,
                  error:
                    choice?.finish_reason === "length"
                      ? "OpenCode Go reached the output-token limit before returning a complete plan"
                      : !choice?.message.content?.trim()
                        ? "OpenCode Go returned no JSON plan content"
                        : generated
                          ? (generatedReply?.error ??
                            "OpenCode Go did not finish the code generation response normally")
                          : "OpenCode Go did not return a valid supported optimization plan",
                };
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        result = { plan: null, usage, error: error.message };
      }
      save.run(JSON.stringify(result), runId, iteration);
      return result;
    })();
    inFlight.set(key, work);
    try {
      return await work;
    } finally {
      inFlight.delete(key);
    }
  });
}
