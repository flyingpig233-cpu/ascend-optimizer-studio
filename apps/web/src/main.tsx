import { QueryClientProvider } from "@tanstack/react-query";
import { lazy } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import Workspace from "./components/Workspace";
import { Empty } from "./components/ui";
import { queryClient } from "./lib/api";
import { RunProvider } from "./lib/selection";
import "./studio.css";

const Overview = lazy(() => import("./pages/Overview"));
const AgentLive = lazy(() => import("./pages/AgentLive"));
const Experiments = lazy(() => import("./pages/Experiments"));
const Performance = lazy(() => import("./pages/Performance"));
const Evolution = lazy(() => import("./pages/Evolution"));
const Devices = lazy(() => import("./pages/Devices"));
const Logs = lazy(() => import("./pages/Logs"));
const Configuration = lazy(() => import("./pages/Configuration"));

const root = document.getElementById("root");
if (!root) throw new Error("Studio root missing");
createRoot(root).render(
  <QueryClientProvider client={queryClient}>
    <BrowserRouter>
      <RunProvider>
        <Routes>
          <Route element={<Workspace />}>
            <Route index element={<Overview />} />
            <Route path="agent" element={<AgentLive />} />
            <Route path="experiments" element={<Experiments />} />
            <Route path="experiments/:id" element={<Experiments />} />
            <Route path="performance" element={<Performance />} />
            <Route path="evolution" element={<Evolution />} />
            <Route path="devices" element={<Devices />} />
            <Route path="logs" element={<Logs />} />
            <Route path="configuration" element={<Configuration />} />
            <Route
              path="*"
              element={
                <Empty
                  title="Page not found"
                  action={
                    <Link to="/" className="text-link">
                      Back to overview
                    </Link>
                  }
                />
              }
            />
          </Route>
        </Routes>
      </RunProvider>
    </BrowserRouter>
  </QueryClientProvider>,
);
