import {
  Activity,
  ArrowUpRight,
  Clock3,
  Cpu,
  FlaskConical,
  Gauge,
  GitCommitHorizontal,
  HardDrive,
  Layers3,
  Target,
  Zap,
} from "lucide-react";
import { lazy } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { ActivityTimeline, Pipeline } from "../components/activity";
import {
  Badge,
  Button,
  Card,
  Empty,
  ErrorState,
  Loading,
  PageHeader,
  Status,
  number,
  shortId,
} from "../components/ui";
import { useApi } from "../lib/api";
import { useRun } from "../lib/selection";
import type { MetricRow, Overview as OverviewData } from "../lib/types";

const LinePlot = lazy(() => import("../features/analysis/LinePlot"));
function Metric({
  title,
  value,
  hint,
  icon,
}: {
  title: string;
  value: ReactNode;
  hint: string;
  icon: ReactNode;
}) {
  return (
    <section className="metric-card">
      <header>
        <span>{title}</span>
        {icon}
      </header>
      <div className="metric-value">{value}</div>
      <p>{hint}</p>
    </section>
  );
}
function value(metrics: MetricRow[], key: string) {
  return (
    metrics.find(
      ({ name, availability }) => name === key && availability === "available",
    )?.value ?? null
  );
}
function duration(seconds: number) {
  const rounded = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(rounded / 60);
  return minutes < 60
    ? `${minutes}m ${String(rounded % 60).padStart(2, "0")}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
const configLink = (
  <Button asChild size="sm">
    <Link to="/configuration">
      Open configuration <ArrowUpRight size={13} />
    </Link>
  </Button>
);

export default function Overview() {
  const { runId } = useRun();
  const overview = useApi<OverviewData>(
    "/dashboard/overview" + (runId ? "?run_id=" + runId : ""),
  );
  const view = overview.data;
  const run = view?.run;
  const utilization = view
    ? value(view.latest_metrics, "npu.utilization")
    : null;
  const aiCore = view
    ? value(view.latest_metrics, "npu.ai_core.utilization")
    : null;
  const activeLoad = utilization ?? aiCore;
  const memory = view ? value(view.latest_metrics, "npu.memory.used") : null;
  const memoryTotal = view
    ? value(view.latest_metrics, "npu.memory.total")
    : null;
  const trend = view?.best_history
    ? [...view.best_history]
        .reverse()
        .map((row): [string, number] => [row.timestamp, row.speedup])
    : [];
  return (
    <div className="stack">
      <PageHeader
        eyebrow="OPTIMIZATION CONTROL CENTER"
        title="Overview"
        description="Autonomous kernel optimization, from the first hypothesis to a verified version."
        actions={configLink}
      />
      {overview.isPending ? (
        <Loading />
      ) : overview.isError && !view ? (
        <ErrorState
          error={overview.error}
          retry={() => void overview.refetch()}
        />
      ) : !view || !run ? (
        <Card>
          <Empty
            title="No optimization runs yet"
            description="Configure a workload and start a run to see live progress, benchmarks, and version history."
            action={configLink}
          />
        </Card>
      ) : (
        <>
          <section className="objective-panel">
            <div className="objective-icon">
              <Target size={22} />
            </div>
            <div className="objective-text">
              <div className="eyebrow">CURRENT OPTIMIZATION OBJECTIVE</div>
              <h2>{run.objective}</h2>
              <div className="objective-meta">
                <span>
                  <Cpu size={13} /> {view.device?.model ?? run.device_id}
                </span>
                <span>
                  <GitCommitHorizontal size={13} /> {run.operator}
                </span>
                <span className="mono" title={run.id}>
                  RUN {shortId(run.id)}
                </span>
              </div>
            </div>
            <div className="objective-state">
              <Status value={run.status} />
              {run.mode === "fake" && <Badge tone="amber">FAKE AGENT</Badge>}
            </div>
          </section>
          <div className="metric-grid">
            <Metric
              title="Agent Status"
              value={run.status}
              hint={
                run.phase === "IDLE"
                  ? "No active phase"
                  : run.phase.toLowerCase()
              }
              icon={<Activity size={16} />}
            />
            <Metric
              title="Current Iteration"
              value={number(
                view.current_iteration?.iteration_number ??
                  (run.completed_iterations || null),
                0,
              )}
              hint={`of ${run.config.max_iterations} configured`}
              icon={<Layers3 size={16} />}
            />
            <Metric
              title="Best Speedup"
              value={
                run.best_speedup === null ? (
                  "—"
                ) : (
                  <span className="positive">{number(run.best_speedup)}×</span>
                )
              }
              hint="relative to run baseline"
              icon={<Zap size={16} />}
            />
            <Metric
              title="Runtime"
              value={duration(view.runtime_seconds)}
              hint={run.finished_at ? "at run completion" : "since run start"}
              icon={<Clock3 size={16} />}
            />
            <Metric
              title="Total Experiments"
              value={number(view.total_experiments, 0)}
              hint={`${view.accepted_experiments} accepted candidates`}
              icon={<FlaskConical size={16} />}
            />
            <Metric
              title="Success Rate"
              value={
                view.total_experiments === 0
                  ? "—"
                  : number(view.success_rate * 100, 1) + "%"
              }
              hint="accepted / all candidates"
              icon={<Target size={16} />}
            />
            <Metric
              title={
                utilization === null && aiCore !== null
                  ? "AI Core Utilization"
                  : "NPU Utilization"
              }
              value={activeLoad === null ? "—" : number(activeLoad, 1) + "%"}
              hint={activeLoad === null ? "No available sample" : run.device_id}
              icon={<Gauge size={16} />}
            />
            <Metric
              title="Device Memory"
              value={
                memory === null ? (
                  "—"
                ) : (
                  <>
                    {number(memory / 1024, 1)} <small>GiB</small>
                  </>
                )
              }
              hint={
                memoryTotal === null
                  ? "Total not reported"
                  : number(memoryTotal / 1024, 1) + " GiB capacity"
              }
              icon={<HardDrive size={16} />}
            />
          </div>
          <Card
            title="Agent Pipeline"
            caption="Current stage in the structured optimization loop"
            action={
              <Badge tone={run.phase === "IDLE" ? "neutral" : "green"}>
                {run.phase}
              </Badge>
            }
          >
            <Pipeline phase={run.phase} />
          </Card>
          <div className="grid-two overview-primary-grid">
            <Card
              title="Performance Trend"
              caption="Promoted version speedup relative to baseline"
              action={
                <Link className="text-link" to="/performance">
                  Performance <ArrowUpRight size={13} />
                </Link>
              }
            >
              {trend.length ? (
                <LinePlot
                  height={245}
                  unit="×"
                  series={[{ name: "Best version", points: trend }]}
                />
              ) : (
                <Empty
                  title="No promoted benchmark yet"
                  description="Verified results appear after correctness and performance checks."
                />
              )}
            </Card>
            <Card
              title="Recent Events"
              caption="Committed telemetry · UTC"
              action={
                <Link className="text-link" to="/logs">
                  View logs <ArrowUpRight size={13} />
                </Link>
              }
            >
              <ActivityTimeline entries={view.recent_events} max={5} />
            </Card>
          </div>
          <Card
            title="Latest Experiments"
            caption="Candidate outcomes for the selected run"
            action={
              <Link className="text-link" to="/experiments">
                All experiments <ArrowUpRight size={13} />
              </Link>
            }
          >
            {view.latest_experiments.length ? (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Experiment</th>
                      <th>Strategy</th>
                      <th>Status</th>
                      <th>Latency</th>
                      <th>Speedup</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.latest_experiments.slice(0, 6).map((item) => (
                      <tr key={item.id}>
                        <td>
                          <Link
                            className="text-link mono"
                            to={`/experiments/${item.id}`}
                            title={item.id}
                          >
                            {shortId(item.id)}
                          </Link>
                        </td>
                        <td>{item.strategy}</td>
                        <td>
                          <Status value={item.status} />
                        </td>
                        <td className="mono">
                          {item.latency_us === null
                            ? "—"
                            : number(item.latency_us) + " µs"}
                        </td>
                        <td className="mono">
                          {item.speedup === null
                            ? "—"
                            : number(item.speedup) + "×"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty title="No experiments recorded" />
            )}
          </Card>
        </>
      )}
    </div>
  );
}
