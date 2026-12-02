import { useMemo, useState } from "react";
import {
  Badge,
  Card,
  clock,
  Empty,
  ErrorState,
  Loading,
  number,
  Pager,
} from "../../components/ui";
import { useApi } from "../../lib/api";
import type { MetricRow, Page, RunRow } from "../../lib/types";
import LinePlot from "./LinePlot";

export type TimeWindow = { from?: string; to?: string };
type Metric = { name: MetricRow["name"]; label: string };
type MetricPanelConfig = {
  title: string;
  primary: Metric;
  secondary?: Metric;
  host?: boolean;
};
type MetricCurve = {
  name: string;
  points: Array<[string, number | null]>;
  latest: MetricRow;
  hasValues: boolean;
};

const metrics: MetricPanelConfig[] = [
  {
    title: "NPU utilization",
    primary: { name: "npu.utilization", label: "NPU" },
    secondary: { name: "npu.ai_core.utilization", label: "AI Core" },
  },
  {
    title: "NPU memory",
    primary: { name: "npu.memory.used", label: "Used" },
    secondary: { name: "npu.memory.total", label: "Total" },
  },
  {
    title: "Host CPU",
    primary: { name: "host.cpu", label: "CPU" },
    host: true,
  },
  {
    title: "Host memory",
    primary: { name: "host.memory", label: "Memory" },
    host: true,
  },
  {
    title: "NPU memory bandwidth",
    primary: { name: "npu.memory.bandwidth", label: "Bandwidth" },
  },
];
const limit = 120;

export function dateParams({ from, to }: TimeWindow) {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  return params;
}

function metricPath(
  metric: Metric,
  run: RunRow,
  host: boolean,
  window: TimeWindow,
  offset: number,
) {
  const params = dateParams(window);
  params.set("name", metric.name);
  if (!host) {
    params.set("device_id", run.device_id);
    params.set("source", run.mode);
  }
  params.set("limit", String(limit));
  params.set("offset", String(offset));
  return `/metrics/query?${params}`;
}

function curvesByUnit(
  host: boolean,
  samples: { metric?: Metric; rows?: readonly MetricRow[] }[],
) {
  const units = new Map<MetricRow["unit"], Map<string, MetricCurve>>();
  for (const { metric, rows } of samples) {
    if (!metric || !rows) continue;
    for (const row of rows) {
      let curves = units.get(row.unit);
      if (!curves) {
        curves = new Map();
        units.set(row.unit, curves);
      }
      const name = `${metric.label} · ${row.source === "fake" ? "simulated" : row.source}${host ? ` · ${row.device_id}` : ""}`;
      let curve = curves.get(name);
      if (!curve) {
        curve = { name, points: [], latest: row, hasValues: false };
        curves.set(name, curve);
      }
      const value = row.availability === "available" ? row.value : null;
      curve.points.push([row.timestamp, value]);
      if (value !== null) curve.hasValues = true;
    }
  }
  return Array.from(units, ([unit, curves]) => ({
    unit,
    series: Array.from(curves.values(), (curve) => {
      curve.points.reverse();
      return curve;
    }),
  }));
}

function MetricPanel({
  config,
  run,
  window,
}: {
  config: MetricPanelConfig;
  run: RunRow;
  window: TimeWindow;
}) {
  const [offset, setOffset] = useState(0);
  const { primary, secondary, host = false } = config;
  const first = useApi<Page<MetricRow>>(
    metricPath(primary, run, host, window, offset),
  );
  const second = useApi<Page<MetricRow>>(
    secondary ? metricPath(secondary, run, host, window, offset) : null,
  );
  const groups = useMemo(
    () =>
      curvesByUnit(host, [
        { metric: primary, rows: first.data?.items },
        { metric: secondary, rows: second.data?.items },
      ]),
    [first.data, second.data, host, primary, secondary],
  );
  const pending =
    first.isPending || (secondary !== undefined && second.isPending);
  const completed = !pending && !first.isError && !second.isError;
  const next = first.data?.next_offset ?? second.data?.next_offset ?? null;

  return (
    <Card
      title={config.title}
      caption={
        secondary
          ? `${primary.label} and ${secondary.label} samples`
          : undefined
      }
    >
      {first.isError && (
        <ErrorState error={first.error} retry={first.refetch} />
      )}
      {second.isError && (
        <ErrorState error={second.error} retry={second.refetch} />
      )}
      {pending && <Loading label="Loading telemetry samples" />}
      {completed && !groups.length && (
        <Empty
          title="No telemetry samples"
          description="No values were reported in this time range and page."
        />
      )}
      {groups.map(({ unit, series }) => (
        <div className="analysis-metric-group" key={unit}>
          <ul
            className="analysis-metric-values"
            aria-label={`Latest ${config.title.toLowerCase()} values on this page`}
          >
            {series.map(({ name, latest, hasValues }) => (
              <li key={name}>
                <span>{name}</span>
                {latest.availability === "available" &&
                latest.value !== null ? (
                  <strong className="mono">
                    {number(latest.value)} {unit}
                  </strong>
                ) : (
                  <Badge tone="amber">
                    {latest.availability === "available"
                      ? "No value"
                      : latest.availability}
                  </Badge>
                )}
                <time
                  className="mono muted"
                  dateTime={latest.timestamp}
                  title={latest.timestamp}
                >
                  {clock(latest.timestamp)} UTC
                </time>
                {!hasValues && latest.availability === "available" && (
                  <span className="muted">No plottable records</span>
                )}
              </li>
            ))}
          </ul>
          {series.some(({ hasValues }) => hasValues) && (
            <LinePlot series={series} height={195} unit={unit} />
          )}
        </div>
      ))}
      {!pending && (first.data || second.data) && (
        <Pager
          offset={offset}
          nextOffset={next}
          onChange={setOffset}
          pageSize={limit}
        />
      )}
    </Card>
  );
}

export default function LiveMetrics({
  run,
  window,
}: {
  run: RunRow;
  window: TimeWindow;
}) {
  return (
    <section
      className="analysis-stack"
      aria-labelledby="performance-live-heading"
    >
      <header className="analysis-section-heading">
        <h2 id="performance-live-heading">Live resource telemetry</h2>
        <p className="muted">
          NPU samples come from <span className="mono">{run.device_id}</span> (
          {run.mode === "fake" ? "simulated" : "Ascend"}). Host samples show
          their producer IDs. This stream is independent of individual
          experiment benchmarks.
        </p>
      </header>
      <div className="analysis-grid">
        {metrics.map((metric) => (
          <MetricPanel
            key={metric.primary.name}
            config={metric}
            run={run}
            window={window}
          />
        ))}
      </div>
    </section>
  );
}
