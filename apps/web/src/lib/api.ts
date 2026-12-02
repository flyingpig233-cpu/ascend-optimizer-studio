import { QueryClient, useQuery } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const tokenKey = "studio.operatorToken";
let token = sessionStorage.getItem(tokenKey) ?? "";
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function useOperatorToken() {
  return useSyncExternalStore(subscribe, () => token);
}
export function setOperatorToken(value: string) {
  token = value.trim();
  if (token) sessionStorage.setItem(tokenKey, token);
  else sessionStorage.removeItem(tokenKey);
  queryClient.clear();
  for (const notify of listeners) notify();
}
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 12000,
      retry: (count, error) =>
        count < 1 && !(error instanceof ApiError && error.status < 500),
    },
  },
});

export function refresh() {
  void queryClient.invalidateQueries({ queryKey: ["studio"] });
}
export function refreshLive() {
  return queryClient.invalidateQueries({
    queryKey: ["studio"],
    predicate: ({ queryKey: [, path] }) =>
      typeof path === "string" &&
      path !== "/system/health" &&
      !path.startsWith("/config"),
  });
}
export function studioHeaders(input?: HeadersInit) {
  const headers = new Headers(input);
  if (token) headers.set("Authorization", "Bearer " + token);
  return headers;
}
export async function request(path: string, init: RequestInit = {}) {
  const headers = studioHeaders(init.headers);
  if (init.body && !headers.has("Content-Type"))
    headers.set("Content-Type", "application/json");
  const response = await fetch("/api/v1" + path, {
    ...init,
    headers,
    cache: "no-store",
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: string;
      issues?: { path: (string | number)[]; message: string }[];
    } | null;
    const issue = body?.issues?.[0];
    throw new ApiError(
      response.status,
      issue
        ? issue.path.join(".") + ": " + issue.message
        : (body?.error ?? `Request failed (${response.status})`),
    );
  }
  return response;
}
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  return (await request(path, init)).json() as Promise<T>;
}
export function useApi<T>(
  path: string | null,
  options: { refetchInterval?: number } = {},
) {
  const token = useOperatorToken();
  return useQuery({
    queryKey: ["studio", path, Boolean(token)],
    enabled: path !== null,
    queryFn: ({ signal }) => api<T>(path!, { signal }),
    ...options,
  });
}
export async function downloadArtifact(
  runId: string,
  id: string,
  filename: string,
) {
  const response = await request(
    `/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(id)}/download`,
  );
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
