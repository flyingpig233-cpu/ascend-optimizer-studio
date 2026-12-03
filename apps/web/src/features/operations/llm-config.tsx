import { useState } from "react";
import { Badge, Button, Card, ErrorState, Loading } from "../../components/ui";
import { api, queryClient, useApi } from "../../lib/api";
import {
  agentModelMaxLength,
  openCodeGoConfigPath,
  openCodeGoKeyMaxLength,
  openCodeGoModelPrefix,
} from "../../../../../packages/shared/src/llm";
import type {
  OpenCodeGoConnection,
  OpenCodeGoModel,
  OpenCodeGoUsage,
} from "../../../../../packages/shared/src/llm";

const modelsPath = openCodeGoConfigPath + "/models";

export function AgentModelFields({
  defaultModel,
  requireGo = false,
}: {
  defaultModel: string;
  requireGo?: boolean;
}) {
  const defaultGo = defaultModel.startsWith(openCodeGoModelPrefix);
  const [go, setGo] = useState(defaultGo);
  const [custom, setCustom] = useState(defaultGo ? "" : defaultModel);
  const [model, setModel] = useState(defaultGo ? defaultModel : "");
  const usingGo = requireGo || go;
  const catalog = useApi<OpenCodeGoModel[]>(usingGo ? modelsPath : null);
  const models = catalog.data ?? [];
  const selectedMissing =
    model && !models.some(({ id }) => openCodeGoModelPrefix + id === model);

  return (
    <>
      <label className="field">
        <span>Model provider</span>
        <select
          className="input"
          value={usingGo ? "go" : "custom"}
          disabled={requireGo}
          onChange={(event) => setGo(event.target.value === "go")}
        >
          <option value="custom">Local / custom</option>
          <option value="go">OpenCode Go</option>
        </select>
      </label>
      <label className="field ops-span">
        <span>Agent model</span>
        {usingGo ? (
          <select
            className="input"
            name="agent_model"
            value={model}
            onChange={(event) => setModel(event.target.value)}
            required
          >
            <option value="">Choose an OpenCode Go model</option>
            {selectedMissing && (
              <option value={model}>
                {model}
                {catalog.data ? " (not in current catalog)" : ""}
              </option>
            )}
            {models.map(({ id, name }) => (
              <option key={id} value={openCodeGoModelPrefix + id}>
                {name === id ? id : `${name} · ${id}`}
              </option>
            ))}
          </select>
        ) : (
          <input
            className="input"
            name="agent_model"
            value={custom}
            onChange={(event) => setCustom(event.target.value)}
            required
            maxLength={agentModelMaxLength}
          />
        )}
      </label>
      {usingGo && catalog.isPending && (
        <p className="ops-field-note ops-span" role="status">
          Loading OpenCode Go catalog…
        </p>
      )}
      {usingGo && catalog.isError && (
        <div className="ops-span">
          <ErrorState
            error={catalog.error}
            retry={() => void catalog.refetch()}
          />
        </div>
      )}
      {usingGo && catalog.isSuccess && !models.length && (
        <p className="ops-field-note ops-span">
          No chat models are available in this catalog.
        </p>
      )}
    </>
  );
}

const credentialLabels: Record<
  OpenCodeGoConnection["credential_source"],
  string
> = {
  none: "Not connected",
  stored: "Key stored on server",
  environment: "Key managed by environment",
};
const windows = [
  ["rolling", "5-hour allowance"],
  ["weekly", "Weekly allowance"],
  ["monthly", "Monthly allowance"],
] as const;

type Action =
  | { name: "save"; form: HTMLFormElement }
  | { name: "remove" | "usage" };

export function OpenCodeGoPanel() {
  const connection = useApi<OpenCodeGoConnection>(openCodeGoConfigPath);
  const source = connection.data?.credential_source;
  const [pending, setPending] = useState<Action["name"] | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState<Error | null>(null);
  const [usage, setUsage] = useState<OpenCodeGoUsage | null>(null);

  async function update(action: Action) {
    setPending(action.name);
    setNotice("");
    setError(null);
    try {
      if (action.name === "usage") {
        setUsage(await api<OpenCodeGoUsage>(openCodeGoConfigPath + "/usage"));
        setNotice("Go subscription access verified.");
        return;
      }
      if (action.name === "save") {
        const { usage } = await api<{ usage: OpenCodeGoUsage }>(
          openCodeGoConfigPath,
          {
            method: "PUT",
            body: JSON.stringify({
              api_key: new FormData(action.form).get("api_key"),
            }),
          },
        );
        action.form.reset();
        setUsage(usage);
        setNotice("OpenCode Go key verified and saved.");
      } else {
        await api<OpenCodeGoConnection>(openCodeGoConfigPath, {
          method: "DELETE",
        });
        setUsage(null);
        setNotice("OpenCode Go key removed from Studio.");
      }
      await connection.refetch();
      void queryClient.invalidateQueries({ queryKey: ["studio", modelsPath] });
    } catch (cause) {
      if (action.name === "usage") setUsage(null);
      setError(
        cause instanceof Error
          ? cause
          : new Error("OpenCode Go request failed."),
      );
    } finally {
      setPending(null);
    }
  }

  return (
    <Card
      title="OpenCode Go"
      caption="Connect your Go subscription and check its allowance without sending an inference request."
      action={
        source && (
          <Badge tone={source === "none" ? "neutral" : "blue"}>
            {credentialLabels[source]}
          </Badge>
        )
      }
    >
      {connection.isPending ? (
        <Loading label="Loading OpenCode Go settings" />
      ) : connection.isError ? (
        <ErrorState
          error={connection.error}
          retry={() => void connection.refetch()}
        />
      ) : (
        <div className="stack">
          {source !== "environment" && (
            <form
              className="ops-llm-key"
              aria-label="OpenCode Go credential"
              onSubmit={(event) => {
                event.preventDefault();
                void update({ name: "save", form: event.currentTarget });
              }}
            >
              <label className="field">
                <span>OpenCode Go API key</span>
                <input
                  className="input"
                  type="password"
                  name="api_key"
                  autoComplete="new-password"
                  spellCheck={false}
                  required
                  maxLength={openCodeGoKeyMaxLength}
                  disabled={pending !== null}
                />
              </label>
              <Button
                type="submit"
                variant="outline"
                disabled={pending !== null}
              >
                {pending === "save"
                  ? "Verifying…"
                  : source === "stored"
                    ? "Replace key"
                    : "Verify and save key"}
              </Button>
            </form>
          )}
          {source !== "none" && (
            <div className="ops-actions">
              <Button
                type="button"
                variant="outline"
                disabled={pending !== null}
                onClick={() => void update({ name: "usage" })}
              >
                {pending === "usage" ? "Checking…" : "Check usage"}
              </Button>
              {source === "stored" && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={pending !== null}
                  onClick={() => void update({ name: "remove" })}
                >
                  {pending === "remove" ? "Removing…" : "Remove key"}
                </Button>
              )}
            </div>
          )}
          {error && <ErrorState error={error} />}
          {usage && (
            <dl className="ops-llm-usage" aria-label="OpenCode Go allowance">
              {windows.map(([window, title]) => {
                const meter = usage[window];
                return (
                  <div key={window}>
                    <dt>{title}</dt>
                    <dd>
                      <Badge
                        tone={
                          meter.status === "rate-limited" ? "amber" : "neutral"
                        }
                      >
                        {meter.percent}% used
                        {meter.status === "rate-limited"
                          ? " · Limit reached"
                          : ""}
                      </Badge>
                      <p className="ops-field-note">
                        Resets{" "}
                        <time dateTime={meter.resetsAt}>
                          {new Date(meter.resetsAt).toLocaleString()}
                        </time>
                      </p>
                    </dd>
                  </div>
                );
              })}
            </dl>
          )}
          {notice && (
            <p className="ops-success ops-feedback" role="status">
              {notice}
            </p>
          )}
          <p className="ops-field-note">
            Choose OpenCode Go as the model provider below. After the baseline,
            Ascend vector-add generates AscendC candidates; ICT CdistGrad uses
            the model to select from installed recipes. CdistGrad's separate
            generate-and-compile mode requests new source and never executes it.
            Fake runs do not call a model.
          </p>
        </div>
      )}
    </Card>
  );
}
