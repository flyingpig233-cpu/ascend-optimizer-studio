import { Ajv } from "ajv";
import { default as addFormats } from "ajv-formats";
import schema from "../telemetry-v1.schema.json" with { type: "json" };
import type { TelemetryEvent } from "./generated";
export type * from "./generated";
export const phases = schema.definitions.phase.enum;
export const metricNames = schema.definitions.metricName.enum;
const ajv = new Ajv({
  allErrors: true,
  strictRequired: false,
  strictTypes: false,
});
addFormats(ajv);
export const validateEvent = ajv.compile<TelemetryEvent>(schema);
