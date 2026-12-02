import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

export function pythonFor(
  projectRoot: string,
  configured = process.env.STUDIO_PYTHON,
) {
  if (configured)
    return configured.includes("/") ? resolve(configured) : configured;
  const venv = join(projectRoot, ".venv", "bin", "python");
  return existsSync(venv) ? venv : "python3";
}
