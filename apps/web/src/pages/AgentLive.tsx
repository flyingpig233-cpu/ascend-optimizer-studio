import { ArrowUpRight, Fingerprint, Radio, Wrench } from "lucide-react";
import { Link } from "react-router-dom";
import {
  ActivityTimeline,
  Pipeline,
  displayPhase,
} from "../components/activity";
import {
  Badge,
  Card,
  Empty,
  ErrorState,
  Loading,
  PageHeader,
  Status,
  clock,
  number,
  shortId,
} from "../components/ui";
import { useApi } from "../lib/api";
import { useRun } from "../lib/selection";
import type { JournalEntry, Overview, Page } from "../lib/types";

export default function AgentLive() {
  const { runId, runPending } = useRun();
  const overview = useApi<Overview>(
    runId ? "/dashboard/overview?run_id=" + runId : null,
  );
  const recent = useApi<Page<JournalEntry>>(
    runId ? `/runs/${runId}/events?limit=40` : null,
  );
  const data = overview.data;
  const run = data?.run;
  const iteration = data?.current_iteration;
  return (
    <div className="stack">
      <PageHeader
        eyebrow="WORKER TELEMETRY"
        title="Agent Live"
        description="Structured tasks, tool calls, hypotheses, and decisions as the Worker executes."
        actions={
          run?.mode === "fake" ? (
            <Badge tone="amber">SIMULATED AGENT</Badge>
          ) : undefined
        }
      />
      {runPending || (runId && overview.isPending) ? (
        <Loading />
      ) : overview.isError && !data ? (
        <ErrorState
          error={overview.error}
          retry={() => void overview.refetch()}
        />
      ) : !run || !data ? (
        <Card>
          <Empty
            title="No run selected"
            description="Start a run in Configuration or select an existing run in the toolbar."
          />
        </Card>
      ) : (
        <>
          <section className="objective-panel">
            <div className="objective-icon">
              <Radio size={21} />
            </div>
            <div className="objective-text">
              <div className="eyebrow">{run.role ?? "WORKER"}</div>
              <h2>
                {run.task ??
                  (run.status === "RUNNING"
                    ? "Waiting for the next structured task"
                    : "No active task")}
              </h2>
              <div className="objective-meta">
                <span>
                  <Fingerprint size={14} /> {shortId(run.id)}
                </span>
                <span>Heartbeat: {clock(run.heartbeat_at)} UTC</span>
                <span>Iteration {iteration?.iteration_number ?? "—"}</span>
              </div>
            </div>
            <div className="objective-state">
              <Status value={run.status} />
              <Badge tone={run.phase === "IDLE" ? "neutral" : "green"}>
                {displayPhase(run.phase)}
              </Badge>
            </div>
          </section>
          <div className="agent-counter-grid">
            {[
              [
                "Tokens consumed",
                number(run.tokens, 0),
                number(run.config.max_tokens, 0) + " budget",
              ],
              [
                "LLM calls",
                number(run.llm_calls, 0),
                run.mode === "fake" ? "simulated" : "reported",
              ],
              ["Errors", number(data.error_count, 0), "failed tools or errors"],
              ["Retries", number(run.retries, 0), "worker reported"],
            ].map(([label, count, caption]) => (
              <section key={label} className="metric-card">
                <header>{label}</header>
                <div className="metric-value">{count}</div>
                <p>{caption}</p>
              </section>
            ))}
          </div>
          <Card
            title="Agent Pipeline"
            caption="Phase changes are driven by Worker telemetry"
          >
            <Pipeline phase={run.phase} />
          </Card>
          <div className="grid-two">
            <Card
              title="Optimization Hypothesis"
              caption="Published by the planner, not a model transcript"
            >
              {iteration?.hypothesis ? (
                <p className="prose-body">{iteration.hypothesis}</p>
              ) : (
                <Empty title="No current hypothesis" />
              )}
            </Card>
            <Card
              title="Execution Plan"
              caption="Structured steps for the active iteration"
            >
              {iteration?.plan?.length ? (
                <ol className="plan-list">
                  {iteration.plan.map((step, index) => (
                    <li key={index}>
                      <span>{String(index + 1).padStart(2, "0")}</span>
                      {step}
                    </li>
                  ))}
                </ol>
              ) : (
                <Empty title="No current plan" />
              )}
            </Card>
          </div>
          <Card
            title="Current Tool Call"
            caption="The last started tool without a matching completion"
          >
            {run.tool ? (
              <div className="tool-row">
                <Wrench size={16} />
                <div>
                  <strong className="mono">{run.tool}</strong>
                  <p className="muted">{run.tool_summary}</p>
                </div>
                <Badge tone="blue">ACTIVE</Badge>
              </div>
            ) : (
              <p className="muted tiny">No tool currently running.</p>
            )}
          </Card>
          <Card
            title="Operation Timeline"
            caption="Newest committed entries first · UTC"
            action={
              <Link to="/logs" className="text-link">
                All logs <ArrowUpRight size={13} />
              </Link>
            }
          >
            {recent.isError && !recent.data ? (
              <ErrorState
                error={recent.error}
                retry={() => void recent.refetch()}
              />
            ) : (
              <ActivityTimeline
                max={20}
                entries={recent.data?.items ?? data.recent_events}
              />
            )}
          </Card>
        </>
      )}
    </div>
  );
}
