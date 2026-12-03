import { lazy, Suspense, useState } from "react";
import { ArrowLeft, GitCompareArrows } from "lucide-react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { cdistGradCompileOperator } from "../../../../packages/shared/src/workloads";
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
  Pager,
  shortId,
  Status,
} from "../components/ui";
import {
  ArtifactDownload,
  BenchmarkTable,
  experimentPageSize,
  experimentPath,
  ExperimentPicker,
  ProfileEvidence,
  Provenance,
  useExperimentPage,
} from "../features/analysis/evidence";
import { useApi } from "../lib/api";
import { useRun } from "../lib/selection";
import type { ArtifactRow, ExperimentDetail } from "../lib/types";
import "../features/analysis/analysis.css";

const SourceViewer = lazy(() => import("../features/analysis/SourceViewer"));

type SourceDiff = {
  original: string;
  modified: string;
  language: string;
  original_id: string | null;
  modified_id: string;
};

function CandidateList({ runId }: { runId: string }) {
  const [params, setParams] = useSearchParams();
  const rawOffset = Number(params.get("offset") ?? 0);
  const offset =
    Number.isInteger(rawOffset) && rawOffset >= 0 && rawOffset <= 1_000_000
      ? rawOffset
      : 0;
  function setOffset(next: number) {
    const search = new URLSearchParams(params);
    if (next) search.set("offset", String(next));
    else search.delete("offset");
    setParams(search);
  }
  const page = useExperimentPage(runId, offset);
  return (
    <Card
      title="Candidate experiments"
      caption="Newest candidates first. Open any experiment to inspect its evidence."
    >
      {page.isError ? (
        <ErrorState error={page.error} retry={page.refetch} />
      ) : !page.data ? (
        <Loading label="Loading experiments" />
      ) : (
        <>
          {!page.data.items.length ? (
            <Empty
              title={
                offset ? "No experiments on this page" : "No experiments yet"
              }
              description={
                offset
                  ? undefined
                  : "Candidates appear when the optimizer starts an experiment."
              }
            />
          ) : (
            <div
              className="table-scroll"
              role="region"
              aria-label="Candidate experiments"
              tabIndex={0}
            >
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">Experiment</th>
                    <th scope="col">Strategy</th>
                    <th scope="col">Status</th>
                    <th scope="col">Parent</th>
                    <th scope="col">Latency (µs)</th>
                    <th scope="col">Speedup</th>
                    <th scope="col">Created (UTC)</th>
                    <th scope="col">Source</th>
                  </tr>
                </thead>
                <tbody>
                  {page.data.items.map((candidate) => (
                    <tr key={candidate.id}>
                      <td className="mono">
                        <Link
                          className="analysis-link"
                          to={experimentPath(candidate.id)}
                          title={candidate.id}
                        >
                          {shortId(candidate.id)}
                        </Link>
                      </td>
                      <td>{candidate.strategy}</td>
                      <td>
                        <Status value={candidate.status} />
                      </td>
                      <td className="mono">
                        {candidate.parent_experiment_id ? (
                          <Link
                            className="analysis-link"
                            to={experimentPath(candidate.parent_experiment_id)}
                            title={candidate.parent_experiment_id}
                          >
                            {shortId(candidate.parent_experiment_id)}
                          </Link>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="mono">
                        {number(candidate.latency_us, 4)}
                      </td>
                      <td className="mono">
                        {candidate.speedup === null
                          ? "—"
                          : `${number(candidate.speedup, 3)}×`}
                      </td>
                      <td className="mono">
                        <time
                          dateTime={candidate.created_at}
                          title={candidate.created_at}
                        >
                          {clock(candidate.created_at)}
                        </time>
                      </td>
                      <td>
                        <Provenance source={candidate.source} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <Pager
            offset={offset}
            nextOffset={page.data.next_offset}
            onChange={setOffset}
            pageSize={experimentPageSize}
          />
        </>
      )}
    </Card>
  );
}

function CandidateSource({ experiment }: { experiment: ExperimentDetail }) {
  const [params, setParams] = useSearchParams();
  const [view, setView] = useState<"source" | "diff" | null>(null);
  const [offset, setOffset] = useState(0);
  const comparisons = useExperimentPage(experiment.run_id, offset);
  const parent = experiment.parent_experiment_id;
  const against = params.get("against") ?? "";
  const comparisonId = against || parent;
  const activeView = view ?? (comparisonId ? "diff" : "source");
  const diff = useApi<SourceDiff>(
    experiment.source_snapshot !== null && activeView === "diff" && comparisonId
      ? `${experimentPath(experiment.id)}/diff${against ? `?against=${encodeURIComponent(against)}` : ""}`
      : null,
  );

  function compareWith(id: string) {
    const next = new URLSearchParams(params);
    if (id && id !== parent) next.set("against", id);
    else next.delete("against");
    setParams(next, { replace: true });
    setView(id || parent ? "diff" : "source");
  }

  return (
    <Card
      title="Source snapshot"
      caption="Immutable source and read-only revision comparison."
    >
      <div className="analysis-stack">
        <div className="analysis-source-controls">
          <div className="toolbar" aria-label="Source view" role="group">
            <Button
              variant={activeView === "source" ? "default" : "outline"}
              size="sm"
              aria-pressed={activeView === "source"}
              onClick={() => setView("source")}
            >
              Snapshot
            </Button>
            <Button
              variant={activeView === "diff" ? "default" : "outline"}
              size="sm"
              aria-pressed={activeView === "diff"}
              onClick={() => setView("diff")}
              disabled={!comparisonId}
            >
              <GitCompareArrows size={15} aria-hidden="true" /> Diff
            </Button>
            {parent && against && (
              <Button variant="ghost" size="sm" onClick={() => compareWith("")}>
                Compare with parent
              </Button>
            )}
          </div>
          <ExperimentPicker
            label="Compare with"
            value={against}
            emptyLabel={parent ? "Parent (default)" : "Choose a candidate"}
            experiments={comparisons.data?.items ?? []}
            exclude={experiment.id}
            onChange={compareWith}
          />
        </div>
        {comparisons.isError && (
          <ErrorState error={comparisons.error} retry={comparisons.refetch} />
        )}
        {comparisons.isPending && (
          <p className="muted analysis-inline-status" role="status">
            Loading comparison candidates…
          </p>
        )}
        {comparisons.data && (
          <Pager
            offset={offset}
            nextOffset={comparisons.data.next_offset}
            onChange={setOffset}
            pageSize={experimentPageSize}
          />
        )}
        {experiment.source_snapshot === null ? (
          <Empty
            title="No source snapshot"
            description="The optimizer has not captured source for this candidate."
          />
        ) : activeView === "source" || !comparisonId ? (
          <Suspense fallback={<Loading label="Loading source editor" />}>
            <SourceViewer
              source={experiment.source_snapshot}
              language={experiment.language ?? "text"}
            />
          </Suspense>
        ) : diff.isError ? (
          <ErrorState error={diff.error} retry={diff.refetch} />
        ) : !diff.data ? (
          <Loading label="Loading source comparison" />
        ) : !diff.data.original ? (
          <Empty
            title="No source on the comparison candidate"
            description="Choose a candidate with a captured snapshot, or switch to Snapshot to read this experiment’s source."
          />
        ) : (
          <>
            <p className="analysis-diff-labels muted">
              <span>
                Original:{" "}
                <Link
                  className="analysis-link mono"
                  to={experimentPath(comparisonId)}
                  title={comparisonId}
                >
                  {shortId(comparisonId)}
                </Link>
              </span>
              <span>
                Modified:{" "}
                <strong className="mono" title={experiment.id}>
                  {shortId(experiment.id)}
                </strong>
              </span>
            </p>
            <Suspense fallback={<Loading label="Loading diff editor" />}>
              <SourceViewer
                source={diff.data.modified}
                original={diff.data.original}
                language={diff.data.language}
              />
            </Suspense>
          </>
        )}
      </div>
    </Card>
  );
}

const precisionError = new Intl.NumberFormat(undefined, {
  notation: "scientific",
  maximumSignificantDigits: 5,
});

function Artifacts({ artifacts }: { artifacts: ArtifactRow[] }) {
  if (!artifacts.length)
    return (
      <Empty
        title="No artifacts registered"
        description="Downloadable evidence appears after it is registered for this experiment."
      />
    );
  return (
    <div
      className="table-scroll"
      role="region"
      aria-label="Registered artifacts"
      tabIndex={0}
    >
      <table className="data-table">
        <thead>
          <tr>
            <th scope="col">File</th>
            <th scope="col">Kind</th>
            <th scope="col">Size</th>
            <th scope="col">SHA-256</th>
            <th scope="col">Download</th>
          </tr>
        </thead>
        <tbody>
          {artifacts.map((artifact) => (
            <tr key={artifact.artifact_id}>
              <td>
                <span className="mono">{artifact.name}</span>
                <br />
                <small className="muted">{artifact.media_type}</small>
              </td>
              <td>
                <Badge>{artifact.kind}</Badge>
              </td>
              <td className="mono">
                {artifact.size < 1024
                  ? `${artifact.size} B`
                  : `${number(artifact.size / 1024)} KiB`}
              </td>
              <td className="mono" title={artifact.sha256}>
                {shortId(artifact.sha256)}
              </td>
              <td>
                <ArtifactDownload artifact={artifact} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CandidateDetail({ id }: { id: string }) {
  const { selectRun } = useRun();
  const detail = useApi<ExperimentDetail>(experimentPath(id));
  const experiment = detail.data;
  const back = (
    <Link
      className="analysis-link analysis-back"
      to="/experiments"
      onClick={() => experiment && selectRun(experiment.run_id)}
    >
      <ArrowLeft size={16} aria-hidden="true" /> Experiments
    </Link>
  );
  return (
    <div className="analysis-page stack">
      <PageHeader
        eyebrow="Experiments / candidate"
        title={experiment?.strategy ?? "Experiment detail"}
        description={experiment?.description}
        actions={back}
      />
      {detail.isError ? (
        <Card>
          <ErrorState error={detail.error} retry={detail.refetch} />
        </Card>
      ) : !experiment ? (
        <Card>
          <Loading label="Loading experiment evidence" />
        </Card>
      ) : (
        <>
          <Card title="Candidate summary">
            <div className="analysis-stack">
              <div className="toolbar">
                <Status value={experiment.status} />
                <Provenance source={experiment.source} />
                {experiment.language && <Badge>{experiment.language}</Badge>}
              </div>
              <dl className="analysis-facts">
                <div>
                  <dt>Experiment</dt>
                  <dd className="mono">{experiment.id}</dd>
                </div>
                <div>
                  <dt>Run</dt>
                  <dd className="mono">{experiment.run_id}</dd>
                </div>
                <div>
                  <dt>Parent</dt>
                  <dd className="mono">
                    {experiment.parent_experiment_id ? (
                      <Link
                        className="analysis-link"
                        to={experimentPath(experiment.parent_experiment_id)}
                      >
                        {experiment.parent_experiment_id}
                      </Link>
                    ) : (
                      "None"
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Aggregate latency</dt>
                  <dd className="mono">
                    {experiment.latency_us === null
                      ? "—"
                      : `${number(experiment.latency_us, 4)} µs`}
                  </dd>
                </div>
                <div>
                  <dt>Speedup vs baseline</dt>
                  <dd className="mono">
                    {experiment.speedup === null
                      ? "—"
                      : `${number(experiment.speedup, 3)}×`}
                  </dd>
                </div>
                <div>
                  <dt>Created (UTC)</dt>
                  <dd className="mono">
                    <time dateTime={experiment.created_at}>
                      {experiment.created_at}
                    </time>
                  </dd>
                </div>
              </dl>
              {experiment.reason && (
                <p className="analysis-note">{experiment.reason}</p>
              )}
            </div>
          </Card>
          <CandidateSource experiment={experiment} />
          <div className="analysis-grid">
            <Card title="Build evidence">
              {experiment.build_passed === null ? (
                <Empty title="No build result" />
              ) : (
                <div className="analysis-evidence">
                  <Status
                    value={experiment.build_passed ? "PASSED" : "FAILED"}
                  />
                  {experiment.build_summary && (
                    <p>{experiment.build_summary}</p>
                  )}
                </div>
              )}
            </Card>
            <Card title="Correctness evidence">
              {experiment.correctness === null ? (
                <Empty title="No correctness result" />
              ) : (
                <div className="analysis-evidence">
                  <Status
                    value={experiment.correctness.passed ? "PASSED" : "FAILED"}
                  />
                  <p>{experiment.correctness.summary}</p>
                  <dl className="analysis-facts">
                    <div>
                      <dt>Maximum absolute error</dt>
                      <dd className="mono">
                        {precisionError.format(
                          experiment.correctness.max_abs_error,
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt>Maximum relative error</dt>
                      <dd className="mono">
                        {precisionError.format(
                          experiment.correctness.max_rel_error,
                        )}
                      </dd>
                    </div>
                  </dl>
                </div>
              )}
            </Card>
          </div>
          <Card
            title="Benchmark evidence"
            caption="Results by input shape and precision."
          >
            {experiment.benchmarks.length ? (
              <BenchmarkTable rows={experiment.benchmarks} />
            ) : (
              <Empty
                title="No benchmark results"
                description="Rows appear when a benchmark completes."
              />
            )}
          </Card>
          <Card
            title="One-off profile"
            caption="Captured profiling evidence, separate from live resource metrics."
          >
            <ProfileEvidence experiment={experiment} />
          </Card>
          <Card
            title="Artifacts"
            caption="Immutable registered files for this candidate."
          >
            <Artifacts artifacts={experiment.artifacts} />
          </Card>
        </>
      )}
    </div>
  );
}

export default function Experiments() {
  const { id } = useParams();
  const { runId, run, runPending } = useRun();
  if (id) return <CandidateDetail key={id} id={id} />;
  return (
    <div className="analysis-page stack">
      <PageHeader
        eyebrow="Optimization evidence"
        title="Experiments"
        description={
          run?.operator === cdistGradCompileOperator
            ? "Compile-only Run. Built candidates await review; no kernel was executed or timed."
            : "Browse candidate implementations, source diffs, and validation results."
        }
      />
      {runId ? (
        <CandidateList key={runId} runId={runId} />
      ) : (
        <Card>
          {runPending ? (
            <Loading label="Loading run" />
          ) : (
            <Empty
              title="Select a run"
              description="The selected run’s candidates are listed here."
            />
          )}
        </Card>
      )}
    </div>
  );
}
