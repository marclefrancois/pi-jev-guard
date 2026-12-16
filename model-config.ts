import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { guardDir, writeGuardFile } from "./prompt-config.ts";

const execFile = promisify(execFileCallback);

const CONFIG_FILE = "config.json";
const PROJECT_CONFIG_DIR = ".pi";
const PROJECT_CONFIG_FILE = "jev-guard.json";

export const DEFAULT_CLASSIFIER_MODEL = "typesafe/jev-latest";
export const DEFAULT_DANGER_THRESHOLD = 0.6;
export const DEFAULT_ALLOW_TMP_FILES = false;
export const DEFAULT_ALLOW_REPO_FILES = false;

export type ClassifierModelReference = { provider: string; id: string };

export type PartialGuardConfig = {
  model?: string;
  dangerThreshold?: number;
  allowTmpFiles?: boolean;
  allowRepoFiles?: boolean;
};

export type GuardConfigKey = keyof PartialGuardConfig;

export type GuardConfig = {
  model: ClassifierModelReference;
  dangerThreshold: number;
  allowTmpFiles: boolean;
  allowRepoFiles: boolean;
  projectRoot: string;
  repoRoot: string | undefined;
};

export type ProjectRootResolution = {
  projectRoot: string;
  repoRoot: string | undefined;
};

const ALLOWED_KEYS = new Set<string>(["model", "dangerThreshold", "allowTmpFiles", "allowRepoFiles"]);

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

export function projectConfigPath(projectRoot: string): string {
  return path.join(projectRoot, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE);
}

function validateModel(value: unknown, source: string): string {
  if (typeof value !== "string") {
    throw new Error(`${source} "model" must be a string`);
  }
  parseModelReference(value);
  return value;
}

function validateDangerThreshold(threshold: unknown, source = CONFIG_FILE): number {
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new Error(`${source} "dangerThreshold" must be a number between 0 and 1`);
  }
  return threshold;
}

function validateBoolean(key: "allowTmpFiles" | "allowRepoFiles", value: unknown, source: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`${source} "${key}" must be a boolean`);
  }
  return value;
}

function validatePartialConfig(raw: unknown, source: string): PartialGuardConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${source} must contain a JSON object`);
  }
  const record = raw as Record<string, unknown>;
  const result: PartialGuardConfig = {};
  for (const key of Object.keys(record)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`${source} contains unknown key "${key}"`);
    }
    const value = record[key];
    if (value === undefined) continue;
    if (key === "model") {
      result.model = validateModel(value, source);
    } else if (key === "dangerThreshold") {
      result.dangerThreshold = validateDangerThreshold(value, source);
    } else if (key === "allowTmpFiles" || key === "allowRepoFiles") {
      result[key] = validateBoolean(key, value, source);
    }
  }
  return result;
}

function validateConfigValue<K extends GuardConfigKey>(
  key: K,
  value: unknown,
  source: string,
): NonNullable<PartialGuardConfig[K]> {
  if (key === "model") {
    return validateModel(value, source) as NonNullable<PartialGuardConfig[K]>;
  }
  if (key === "dangerThreshold") {
    return validateDangerThreshold(value, source) as NonNullable<PartialGuardConfig[K]>;
  }
  if (key === "allowTmpFiles" || key === "allowRepoFiles") {
    return validateBoolean(key, value, source) as NonNullable<PartialGuardConfig[K]>;
  }
  throw new Error(`${source} contains unknown key "${String(key)}"`);
}

async function readConfigFile(filePath: string, source: string): Promise<PartialGuardConfig> {
  let content: string;
  try {
    content = await fs.readFile(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return {};
    throw error;
  }
  const parsed: unknown = JSON.parse(content);
  return validatePartialConfig(parsed, source);
}

async function writeAtomicFile(filePath: string, content: string): Promise<void> {
  const directory = path.dirname(filePath);
  const fileName = path.basename(filePath);
  await fs.mkdir(directory, { recursive: true });
  const temporary = path.join(directory, `.${fileName}.${randomUUID()}.tmp`);
  let handle: fs.FileHandle | undefined;
  let created = false;
  try {
    handle = await fs.open(temporary, "wx");
    created = true;
    await handle.writeFile(content, "utf8");
    await handle.close();
    handle = undefined;
    await fs.rename(temporary, filePath);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (created) await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

export async function resolveProjectRoot(cwd?: string): Promise<ProjectRootResolution> {
  const resolvedCwd = cwd ? path.resolve(cwd) : process.cwd();
  try {
    const { stdout } = await execFile("git", ["rev-parse", "--show-toplevel"], { cwd: resolvedCwd });
    const toplevel = stdout.trim();
    if (!toplevel) {
      return { projectRoot: resolvedCwd, repoRoot: undefined };
    }
    let repoRoot = toplevel;
    try {
      const [realCwd, realToplevel] = await Promise.all([fs.realpath(resolvedCwd), fs.realpath(toplevel)]);
      const rel = path.relative(realToplevel, realCwd);
      if (rel === "") {
        repoRoot = resolvedCwd;
      } else if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
        const depth = rel.split(path.sep).length;
        let candidate = resolvedCwd;
        for (let i = 0; i < depth; i++) {
          candidate = path.dirname(candidate);
        }
        if ((await fs.realpath(candidate)) === realToplevel) {
          repoRoot = candidate;
        }
      }
    } catch {
      // Keep git's reported toplevel if realpath comparison fails.
    }
    return { projectRoot: repoRoot, repoRoot };
  } catch {
    return { projectRoot: resolvedCwd, repoRoot: undefined };
  }
}

export async function readGlobalConfig(): Promise<PartialGuardConfig> {
  return readConfigFile(path.join(guardDir(), CONFIG_FILE), CONFIG_FILE);
}

export async function readProjectConfig(projectRoot: string): Promise<PartialGuardConfig> {
  const filePath = projectConfigPath(projectRoot);
  return readConfigFile(filePath, filePath);
}

export async function loadGuardConfig(cwd?: string): Promise<GuardConfig> {
  const { projectRoot, repoRoot } = await resolveProjectRoot(cwd);
  const [globalConfig, projectConfig] = await Promise.all([
    readGlobalConfig(),
    readProjectConfig(projectRoot),
  ]);
  const effectiveModel = projectConfig.model ?? globalConfig.model ?? DEFAULT_CLASSIFIER_MODEL;
  const dangerThreshold = projectConfig.dangerThreshold ?? globalConfig.dangerThreshold ?? DEFAULT_DANGER_THRESHOLD;
  const allowTmpFiles = projectConfig.allowTmpFiles ?? globalConfig.allowTmpFiles ?? DEFAULT_ALLOW_TMP_FILES;
  const allowRepoFiles = projectConfig.allowRepoFiles ?? globalConfig.allowRepoFiles ?? DEFAULT_ALLOW_REPO_FILES;
  return {
    model: parseModelReference(effectiveModel),
    dangerThreshold,
    allowTmpFiles,
    allowRepoFiles,
    projectRoot,
    repoRoot,
  };
}

export async function saveGlobalConfigValue<K extends GuardConfigKey>(
  key: K,
  value: NonNullable<PartialGuardConfig[K]>,
): Promise<void> {
  const validated = validateConfigValue(key, value, CONFIG_FILE);
  const config = await readGlobalConfig();
  await writeGuardFile(CONFIG_FILE, `${JSON.stringify({ ...config, [key]: validated }, null, 2)}\n`);
}

export async function saveProjectConfigValue<K extends GuardConfigKey>(
  projectRoot: string,
  key: K,
  value: NonNullable<PartialGuardConfig[K]>,
): Promise<void> {
  const filePath = projectConfigPath(projectRoot);
  const validated = validateConfigValue(key, value, filePath);
  const config = await readProjectConfig(projectRoot);
  await writeAtomicFile(filePath, `${JSON.stringify({ ...config, [key]: validated }, null, 2)}\n`);
}

export async function unsetProjectConfigValue(projectRoot: string, key: GuardConfigKey): Promise<void> {
  const filePath = projectConfigPath(projectRoot);
  const config = await readProjectConfig(projectRoot);
  const next: PartialGuardConfig = { ...config };
  delete next[key];
  await writeAtomicFile(filePath, `${JSON.stringify(next, null, 2)}\n`);
}

export async function loadClassifierModel(): Promise<ClassifierModelReference> {
  const config = await readGlobalConfig();
  if (config.model === undefined) return parseModelReference(DEFAULT_CLASSIFIER_MODEL);
  return parseModelReference(config.model);
}

export async function saveClassifierModel(model: ClassifierModelReference): Promise<void> {
  await saveGlobalConfigValue("model", formatModelReference(model));
}

export async function loadDangerThreshold(): Promise<number> {
  const config = await readGlobalConfig();
  if (config.dangerThreshold === undefined) return DEFAULT_DANGER_THRESHOLD;
  return config.dangerThreshold;
}

export async function saveDangerThreshold(threshold: number): Promise<void> {
  await saveGlobalConfigValue("dangerThreshold", threshold);
}
