import { createConnection } from "node:net";
import { z } from "zod";
import { identifier, studioConfig } from "./config";

export const lifecycleCommand = z.enum(["pause", "resume", "stop"]);
export const supervisorRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("health") }),
  z.strictObject({
    action: z.literal("start"),
    run_id: identifier,
    config: studioConfig,
    mode: z.enum(["fake", "ascend"]),
  }),
  z.strictObject({ action: lifecycleCommand, run_id: identifier }),
]);
export type SupervisorRequest = z.infer<typeof supervisorRequest>;
export const supervisorResponse = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    status: z.enum(["ready", "running", "paused", "stopped", "completed"]),
  }),
  z.object({
    ok: z.literal(false),
    statusCode: z.number().int().min(400).max(599),
    message: z.string(),
  }),
]);
export type SupervisorResponse = z.infer<typeof supervisorResponse>;
export type SupervisorClient = (
  request: SupervisorRequest,
) => Promise<SupervisorResponse>;
export const IPC_FRAME_LIMIT = 65536;

export function connectSupervisor(path: string): SupervisorClient {
  return (request) =>
    new Promise((resolve) => {
      const socket = createConnection(path);
      const unavailable = {
        ok: false,
        statusCode: 503,
        message: "Supervisor unavailable",
      } as const;
      let text = "";
      const finish = (result: SupervisorResponse) => {
        socket.destroy();
        resolve(result);
      };
      socket.setEncoding("utf8");
      socket.setTimeout(2500);
      socket.once("connect", () =>
        socket.write(JSON.stringify(request) + "\n"),
      );
      socket.on("data", (chunk: string) => {
        text += chunk;
        if (Buffer.byteLength(text) > IPC_FRAME_LIMIT)
          return finish(unavailable);
        const end = text.indexOf("\n");
        if (end === -1) return;
        try {
          finish(supervisorResponse.parse(JSON.parse(text.slice(0, end))));
        } catch {
          finish(unavailable);
        }
      });
      socket.once("timeout", () => finish(unavailable));
      socket.once("error", () => finish(unavailable));
      socket.once("close", () => resolve(unavailable));
    });
}
