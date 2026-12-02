import { randomUUID, createHash } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { validateEvent } from "../../contracts/src/index";
import type {
  EventContexts,
  EventPayloads,
  EventType,
  level,
  TelemetryEvent,
} from "../../contracts/src/index";
import { telemetryScopeHeader } from "../../shared/src/credentials";

type RecordEntry = { event: TelemetryEvent; content_base64?: string };
type Settings = {
  directory: string;
  url: string;
  token: string;
  runId?: string;
  retryMs?: number;
  onRejected?: (event: TelemetryEvent, status: number) => void;
};
const sequenceName = (value: number) => String(value).padStart(16, "0");
const eventEndpoint = (type: EventType) =>
  ({
    "agent.heartbeat": "heartbeat",
    "metric.updated": "metrics",
    "artifact.registered": "artifacts",
  })[type as "agent.heartbeat" | "metric.updated" | "artifact.registered"] ??
  "events";

async function replace(path: string, contents: string) {
  const tmp = path + ".tmp";
  const file = await open(tmp, "w", 0o600);
  try {
    await file.writeFile(contents);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(tmp, path);
  const dir = await open(join(path, ".."), "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

/** One SDK producer per spool directory. emit resolves after durable local enqueue. */
export class Telemetry {
  #sequence: number;
  #writing: Promise<unknown> = Promise.resolve();
  #flush: Promise<boolean> | undefined;
  #controller = new AbortController();
  #pump: Promise<void> | undefined;
  #wake: (() => void) | undefined;
  private constructor(
    private options: Settings,
    sequence: number,
  ) {
    this.#sequence = sequence;
  }

  static async open(options: Settings) {
    const { directory } = options;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const files = await readdir(directory);
    const stored = files.includes("sequence")
      ? Number(await readFile(join(directory, "sequence"), "utf8"))
      : 0;
    const latest = files.reduce(
      (n, name) =>
        /^\d{16}\.(json|rejected)$/.test(name)
          ? Math.max(n, Number(name.slice(0, 16)))
          : n,
      stored,
    );
    if (!Number.isSafeInteger(latest) || latest < 0)
      throw new Error("Invalid telemetry spool sequence");
    return new Telemetry(options, latest);
  }

  emit<T extends EventType>(
    type: T,
    payload: EventPayloads[T],
    context: EventContexts[T],
    options?: { level?: level; eventId?: string; timestamp?: string },
  ): Promise<string> {
    if (type === "artifact.registered")
      return Promise.reject(
        new Error("Use artifact() to register immutable bytes"),
      );
    return this.#enqueue({ event_type: type, payload, ...context }, options);
  }

  heartbeat(run_id: string, pid = process.pid) {
    return this.emit("agent.heartbeat", { pid }, { run_id });
  }
  metric(payload: EventPayloads["metric.updated"]) {
    return this.emit("metric.updated", payload, {});
  }
  artifact(
    context: EventContexts["artifact.registered"],
    metadata: Omit<EventPayloads["artifact.registered"], "size" | "sha256">,
    content: Buffer,
  ) {
    return this.#enqueue(
      {
        ...context,
        event_type: "artifact.registered",
        payload: {
          ...metadata,
          size: content.length,
          sha256: createHash("sha256").update(content).digest("hex"),
        },
      },
      undefined,
      content.toString("base64"),
    );
  }

  #enqueue(
    partial: object,
    options?: { level?: level; eventId?: string; timestamp?: string },
    content_base64?: string,
  ) {
    const work = this.#writing.then(async () => {
      const event = {
        ...partial,
        sequence: this.#sequence + 1,
        schema_version: 1,
        event_id: options?.eventId ?? randomUUID(),
        timestamp: options?.timestamp ?? new Date().toISOString(),
        level: options?.level ?? "info",
      };
      if (!validateEvent(event))
        throw new Error(
          "Invalid telemetry event: " + JSON.stringify(validateEvent.errors),
        );
      await replace(
        join(this.options.directory, "sequence"),
        String(event.sequence),
      );
      this.#sequence = event.sequence;
      await replace(
        join(this.options.directory, sequenceName(event.sequence) + ".json"),
        JSON.stringify({ event, content_base64 }),
      );
      this.#wake?.();
      return event.event_id;
    });
    this.#writing = work.catch(() => undefined);
    return work;
  }

  /** Returns false when a retryable response or network error leaves data pending. */
  flush(): Promise<boolean> {
    return (this.#flush ??= this.#send().finally(() => {
      this.#flush = undefined;
    }));
  }

  async #send() {
    await this.#writing;
    const { directory, url, token, runId, onRejected } = this.options;
    for (const name of (await readdir(directory))
      .filter((entry) => /^\d{16}\.json$/.test(entry))
      .sort()) {
      const path = join(directory, name);
      const entry = JSON.parse(await readFile(path, "utf8")) as RecordEntry;
      let status: number;
      try {
        const response = await fetch(
          url.replace(/\/+$/, "") +
            "/internal/v1/telemetry/" +
            eventEndpoint(entry.event.event_type),
          {
            method: "POST",
            headers: {
              authorization: "Bearer " + token,
              "content-type": "application/json",
              ...(runId ? { [telemetryScopeHeader]: runId } : {}),
            },
            body: JSON.stringify(
              entry.content_base64 === undefined ? entry.event : entry,
            ),
            signal: AbortSignal.any([
              this.#controller.signal,
              AbortSignal.timeout(4000),
            ]),
          },
        );
        status = response.status;
        await response.body?.cancel();
        if (response.ok) {
          await unlink(path);
          continue;
        }
      } catch {
        return false;
      }
      if (status >= 500 || status === 408 || status === 429) return false;
      await rename(path, path.replace(/\.json$/, ".rejected"));
      onRejected?.(entry.event, status);
    }
    return true;
  }

  start() {
    if (this.#controller.signal.aborted)
      throw new Error("Telemetry sender is closed");
    this.#pump ??= this.#run();
  }
  async #run() {
    let backoff = this.options.retryMs ?? 250;
    const signal = this.#controller.signal;
    while (!signal.aborted) {
      const sent = await this.flush();
      if (signal.aborted) break;
      if (!sent) {
        await sleep(backoff, undefined, { signal }).catch(() => undefined);
        backoff = Math.min(backoff * 2, 5000);
      } else {
        backoff = this.options.retryMs ?? 250;
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            this.#wake = undefined;
            resolve();
          };
          const timer = setTimeout(wake, backoff);
          this.#wake = wake;
        });
      }
    }
  }
  async close() {
    this.#controller.abort();
    this.#wake?.();
    await this.#pump;
    await this.#writing;
  }
}
