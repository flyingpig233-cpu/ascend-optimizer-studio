import {
  Activity,
  Cable,
  ChartNoAxesCombined,
  ChevronDown,
  ChevronRight,
  Cpu,
  FlaskConical,
  GitFork,
  LayoutDashboard,
  ListTree,
  LockKeyhole,
  MonitorCog,
  Radio,
  Settings2,
  Unplug,
} from "lucide-react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { Suspense } from "react";
import {
  ApiError,
  setOperatorToken,
  useApi,
  useOperatorToken,
} from "../lib/api";
import { useRun } from "../lib/selection";
import { useStream } from "../lib/stream";
import type { Health } from "../lib/types";
import { Badge, Button, Loading, shortId } from "./ui";

const links = [
  { path: "/", label: "Overview", Icon: LayoutDashboard },
  { path: "/agent", label: "Agent Live", Icon: Radio },
  { path: "/experiments", label: "Experiments", Icon: FlaskConical },
  { path: "/performance", label: "Performance", Icon: ChartNoAxesCombined },
  { path: "/evolution", label: "Evolution", Icon: GitFork },
  { path: "/devices", label: "Devices", Icon: MonitorCog },
  { path: "/logs", label: "Logs & Artifacts", Icon: ListTree },
  { path: "/configuration", label: "Configuration", Icon: Settings2 },
];

function Access({ invalid }: { invalid: boolean }) {
  return (
    <main className="access-page">
      <section className="panel access-card">
        <span className="brand-mark">
          <LockKeyhole size={20} />
        </span>
        <div className="eyebrow">Operator access</div>
        <h1>Connect to Studio</h1>
        <p>
          Enter the operator token configured on this host. The token is kept in
          this browser tab, not shared with the worker.
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            setOperatorToken(String(data.get("token") ?? ""));
          }}
        >
          <label className="field">
            <span className="label">Operator token</span>
            <input
              required
              autoFocus
              name="token"
              type="password"
              autoComplete="off"
              className="input"
            />
          </label>
          {invalid && (
            <p className="access-error" role="alert">
              The server did not accept this token.
            </p>
          )}
          <Button type="submit">
            Connect <ChevronRight size={16} />
          </Button>
        </form>
      </section>
    </main>
  );
}

export default function Workspace() {
  const status = useStream();
  const health = useApi<Health>("/system/health", { refetchInterval: 12000 });
  const token = useOperatorToken();
  const { runId, run, runs, runPending, selectRun } = useRun();
  const location = useLocation();
  const active = links.find((link) =>
    link.path === "/"
      ? location.pathname === "/"
      : location.pathname.startsWith(link.path),
  );
  const locked =
    status === "locked" ||
    (health.error instanceof ApiError && health.error.status === 401);
  if (locked) return <Access invalid={Boolean(token)} />;
  const mode = run?.mode ?? health.data?.mode;
  const connection = {
    live: "Live feed",
    connecting: "Connecting",
    offline: "Offline",
  }[status];
  return (
    <div className="workspace">
      <a className="skip-link" href="#workspace-main">
        Skip navigation
      </a>
      <aside className="sidebar">
        <NavLink className="brand" to="/">
          <span className="brand-mark">
            <Cpu size={21} strokeWidth={1.8} />
          </span>
          <span>
            <strong>Ascend Studio</strong>
            <small>KERNEL OPTIMIZER</small>
          </span>
        </NavLink>
        <div className="sidebar-label">WORKSPACE</div>
        <nav className="sidebar-nav" aria-label="Main navigation">
          {links.map(({ path, label, Icon }) => (
            <NavLink
              key={path}
              end={path === "/"}
              className={({ isActive }) =>
                isActive ? "nav-item current" : "nav-item"
              }
              to={path}
            >
              <Icon size={17} strokeWidth={1.8} />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="sidebar-host">
            <span className="host-icon">
              <Cable size={16} />
            </span>
            <div>
              <strong>Control plane</strong>
              <small>
                {health.data?.supervisor === "ready"
                  ? "Supervisor ready"
                  : health.data
                    ? "Supervisor unavailable"
                    : "Checking services"}
              </small>
            </div>
            <i
              className={
                health.data?.supervisor === "ready"
                  ? "indicator online"
                  : "indicator"
              }
            />
          </div>
          <div className="version-label">
            <span>PROTOCOL V1</span>
            <span>UTC</span>
          </div>
        </div>
      </aside>
      <div className="main-column">
        <header className="topbar">
          <div className="breadcrumbs">
            <span>Workspace</span>
            <ChevronRight size={14} />
            <strong>{active?.label ?? "Page"}</strong>
          </div>
          <div className="topbar-actions">
            <label className="run-picker">
              <span className="sr-only">Selected run</span>
              <Activity size={15} />
              <select
                aria-label="Selected run"
                disabled={runPending || !runId}
                value={runId ?? ""}
                onChange={(event) => selectRun(event.target.value)}
              >
                {!runId && (
                  <option value="">
                    {runPending ? "Loading runs…" : "No run selected"}
                  </option>
                )}
                {runId && !runs.some((item) => item.id === runId) && (
                  <option value={runId}>
                    {run ? run.operator + " · " : "Run "}
                    {shortId(runId)}
                  </option>
                )}
                {runs.map((item) => (
                  <option value={item.id} key={item.id}>
                    {item.operator} · {shortId(item.id)} · {item.status}
                  </option>
                ))}
              </select>
              <ChevronDown size={14} />
            </label>
            {mode === "fake" && <Badge tone="amber">SIMULATION</Badge>}
            <span
              className={`feed-status feed-${status}`}
              role="status"
              aria-label={connection}
            >
              {status === "offline" ? (
                <Unplug size={14} />
              ) : (
                <i className="indicator" />
              )}
              {connection}
            </span>
            {token && (
              <Button
                size="icon"
                variant="ghost"
                aria-label="Clear operator token"
                title="Clear operator token"
                onClick={() => setOperatorToken("")}
              >
                <LockKeyhole size={15} />
              </Button>
            )}
          </div>
        </header>
        {status === "offline" && (
          <div className="offline-notice">
            Live updates disconnected. Showing the last available results and
            reconnecting automatically.
          </div>
        )}
        <main id="workspace-main" className="page-content">
          <Suspense fallback={<Loading label="Loading workspace" />}>
            <Outlet />
          </Suspense>
        </main>
      </div>
    </div>
  );
}
