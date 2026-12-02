import type { FastifyInstance } from "fastify";
import { z } from "zod";
import tuning from "../../../../python/agent/ascendc/vector_add_recipes.json" with { type: "json" };
import { identifier } from "../../../../packages/shared/src/config";
import { telemetryScopeHeader } from "../../../../packages/shared/src/credentials";
import {
  openCodeGoModelPrefix,
  openCodeGoPlanPath,
} from "../../../../packages/shared/src/llm";
import type { StudioDatabase } from "../db/database";
import type { Repository } from "../db/repository";
import { DomainError } from "../domain/errors";

export const completion = z.object({
  choices: z.array(
    z.object({ message: z.object({ content: z.string().nullable() }) }),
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
};
type Complete = (
  runId: string,
  body: CompletionBody,
) => Promise<z.infer<typeof completion>>;
const planInput = z.strictObject({ iteration: z.int().min(2).max(1000) });
const proposal = z.strictObject({
  strategy: z.string(),
  hypothesis: z.string().trim().min(1).max(1000),
  steps: z.array(z.string().trim().min(1).max(500)).min(1).max(6),
});
type Usage = { tokens: number; llm_calls: number; retries: number };
type Receipt = {
  plan: z.infer<typeof proposal> | null;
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

const recipes = tuning.tile_elements.flatMap((tile_elements) =>
  tuning.max_blocks.map((max_blocks) => ({
    strategy: `ascendc-t${tile_elements}-b${max_blocks}`,
    tile_elements,
    max_blocks,
  })),
);

function decodePlan(content: string | null | undefined, options: string[]) {
  const text = content?.trim() ?? "";
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  let value: unknown;
  try {
    value = JSON.parse(fenced?.[1] ?? text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  const parsed = proposal.safeParse(value);
  return parsed.success && options.includes(parsed.data.strategy)
    ? parsed.data
    : null;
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
  const hardware = sqlite.prepare(
    "SELECT device_model, cann_version FROM benchmark_results WHERE experiment_id = ? LIMIT 1",
  );
  const inFlight = new Map<string, Promise<Receipt>>();

  app.post(openCodeGoPlanPath, async (request): Promise<Receipt> => {
    const runId = identifier.parse(request.headers[telemetryScopeHeader]);
    const { iteration } = planInput.parse(request.body);
    const run = repo.getRun(runId);
    if (!run) throw new DomainError(404, "Run not found");
    const configured = run.config.agent_model;
    const model = configured.startsWith(openCodeGoModelPrefix)
      ? configured.slice(openCodeGoModelPrefix.length)
      : "";
    if (
      run.mode !== "ascend" ||
      run.operator !== "vector-add" ||
      !/^\S+$/.test(model)
    )
      throw new DomainError(
        409,
        "This run is not configured for OpenCode Go vector-add planning",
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
    const options = candidates.map(({ strategy }) => strategy);
    const last = previous.get(runId, iteration);
    const prior =
      typeof last?.response === "string"
        ? (JSON.parse(last.response) as Receipt).usage
        : undefined;
    const messages: Message[] = [
      {
        role: "system",
        content:
          "Plan one generated AscendC vector-add kernel using the measured evidence. Choose a strategy ID only from candidates; Studio renders its tile_elements and max_blocks into the source. Return only JSON with strategy, a brief public hypothesis, and 1 to 3 concise validation steps. Explain the chosen tile or block count. Describe expected effects as hypotheses, not measured gains. Do not output code, commands, or private reasoning.",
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
    const tokens = prior?.tokens ?? 0;
    // Reserve at least one token per serialized input byte plus provider framing.
    const reserveTokens = Buffer.byteLength(JSON.stringify(messages)) + 128;
    const max = Math.min(1024, run.config.max_tokens - tokens - reserveTokens);
    if (max < 192) return { plan: null };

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
        });
        usage.tokens +=
          response.usage.prompt_tokens + response.usage.completion_tokens;
        const plan = decodePlan(response.choices[0]?.message.content, options);
        result =
          usage.tokens > run.config.max_tokens
            ? { plan: null, usage }
            : plan
              ? { plan, usage }
              : {
                  plan: null,
                  usage,
                  error:
                    "OpenCode Go did not return a valid supported optimization plan",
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
