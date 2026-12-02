import { useState } from "react";
import {
  Button,
  Card,
  Empty,
  ErrorState,
  Loading,
  PageHeader,
  Status,
  shortId,
} from "../components/ui";
import { ConfigEditor } from "../features/operations/config-editor";
import { OpenCodeGoPanel } from "../features/operations/llm-config";
import { api, refresh, useApi } from "../lib/api";
import { useRun } from "../lib/selection";
import type { RunRow, StudioConfig } from "../lib/types";
import "../features/operations/operations.css";

type Command = {
  name: "pause" | "resume" | "stop";
  label: string;
  allowed: readonly RunRow["status"][];
};
const commands: readonly Command[] = [
  { name: "pause", label: "Pause", allowed: ["RUNNING"] },
  { name: "resume", label: "Resume", allowed: ["PAUSED"] },
  { name: "stop", label: "Stop", allowed: ["QUEUED", "RUNNING", "PAUSED"] },
];

function RunControls({
  run,
  pending,
}: {
  run: RunRow | null;
  pending: boolean;
}) {
  const [sending, setSending] = useState<Command["name"] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<{
    action: string;
    error: unknown;
  } | null>(null);

  async function send(command: Command, currentRun: RunRow) {
    setSending(command.name);
    setNotice(null);
    setFailure(null);
    try {
      const reply = await api<{ run_id: string; status: string }>(
        `/runs/${encodeURIComponent(currentRun.id)}/commands`,
        {
          method: "POST",
          body: JSON.stringify({ command: command.name }),
        },
      );
      setNotice(
        `${command.label} accepted by the Supervisor (reported: ${reply.status}).`,
      );
    } catch (error) {
      setFailure({ action: command.label, error });
    } finally {
      refresh();
      setSending(null);
    }
  }

  return (
    <Card
      title="Run controls"
      caption="These commands apply to the run selected in the top bar."
    >
      <div className="stack">
        {run ? (
          <div className="ops-run-toolbar">
            <div className="ops-current-run">
              <strong>{run.operator}</strong>
              <span className="mono muted" title={run.id}>
                {shortId(run.id)}
              </span>
              <Status value={run.status} />
            </div>
            <div className="ops-actions">
              {commands.map((command) => (
                <Button
                  key={command.name}
                  variant={command.name === "stop" ? "destructive" : "outline"}
                  disabled={
                    sending !== null || !command.allowed.includes(run.status)
                  }
                  onClick={() => void send(command, run)}
                >
                  {sending === command.name
                    ? `${command.label} requested…`
                    : command.label}
                </Button>
              ))}
            </div>
          </div>
        ) : pending ? (
          <Loading label="Loading selected run" />
        ) : (
          <Empty
            title="No run details available"
            description="Select a run in the top bar to see available commands."
          />
        )}
        {notice && (
          <p className="ops-success" role="status">
            {notice}
          </p>
        )}
        {failure && (
          <div className="ops-feedback">
            <p>
              Run command: <strong>{failure.action}</strong>
            </p>
            <ErrorState error={failure.error} />
          </div>
        )}
      </div>
    </Card>
  );
}

export default function Configuration() {
  const { runId, run, runPending } = useRun();
  const query = useApi<StudioConfig>("/config");
  return (
    <div className="stack">
      <PageHeader
        eyebrow="Operations / Setup"
        title="Configuration"
        description="Set optimization defaults, start a run, or control the selected run."
      />
      <OpenCodeGoPanel />
      {query.isError && (
        <Card title="Configuration unavailable">
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        </Card>
      )}
      {query.data ? (
        <ConfigEditor config={query.data} />
      ) : (
        query.isPending && (
          <Card>
            <Loading label="Loading configuration" />
          </Card>
        )
      )}
      <RunControls key={runId ?? "no-run"} run={run} pending={runPending} />
    </div>
  );
}
