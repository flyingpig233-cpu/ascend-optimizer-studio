export const fixtureGoKey = "oc_sk_go_fixture";
export const noSubscriptionKey = "oc_sk_unentitled_fixture";
export const fixtureGoModel = { id: "kimi-k3", name: "Kimi K3" };
export const fixtureGoUsage = {
  rolling: { status: "ok", percent: 30, resetsAt: "2030-01-01T00:00:00.000Z" },
  weekly: {
    status: "rate-limited",
    percent: 100,
    resetsAt: "2030-01-05T00:00:00.000Z",
  },
  monthly: { status: "ok", percent: 61, resetsAt: "2030-01-30T00:00:00.000Z" },
};

export const fixtureGoFetch: typeof fetch = async (target, init) => {
  const url = String(target);
  const auth = new Headers(init?.headers).get("Authorization");
  const connected = auth === `Bearer ${fixtureGoKey}`;
  if (url === "https://opencode.ai/inference/go/v1/models") {
    if (auth !== null && !connected) return Response.json({}, { status: 403 });
    return Response.json({
      data: [
        { ...fixtureGoModel, type: "chat" },
        { id: "test-embedding", name: "Test Embedding", type: "embedding" },
        ...(connected ? [] : [{ id: "public-preview", type: "chat" }]),
      ],
    });
  }
  if (url === "https://opencode.ai/inference/go/v1/usage") {
    if (connected) return Response.json({ usage: fixtureGoUsage });
    if (auth === `Bearer ${noSubscriptionKey}`)
      return Response.json({ error: { message: auth } }, { status: 403 });
    return Response.json({ error: { message: auth } }, { status: 401 });
  }
  throw new Error("Unexpected OpenCode Go URL");
};
