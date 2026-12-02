import { useState } from "react";
import type { FormEvent } from "react";
import {
  Badge,
  Button,
  Card,
  Empty,
  ErrorState,
  Loading,
  PageHeader,
  Pager,
  Status,
  number,
} from "../components/ui";
import {
  eventDetails,
  runEventTypes,
} from "../features/operations/event-details";
import { UtcTime } from "../features/operations/utc-time";
import { downloadArtifact, useApi } from "../lib/api";
import { useRun } from "../lib/selection";
import type {
  ArtifactRow,
  JournalEntry,
  Page,
  TelemetryEvent,
} from "../lib/types";
import "../features/operations/operations.css";

const levels = [
  "debug",
  "info",
  "warn",
  "error",
] as const satisfies readonly TelemetryEvent["level"][];

function EventDetails({ event }: { event: TelemetryEvent }) {
  const fields = eventDetails(event);
  return (
    <details className="ops-event-details">
      <summary
        aria-label={`Details for ${event.event_type} event ${event.event_id}`}
      >
        View details
      </summary>
      <dl className="ops-detail-fields">
        <div>
          <dt>Event ID</dt>
          <dd className="mono">{event.event_id}</dd>
        </div>
        {event.iteration_id && (
          <div>
            <dt>Iteration ID</dt>
            <dd className="mono">{event.iteration_id}</dd>
          </div>
        )}
        {event.experiment_id && (
          <div>
            <dt>Experiment ID</dt>
            <dd className="mono">{event.experiment_id}</dd>
          </div>
        )}
        {fields.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function LogEvents({ runPath }: { runPath: string }) {
  const [offset, setOffset] = useState(0);
  const [filterQuery, setFilterQuery] = useState("");
  const query = useApi<Page<JournalEntry>>(
    `${runPath}/events?offset=${offset}${filterQuery ? `&${filterQuery}` : ""}`,
  );

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const query = new URLSearchParams();
    for (const field of ["q", "level", "type"]) {
      const value = String(values.get(field) ?? "").trim();
      if (value) query.set(field, value);
    }
    setOffset(0);
    setFilterQuery(query.toString());
  }

  return (
    <Card
      title="Run logs"
      caption="Newest received events first. Details show structured operator telemetry."
      action={
        <Button
          size="sm"
          variant="outline"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Refresh logs
        </Button>
      }
    >
      <form
        className="ops-log-filters"
        onSubmit={applyFilters}
        aria-label="Filter run logs"
      >
        <label className="field">
          <span className="label">Search logs</span>
          <input
            className="input"
            name="q"
            type="search"
            maxLength={120}
            placeholder="Search event IDs, types or text"
          />
        </label>
        <label className="field">
          <span className="label">Level</span>
          <select className="select" name="level" defaultValue="">
            <option value="">All levels</option>
            {levels.map((level) => (
              <option key={level} value={level}>
                {level}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="label">Event type</span>
          <select className="select mono" name="type" defaultValue="">
            <option value="">All event types</option>
            {runEventTypes.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </select>
        </label>
        <Button type="submit" variant="outline">
          Apply filters
        </Button>
      </form>
      {query.isPending ? (
        <Loading label="Loading run logs" />
      ) : query.isError ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : query.data?.items.length ? (
        <div className="table-scroll">
          <table className="data-table" aria-label="Run logs">
            <thead>
              <tr>
                <th>Timestamp (UTC)</th>
                <th>Level</th>
                <th>Event type</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {query.data.items.map(({ cursor, event }) => (
                <tr key={cursor}>
                  <td>
                    <UtcTime value={event.timestamp} />
                  </td>
                  <td>
                    <Status value={event.level} />
                  </td>
                  <td className="mono">{event.event_type}</td>
                  <td>
                    <EventDetails event={event} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : filterQuery ? (
        <Empty
          title="No events match these filters"
          description="Try a different search, level or event type."
        />
      ) : (
        <Empty
          title="No events logged"
          description="Run activity will appear here as events are recorded."
        />
      )}
      <Pager
        offset={offset}
        nextOffset={query.data?.next_offset ?? null}
        onChange={setOffset}
      />
    </Card>
  );
}

function Artifacts({ runId, runPath }: { runId: string; runPath: string }) {
  const [offset, setOffset] = useState(0);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [failure, setFailure] = useState<{
    name: string;
    error: unknown;
  } | null>(null);
  const query = useApi<Page<ArtifactRow>>(
    `${runPath}/artifacts?offset=${offset}`,
  );

  async function download(row: ArtifactRow) {
    setDownloading(row.artifact_id);
    setFailure(null);
    try {
      await downloadArtifact(runId, row.artifact_id, row.name);
    } catch (error) {
      setFailure({ name: row.name, error });
    } finally {
      setDownloading(null);
    }
  }

  return (
    <Card
      title="Artifacts"
      caption="Registered files for the selected run."
      action={
        <Button
          size="sm"
          variant="outline"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Refresh artifacts
        </Button>
      }
    >
      {failure && (
        <div className="ops-feedback">
          <p>
            Download: <strong>{failure.name}</strong>
          </p>
          <ErrorState error={failure.error} />
        </div>
      )}
      {query.isPending ? (
        <Loading label="Loading artifacts" />
      ) : query.isError ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : query.data?.items.length ? (
        <div className="table-scroll">
          <table className="data-table" aria-label="Run artifacts">
            <thead>
              <tr>
                <th>File</th>
                <th>Kind</th>
                <th>Size</th>
                <th>Registered (UTC)</th>
                <th>Download</th>
              </tr>
            </thead>
            <tbody>
              {query.data.items.map((row) => (
                <tr key={row.artifact_id}>
                  <td className="mono ops-filename">
                    {row.name}
                    {row.source === "fake" && (
                      <small className="ops-secondary">Fake · simulated</small>
                    )}
                  </td>
                  <td>
                    <Badge>{row.kind}</Badge>
                  </td>
                  <td className="mono ops-time">{number(row.size, 0)} B</td>
                  <td>
                    <UtcTime value={row.timestamp} />
                  </td>
                  <td>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={downloading !== null}
                      aria-label={`Download ${row.name}`}
                      onClick={() => void download(row)}
                    >
                      {downloading === row.artifact_id
                        ? "Downloading…"
                        : "Download"}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty
          title="No artifacts registered"
          description="Files appear here when this run registers them."
        />
      )}
      <Pager
        offset={offset}
        nextOffset={query.data?.next_offset ?? null}
        onChange={(next) => {
          setFailure(null);
          setOffset(next);
        }}
      />
    </Card>
  );
}

export default function Logs() {
  const { runId, runPending } = useRun();
  const runPath = runId ? `/runs/${encodeURIComponent(runId)}` : null;
  return (
    <div className="stack">
      <PageHeader
        eyebrow="Operations / Activity"
        title="Logs & Artifacts"
        description="Search recorded events and download files for the run selected in the top bar."
      />
      {runId && runPath ? (
        <div className="stack" key={runId}>
          <LogEvents runPath={runPath} />
          <Artifacts runId={runId} runPath={runPath} />
        </div>
      ) : (
        <Card>
          {runPending ? (
            <Loading label="Loading run selection" />
          ) : (
            <Empty
              title="No run selected"
              description="Select a run in the top bar to view its logs and artifacts."
            />
          )}
        </Card>
      )}
    </div>
  );
}
