# Repository Guidelines

## Project Overview

Ascend Optimizer Studio is a control center for AI kernel optimization workers. It tracks experiments, correctness and benchmark evidence, version lineage, and device metrics, and lets operators start, pause, resume, or stop runs. The default Fake Agent simulates kernel and NPU results; those are not hardware measurements.

## Architecture & Data Flow

1. The React dashboard calls Fastify over REST and SSE. For `POST /api/v1/runs`, the API persists a `QUEUED` run with an immutable config snapshot, then dispatches typed Unix-socket IPC. The Supervisor and its detached host own worker launch, device leases, Bubblewrap isolation, and recovery. A lost IPC reply is not proof that a worker failed to start; retry the launch intent by run ID.
2. Workers and the independent collector persist events in their own outboxes before posting telemetry. They do not access the Studio database. Keep operator credentials separate from producer credentials; workers use per-run credentials.
3. The API validates telemetry and commits the journal entry and projections in one synchronous SQLite WAL transaction. Reuse `event_id` across retries: exact replay returns the original cursor, while changed content or an invalid transition returns `409`. The committed journal cursor is the SSE `id` and `Last-Event-ID`, not the producer's spool-local `sequence`.

Run and experiment transitions come from committed events, not Supervisor replies. Candidate acceptance requires source, build, correctness, and matching benchmark provenance. The server computes speedup; rollback moves the selected version pointer without deleting evidence.

## Key Directories

- [`apps/api/src/`](apps/api/src/): HTTP, domain rules, and SQLite projections. [`apps/supervisor/src/host/`](apps/supervisor/src/host/) is the detached process boundary.
- [`apps/web/src/`](apps/web/src/): route pages and shared UI; `lib/` contains transport, query caching, and run selection.
- [`packages/`](packages/): telemetry contract, shared settings and IPC, and a standalone TypeScript producer SDK.
- [`python/`](python/): worker modules in `agent/`, hardware collection and evidence adapters in `ascend_adapter/`, and the durable Python publisher in `telemetry/`.

## Development Commands

From the repository root:

```sh
pnpm install --frozen-lockfile
uv sync --locked --extra test
pnpm dev
```

`pnpm dev` starts API, Supervisor, Vite, and the collector. Open `http://127.0.0.1:5173`; Vite proxies `/api` to port `4317` by default. Locally generated login credentials are in `data/.operator-token`. Use a separate `STUDIO_DATA` for smoke runs and `STUDIO_AUTODEMO=0` to disable the first Fake Run. Stop the run and wait for its terminal state before tearing down its workspace: stopping `pnpm dev` deliberately leaves detached workers alive.

- `pnpm build` builds only `apps/web/dist`. `pnpm start:api` serves that build if present; it does not start the Supervisor or collector.
- `pnpm check` type-checks without emitting; `pnpm lint` runs ESLint; `pnpm format:check` checks Prettier. For a small edit, use `pnpm exec prettier --write <changed-files>` rather than formatting the tree.

## Code Conventions & Common Patterns

- Use Prettier defaults (two spaces, double quotes, semicolons), strict TypeScript ESM, extensionless relative imports, and `import type`. Use camelCase for TS functions, PascalCase for components, snake_case for Python and wire/DB fields, and dot-namespaced event types such as `agent.phase.changed`.
- Validate requests and IPC with Zod; validate telemetry against the shared JSON Schema (Ajv and Python `jsonschema`). Use `DomainError` for expected HTTP failures; let the central handler map validation to `400` and log unexpected errors without exposing internals.
- Pass dependencies explicitly, e.g. `createApp(settings, { supervisor })` or the worker's publisher and checkpoint callback. Keep SQLite transactions synchronous; use cancellation for browser requests and `ManagedWorker.checkpoint()` between long worker steps. Persist before acknowledging control transitions.
- Use `useApi` / TanStack Query for server state and `RunProvider` for run selection. `useStream` resumes from the saved cursor and coalesces query invalidations; do not use SSE payloads as a second state store.

## Important Files

- [`apps/web/src/main.tsx`](apps/web/src/main.tsx) and [`apps/web/vite.config.ts`](apps/web/vite.config.ts): providers, routing, and dev proxy. [`apps/api/src/app.ts`](apps/api/src/app.ts) composes the server; [`apps/supervisor/src/main.ts`](apps/supervisor/src/main.ts) starts the worker controller.
- [`apps/api/src/db/repository.ts`](apps/api/src/db/repository.ts) and [`projection.ts`](apps/api/src/db/projection.ts): event ingestion and state changes. Change DDL in [`migrations.ts`](apps/api/src/db/migrations.ts); the Drizzle map is not the migration source.
- [`packages/contracts/telemetry-v1.schema.json`](packages/contracts/telemetry-v1.schema.json) is the wire contract. Edit it first, then run `pnpm exec tsx scripts/generate-contracts.ts` to update the generated TS types. Update producers, projections, and consumers together.
- [`package.json`](package.json) owns commands and JS dependencies; [`packages/shared/src/config.ts`](packages/shared/src/config.ts) owns shared runtime settings. See [`docs/ascend.md`](docs/ascend.md) and [`docs/deployment.md`](docs/deployment.md) for hardware and production setup.

## Runtime/Tooling Preferences

Use Node.js 22.13+ (`node:sqlite`) and pnpm 10.20.0 as pinned in the manifest (`corepack pnpm` also works), not Bun. The API and Supervisor run TypeScript via `tsx`, not a server bundle. Use Python 3.10+ with `uv` and `uv.lock`; Python modules are loaded from `python/`. `STUDIO_PYTHON`, if set, must point to an interpreter with `jsonschema`.

Full local runs and Supervisor integration tests need Linux, Bubblewrap with unprivileged user namespaces, and util-linux `flock`. There is no unsandboxed fallback. Keep generated builds, SQLite, tokens, and test output out of version control.

## Testing & QA

- `pnpm test` runs Vitest unit and integration tests, not Python or browser tests. Focus with `pnpm exec vitest run tests/integration/telemetry.test.ts`. Reuse [`tests/support/studio.ts`](tests/support/studio.ts) for real API/Supervisor flows with temporary data and ephemeral ports, not a running dev instance.
- `pnpm test:python` runs pytest; focus with `uv run --locked --extra test pytest -q tests/python/test_telemetry.py`.
- For browser changes, install Chromium once with `pnpm exec playwright install chromium`, then run `pnpm build && pnpm test:e2e`. Playwright serves the built UI and does not build it for you.
- For schema changes, run `pnpm test:protocol` plus the affected producer and ingestion tests; the protocol script only checks generated-type drift. No numerical coverage threshold is configured. See [`docs/development.md`](docs/development.md) for the full verification sequence.
