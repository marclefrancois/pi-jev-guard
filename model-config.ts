import * as fs from "node:fs/promises";
import path from "node:path";
import { guardDir, writeGuardFile } from "./prompt-config.ts";

const CONFIG_FILE = "config.json";
export const DEFAULT_CLASSIFIER_MODEL = "typesafe/jev-latest";

export type ClassifierModelReference = { provider: string; id: string };

export function parseModelReference(reference: string): ClassifierModelReference {
  const separator = reference.indexOf("/");
  if (separator <= 0 || separator === reference.length - 1) {
    throw new Error(`model must be "<provider>/<model-id>", got "${reference}"`);
  }
  return { provider: reference.slice(0, separator), id: reference.slice(separator + 1) };
}

export function formatModelReference(model: ClassifierModelReference): string {
  return `${model.provider}/${model.id}`;
}

async function readConfig(): Promise<Record<string, unknown>> {
  let content: string;
  try {
    content = await fs.readFile(path.join(guardDir(), CONFIG_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const config: unknown = JSON.parse(content);
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Error(`${CONFIG_FILE} must contain a JSON object`);
  }
  return config as Record<string, unknown>;
}

export async function loadClassifierModel(): Promise<ClassifierModelReference> {
  const config = await readConfig();
  if (config.model === undefined) return parseModelReference(DEFAULT_CLASSIFIER_MODEL);
  if (typeof config.model !== "string") throw new Error(`${CONFIG_FILE} "model" must be a string`);
  return parseModelReference(config.model);
}

export async function saveClassifierModel(model: ClassifierModelReference): Promise<void> {
  const config = await readConfig();
  await writeGuardFile(CONFIG_FILE, `${JSON.stringify({ ...config, model: formatModelReference(model) }, null, 2)}\n`);
}
