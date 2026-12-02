import { type FormEvent, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Button,
  Card,
  Empty,
  ErrorState,
  Loading,
  PageHeader,
  Pager,
  shortId,
} from "../components/ui";
import {
  BenchmarkTable,
  experimentPageSize,
  experimentPath,
  ExperimentPicker,
  ProfileEvidence,
  Provenance,
  useExperimentPage,
} from "../features/analysis/evidence";
import LinePlot from "../features/analysis/LinePlot";
import LiveMetrics, {
  dateParams,
  type TimeWindow,
} from "../features/analysis/LiveMetrics";
import { useApi } from "../lib/api";
import { useRun } from "../lib/selection";
import type {
  BenchmarkRow,
  ExperimentDetail,
  Page,
  RunRow,
} from "../lib/types";
import "../features/analysis/analysis.css";

const benchmarkPageSize = 100;
const recentWindows = {
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "24h": 24 * 60 * 60_000,
};
type RangeMode = "run" | "custom" | keyof typeof recentWindows;
const utc = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "medium",
  timeZone: "UTC",
});

function benchmarkPath(
  runId: string,
  experiment: string,
  shape: string,
  window: TimeWindow,
  offset: number,
) {
  const params = dateParams(window);
  if (experiment) params.set("experiment_id", experiment);
  if (shape) params.set("shape", shape);
  params.set("limit", String(benchmarkPageSize));
  params.set("offset", String(offset));
  return `/runs/${encodeURIComponent(runId)}/benchmarks?${params}`;
}

type BenchmarkSeries = {
  name: string;
  latency: Array<[string, number]>;
  throughput: Array<[string, number]>;
};

function measurementPlots(
  datasets: { label: string; items?: readonly BenchmarkRow[] }[],
) {
  const map = new Map<string, BenchmarkSeries>();
  for (const { label, items } of datasets) {
    if (!items) continue;
    for (let index = items.length - 1; index >= 0; index--) {
      const row = items[index]!;
      const shape = row.shape.join(" × ");
      const provenance = row.source === "fake" ? "simulated" : "Ascend";
      const name = `${label ? `${label} · ` : ""}${shape} ${row.dtype} · ${provenance}`;
      let curve = map.get(name);
      if (!curve) {
        curve = { name, latency: [], throughput: [] };
        map.set(name, curve);
      }
      curve.latency.push([row.timestamp, row.latency_us]);
      curve.throughput.push([row.timestamp, row.throughput]);
    }
  }
  const groups = [...map.values()];
  return {
    latency: groups.map(({ name, latency }) => ({ name, points: latency })),
    throughput: groups.map(({ name, throughput }) => ({
      name,
      points: throughput,
    })),
  };
}

function BenchmarkResults({
  runId,
  primary,
  compared,
  shape,
  window,
}: {
  runId: string;
  primary: string;
  compared: string;
  shape: string;
  window: TimeWindow;
}) {
  const [offset, setOffset] = useState(0);
  const main = useApi<Page<BenchmarkRow>>(
    benchmarkPath(runId, primary, shape, window, offset),
  );
  const other = useApi<Page<BenchmarkRow>>(
    compared ? benchmarkPath(runId, compared, shape, window, 0) : null,
  );
  const plots = useMemo(
    () =>
      measurementPlots([
        {
          label: primary ? `Experiment ${shortId(primary)}` : "",
          items: main.data?.items,
        },
        {
          label: compared ? `Comparison ${shortId(compared)}` : "",
          items: other.data?.items,
        },
      ]),
    [main.data, other.data, primary, compared],
  );
  const pending = main.isPending || (Boolean(compared) && other.isPending);

  return (
    <div className="analysis-stack">
      {main.isError && (
        <Card title="Benchmark query">
          <ErrorState error={main.error} retry={main.refetch} />
        </Card>
      )}
      {other.isError && (
        <Card title="Comparison benchmark query">
          <ErrorState error={other.error} retry={other.refetch} />
        </Card>
      )}
      {pending && (
        <Card>
          <Loading label="Loading benchmark results" />
        </Card>
      )}
      {!!plots.latency.length && (
        <div className="analysis-grid">
          <Card
            title="Kernel latency"
            caption="Microseconds per measured kernel. Lower is better."
          >
            <LinePlot series={plots.latency} unit="µs" />
          </Card>
          <Card
            title="Kernel throughput"
            caption="Reported throughput in elements per second."
          >
            <LinePlot series={plots.throughput} unit="elements/s" />
          </Card>
        </div>
      )}
      {!pending && !main.isError && !other.isError && !plots.latency.length && (
        <Card title="Kernel benchmarks">
          <Empty
            title="No benchmark results"
            description="Try a different experiment, shape, or UTC time range."
          />
        </Card>
      )}
      {!!primary &&
        !!main.data &&
        !main.data.items.length &&
        !!other.data?.items.length && (
          <p className="muted">
            No primary benchmark results match the filters.
          </p>
        )}
      {!!compared &&
        !!other.data &&
        !other.data.items.length &&
        !!main.data?.items.length && (
          <p className="muted">
            No comparison benchmark results match the filters.
          </p>
        )}
      {main.data || other.data?.items.length ? (
        <Card
          title="Benchmark samples"
          caption="Individual measurements, including shape, precision, and provenance."
        >
          {main.data?.items.length || other.data?.items.length ? (
            <BenchmarkTable
              rows={
                other.data?.items.length
                  ? [...(main.data?.items ?? []), ...other.data.items]
                  : (main.data?.items ?? [])
              }
              experimentLinks
            />
          ) : (
            <p className="muted">No measurements on this page.</p>
          )}
          {main.data && (
            <Pager
              offset={offset}
              nextOffset={main.data.next_offset}
              onChange={setOffset}
              pageSize={benchmarkPageSize}
            />
          )}
        </Card>
      ) : null}
    </div>
  );
}

function ProfileCard({ id }: { id: string }) {
  const result = useApi<ExperimentDetail>(experimentPath(id));
  const data = result.data;
  return (
    <Card
      title={data?.strategy ?? `Experiment ${shortId(id)}`}
      caption={shortId(id)}
      action={
        <Link
          className="analysis-link"
          to={experimentPath(id)}
          aria-label={`Open experiment ${id}`}
        >
          Open experiment
        </Link>
      }
    >
      {result.isError ? (
        <ErrorState error={result.error} retry={result.refetch} />
      ) : !data ? (
        <Loading label="Loading profile evidence" />
      ) : (
        <div className="analysis-evidence">
          <Provenance source={data.source} />
          <ProfileEvidence experiment={data} />
        </div>
      )}
    </Card>
  );
}

function PerformanceDashboard({ run }: { run: RunRow }) {
  const shapes = useMemo(
    () =>
      Array.from(
        new Set(
          run.config.benchmark.shapes.map((shape) => JSON.stringify(shape)),
        ),
      ),
    [run.config.benchmark.shapes],
  );
  const [shape, setShape] = useState(shapes[0] ?? "");
  const [primaryChoice, setPrimary] = useState<string | null>(null);
  const [comparisonChoice, setCompared] = useState<string | null>(null);
  const [comparisonOffset, setComparisonOffset] = useState(0);
  const [rangeMode, setRangeMode] = useState<RangeMode>("run");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [customWindow, setCustomWindow] = useState<TimeWindow | null>(null);
  const [rangeError, setRangeError] = useState("");
  const candidates = useExperimentPage(run.id, comparisonOffset);
  const primary =
    primaryChoice ??
    run.best_experiment_id ??
    run.current_experiment_id ??
    run.baseline_experiment_id ??
    "";
  const compareOption = comparisonChoice ?? run.baseline_experiment_id ?? "";
  const compared = primary && primary !== compareOption ? compareOption : "";
  const window = customWindow ?? {
    from: run.started_at ?? run.created_at,
    to: run.finished_at ?? undefined,
  };
  const timeKey = `${window.from ?? ""}/${window.to ?? ""}`;

  function changeRange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRangeError("");
    if (rangeMode === "run") {
      setCustomWindow(null);
      return;
    }
    if (rangeMode !== "custom") {
      setCustomWindow({
        from: new Date(Date.now() - recentWindows[rangeMode]).toISOString(),
      });
      return;
    }
    const start = from ? new Date(`${from}Z`) : undefined;
    const end = to ? new Date(`${to}Z`) : undefined;
    if (
      (!start && !end) ||
      (start && !Number.isFinite(start.valueOf())) ||
      (end && !Number.isFinite(end.valueOf()))
    ) {
      setRangeError("Enter at least one valid UTC date and time.");
      return;
    }
    if (start && end && start > end) {
      setRangeError("From must be at or before To.");
      return;
    }
    setCustomWindow({ from: start?.toISOString(), to: end?.toISOString() });
  }

  return (
    <>
      <Card
        title="Benchmark and telemetry filters"
        caption="Time range applies to charts. Shape and candidate comparisons apply to benchmarks."
      >
        <div className="analysis-stack">
          <form className="analysis-filter-grid" onSubmit={changeRange}>
            <label className="field">
              <span className="label">Time range</span>
              <select
                className="select"
                value={rangeMode}
                onChange={(event) =>
                  setRangeMode(event.target.value as RangeMode)
                }
              >
                <option value="run">Run lifetime</option>
                <option value="15m">Last 15 minutes</option>
                <option value="1h">Last hour</option>
                <option value="24h">Last 24 hours</option>
                <option value="custom">Custom UTC range</option>
              </select>
            </label>
            {rangeMode === "custom" && (
              <>
                <label className="field">
                  <span className="label">From (UTC)</span>
                  <input
                    className="input"
                    type="datetime-local"
                    value={from}
                    onChange={(event) => setFrom(event.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="label">To (UTC)</span>
                  <input
                    className="input"
                    type="datetime-local"
                    value={to}
                    onChange={(event) => setTo(event.target.value)}
                  />
                </label>
              </>
            )}
            <Button type="submit" variant="outline">
              Apply time range
            </Button>
          </form>
          {rangeError && (
            <p className="analysis-action-error" role="alert">
              {rangeError}
            </p>
          )}
          <p className="muted analysis-inline-status" aria-live="polite">
            Showing{" "}
            {window.from
              ? utc.format(new Date(window.from))
              : "all earlier samples"}{" "}
            — {window.to ? utc.format(new Date(window.to)) : "latest"} (UTC)
          </p>
          <div className="analysis-filter-grid">
            <label className="field">
              <span className="label">Input shape</span>
              <select
                className="select"
                value={shape}
                onChange={(event) => setShape(event.target.value)}
              >
                <option value="">All shapes</option>
                {shapes.map((value) => (
                  <option key={value} value={value}>
                    {value.replaceAll(",", " × ").slice(1, -1)}
                  </option>
                ))}
              </select>
            </label>
            <ExperimentPicker
              label="Experiment"
              value={primary}
              emptyLabel="All experiments"
              experiments={candidates.data?.items ?? []}
              onChange={setPrimary}
            />
            <ExperimentPicker
              label="Compare with"
              value={compared}
              emptyLabel="No comparison"
              experiments={candidates.data?.items ?? []}
              exclude={primary}
              onChange={setCompared}
              disabled={!primary}
            />
          </div>
          {candidates.isError && (
            <ErrorState error={candidates.error} retry={candidates.refetch} />
          )}
          {candidates.isPending && (
            <p className="muted analysis-inline-status" role="status">
              Loading experiment choices…
            </p>
          )}
          {candidates.data && (
            <Pager
              offset={comparisonOffset}
              nextOffset={candidates.data.next_offset}
              onChange={setComparisonOffset}
              pageSize={experimentPageSize}
            />
          )}
        </div>
      </Card>
      <BenchmarkResults
        key={`${primary}/${compared}/${shape}/${timeKey}`}
        runId={run.id}
        primary={primary}
        compared={compared}
        shape={shape}
        window={window}
      />
      <LiveMetrics key={timeKey} run={run} window={window} />
      <section
        className="analysis-stack"
        aria-labelledby="performance-profile-heading"
      >
        <header className="analysis-section-heading">
          <h2 id="performance-profile-heading">One-off profiling reports</h2>
          <p className="muted">
            Immutable reports captured for the selected experiments, not live
            device samples.
          </p>
        </header>
        {primary ? (
          <div className="analysis-grid">
            <ProfileCard key={primary} id={primary} />
            {compared && <ProfileCard key={compared} id={compared} />}
          </div>
        ) : (
          <Card>
            <Empty
              title="Choose an experiment"
              description="Choose a specific candidate above to inspect its captured profile."
            />
          </Card>
        )}
      </section>
    </>
  );
}

export default function Performance() {
  const { run, runPending } = useRun();
  return (
    <div className="analysis-page stack">
      <PageHeader
        eyebrow="Optimization evidence"
        title="Performance"
        description="Compare kernel benchmark evidence and inspect live host and accelerator telemetry."
        actions={run ? <Provenance source={run.mode} /> : undefined}
      />
      {run ? (
        <PerformanceDashboard key={run.id} run={run} />
      ) : (
        <Card>
          {runPending ? (
            <Loading label="Loading selected run" />
          ) : (
            <Empty
              title="Select a run"
              description="Performance evidence is scoped to the selected run."
            />
          )}
        </Card>
      )}
    </div>
  );
}
