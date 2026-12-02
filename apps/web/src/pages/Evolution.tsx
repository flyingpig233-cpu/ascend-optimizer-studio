import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { GitBranch, RotateCcw } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Badge,
  Button,
  Card,
  clock,
  Empty,
  ErrorState,
  Loading,
  number,
  PageHeader,
  shortId,
  Status,
} from "../components/ui";
import { experimentPath, Provenance } from "../features/analysis/evidence";
import LinePlot from "../features/analysis/LinePlot";
import { api, refresh, useOperatorToken } from "../lib/api";
import { useRun } from "../lib/selection";
import type { BestVersionRow, Evolution as EvolutionPage } from "../lib/types";
import "../features/analysis/analysis.css";

type Node = EvolutionPage["experiments"]["items"][number];
type RollbackResult = { run_id: string; cursor: number };
type TreeModel = {
  byId: Map<string, Node>;
  children: Map<string | null, Node[]>;
  eligible: Set<string>;
};
const limit = 100;

function lineageModel(nodes: Node[], best: string | null): TreeModel {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<string | null, Node[]>();
  for (const node of nodes) {
    const parent = node.parent_experiment_id;
    const siblings = children.get(parent);
    if (siblings) siblings.push(node);
    else children.set(parent, [node]);
  }
  const eligible = new Set<string>();
  let ancestorId = best ? byId.get(best)?.parent_experiment_id : null;
  while (ancestorId) {
    const ancestor = byId.get(ancestorId);
    if (!ancestor) break;
    if (ancestor.status === "ACCEPTED" && ancestor.speedup !== null)
      eligible.add(ancestor.id);
    ancestorId = ancestor.parent_experiment_id;
  }
  return { byId, children, eligible };
}

function ExperimentLink({ id, current }: { id: string; current?: boolean }) {
  return (
    <Link
      className="analysis-link mono"
      to={experimentPath(id)}
      aria-current={current ? "true" : undefined}
      title={id}
    >
      {shortId(id)}
    </Link>
  );
}

function LineageBranch({
  nodes,
  model,
  baseline,
  best,
  depth = 0,
  rollbackControls,
}: {
  nodes: Node[];
  model: TreeModel;
  baseline: string | null;
  best: string | null;
  depth?: number;
  rollbackControls: (node: Node) => ReactNode;
}) {
  return (
    <ul
      role="list"
      aria-label={depth ? undefined : "Experiment lineage"}
      className="analysis-lineage"
      data-depth={Math.min(depth, 4)}
    >
      {nodes.map((node) => {
        const descendants = model.children.get(node.id);
        return (
          <li key={node.id}>
            <div
              className={`analysis-node${node.id === best ? " analysis-node-best" : ""}`}
            >
              <div className="analysis-node-header">
                <div className="analysis-node-title">
                  <strong>{node.strategy}</strong>
                  <ExperimentLink id={node.id} current={node.id === best} />
                </div>
                <div className="analysis-node-badges">
                  <Status value={node.status} />
                  <Provenance source={node.source} />
                  {node.id === baseline && <Badge tone="blue">Baseline</Badge>}
                  {node.id === best && <Badge tone="green">Current best</Badge>}
                  {node.speedup !== null && (
                    <span
                      className="analysis-speedup mono"
                      title="Speedup vs baseline"
                    >
                      {number(node.speedup, 3)}×
                    </span>
                  )}
                </div>
              </div>
              {node.parent_experiment_id && (
                <div className="analysis-node-parent muted">
                  Parent <ExperimentLink id={node.parent_experiment_id} />
                </div>
              )}
              {model.eligible.has(node.id) && rollbackControls(node)}
            </div>
            {descendants && (
              <LineageBranch
                nodes={descendants}
                model={model}
                baseline={baseline}
                best={best}
                depth={depth + 1}
                rollbackControls={rollbackControls}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

function BestHistory({ history }: { history: BestVersionRow[] }) {
  const series = useMemo(
    () => [
      {
        name: "Selected best speedup",
        points: history
          .toReversed()
          .map((row): [string, number] => [row.timestamp, row.speedup]),
      },
    ],
    [history],
  );
  return (
    <Card
      title="Best-version history"
      caption="Verified speedup against baseline. Rollbacks change the selected version, not historical evidence."
    >
      {!history.length ? (
        <Empty
          title="No best-version changes"
          description="Promotions and operator rollbacks appear here when committed."
        />
      ) : (
        <>
          <LinePlot series={series} height={235} unit="×" />
          <div
            className="table-scroll analysis-history-table"
            role="region"
            aria-label="Best-version changes"
            tabIndex={0}
          >
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Time (UTC)</th>
                  <th scope="col">Action</th>
                  <th scope="col">From</th>
                  <th scope="col">To</th>
                  <th scope="col">Speedup</th>
                  <th scope="col">Reason</th>
                </tr>
              </thead>
              <tbody>
                {history.map((row) => (
                  <tr key={row.cursor}>
                    <td className="mono">
                      <time dateTime={row.timestamp} title={row.timestamp}>
                        {clock(row.timestamp)}
                      </time>
                    </td>
                    <td>
                      <Badge
                        tone={row.action === "PROMOTED" ? "green" : "amber"}
                      >
                        {row.action === "PROMOTED" ? "Promoted" : "Rolled back"}
                      </Badge>
                    </td>
                    <td>
                      {row.previous_experiment_id ? (
                        <ExperimentLink id={row.previous_experiment_id} />
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      <ExperimentLink id={row.experiment_id} />
                    </td>
                    <td className="mono">{number(row.speedup, 3)}×</td>
                    <td>{row.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Card>
  );
}

function EvolutionDashboard({ runId }: { runId: string }) {
  const token = useOperatorToken();
  const path = `/runs/${encodeURIComponent(runId)}/evolution?limit=${limit}`;
  const tree = useInfiniteQuery({
    queryKey: ["studio", path, Boolean(token)],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      api<EvolutionPage>(`${path}&offset=${pageParam}`, { signal }),
    getNextPageParam: (last, _pages, offset) =>
      last.experiments.next_offset ??
      (last.best_history.length === limit ? offset + limit : undefined),
  });
  const [target, setTarget] = useState<string | null>(null);
  const rollback = useMutation({
    mutationFn: (id: string) =>
      api<RollbackResult>(`/runs/${encodeURIComponent(runId)}/commands`, {
        method: "POST",
        body: JSON.stringify({ command: "rollback", experiment_id: id }),
      }),
    onSuccess: () => {
      setTarget(null);
      refresh();
    },
  });
  const pages = tree.data?.pages;
  const baseline = pages?.[0]?.baseline_experiment_id ?? null;
  const best = pages?.[0]?.best_experiment_id ?? null;
  const model = useMemo(
    () =>
      lineageModel(
        pages?.flatMap((page) => page.experiments.items) ?? [],
        best,
      ),
    [pages, best],
  );
  const history = useMemo(
    () => pages?.flatMap((page) => page.best_history) ?? [],
    [pages],
  );
  const moreLineage = pages?.at(-1)?.experiments.next_offset != null;
  const roots = model.children.get(null);

  if (!pages)
    return (
      <Card>
        {tree.isError ? (
          <ErrorState error={tree.error} retry={tree.refetch} />
        ) : (
          <Loading label="Loading experiment lineage" />
        )}
      </Card>
    );

  function rollbackControls(node: Node) {
    if (target !== node.id)
      return (
        <Button
          variant="outline"
          size="sm"
          className="analysis-rollback-trigger"
          disabled={rollback.isPending}
          onClick={() => {
            rollback.reset();
            setTarget(node.id);
          }}
        >
          <RotateCcw size={14} aria-hidden="true" /> Roll back to this version
        </Button>
      );
    return (
      <div
        className="analysis-rollback"
        role="group"
        aria-label={`Confirm rollback to ${node.id}`}
      >
        <p>
          Switch the selected best version to <strong>{node.strategy}</strong>?
          Newer snapshots and results will be kept.
        </p>
        {rollback.isError && (
          <p className="analysis-action-error" role="alert">
            {rollback.error.message}
          </p>
        )}
        <div className="toolbar">
          <Button
            size="sm"
            variant="destructive"
            disabled={rollback.isPending}
            onClick={() => rollback.mutate(node.id)}
          >
            {rollback.isPending ? "Submitting…" : "Confirm rollback"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            autoFocus
            disabled={rollback.isPending}
            onClick={() => {
              setTarget(null);
              rollback.reset();
            }}
          >
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      <Card
        title="Selected versions"
        caption="The best pointer is the active reference; it can move to an accepted ancestor."
      >
        <dl className="analysis-facts">
          <div>
            <dt>Baseline</dt>
            <dd>
              {baseline ? <ExperimentLink id={baseline} /> : "Not established"}
            </dd>
          </div>
          <div>
            <dt>Current best</dt>
            <dd>
              {best ? (
                <ExperimentLink id={best} current />
              ) : (
                "No version selected"
              )}
            </dd>
          </div>
        </dl>
        {rollback.isSuccess && (
          <p className="analysis-note" role="status">
            Rollback accepted for <ExperimentLink id={rollback.variables} /> ·
            journal cursor{" "}
            <strong className="mono">{rollback.data.cursor}</strong>.
          </p>
        )}
      </Card>
      <Card
        title="Experiment lineage"
        caption="Branches show the parent used to produce each candidate. Speedup is relative to the baseline."
      >
        {roots?.length ? (
          <LineageBranch
            nodes={roots}
            model={model}
            baseline={baseline}
            best={best}
            rollbackControls={rollbackControls}
          />
        ) : (
          <Empty
            title="No experiments yet"
            description="The lineage starts when the optimizer records its first candidate."
          />
        )}
        {best && !model.byId.has(best) && moreLineage && (
          <p className="analysis-note">
            Load more lineage to reach the best version and identify its
            rollback targets.
          </p>
        )}
        {best && model.byId.has(best) && !model.eligible.size && (
          <p className="analysis-note muted">
            The current best version has no eligible ancestors.
          </p>
        )}
      </Card>
      <BestHistory history={history} />
      {tree.isError && (
        <Card>
          <ErrorState
            error={tree.error}
            retry={
              tree.isFetchNextPageError
                ? () => void tree.fetchNextPage()
                : tree.refetch
            }
          />
        </Card>
      )}
      {tree.hasNextPage && (
        <div className="analysis-more">
          <Button
            variant="outline"
            disabled={tree.isFetching}
            onClick={() => void tree.fetchNextPage()}
          >
            <GitBranch size={16} aria-hidden="true" />{" "}
            {tree.isFetchingNextPage
              ? "Loading…"
              : moreLineage
                ? "Load more lineage and history"
                : "Load older best-version history"}
          </Button>
        </div>
      )}
    </>
  );
}

export default function Evolution() {
  const { runId, runPending } = useRun();
  return (
    <div className="analysis-page stack">
      <PageHeader
        eyebrow="Optimization evidence"
        title="Evolution"
        description="Trace candidate ancestry, see which version is selected, and roll back to verified ancestors."
      />
      {runId ? (
        <EvolutionDashboard key={runId} runId={runId} />
      ) : (
        <Card>
          {runPending ? (
            <Loading label="Loading run" />
          ) : (
            <Empty
              title="Select a run"
              description="Lineage and rollback are scoped to the selected run."
            />
          )}
        </Card>
      )}
    </div>
  );
}
