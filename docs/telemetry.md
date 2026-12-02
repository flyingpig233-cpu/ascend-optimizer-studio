# Telemetry protocol v1

[`telemetry-v1.schema.json`](../packages/contracts/telemetry-v1.schema.json) is the wire contract. The TypeScript union and payload types are generated from it; Ajv and Python jsonschema validate the same schema. Run `pnpm exec tsx scripts/generate-contracts.ts` after editing it.

```json
{
  "schema_version": 1,
  "event_id": "evt_000001",
  "sequence": 1,
  "timestamp": "2026-12-02T10:00:00Z",
  "run_id": "run_001",
  "iteration_id": "iter_001",
  "event_type": "agent.phase.changed",
  "level": "info",
  "payload": { "phase": "ANALYZING" }
}
```

`event_id` is globally unique and stable across retries. `sequence` is monotonic **per spool**, not a global cursor. `timestamp` is UTC. Use one producer per spool, with separate run, iteration and experiment IDs; report all parent IDs when attaching a child. Tool calls and optimization conclusions are structured summaries, not model reasoning transcripts.

| Suffix under `/internal/v1/telemetry/` | Body                                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------------------- |
| `events`                               | Event other than heartbeat, metric, artifact, or operator-only rollback                |
| `metrics`                              | A `metric.updated` event                                                               |
| `heartbeat`                            | An `agent.heartbeat` event                                                             |
| `artifacts`                            | `{ "event": {...}, "content_base64": "..." }` where the event is `artifact.registered` |

Use `Authorization: Bearer <telemetry-token>`. Supervisor-launched workers receive a per-run credential and send `X-Studio-Run-Id` on every request. Credentials are distinct from operator authorization. Artifact content is at most 1 MiB; SHA-256 and size must match the event. Downloads use registered IDs, never paths supplied by a client.

A successful submission returns `{ "cursor": 1, "duplicate": false }`. An exact retry returns the original cursor with `duplicate: true`. A reused ID with different content or an illegal state transition returns 409. SDKs persist before sending, retry transport failures, 408, 429 and 5xx, and preserve rejected records for diagnostics. Do not recycle a spool between independent producers.

Benchmarks carry `source: fake | ascend`, shape, dtype, warmups, repeats, latency (µs), throughput, device model and CANN version. Only matching run provenance can validate a candidate. Live metrics identify `source: fake | ascend | host` and `availability`; unknown values are null, never a synthetic zero. Fake reports and metrics are simulation, not measurements of Ascend hardware.

For SSE, the API sends the committed journal cursor in SSE `id`, not the producer sequence or event ID. On a new connection it sends a `ready` checkpoint; reconnect with `Last-Event-ID` to receive committed events after that cursor, then live events. Start from `0` to replay the journal. Treat cursor delivery as at-least-once and ignore already-processed IDs.
