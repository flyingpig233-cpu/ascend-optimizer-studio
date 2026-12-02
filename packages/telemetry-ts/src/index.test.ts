import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Telemetry } from "./index";

afterEach(() => vi.unstubAllGlobals());
it("replays an outage from disk in sequence and does not resend acknowledged events", async () => {
  const directory = await mkdtemp(join(tmpdir(), "studio-spool-"));
  const options = { directory, url: "http://127.0.0.1:1", token: "telemetry" };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementation(async () => new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", fetch);
  try {
    const first = await Telemetry.open(options);
    const run_id = "demo";
    const eventId = await first.emit(
      "run.started",
      { mode: "fake" },
      { run_id },
    );
    expect(await first.flush()).toBe(false);
    await first.close();
    const restarted = await Telemetry.open(options);
    await restarted.heartbeat(run_id);
    expect(await restarted.flush()).toBe(true);
    expect(await restarted.flush()).toBe(true);
    const messages = fetch.mock.calls.map(([url, init]) => [
      url,
      JSON.parse(String(init?.body)),
    ]);
    expect(messages).toHaveLength(3);
    expect(messages[1]?.[1]).toMatchObject({
      event_id: eventId,
      sequence: 1,
      run_id,
    });
    expect(messages[2]).toMatchObject([
      "http://127.0.0.1:1/internal/v1/telemetry/heartbeat",
      { sequence: 2, run_id },
    ]);
    expect(await readdir(directory)).toEqual(["sequence"]);
    await restarted.close();
  } finally {
    await rm(directory, { recursive: true });
  }
});
