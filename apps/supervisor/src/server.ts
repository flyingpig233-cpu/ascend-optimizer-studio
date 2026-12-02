import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  unlinkSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";
import { dirname } from "node:path";
import {
  IPC_FRAME_LIMIT,
  supervisorRequest,
} from "../../../packages/shared/src/ipc";
import type { SupervisorResponse } from "../../../packages/shared/src/ipc";
import type { Manager } from "./manager";
import { log } from "./log";

// The helper holds the kernel lease until our pipe closes, even if the supervisor is killed.
export async function acquireLeader(
  path: string,
): Promise<() => Promise<void>> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const child = spawn(
    "flock",
    [
      "-n",
      "-E",
      "73",
      path,
      process.execPath,
      "-e",
      "process.stdout.write('ready'); process.stdin.resume()",
    ],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: { PATH: process.env.PATH },
    },
  );
  child.stdin.on("error", () => child.kill());
  const exited = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Supervisor lease handshake timed out")),
        2000,
      );
      child.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("exit", (code) => {
        clearTimeout(timeout);
        reject(
          new Error(
            code === 73
              ? "Another Studio supervisor owns this data directory"
              : "Could not take supervisor lease",
          ),
        );
      });
      child.stdout.once("data", (chunk: Buffer) => {
        clearTimeout(timeout);
        if (chunk.toString("utf8").startsWith("ready")) resolve();
        else reject(new Error("Unexpected supervisor lease handshake"));
      });
    });
  } catch (error) {
    child.stdin.destroy();
    child.kill();
    await exited;
    throw error;
  }
  return async () => {
    child.stdin.end();
    await exited;
  };
}

function acceptsConnections(path: string) {
  return new Promise<boolean>((resolve, reject) => {
    const connection = createConnection(path);
    connection.once("connect", () => {
      connection.destroy();
      resolve(true);
    });
    connection.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT")
        resolve(false);
      else reject(error);
    });
    connection.setTimeout(400, () => {
      connection.destroy();
      resolve(true);
    });
  });
}

export async function serve(
  path: string,
  manager: Manager,
): Promise<() => Promise<void>> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (existsSync(path)) {
    if (!lstatSync(path).isSocket())
      throw new Error("Supervisor socket path is not a socket");
    if (await acceptsConnections(path))
      throw new Error("Supervisor socket already has a listener");
    unlinkSync(path);
  }
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(3000, () => socket.destroy());
    if (sockets.size > 64) {
      socket.destroy();
      return;
    }
    const deadline = Date.now() + 2300;
    let payload = "";
    function send(response: SupervisorResponse) {
      if (!socket.destroyed) socket.end(JSON.stringify(response) + "\n");
    }
    const onData = (chunk: string) => {
      payload += chunk;
      if (Buffer.byteLength(payload) > IPC_FRAME_LIMIT) {
        send({ ok: false, statusCode: 413, message: "IPC frame too large" });
        return;
      }
      const end = payload.indexOf("\n");
      if (end === -1) return;
      socket.off("data", onData);
      let incoming: unknown;
      try {
        incoming = JSON.parse(payload.slice(0, end));
      } catch {
        send({ ok: false, statusCode: 400, message: "Invalid IPC JSON" });
        return;
      }
      const decoded = supervisorRequest.safeParse(incoming);
      if (!decoded.success || payload.slice(end).trim()) {
        send({
          ok: false,
          statusCode: 400,
          message: "Invalid supervisor request",
        });
        return;
      }
      void manager
        .request(
          decoded.data,
          () =>
            sockets.has(socket) && !socket.destroyed && Date.now() < deadline,
        )
        .then(send, (error) => {
          log("error", "supervisor command failed", {
            action: decoded.data.action,
            error: String(error),
          });
          send({
            ok: false,
            statusCode: 500,
            message: "Supervisor command failed",
          });
        });
    };
    socket.setEncoding("utf8");
    socket.on("data", onData);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
  chmodSync(path, 0o600);
  return async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  };
}
