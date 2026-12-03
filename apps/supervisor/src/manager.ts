import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { Settings } from "../../../packages/shared/src/config";
import { isDeviceForRun } from "../../../packages/shared/src/config";
import { workerTelemetryToken } from "../../../packages/shared/src/credentials";
import type {
  SupervisorRequest,
  SupervisorResponse,
} from "../../../packages/shared/src/ipc";
import { cdistGradAutoOperator } from "../../../packages/shared/src/workloads";
import {
  isHostAlive,
  launchHost,
  readExit,
  readHost,
  signalHost,
} from "./host/index";
import type { HostIdentity } from "./host/index";
import { log } from "./log";
import { atomicJson, control, LeaseStore, pulse, readJson } from "./state";
import type { RunLease, Terminal } from "./state";

const outcomes = {
  health: { ok: true, status: "ready" },
  running: { ok: true, status: "running" },
  paused: { ok: true, status: "paused" },
  stopped: { ok: true, status: "stopped" },
} as const;
const bad = (statusCode: number, message: string): SupervisorResponse => ({
  ok: false,
  statusCode,
  message,
});
const maxRestarts = 2;
const killGrace = 2200;
const launchGrace = 2800;
const heartbeatFutureTolerance = 1000;
const heartbeatDefaults = { startup: 9000, gap: 4000 };
const autoDeviceRequired = "Select a Studio-reserved CdistGrad device";

export class Manager {
  private readonly store: LeaseStore;
  private readonly leases: Map<string, RunLease>;
  private queue: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private pendingTick = false;
  private closing = false;
  constructor(
    private config: Settings,
    private projectRoot: string,
    private options: {
      python: string;
      deviceLocks?: string;
      fakeStepSeconds?: string;
      heartbeatTimeoutMs?: number;
    },
  ) {
    const dir = join(config.root, "supervisor");
    this.store = new LeaseStore(
      dir,
      options.deviceLocks
        ? resolve(options.deviceLocks)
        : join(dir, "device-locks"),
      config.artifacts,
    );
    this.leases = this.store.restore();
  }

  private serial<T>(job: () => T | Promise<T>): Promise<T> {
    const work = this.queue.then(job);
    this.queue = work.catch(() => undefined);
    return work;
  }
  request(
    request: SupervisorRequest,
    active = () => true,
  ): Promise<SupervisorResponse> {
    if (this.closing)
      return Promise.resolve(bad(503, "Supervisor is shutting down"));
    if (request.action === "health") return Promise.resolve(outcomes.health);
    return this.serial(() => {
      if (this.closing || !active())
        return bad(503, "Supervisor request expired before execution");
      return request.action === "start"
        ? this.start(request)
        : this.command(request.run_id, request.action);
    });
  }
  watch() {
    const tick = () => {
      if (this.pendingTick || this.closing) return;
      this.pendingTick = true;
      void this.serial(async () => {
        for (const run of this.leases.values()) {
          try {
            await this.advance(run);
          } catch (error) {
            log("error", "run watchdog failed", {
              run_id: run.id,
              error: String(error),
            });
          }
        }
      }).finally(() => {
        this.pendingTick = false;
      });
    };
    this.timer = setInterval(tick, 200);
    tick();
  }
  async close() {
    this.closing = true;
    clearInterval(this.timer);
    await this.queue;
  }

  private async start(
    request: Extract<SupervisorRequest, { action: "start" }>,
  ): Promise<SupervisorResponse> {
    const already =
      this.leases.get(request.run_id) ?? this.store.load(request.run_id);
    if (already) {
      if (
        request.mode !== already.mode ||
        !isDeepStrictEqual(request.config, already.config)
      )
        return bad(409, "Run ID belongs to a different lease");
      if (already.stopping) return outcomes.stopped;
      if (already.stage !== "worker") return { ok: true, status: "completed" };
      return already.control.mode === "paused"
        ? outcomes.paused
        : outcomes.running;
    }
    if (request.mode !== this.config.mode)
      return bad(409, "Requested mode does not match this supervisor");
    if (!isDeviceForRun(request.config, request.mode))
      return bad(400, "Device ID does not match the Studio mode");
    if (
      request.config.operator === cdistGradAutoOperator &&
      !this.config.cdistGradAutoDevices.includes(request.config.device_id)
    )
      return bad(409, autoDeviceRequired);
    for (const run of this.leases.values())
      if (
        run.stage === "worker" &&
        run.config.device_id === request.config.device_id
      )
        return bad(
          409,
          `Device ${request.config.device_id} is leased by an active run`,
        );
    const run: RunLease = {
      id: request.run_id,
      config: request.config,
      mode: request.mode,
      created: Date.now(),
      stage: "worker",
      attempt: 1,
      launchAt: 0,
      retryAfter: 0,
      control: { mode: "running", revision: 0 },
      signalAt: 0,
    };
    this.store.create(run);
    this.leases.set(run.id, run);
    await this.launch(run);
    log("info", "run lease acquired", {
      run_id: run.id,
      device_id: run.config.device_id,
    });
    return outcomes.running;
  }

  private readControl(run: RunLease) {
    return control.safeParse(
      readJson(join(this.store.workspace(run.id), "control-ack.json")),
    ).data;
  }
  private workspaceSignal(run: RunLease, name: string) {
    return join(this.store.workspace(run.id), name);
  }
  private completed(run: RunLease) {
    try {
      const marker = readJson(this.workspaceSignal(run, "completed.json"));
      return (
        marker !== null &&
        typeof marker === "object" &&
        "status" in marker &&
        marker.status === "completed"
      );
    } catch {
      return false;
    }
  }
  private async command(
    id: string,
    action: "pause" | "resume" | "stop",
  ): Promise<SupervisorResponse> {
    const run = this.leases.get(id);
    if (!run) return bad(404, "Run lease not found");
    if (run.stage !== "worker" || this.completed(run))
      return bad(409, "Run has already finished production");
    if (action === "stop") {
      if (!run.stopping)
        this.terminate(run, {
          type: "run.stopped",
          reason: "Stopped by operator",
        });
      await this.advance(run);
      return outcomes.stopped;
    }
    if (run.stopping || run.restartFor)
      return bad(409, "Run is stopping or restarting");
    const desired = action === "pause" ? "paused" : "running";
    const ack = this.readControl(run);
    if (desired !== run.control.mode) {
      if (run.control.revision > 0 && ack?.revision !== run.control.revision)
        return bad(409, "Previous command is still pending");
      run.control = { mode: desired, revision: run.control.revision + 1 };
      this.store.save(run);
    }
    atomicJson(this.workspaceSignal(run, "control.json"), run.control);
    const deadline = Date.now() + 1650;
    while (Date.now() < deadline) {
      const current = this.readControl(run);
      if (
        current?.revision === run.control.revision &&
        current.mode === desired
      )
        return desired === "paused" ? outcomes.paused : outcomes.running;
      if (this.completed(run))
        return bad(409, "Run completed before the control checkpoint");
      await sleep(35);
    }
    return bad(503, "Control request persisted; awaiting worker checkpoint");
  }

  private async launch(run: RunLease) {
    const attemptDir = this.store.attempt(run);
    mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
    if (run.stage === "worker" && run.control.revision > 0)
      atomicJson(this.workspaceSignal(run, "control.json"), run.control);
    run.launchAt = Date.now();
    this.store.save(run);
    try {
      await launchHost({
        projectRoot: this.projectRoot,
        attemptDir,
        workspace: this.store.workspace(run.id),
        dataRoot: this.config.root,
        deviceLockPath: join(this.store.locks, run.config.device_id + ".lock"),
        runId: run.id,
        mode: run.mode,
        config: run.config,
        python: this.options.python,
        telemetryUrl: this.config.telemetryUrl,
        telemetryToken: workerTelemetryToken(
          this.config.telemetryToken,
          run.id,
        ),
        fakeStepSeconds: this.options.fakeStepSeconds,
        purpose: run.stage === "worker" ? "run" : "relay",
        terminal: run.stopping,
      });
    } catch (error) {
      log("error", "detached host did not start", {
        run_id: run.id,
        error: String(error),
      });
    }
  }

  private terminate(run: RunLease, terminal: Terminal) {
    run.stopping = terminal;
    run.restartFor = undefined;
    run.signalAt = 0;
    this.store.save(run);
  }
  private signal(run: RunLease, host: HostIdentity, now: number) {
    if (!run.signalAt) {
      signalHost(host, "SIGTERM");
      run.signalAt = now;
      this.store.save(run);
    } else if (now - run.signalAt >= killGrace) signalHost(host, "SIGKILL");
  }
  private relay(run: RunLease) {
    run.stage = "relay";
    run.attempt = 1;
    run.launchAt = run.retryAfter = run.signalAt = 0;
    run.restartFor = undefined;
    this.store.save(run);
  }
  private finished(run: RunLease, deliveryError?: string) {
    run.stage = "done";
    run.deliveryError = deliveryError;
    this.store.save(run);
    this.leases.delete(run.id);
    log(deliveryError ? "warn" : "info", "run lease released", {
      run_id: run.id,
      terminal_requested: run.stopping?.type,
      ...(deliveryError ? { telemetry: deliveryError } : {}),
    });
  }
  private retried(run: RunLease, reason: string, now: number) {
    if (run.attempt > maxRestarts) {
      this.terminate(run, { type: "run.failed", reason });
      this.relay(run);
      return;
    }
    run.attempt += 1;
    run.retryAfter = now + 250 * (run.attempt - 1);
    run.launchAt = run.signalAt = 0;
    run.restartFor = undefined;
    const marker = this.workspaceSignal(run, "heartbeat.json");
    if (existsSync(marker)) unlinkSync(marker);
    this.store.save(run);
    log("warn", "worker scheduled for restart", {
      run_id: run.id,
      attempt: run.attempt,
      reason,
    });
  }

  private async advance(run: RunLease) {
    const now = Date.now();
    const attempt = this.store.attempt(run);
    const host = readHost(attempt);
    const running = Boolean(host && isHostAlive(host));
    const exited = readExit(attempt);

    if (run.stage === "relay") {
      if (running && host) {
        if (now - host.launchedAt > 12000) this.signal(run, host, now);
        return;
      }
      if (exited?.code === 0) return this.finished(run);
      if (exited?.code === 1)
        return this.finished(
          run,
          "Telemetry contains permanent delivery rejections; inspect worker spool",
        );
      if (host || exited) {
        run.attempt += 1;
        run.retryAfter =
          now + Math.min(10000, 250 * 2 ** Math.min(6, run.attempt - 2));
        run.launchAt = run.signalAt = 0;
        this.store.save(run);
        this.store.pruneRelays(run);
        return;
      }
      if (
        now >= run.retryAfter &&
        (run.launchAt === 0 || now - run.launchAt >= launchGrace)
      )
        await this.launch(run);
      return;
    }

    const completed = this.completed(run);
    if (
      !completed &&
      !run.stopping &&
      run.config.operator === cdistGradAutoOperator &&
      !this.config.cdistGradAutoDevices.includes(run.config.device_id)
    )
      this.terminate(run, { type: "run.failed", reason: autoDeviceRequired });
    if (
      !run.stopping &&
      now - run.created >= run.config.max_runtime_seconds * 1000
    )
      this.terminate(run, {
        type: "run.failed",
        reason: "Maximum runtime reached",
      });
    if (run.stopping || run.restartFor) {
      if (running && host) {
        this.signal(run, host, now);
        return;
      }
      if (!host && run.launchAt) {
        if (!existsSync(attempt))
          mkdirSync(attempt, { recursive: true, mode: 0o700 });
        const cancellation = join(attempt, "cancelled");
        if (!existsSync(cancellation)) atomicJson(cancellation, { at: now });
        if (now - run.launchAt < launchGrace) return;
      }
      if (run.stopping || completed) this.relay(run);
      else this.retried(run, run.restartFor!, now);
      return;
    }
    if (running && host) {
      const desired = run.control;
      // Repair a crash between persisting the revision and notifying the worker.
      if (desired.revision > 0) {
        const written = control.safeParse(
          readJson(this.workspaceSignal(run, "control.json")),
        ).data;
        if (
          written?.revision !== desired.revision ||
          written.mode !== desired.mode
        )
          atomicJson(this.workspaceSignal(run, "control.json"), desired);
      }
      let heartbeat: ReturnType<typeof pulse.parse> | undefined;
      try {
        heartbeat = pulse.safeParse(
          readJson(this.workspaceSignal(run, "heartbeat.json")),
        ).data;
      } catch (error) {
        log("warn", "invalid worker heartbeat sidecar", {
          run_id: run.id,
          error: String(error),
        });
      }
      const timestamp =
        heartbeat === undefined ? 0 : heartbeat.timestamp * 1000;
      const timeout = this.options.heartbeatTimeoutMs ?? heartbeatDefaults.gap;
      const startup = Math.max(
        timeout,
        this.options.heartbeatTimeoutMs ?? heartbeatDefaults.startup,
      );
      const age = now - timestamp;
      if (
        now - host.launchedAt > startup &&
        (!timestamp || age < -heartbeatFutureTolerance || age > timeout)
      ) {
        run.restartFor = "Worker heartbeat expired";
        this.store.save(run);
        this.signal(run, host, now);
      }
      return;
    }
    if (completed) {
      this.relay(run);
      return;
    }
    if (exited?.code === 78) {
      let reason = "Worker reported a permanent precondition failure";
      try {
        const failure = readJson(this.workspaceSignal(run, "failed.json"));
        if (
          failure &&
          typeof failure === "object" &&
          "reason" in failure &&
          typeof failure.reason === "string" &&
          failure.reason.trim()
        )
          reason = failure.reason.slice(0, 500);
      } catch {
        /* A damaged diagnostic does not restart a permanent failure. */
      }
      this.terminate(run, { type: "run.failed", reason });
      this.relay(run);
      return;
    }
    if (exited?.code === 73) {
      this.terminate(run, {
        type: "run.failed",
        reason: "Device lock is held by another process",
      });
      this.relay(run);
      return;
    }
    if (host || exited) {
      this.retried(
        run,
        (
          exited?.reason ??
          `Worker exited (${exited?.signal ?? exited?.code ?? "unavailable"})`
        ).slice(0, 500),
        now,
      );
      return;
    }
    if (
      now >= run.retryAfter &&
      (run.launchAt === 0 || now - run.launchAt >= launchGrace)
    )
      await this.launch(run);
  }
}
