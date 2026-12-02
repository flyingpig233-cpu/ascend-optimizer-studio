import { readFile, writeFile } from "node:fs/promises";
import { format } from "prettier";

type Schema = {
  $ref?: string;
  const?: string | number;
  enum?: string[];
  anyOf?: Schema[];
  type?: string;
  items?: Schema;
  properties?: Record<string, Schema>;
  additionalProperties?: boolean;
  required?: string[];
};
const root = new URL("../packages/contracts/", import.meta.url);
const source = JSON.parse(
  await readFile(new URL("telemetry-v1.schema.json", root), "utf8"),
) as Schema & {
  definitions: Record<string, Schema>;
  allOf: { oneOf?: (Schema & { not?: unknown })[] }[];
};
const properties = (node: Schema) =>
  Object.entries(node.properties ?? {})
    .map(
      ([key, child]) =>
        JSON.stringify(key) +
        (node.required?.includes(key) ? "" : "?") +
        ": " +
        typeOf(child),
    )
    .join("; ");
function typeOf(node: Schema): string {
  if (node.$ref) return node.$ref.split("/").at(-1)!;
  if (node.const !== undefined) return JSON.stringify(node.const);
  if (node.enum)
    return node.enum.map((value) => JSON.stringify(value)).join(" | ");
  if (node.anyOf) return node.anyOf.map(typeOf).join(" | ");
  if (node.type === "integer") return "number";
  if (node.type === "array") return "Array<" + typeOf(node.items!) + ">";
  if (node.type === "object") {
    const fields = properties(node);
    if (fields) return `{ ${fields} }`;
    return node.additionalProperties === false
      ? "Record<string, never>"
      : "Record<string, unknown>";
  }
  if (node.type) return node.type;
  throw new Error("Unsupported JSON Schema construct");
}
const variants = source.allOf.flatMap((entry) => entry.oneOf ?? []);
const base = Object.fromEntries(
  Object.entries(source.properties ?? {}).filter(
    ([name]) =>
      ![
        "event_type",
        "payload",
        "run_id",
        "iteration_id",
        "experiment_id",
      ].includes(name),
  ),
);
const contexts = ["run_id", "iteration_id", "experiment_id"];
const generated = [
  "// Generated from telemetry-v1.schema.json by scripts/generate-contracts.ts.",
  ...Object.entries(source.definitions).map(
    ([name, value]) => "export type " + name + " = " + typeOf(value) + ";",
  ),
  "export type EventType = " + typeOf(source.properties!.event_type!) + ";",
  "export type EventBase = { " +
    properties({ properties: base, required: source.required }) +
    " };",
  "export type EventPayloads = {" +
    variants
      .map(
        (variant) =>
          typeOf(variant.properties!.event_type!) +
          ": " +
          typeOf(variant.properties!.payload!) +
          ";",
      )
      .join("\n") +
    "};",
  "export type EventContexts = {" +
    variants
      .map(
        (variant) =>
          typeOf(variant.properties!.event_type!) +
          ": { " +
          contexts
            .map(
              (key) =>
                key +
                (variant.required?.includes(key) ? "" : "?") +
                ": " +
                (variant.not ? "never" : "identifier") +
                ";",
            )
            .join(" ") +
          " };",
      )
      .join("\n") +
    "};",
  "export type TelemetryEvent<T extends EventType = EventType> = { [K in T]: EventBase & EventContexts[K] & { event_type: K; payload: EventPayloads[K] } }[T];",
].join("\n");
const file = new URL("src/generated.ts", root);
const formatted = await format(generated, { parser: "typescript" });
if (process.argv.includes("--check")) {
  if ((await readFile(file, "utf8")) !== formatted)
    throw new Error(
      "Telemetry types are stale; run tsx scripts/generate-contracts.ts",
    );
} else await writeFile(file, formatted);
