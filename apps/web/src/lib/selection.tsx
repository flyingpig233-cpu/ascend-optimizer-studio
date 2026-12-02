import { createContext, useContext, useState } from "react";
import type { ReactNode } from "react";
import { ApiError, useApi } from "./api";
import type { RunRow, Page } from "./types";

type Selection = {
  runId: string | null;
  run: RunRow | null;
  runPending: boolean;
  runs: RunRow[];
  selectRun: (id: string) => void;
};
const SelectionContext = createContext<Selection | null>(null);
const selectedKey = "studio.lastSelectedRun";
export function RunProvider({ children }: { children: ReactNode }) {
  const runs = useApi<Page<RunRow>>("/runs?limit=100");
  const items = runs.data?.items;
  const [selected, setSelected] = useState(() =>
    sessionStorage.getItem(selectedKey),
  );
  const available = items?.find(({ id }) => id === selected);
  const lookup = useApi<RunRow>(
    selected && !available ? "/runs/" + selected : null,
  );
  const fallback =
    items?.find(
      ({ status }) =>
        status === "RUNNING" || status === "PAUSED" || status === "QUEUED",
    ) ?? items?.[0];
  const missing =
    lookup.error instanceof ApiError && lookup.error.status === 404;
  const run =
    available ??
    lookup.data ??
    (!selected || missing ? fallback : undefined) ??
    null;
  function selectRun(id: string) {
    setSelected(id || null);
    if (id) sessionStorage.setItem(selectedKey, id);
    else sessionStorage.removeItem(selectedKey);
  }
  return (
    <SelectionContext.Provider
      value={{
        runId: run?.id ?? (missing ? null : selected),
        run,
        runs: items ?? [],
        runPending:
          runs.isPending ||
          (Boolean(selected) && !available && lookup.isPending),
        selectRun,
      }}
    >
      {children}
    </SelectionContext.Provider>
  );
}
export function useRun() {
  const context = useContext(SelectionContext);
  if (!context) throw new Error("RunProvider is required");
  return context;
}
