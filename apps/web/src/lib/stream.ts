import { useEffect, useState } from "react";
import { refreshLive, studioHeaders, useOperatorToken } from "./api";

export type StreamState = "connecting" | "live" | "offline" | "locked";
const cursorKey = "studio.eventCursor";

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });
}
export function parseFrame(frame: string) {
  let cursor: number | undefined;
  let ready = false;
  for (const line of frame.split("\n")) {
    if (/^id: ?\d+$/.test(line)) cursor = Number(line.slice(3));
    if (line === "event: ready") ready = true;
  }
  return Number.isSafeInteger(cursor) ? { cursor: cursor!, ready } : undefined;
}

export function useStream() {
  const token = useOperatorToken();
  const [status, setStatus] = useState<StreamState>("connecting");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cursor = sessionStorage.getItem(cursorKey);
    let backoff = 750;
    let refreshing = false;
    let dirty = false;
    const schedule = () => {
      dirty = true;
      if (timer !== undefined || refreshing || signal.aborted) return;
      timer = setTimeout(() => {
        timer = undefined;
        refreshing = true;
        dirty = false;
        void refreshLive().finally(() => {
          refreshing = false;
          if (dirty) schedule();
        });
      }, 350);
    };

    async function connect() {
      while (!signal.aborted) {
        try {
          const headers = studioHeaders({ Accept: "text/event-stream" });
          if (cursor !== null) headers.set("Last-Event-ID", cursor);
          const response = await fetch("/api/v1/stream", {
            headers,
            signal,
            cache: "no-store",
          });
          if (response.status === 401 || response.status === 403) {
            await response.body?.cancel();
            setStatus("locked");
            return;
          }
          if (
            (response.status === 409 || response.status === 400) &&
            cursor !== null
          ) {
            await response.body?.cancel();
            cursor = null;
            sessionStorage.removeItem(cursorKey);
            continue;
          }
          if (
            !response.ok ||
            !response.body ||
            !response.headers
              .get("content-type")
              ?.startsWith("text/event-stream")
          ) {
            await response.body?.cancel();
            throw new Error("Live feed unavailable");
          }
          const reader = response.body
            .pipeThrough(new TextDecoderStream())
            .getReader();
          let pending = "";
          const consumer = async () => {
            while (!signal.aborted) {
              const chunk = await reader.read();
              if (chunk.done) break;
              pending += chunk.value;
              for (
                let end = pending.indexOf("\n\n");
                end !== -1;
                end = pending.indexOf("\n\n")
              ) {
                const frame = parseFrame(pending.slice(0, end));
                pending = pending.slice(end + 2);
                if (
                  !frame ||
                  (!frame.ready &&
                    cursor !== null &&
                    frame.cursor <= Number(cursor))
                )
                  continue;
                cursor = String(frame.cursor);
                sessionStorage.setItem(cursorKey, cursor);
                if (frame.ready) {
                  setStatus("live");
                  backoff = 750;
                }
                schedule();
              }
            }
          };
          try {
            await consumer();
          } finally {
            reader.releaseLock();
          }
        } catch {
          /* Network disconnect: reconnect at the last processed journal ID. */
        }
        if (signal.aborted) return;
        setStatus("offline");
        await delay(backoff, signal);
        backoff = Math.min(8000, backoff * 2);
      }
    }
    setStatus("connecting");
    void connect();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [token]);
  return status;
}
