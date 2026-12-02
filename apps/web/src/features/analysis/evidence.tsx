import { useState } from "react";
import { Download } from "lucide-react";
import { Link } from "react-router-dom";
import {
  Badge,
  Button,
  clock,
  Empty,
  number,
  shortId,
} from "../../components/ui";
import { downloadArtifact, useApi } from "../../lib/api";
import type {
  ArtifactRow,
  BenchmarkRow,
  ExperimentDetail,
  ExperimentRow,
  Page,
} from "../../lib/types";

export const experimentPageSize = 25;
export type ExperimentSummary = Omit<ExperimentRow, "source_snapshot">;

export function experimentPath(id: string) {
  return `/experiments/${encodeURIComponent(id)}`;
}

export function useExperimentPage(runId: string, offset: number) {
  return useApi<Page<ExperimentSummary>>(
    `/runs/${encodeURIComponent(runId)}/experiments?limit=${experimentPageSize}&offset=${offset}`,
  );
}

export function ExperimentPicker({
  label,
  value,
  emptyLabel,
  experiments,
  exclude,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  emptyLabel: string;
  experiments: readonly ExperimentSummary[];
  exclude?: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <label className="field analysis-picker">
      <span className="label">{label}</span>
      <select
        className="select"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
      >
        <option value="">{emptyLabel}</option>
        {value && !experiments.some(({ id }) => id === value) && (
          <option value={value}>Experiment {shortId(value)}</option>
        )}
        {experiments.map(
          (experiment) =>
            experiment.id !== exclude && (
              <option key={experiment.id} value={experiment.id}>
                {experiment.strategy} · {shortId(experiment.id)}
              </option>
            ),
        )}
      </select>
    </label>
  );
}

export function Provenance({ source }: { source: ExperimentRow["source"] }) {
  return (
    <Badge tone={source === "fake" ? "amber" : "blue"}>
      {source === "fake" ? "Fake · simulated" : "Ascend"}
    </Badge>
  );
}

export function BenchmarkTable({
  rows,
  experimentLinks = false,
}: {
  rows: readonly BenchmarkRow[];
  experimentLinks?: boolean;
}) {
  return (
    <div
      className="table-scroll analysis-benchmark-table"
      tabIndex={0}
      role="region"
      aria-label="Benchmark evidence rows"
    >
      <table className="data-table">
        <thead>
          <tr>
            {experimentLinks && <th scope="col">Experiment</th>}
            <th scope="col">Shape</th>
            <th scope="col">Dtype</th>
            <th scope="col">Latency (µs)</th>
            <th scope="col">Throughput (elements/s)</th>
            <th scope="col">Warmups / repeats</th>
            <th scope="col">Device / CANN</th>
            <th scope="col">Time (UTC)</th>
            <th scope="col">Source</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              {experimentLinks && (
                <td className="mono">
                  <Link
                    className="analysis-link"
                    to={experimentPath(row.experiment_id)}
                    title={row.experiment_id}
                  >
                    {shortId(row.experiment_id)}
                  </Link>
                </td>
              )}
              <td className="mono">{row.shape.join(" × ")}</td>
              <td>{row.dtype}</td>
              <td className="mono">{number(row.latency_us, 4)}</td>
              <td className="mono">{number(row.throughput)}</td>
              <td className="mono">
                {row.warmup_count} / {row.repeat_count}
              </td>
              <td>
                {row.device_model} / {row.cann_version ?? "—"}
              </td>
              <td className="mono">
                <time dateTime={row.timestamp} title={row.timestamp}>
                  {clock(row.timestamp)}
                </time>
              </td>
              <td>
                <Provenance source={row.source} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ArtifactDownload({
  artifact,
  label = "Download",
}: {
  artifact: ArtifactRow;
  label?: string;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function download() {
    setPending(true);
    setError("");
    try {
      await downloadArtifact(
        artifact.run_id,
        artifact.artifact_id,
        artifact.name,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Download failed.");
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="analysis-download">
      <Button
        variant="outline"
        size="sm"
        onClick={download}
        disabled={pending}
        aria-label={`${label}: ${artifact.name}`}
      >
        <Download size={14} aria-hidden="true" />{" "}
        {pending ? "Downloading…" : label}
      </Button>
      {error && (
        <div className="analysis-action-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

export function ProfileEvidence({
  experiment,
}: {
  experiment: ExperimentDetail;
}) {
  if (!experiment.profile)
    return (
      <Empty
        title="No profile captured"
        description="One-off profiling evidence appears here after a profile completes."
      />
    );
  const artifact = experiment.artifacts.find(
    ({ artifact_id }) => artifact_id === experiment.profile?.artifact_id,
  );
  return (
    <div className="analysis-evidence">
      <p>{experiment.profile.summary}</p>
      {artifact && (
        <ArtifactDownload artifact={artifact} label="Download profile" />
      )}
    </div>
  );
}
