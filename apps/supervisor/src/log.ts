export function log(
  level: "info" | "warn" | "error",
  message: string,
  fields: Record<string, unknown> = {},
) {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    service: "supervisor",
    level,
    message,
    ...fields,
  });
  (level === "error" ? process.stderr : process.stdout).write(line + "\n");
}
