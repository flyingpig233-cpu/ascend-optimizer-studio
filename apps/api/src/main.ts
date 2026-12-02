import { settings } from "../../../packages/shared/src/config";
import { createApp } from "./app";

process.umask(0o077);
const config = settings();
const { app } = createApp(config, { logger: true });
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => void app.close());
await app.listen({ host: config.host, port: config.port });
