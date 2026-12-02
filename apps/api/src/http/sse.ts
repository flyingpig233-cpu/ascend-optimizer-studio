import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Repository } from "../db/repository";
import { DomainError } from "../domain/errors";

export function streamRoutes(app: FastifyInstance, repo: Repository) {
  const clients = new Set<{ close: () => void; flush: () => void }>();
  const wake = () => {
    for (const client of clients) client.flush();
  };
  const close = () => {
    for (const client of clients) client.close();
  };
  app.addHook("preClose", async () => close());

  app.get("/api/v1/stream", (request: FastifyRequest, reply: FastifyReply) => {
    const header = request.headers["last-event-id"];
    if (
      header !== undefined &&
      (typeof header !== "string" ||
        !/^\d+$/.test(header) ||
        !Number.isSafeInteger(Number(header)))
    )
      throw new DomainError(400, "Invalid Last-Event-ID");
    const latest = repo.latestCursor();
    let cursor = header === undefined ? latest : Number(header);
    if (cursor > latest)
      throw new DomainError(409, "Last-Event-ID is ahead of the event journal");
    if (clients.size >= 128)
      throw new DomainError(503, "Too many live subscribers");
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    });
    response.flushHeaders();
    // Send an initial checkpoint so reconnects also recover events before the first real event.
    response.write(`retry: 1000\nid: ${cursor}\nevent: ready\ndata: {}\n\n`);
    let blocked = false;
    let deferred: NodeJS.Immediate | undefined;
    const client = {
      close() {
        response.end();
        cleanup();
      },
      flush() {
        if (blocked || deferred || response.destroyed || response.writableEnded)
          return;
        const rows = repo.eventsAfter(cursor, 128);
        for (const { cursor: id, event } of rows) {
          cursor = id;
          if (
            !response.write(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`)
          ) {
            blocked = true;
            return;
          }
        }
        if (rows.length === 128)
          deferred = setImmediate(() => {
            deferred = undefined;
            client.flush();
          });
      },
    };
    const keepalive = setInterval(() => {
      if (!blocked && !response.write(": keepalive\n\n")) blocked = true;
    }, 15000);
    function cleanup() {
      clearInterval(keepalive);
      if (deferred) clearImmediate(deferred);
      clients.delete(client);
    }
    response.once("close", cleanup);
    response.on("drain", () => {
      blocked = false;
      client.flush();
    });
    clients.add(client);
    client.flush();
  });
  return wake;
}
