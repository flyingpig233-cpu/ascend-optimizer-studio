import { useState } from "react";
import type { FormEvent, ReactNode } from "react";
import {
  cdistGradAutoOperator,
  cdistGradCompileOperator,
  cdistGradCompilerSlot,
} from "../../../../../packages/shared/src/workloads";
import { Button, Card, ErrorState, Pager, shortId } from "../../components/ui";
import { api, refresh, useApi } from "../../lib/api";
import { useRun } from "../../lib/selection";
import type { DeviceRow, Page, RunRow, StudioConfig } from "../../lib/types";
import { AgentModelFields } from "./llm-config";

const manualDevice = "@manual";
const dtypes = [
  "float16",
  "float32",
  "bfloat16",
] as const satisfies readonly StudioConfig["benchmark"]["dtype"][];

type Action = "save" | "start";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="label">{label}</span>
      {children}
    </label>
  );
}

function Numeric({
  label,
  name,
  value,
  min,
  max,
  step = 1,
}: {
  label: string;
  name: string;
  value: number;
  min: number;
  max: number;
  step?: number | "any";
}) {
  return (
    <Field label={label}>
      <input
        className="input mono"
        type="number"
        name={name}
        defaultValue={value}
        min={min}
        max={max}
        step={step}
        required
      />
    </Field>
  );
}

function DevicePicker({ defaultId }: { defaultId: string }) {
  const [id, setId] = useState(defaultId);
  const [manual, setManual] = useState(false);
  const [offset, setOffset] = useState(0);
  const query = useApi<Page<DeviceRow>>(`/devices?offset=${offset}`);
  const devices = query.data?.items.filter(
    (device) =>
      device.source !== "host" && device.device_id !== cdistGradCompilerSlot,
  );
  const discovered = devices?.some((device) => device.device_id === id);
  return (
    <div className="ops-device-picker">
      {devices && devices.length > 0 && (
        <Field label="Device">
          <select
            className="select"
            value={manual ? manualDevice : id}
            onChange={(event) => {
              const next = event.target.value;
              setManual(next === manualDevice);
              if (next !== manualDevice) setId(next);
            }}
          >
            {!discovered && !manual && (
              <option value={id}>{id} · configured ID</option>
            )}
            {devices.map((device) => (
              <option key={device.device_id} value={device.device_id}>
                {device.device_id}
                {device.model ? ` · ${device.model}` : ""}
                {device.online === false ? " · offline" : ""}
                {device.source === "fake" ? " · simulated" : ""}
              </option>
            ))}
            <option value={manualDevice}>Enter a device ID…</option>
          </select>
        </Field>
      )}
      {!devices?.length || manual ? (
        <Field label="Device ID">
          <input
            className="input mono"
            name="device_id"
            value={id}
            onChange={(event) => {
              setId(event.target.value);
              setManual(true);
            }}
            required
            maxLength={128}
            pattern={"[A-Za-z0-9][A-Za-z0-9_\\-]{0,127}"}
          />
        </Field>
      ) : (
        <input type="hidden" name="device_id" value={id} />
      )}
      {query.isPending ? (
        <p className="ops-field-note" role="status">
          Looking up discovered devices…
        </p>
      ) : query.isError ? (
        <p className="ops-field-note">
          Device discovery unavailable. Enter a device ID or{" "}
          <button
            type="button"
            className="ops-text-button"
            onClick={() => void query.refetch()}
          >
            retry discovery
          </button>
          .
        </p>
      ) : !devices?.length ? (
        <p className="ops-field-note">
          No devices discovered. Enter the device ID to use.
        </p>
      ) : null}
      <Pager
        offset={offset}
        nextOffset={query.data?.next_offset ?? null}
        onChange={setOffset}
      />
    </div>
  );
}

function readShapes(text: string): StudioConfig["benchmark"]["shapes"] {
  let shapes: unknown;
  try {
    shapes = JSON.parse(text);
  } catch {
    throw new Error(
      "Benchmark shapes must be a JSON array of shapes, for example [[4096], [64, 128]].",
    );
  }
  if (
    !Array.isArray(shapes) ||
    shapes.length < 1 ||
    shapes.length > 32 ||
    shapes.some(
      (shape) =>
        !Array.isArray(shape) ||
        shape.length < 1 ||
        shape.length > 8 ||
        shape.some(
          (size) => !Number.isInteger(size) || size < 1 || size > 2_147_483_647,
        ),
    )
  ) {
    throw new Error(
      "Enter 1–32 benchmark shapes with 1–8 positive integer dimensions each (maximum 2,147,483,647).",
    );
  }
  return shapes;
}

function readConfig(values: FormData): StudioConfig {
  const text = (name: string) => String(values.get(name));
  const numeric = (name: string) => Number(text(name));
  return {
    operator: text("operator"),
    objective: text("objective"),
    device_id: text("device_id"),
    max_iterations: numeric("max_iterations"),
    max_runtime_seconds: numeric("max_runtime_seconds"),
    max_tokens: numeric("max_tokens"),
    benchmark: {
      shapes: readShapes(text("shapes")),
      dtype: text("dtype") as StudioConfig["benchmark"]["dtype"],
      warmup_count: numeric("warmup_count"),
      repeat_count: numeric("repeat_count"),
    },
    tolerance: { atol: numeric("atol"), rtol: numeric("rtol") },
    agent_model: text("agent_model"),
    auto_promote: values.has("auto_promote"),
  };
}

export function ConfigEditor({ config }: { config: StudioConfig }) {
  const { selectRun } = useRun();
  const { data: health } = useApi<{
    mode: "fake" | "ascend";
    cdistgrad_auto_devices: string[];
  }>("/system/health");
  const [operator, setOperator] = useState(config.operator);
  const [objective, setObjective] = useState(config.objective);
  const [shapes, setShapes] = useState(JSON.stringify(config.benchmark.shapes));
  const automatic = operator.trim() === cdistGradAutoOperator;
  const compileOnly = operator.trim() === cdistGradCompileOperator;
  const autoDevices = health?.cdistgrad_auto_devices ?? [];
  const unavailable = automatic && !autoDevices.length;

  function selectGenerated(
    target: typeof cdistGradAutoOperator | typeof cdistGradCompileOperator,
  ) {
    setOperator(target);
    setObjective(
      target === cdistGradAutoOperator
        ? "Reduce CdistGrad p=2 FP32 latency while matching the FP64 reference."
        : "Generate a new CdistGrad p=2 FP32 ComputeForJ candidate for review.",
    );
    setShapes("[[1,3,17,8],[1,3,5123,7]]");
  }
  const [pending, setPending] = useState<Action | null>(null);
  const [notice, setNotice] = useState<{
    message: string;
    runId?: string;
  } | null>(null);
  const [failure, setFailure] = useState<{
    action: Action;
    error: unknown;
  } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const action =
      (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") ===
      "start"
        ? "start"
        : "save";
    const values = new FormData(event.currentTarget);
    setPending(action);
    setNotice(null);
    setFailure(null);
    try {
      const draft = readConfig(values);
      if (action === "save") {
        await api<StudioConfig>("/config", {
          method: "PUT",
          body: JSON.stringify(draft),
        });
        setNotice({ message: "Default configuration saved." });
      } else {
        const run = await api<RunRow>("/runs", {
          method: "POST",
          body: JSON.stringify({ config: draft }),
        });
        const select = values.has("select_started");
        if (select) selectRun(run.id);
        const state = run.status === "QUEUED" ? "queued" : "started";
        setNotice({
          message: `Run ${state}${select ? " and selected" : ""}.`,
          runId: run.id,
        });
      }
      refresh();
    } catch (error) {
      setFailure({ action, error });
    } finally {
      setPending(null);
    }
  }

  return (
    <form
      className="stack"
      aria-label="Optimization configuration"
      onSubmit={(event) => void submit(event)}
    >
      <div className="grid-two ops-config-grid">
        <Card
          title="Optimization target"
          caption="Identify the operator and describe the improvement to pursue."
        >
          <div className="ops-config-fields">
            <Field label="Operator">
              <input
                className="input"
                name="operator"
                value={operator}
                onChange={(event) => setOperator(event.target.value)}
                required
                maxLength={120}
              />
            </Field>
            {health?.mode === "ascend" && (
              <div className="ops-span ops-actions">
                {!automatic && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => selectGenerated(cdistGradAutoOperator)}
                    disabled={!autoDevices.length}
                  >
                    Optimize CdistGrad automatically
                  </Button>
                )}
                {!compileOnly && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => selectGenerated(cdistGradCompileOperator)}
                  >
                    Generate + compile CdistGrad
                  </Button>
                )}
                {!autoDevices.length && (
                  <p className="ops-field-note">
                    Automatic optimization requires a Studio-reserved Ascend
                    910B3.
                  </p>
                )}
              </div>
            )}
            <AgentModelFields
              key={config.agent_model}
              defaultModel={config.agent_model}
              requireGo={automatic || compileOnly}
            />
            <div className="ops-span">
              <Field label="Objective">
                <textarea
                  className="input ops-textarea"
                  name="objective"
                  value={objective}
                  onChange={(event) => setObjective(event.target.value)}
                  required
                  maxLength={2000}
                  rows={3}
                />
              </Field>
            </div>
            <div className="ops-span">
              {compileOnly ? (
                <>
                  <input
                    type="hidden"
                    name="device_id"
                    value={cdistGradCompilerSlot}
                  />
                  <p className="ops-field-note">
                    Use OpenCode Go. Generated C++ is compiled offline for
                    review; no NPU is allocated or used.
                  </p>
                </>
              ) : automatic ? (
                <>
                  {autoDevices.length > 0 && (
                    <Field label="Reserved device">
                      <select
                        className="select"
                        name="device_id"
                        defaultValue={
                          autoDevices.includes(config.device_id)
                            ? config.device_id
                            : autoDevices[0]
                        }
                      >
                        {autoDevices.map((id) => (
                          <option key={id} value={id}>
                            {id}
                          </option>
                        ))}
                      </select>
                    </Field>
                  )}
                  <p className="ops-field-note">
                    FP32 candidates are built offline. Only candidates that pass
                    the NPU correctness gate are timed and eligible for
                    promotion.
                  </p>
                </>
              ) : (
                <DevicePicker
                  defaultId={
                    config.device_id === cdistGradCompilerSlot
                      ? ""
                      : config.device_id
                  }
                />
              )}
            </div>
          </div>
        </Card>
        <Card
          title="Run limits"
          caption="Cap the time, iterations and model usage of a run."
        >
          <div className="ops-config-fields">
            <Numeric
              key={
                compileOnly ? "compiler" : automatic ? "automatic" : "device"
              }
              label="Max iterations"
              name="max_iterations"
              value={
                compileOnly && config.operator !== cdistGradCompileOperator
                  ? 1
                  : automatic && config.operator !== cdistGradAutoOperator
                    ? Math.max(3, config.max_iterations)
                    : config.max_iterations
              }
              min={1}
              max={1000}
            />
            <Numeric
              label="Max runtime (seconds)"
              name="max_runtime_seconds"
              value={config.max_runtime_seconds}
              min={1}
              max={86400}
            />
            <Numeric
              label="Max tokens"
              name="max_tokens"
              value={config.max_tokens}
              min={1}
              max={100000000}
            />
            {!compileOnly && (
              <label className="ops-checkbox" key={automatic ? "auto" : "run"}>
                <input
                  type="checkbox"
                  name="auto_promote"
                  defaultChecked={
                    automatic && config.operator !== cdistGradAutoOperator
                      ? true
                      : config.auto_promote
                  }
                />
                <span>Auto-promote accepted candidates</span>
              </label>
            )}
          </div>
        </Card>
        <Card
          title={compileOnly ? "Generation context" : "Benchmark"}
          caption={
            compileOnly
              ? "Provide [B,P,R,M] shapes to the model. No measurements are taken."
              : "Define the inputs and how often to measure them."
          }
        >
          <div className="ops-config-fields">
            <div className="ops-span">
              <Field label="Shapes (JSON)">
                <textarea
                  className="input mono ops-textarea"
                  name="shapes"
                  rows={3}
                  value={shapes}
                  onChange={(event) => setShapes(event.target.value)}
                  aria-describedby="ops-shapes-help"
                  required
                />
              </Field>
              <p className="ops-field-note" id="ops-shapes-help">
                {automatic || compileOnly
                  ? "Enter [B,P,R,M] shapes, e.g. [[1,3,17,8]]."
                  : "Enter a JSON array of dimension arrays, e.g. [[4096], [64,128]]."}
              </p>
            </div>
            {compileOnly ? (
              <>
                <p className="ops-field-note">
                  Compile target: Ascend 910B3, FP32.
                </p>
                <input type="hidden" name="dtype" value="float32" />
                <input
                  type="hidden"
                  name="warmup_count"
                  value={config.benchmark.warmup_count}
                />
                <input
                  type="hidden"
                  name="repeat_count"
                  value={config.benchmark.repeat_count}
                />
              </>
            ) : (
              <>
                <Field label="Data type">
                  <select
                    key={automatic ? "float32" : "all"}
                    className="select mono"
                    name="dtype"
                    defaultValue={
                      automatic ? "float32" : config.benchmark.dtype
                    }
                  >
                    {(automatic ? ["float32"] : dtypes).map((dtype) => (
                      <option key={dtype} value={dtype}>
                        {dtype}
                      </option>
                    ))}
                  </select>
                </Field>
                <Numeric
                  label="Warmup count"
                  name="warmup_count"
                  value={config.benchmark.warmup_count}
                  min={0}
                  max={1000}
                />
                <Numeric
                  label="Repeat count"
                  name="repeat_count"
                  value={config.benchmark.repeat_count}
                  min={1}
                  max={10000}
                />
              </>
            )}
          </div>
        </Card>
        <Card
          title={
            compileOnly
              ? "Numerical tolerance context"
              : "Correctness tolerance"
          }
          caption={
            compileOnly
              ? "Context for code generation only; correctness is not tested."
              : "Set the absolute and relative thresholds for numerical error."
          }
        >
          <div className="ops-config-fields">
            <Numeric
              label="Absolute tolerance (atol)"
              name="atol"
              value={config.tolerance.atol}
              min={0}
              max={1}
              step="any"
            />
            <Numeric
              label="Relative tolerance (rtol)"
              name="rtol"
              value={config.tolerance.rtol}
              min={0}
              max={1}
              step="any"
            />
          </div>
        </Card>
      </div>
      <Card
        title="Save or start"
        caption="Save updates defaults for future runs. Start uses the current form without changing those defaults."
      >
        <div className="ops-run-toolbar">
          <div className="ops-actions">
            <Button
              type="submit"
              value="save"
              variant="outline"
              disabled={pending !== null || unavailable}
            >
              {pending === "save" ? "Saving…" : "Save defaults"}
            </Button>
            <Button
              type="submit"
              value="start"
              disabled={pending !== null || unavailable}
            >
              {pending === "start"
                ? "Starting…"
                : compileOnly
                  ? "Generate and compile"
                  : automatic
                    ? "Start automatic optimization"
                    : "Start run"}
            </Button>
          </div>
          <label className="ops-checkbox">
            <input type="checkbox" name="select_started" defaultChecked />
            <span>Select the new run after starting</span>
          </label>
        </div>
        {notice && (
          <p className="ops-success ops-feedback" role="status">
            {notice.message}
            {notice.runId && (
              <>
                {" "}
                Run ID:{" "}
                <span className="mono" title={notice.runId}>
                  {shortId(notice.runId)}
                </span>
              </>
            )}
          </p>
        )}
        {failure && (
          <div className="ops-feedback">
            <p>{failure.action === "save" ? "Save defaults" : "Start run"}</p>
            <ErrorState error={failure.error} />
          </div>
        )}
      </Card>
    </form>
  );
}
