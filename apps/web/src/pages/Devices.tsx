import { useState } from "react";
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
  shortId,
} from "../components/ui";
import { useApi } from "../lib/api";
import { useRun } from "../lib/selection";
import type { DeviceRow, MetricRow, Page } from "../lib/types";
import { UtcTime } from "../features/operations/utc-time";
import "../features/operations/operations.css";

const npuMetrics = [
  ["npu.utilization", "NPU utilization"],
  ["npu.ai_core.utilization", "AI Core utilization"],
  ["npu.memory.used", "Memory used"],
  ["npu.memory.total", "Memory capacity"],
  ["npu.temperature", "Temperature"],
  ["npu.power", "Power"],
] as const satisfies readonly (readonly [MetricRow["name"], string])[];
const hostMetrics = [
  ["host.cpu", "Host CPU"],
  ["host.memory", "Host memory"],
] as const satisfies readonly (readonly [MetricRow["name"], string])[];
type Telemetry = Partial<Record<MetricRow["name"], MetricRow>>;

function Source({ source }: { source: DeviceRow["source"] }) {
  if (source === "fake") return <Badge tone="amber">Fake · simulated</Badge>;
  if (source === "ascend") return <Badge tone="blue">Ascend</Badge>;
  if (source === "host") return <Badge>Host</Badge>;
  return <span className="muted">Unknown</span>;
}

function Reading({ sample }: { sample: MetricRow | undefined }) {
  if (sample?.availability === "unsupported")
    return (
      <span className="muted" title={sample.timestamp}>
        Unsupported
      </span>
    );
  if (
    !sample ||
    sample.availability === "unavailable" ||
    sample.value === null
  ) {
    return (
      <span className="muted" title={sample?.timestamp ?? "No sample reported"}>
        Unavailable
      </span>
    );
  }
  return (
    <span className="mono" title={sample.timestamp}>
      {number(sample.value)}
      {sample.unit === "%" ? "" : " "}
      {sample.unit}
    </span>
  );
}

function DeviceTelemetry({ device }: { device: DeviceRow }) {
  const query = useApi<Page<MetricRow>>(
    `/metrics/latest?device_id=${encodeURIComponent(device.device_id)}`,
  );
  const metrics = device.source === "host" ? hostMetrics : npuMetrics;
  const bySource = new Map<MetricRow["source"], Telemetry>();
  for (const sample of query.data?.items ?? []) {
    if (!metrics.some(([name]) => name === sample.name)) continue;
    const group = bySource.get(sample.source);
    if (group) group[sample.name] = sample;
    else bySource.set(sample.source, { [sample.name]: sample });
  }
  return (
    <Card
      title={`${device.source === "host" ? "Host" : "NPU"} telemetry · ${device.device_id}`}
      caption="Latest reported readings, grouped by source."
      action={
        <Button
          variant="outline"
          size="sm"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Refresh telemetry
        </Button>
      }
    >
      {query.isPending ? (
        <Loading label="Loading telemetry" />
      ) : query.isError ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : bySource.size ? (
        <div className="stack">
          {Array.from(bySource, ([source, group]) => (
            <section
              className="ops-telemetry"
              key={source}
              aria-label={`${source} telemetry`}
            >
              <Source source={source} />
              <dl className="ops-readings">
                {metrics.map(([name, label]) => (
                  <div key={name}>
                    <dt>{label}</dt>
                    <dd>
                      <Reading sample={group[name]} />
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      ) : (
        <Empty
          title="No telemetry reported"
          description="Readings are unavailable until this device reports them."
        />
      )}
    </Card>
  );
}

export default function Devices() {
  const [offset, setOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<string>();
  const { runId, selectRun } = useRun();
  const query = useApi<Page<DeviceRow>>(`/devices?offset=${offset}`);
  const items = query.data?.items;
  const selected =
    items?.find((device) => device.device_id === selectedId) ?? items?.[0];
  return (
    <div className="stack">
      <PageHeader
        eyebrow="Operations / Hardware"
        title="Devices"
        description="Inspect discovered accelerators, device health and reported NPU telemetry."
      />
      <Card
        title="Device inventory"
        caption="Select a device to inspect its latest NPU readings."
        action={
          <Button
            variant="outline"
            size="sm"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            Refresh devices
          </Button>
        }
      >
        {query.isPending ? (
          <Loading label="Loading devices" />
        ) : query.isError ? (
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        ) : items?.length ? (
          <div className="table-scroll">
            <table className="data-table" aria-label="Device inventory">
              <thead>
                <tr>
                  <th>Device</th>
                  <th>Model</th>
                  <th>State</th>
                  <th>Health</th>
                  <th>Source</th>
                  <th>Active run</th>
                  <th>Last seen (UTC)</th>
                </tr>
              </thead>
              <tbody>
                {items.map((device) => {
                  const active = device.active_run_id;
                  return (
                    <tr key={device.device_id}>
                      <td>
                        <Button
                          className="ops-device-id mono"
                          size="sm"
                          variant="outline"
                          aria-pressed={
                            selected?.device_id === device.device_id
                          }
                          onClick={() => setSelectedId(device.device_id)}
                        >
                          {device.device_id}
                        </Button>
                      </td>
                      <td>
                        <span>{device.model ?? "Unreported"}</span>
                        {device.cann_version && (
                          <small className="ops-secondary">
                            CANN {device.cann_version}
                          </small>
                        )}
                      </td>
                      <td>
                        <Status
                          value={
                            device.online === null
                              ? "Unknown"
                              : device.online
                                ? "Online"
                                : "Offline"
                          }
                        />
                      </td>
                      <td>
                        <Status value={device.health ?? "Unknown"} />
                      </td>
                      <td>
                        <Source source={device.source} />
                      </td>
                      <td>
                        {active ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="mono"
                            aria-label={`Select run ${active}`}
                            title={active}
                            aria-pressed={runId === active}
                            onClick={() => selectRun(active)}
                          >
                            {shortId(active)}
                          </Button>
                        ) : (
                          <span className="muted">None</span>
                        )}
                      </td>
                      <td>
                        {device.updated_at ? (
                          <UtcTime value={device.updated_at} />
                        ) : (
                          <span className="muted">Unreported</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            title="No devices found"
            description="Device metadata appears here when a device reports to Studio."
          />
        )}
        <Pager
          offset={offset}
          nextOffset={query.data?.next_offset ?? null}
          onChange={setOffset}
        />
      </Card>
      {selected && <DeviceTelemetry device={selected} />}
    </div>
  );
}
