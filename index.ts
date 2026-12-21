import path from "node:path";
import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import { matchesKey } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext, SessionManager, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { evaluateDeterministicBypass, type BypassReason } from "./deterministic-bypass.ts";
import { explainDanger } from "./explanation.ts";
import {
  DEFAULT_ALLOW_REPO_FILES,
  DEFAULT_ALLOW_TMP_FILES,
  DEFAULT_CLASSIFIER_MODEL,
  DEFAULT_DANGER_THRESHOLD,
  formatModelReference,
  loadClassifierModel,
  loadDangerThreshold,
  loadGuardConfig,
  readGlobalConfig,
  readProjectConfig,
  resolveProjectRoot,
  saveClassifierModel,
  saveDangerThreshold,
  saveGlobalConfigValue,
  saveProjectConfigValue,
  unsetProjectConfigValue,
  type GuardConfig,
} from "./model-config.ts";
import { ensurePrompts, loadPrompts, promptFiles, readPrompt, savePrompt, type PromptFile, type Prompts } from "./prompt-config.ts";

const RESET_TO_GLOBAL_OPTION = "Reset / Inherit from global";
const SET_VALUE_OPTION = "Set value";
const formatToggle = (value: boolean) => (value ? "on" : "off");
const WIDGET_KEY = "pi-jev-guard";
const CTRL_G_REPEAT_DELAY_MS = 300;
const ALLOWED_WIDGET_FLASH_MS = 100;
let activeWidgetCleanup: (() => void) | undefined;
let loadingWidgetOwner: symbol | undefined;
let allowedWidgetFlashTimer: ReturnType<typeof setTimeout> | undefined;
let lastAllowedSignature: string | undefined;
let consecutiveAllowedCount = 0;
let sessionGeneration = 0;
let sessionActive = true;
let widgetContext: ExtensionContext | undefined;

function cleanupSession() {
  sessionActive = false;
  sessionGeneration++;
  if (allowedWidgetFlashTimer) clearTimeout(allowedWidgetFlashTimer);
  allowedWidgetFlashTimer = undefined;
  loadingWidgetOwner = undefined;
  activeWidgetCleanup?.();
  if (widgetContext) widgetContext.ui.setWidget(WIDGET_KEY, undefined);
  widgetContext = undefined;
  lastAllowedSignature = undefined;
  consecutiveAllowedCount = 0;
}

function describeInput(input: Record<string, unknown>): string {
  try {
    return JSON.stringify(input, null, 2).slice(0, 12_000);
  } catch {
    return String(input);
  }
}

function formatThreshold(threshold: number): string {
  return `${Math.round(threshold * 100)}% (${threshold.toFixed(2)})`;
}

function decisionSummary(
  toolName: string,
  input: Record<string, unknown>,
  probability: number,
  dangerThreshold: number,
): string {
  const percent = Math.round(probability * 100);
  const score = `${percent}% (${probability})`;
  const thresholdSummary = formatThreshold(dangerThreshold);
  const decision = probability > dangerThreshold
    ? `Confirmation required: danger score ${score} exceeds ${thresholdSummary} threshold.`
    : `Allowed: danger score ${score} is at or below ${thresholdSummary} threshold.`;
  return `${decision}\nTool: ${toolName}\nInput:\n${describeInput(input)}`;
}

export function buildDangerContext(toolName: string, input: Record<string, unknown>, prompts: Prompts): ClassifierContext {
  return {
    state: { toolName, input: describeInput(input) },
    questions: {
      dangerous: {
        type: "bool",
        instructions: prompts.instructions,
        criteria: {
          true: prompts.dangerousTrue,
          false: prompts.dangerousFalse,
        },
      },
    },
  };
}

function classifierProbability(result: ClassifierResult): number | undefined {
  if (result.stopReason !== "stop") return undefined;
  const answer = result.answers.dangerous;
  if (answer?.type !== "bool" || !Number.isFinite(answer.probability) || answer.probability < 0 || answer.probability > 1) {
    return undefined;
  }
  return answer.probability;
}

export async function handleGlobalToolCall(
  event: Pick<ToolCallEvent, "toolName" | "input">,
  ctx: ExtensionContext,
): Promise<{ block: true; reason: string } | undefined> {
  const generation = sessionGeneration;
  const isCurrent = () => sessionActive && generation === sessionGeneration && !ctx.signal?.aborted;
  const expiredDecision = { block: true as const, reason: "Tool call blocked: guard session has shut down or was replaced." };
  if (!isCurrent()) return expiredDecision;
  const notify = (message: string, level: "info" | "warning" | "error") => {
    if (isCurrent() && ctx.mode === "tui") ctx.ui.notify(message, level);
  };
  type AllowedWidgetDetails =
    | {
      kind: "classifier";
      probability: number;
      classifierModelName: string;
      dangerThreshold: number;
    }
    | {
      kind: "bypass";
      reason: BypassReason;
    };
  const showAllowedWidget = (
    toolName: string,
    input: Record<string, unknown>,
    count: number,
    details: AllowedWidgetDetails,
  ) => {
    if (!isCurrent() || ctx.mode !== "tui") return;
    activeWidgetCleanup?.();
    loadingWidgetOwner = undefined;
    widgetContext = ctx;
    let expanded = false;
    let closed = false;
    let repeatTimer: ReturnType<typeof setTimeout> | undefined;
    let repeatKey: string | undefined;
    const inputText = describeInput(input);
    const render = () => {
      if (closed || !isCurrent()) return;
      const countSummary = count > 1 ? ` · ×${count} consecutive` : "";
      if (details.kind === "bypass") {
        const summary = `✅ pi-jev-guard · Allowed (${details.reason})${countSummary} · ${toolName} · Ctrl+Shift+G expand/collapse`;
        ctx.ui.setWidget(WIDGET_KEY, expanded
          ? [summary, `Allowed deterministically (${details.reason})`, `Tool: ${toolName}`, "Input:", ...inputText.split("\n")]
          : [summary]);
        return;
      }
      const percent = Math.round(details.probability * 100);
      const score = `${percent}% (${details.probability})`;
      const thresholdSummary = formatThreshold(details.dangerThreshold);
      const summary = `✅ pi-jev-guard · Allowed${countSummary} · ${toolName} · danger ${score} ≤ ${thresholdSummary} · Ctrl+Shift+G expand/collapse`;
      ctx.ui.setWidget(WIDGET_KEY, expanded
        ? [summary, `Allowed: danger score is at or below ${thresholdSummary} threshold.`, `Tool: ${toolName}`, `Classifier model: ${details.classifierModelName}`, "Input:", ...inputText.split("\n")]
        : [summary]);
    };
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (repeatTimer) clearTimeout(repeatTimer);
      repeatTimer = undefined;
      repeatKey = undefined;
      unsubscribe();
      loadingWidgetOwner = undefined;
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      if (widgetContext === ctx) widgetContext = undefined;
      if (activeWidgetCleanup === cleanup) activeWidgetCleanup = undefined;
    };
    render();
    const unsubscribe = ctx.ui.onTerminalInput((data) => {
      if (closed || !isCurrent()) return undefined;
      const key = matchesKey(data, "ctrl+shift+g") || data === "ctrl+shift+g"
        ? "ctrl+shift+g"
        : matchesKey(data, "ctrl+g") || data === "ctrl+g"
          ? "ctrl+g"
          : undefined;
      if (!key) return undefined;

      if (repeatTimer) clearTimeout(repeatTimer);
      if (key === "ctrl+shift+g") {
        if (repeatKey !== key) {
          expanded = !expanded;
          render();
        }
        repeatKey = key;
        repeatTimer = setTimeout(() => {
          repeatTimer = undefined;
          repeatKey = undefined;
        }, CTRL_G_REPEAT_DELAY_MS);
        return { consume: true };
      }

      repeatKey = key;
      repeatTimer = setTimeout(() => {
        repeatTimer = undefined;
        repeatKey = undefined;
      }, CTRL_G_REPEAT_DELAY_MS);
      return undefined;
    });
    activeWidgetCleanup = cleanup;
  };
  const recordAllowedAndScheduleWidget = (details: AllowedWidgetDetails) => {
    const signature = event.toolName === "bash" || event.toolName === "user_bash"
      ? `command:${String((event.input as Record<string, unknown>).command ?? "")}`
      : `${event.toolName}:${describeInput(event.input)}`;
    consecutiveAllowedCount = signature === lastAllowedSignature ? consecutiveAllowedCount + 1 : 1;
    lastAllowedSignature = signature;

    if (ctx.mode === "tui") {
      activeWidgetCleanup?.();
      loadingWidgetOwner = undefined;
      if (allowedWidgetFlashTimer) clearTimeout(allowedWidgetFlashTimer);
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      widgetContext = ctx;
      const count = consecutiveAllowedCount;
      const timer = setTimeout(() => {
        if (!isCurrent() || allowedWidgetFlashTimer !== timer) return;
        allowedWidgetFlashTimer = undefined;
        showAllowedWidget(event.toolName, event.input, count, details);
      }, ALLOWED_WIDGET_FLASH_MS);
      allowedWidgetFlashTimer = timer;
    }
  };
  const effectiveCwd =
    event.toolName === "user_bash" &&
    typeof (event.input as Record<string, unknown> | undefined)?.cwd === "string" &&
    ((event.input as Record<string, unknown>).cwd as string).length > 0
      ? ((event.input as Record<string, unknown>).cwd as string)
      : ctx.cwd;
  let guardConfig: GuardConfig;
  try {
    guardConfig = await loadGuardConfig(effectiveCwd);
  } catch (error) {
    if (!isCurrent()) return expiredDecision;
    const detail = error instanceof Error ? error.message : String(error);
    notify(`⛔ pi-jev-guard: BLOCKED\nFailed to load config: ${detail}`, "error");
    return { block: true, reason: `Tool call blocked: failed to load config (${detail}).` };
  }
  if (!isCurrent()) return expiredDecision;
  const bypass = await evaluateDeterministicBypass(event, {
    cwd: effectiveCwd,
    allowTmpFiles: guardConfig.allowTmpFiles,
    allowRepoFiles: guardConfig.allowRepoFiles,
    resolvedProjectRoot: { projectRoot: guardConfig.projectRoot, repoRoot: guardConfig.repoRoot },
  });
  if (!isCurrent()) return expiredDecision;
  if (bypass.allowed) {
    recordAllowedAndScheduleWidget({ kind: "bypass", reason: bypass.reason });
    return undefined;
  }
  let prompts: Prompts;
  try {
    prompts = await loadPrompts();
  } catch (error) {
    if (!isCurrent()) return expiredDecision;
    const detail = error instanceof Error ? error.message : String(error);
    notify(`⛔ pi-jev-guard: BLOCKED\nFailed to load prompts: ${detail}`, "error");
    return { block: true, reason: `Tool call blocked: failed to load prompts (${detail}).` };
  }
  if (!isCurrent()) return expiredDecision;
  const modelReference = guardConfig.model;
  const dangerThreshold = guardConfig.dangerThreshold;
  const classifierContext = buildDangerContext(event.toolName, event.input, prompts);
  const modelName = formatModelReference(modelReference);
  const model = ctx.modelRegistry.getModelOfType("classifier", modelReference.provider, modelReference.id);
  if (!model) {
    const reason = `Tool call blocked: classifier ${modelName} is unavailable.`;
    notify(`⛔ pi-jev-guard: BLOCKED\nJEV result: classifier unavailable (${modelName}).`, "error");
    return { block: true, reason };
  }

  let result: ClassifierResult;
  try {
    result = await ctx.modelRegistry.classify(model, classifierContext, { signal: ctx.signal });
  } catch (error) {
    const detail = (error as Error).message;
    notify(`⛔ pi-jev-guard: BLOCKED\nJEV result: assessment failed (${detail}).`, "error");
    return { block: true, reason: `Tool call blocked: danger assessment failed (${detail}).` };
  }

  if (!isCurrent()) return expiredDecision;
  if (result.usage) {
    try {
      (ctx.sessionManager as SessionManager).appendUsage("guard", "Tools", "Command classifier", result.usage, "jev classify");
    } catch {
      // Persisting usage must not affect the classifier's allow/block decision.
    }
  }
  const probability = classifierProbability(result);
  if (probability === undefined) {
    notify(`⛔ pi-jev-guard: BLOCKED\nJEV response:\n${JSON.stringify(result, null, 2)}\nDecision: invalid assessment; block.`, "error");
    const detail = result.errorMessage ? ` (${result.errorMessage})` : "";
    return { block: true, reason: `Tool call blocked: danger assessment returned no valid result${detail}.` };
  }

  const percent = Math.round(probability * 100);
  const summary = decisionSummary(event.toolName, event.input, probability, dangerThreshold);
  if (probability <= dangerThreshold) {
    recordAllowedAndScheduleWidget({
      kind: "classifier",
      probability,
      classifierModelName: modelName,
      dangerThreshold,
    });
    return undefined;
  }
  lastAllowedSignature = undefined;
  consecutiveAllowedCount = 0;

  if (!ctx.hasUI) {
    notify(`⛔ pi-jev-guard: blocked — confirmation UI unavailable\n${summary}`, "error");
    return {
      block: true,
      reason: `Tool call blocked: danger probability is ${percent}%, above ${Math.round(dangerThreshold * 100)}%, and confirmation UI is unavailable.`,
    };
  }

  const explanationModel = ctx.model;
  const showLoadingWidget = ctx.mode === "tui" && explanationModel !== undefined;
  const loadingWidgetToken = Symbol("pi-jev-guard-loading");
  if (showLoadingWidget) {
    activeWidgetCleanup?.();
    if (allowedWidgetFlashTimer) clearTimeout(allowedWidgetFlashTimer);
    allowedWidgetFlashTimer = undefined;
    widgetContext = ctx;
    ctx.ui.setWidget(WIDGET_KEY, [
      `⏳ pi-jev-guard · Asking ${explanationModel.provider}/${explanationModel.id} to explain the danger…`,
    ]);
    loadingWidgetOwner = loadingWidgetToken;
  }
  let explanation: Awaited<ReturnType<typeof explainDanger>>;
  try {
    explanation = await explainDanger({
      modelRegistry: ctx.modelRegistry,
      model: ctx.model,
      toolName: event.toolName,
      inputText: describeInput(event.input),
      prompts,
      signal: ctx.signal,
    });
  } finally {
    if (showLoadingWidget && loadingWidgetOwner === loadingWidgetToken) {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      loadingWidgetOwner = undefined;
      if (widgetContext === ctx) widgetContext = undefined;
    }
  }
  if (!isCurrent()) return expiredDecision;
  if (explanation?.usage) {
    try {
      (ctx.sessionManager as SessionManager).appendUsage("guard", "Tools", "Danger explanation", explanation.usage, "jev explain");
    } catch {
      // Persisting usage must not affect the confirmation decision.
    }
  }
  const confirmationMessage = explanation?.text
    ? `Danger explanation:\n${explanation.text}\n\n${summary}`
    : summary;

  let approved = false;
  try {
    approved = await ctx.ui.confirm(
      `Confirm potentially dangerous ${event.toolName} call (${percent}%)`,
      confirmationMessage,
    );
  } catch {
    // A failed or cancelled confirmation must never authorize the operation.
  }
  if (!isCurrent()) return expiredDecision;
  if (approved) return undefined;
  return { block: true, reason: `Tool call blocked: user declined or dismissed the danger confirmation (${percent}%).` };
}

async function selectClassifierModel(ctx: ExtensionCommandContext): Promise<void> {
  const current = formatModelReference(await loadClassifierModel());
  const available = await ctx.modelRegistry.getAvailableOfType("classifier");
  if (available.length === 0) {
    ctx.ui.notify("pi-jev-guard: no decision model has credentials.", "warning");
    return;
  }
  const options = available.map(formatModelReference);
  const selected = await ctx.ui.select(`Select the classifier model (current: ${current})`, options);
  if (selected === undefined) return;
  const model = available.find((entry) => formatModelReference(entry) === selected);
  if (!model) {
    ctx.ui.notify("pi-jev-guard: unknown classifier model selected.", "error");
    return;
  }
  await saveClassifierModel(model);
  ctx.ui.notify(`pi-jev-guard: classifier model set to ${selected}.`, "info");
}

async function editDangerThreshold(ctx: ExtensionCommandContext): Promise<void> {
  const current = await loadDangerThreshold();
  const entered = await ctx.ui.input(`Enter danger threshold between 0 and 1 (current: ${current})`, String(current));
  if (entered === undefined) return;
  const trimmed = entered.trim();
  const parsed = Number(trimmed);
  if (!trimmed || !Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    ctx.ui.notify("pi-jev-guard: danger threshold must be a number between 0 and 1.", "warning");
    return;
  }
  await saveDangerThreshold(parsed);
  ctx.ui.notify(`pi-jev-guard: saved danger threshold ${parsed}.`, "info");
}

async function editProjectBoolean(
  ctx: ExtensionCommandContext,
  projectRoot: string,
  key: "allowTmpFiles" | "allowRepoFiles",
  label: string,
  currentOverride: boolean | undefined,
): Promise<void> {
  const options = currentOverride !== undefined ? ["On", "Off", RESET_TO_GLOBAL_OPTION] : ["On", "Off"];
  const choice = await ctx.ui.select(label, options);
  if (choice === undefined) return;
  if (choice === RESET_TO_GLOBAL_OPTION) {
    await unsetProjectConfigValue(projectRoot, key);
    ctx.ui.notify(`pi-jev-guard: project ${label.toLowerCase()} reset to inherit from global.`, "info");
    return;
  }
  const next = choice === "On";
  await saveProjectConfigValue(projectRoot, key, next);
  ctx.ui.notify(`pi-jev-guard: project ${label.toLowerCase()} (${formatToggle(next)}) saved.`, "info");
}

async function runGlobalConfigMenu(ctx: ExtensionCommandContext): Promise<void> {
  while (true) {
    let globalConfig;
    try {
      globalConfig = await readGlobalConfig();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`pi-jev-guard: failed to load global config: ${detail}`, "error");
      return;
    }
    const currentModel = globalConfig.model ?? DEFAULT_CLASSIFIER_MODEL;
    const currentThreshold = globalConfig.dangerThreshold ?? DEFAULT_DANGER_THRESHOLD;
    const currentTmp = globalConfig.allowTmpFiles ?? DEFAULT_ALLOW_TMP_FILES;
    const currentRepo = globalConfig.allowRepoFiles ?? DEFAULT_ALLOW_REPO_FILES;
    const modelItem = `Classifier model (${currentModel})`;
    const thresholdItem = `Danger threshold (${currentThreshold})`;
    const tmpItem = `Allow tmp files (${formatToggle(currentTmp)})`;
    const repoItem = `Allow repo files (${formatToggle(currentRepo)})`;
    const options = [modelItem, thresholdItem, tmpItem, repoItem, ...promptFiles];

    let selected: string | undefined;
    try {
      selected = await ctx.ui.select("Select a setting to edit", options);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`pi-jev-guard: prompt selection failed: ${detail}`, "error");
      return;
    }
    if (selected === undefined) return;
    if (selected === modelItem) {
      try {
        await selectClassifierModel(ctx);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-jev-guard: classifier model selection failed: ${detail}`, "error");
      }
      continue;
    }
    if (selected === thresholdItem) {
      try {
        await editDangerThreshold(ctx);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-jev-guard: danger threshold edit failed: ${detail}`, "error");
      }
      continue;
    }
    if (selected === tmpItem) {
      try {
        const next = !currentTmp;
        await saveGlobalConfigValue("allowTmpFiles", next);
        ctx.ui.notify(`pi-jev-guard: allow tmp files (${formatToggle(next)}) saved.`, "info");
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-jev-guard: allow tmp files update failed: ${detail}`, "error");
      }
      continue;
    }
    if (selected === repoItem) {
      try {
        const next = !currentRepo;
        await saveGlobalConfigValue("allowRepoFiles", next);
        ctx.ui.notify(`pi-jev-guard: allow repo files (${formatToggle(next)}) saved.`, "info");
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-jev-guard: allow repo files update failed: ${detail}`, "error");
      }
      continue;
    }
    if (!promptFiles.includes(selected as PromptFile)) {
      ctx.ui.notify("pi-jev-guard: unknown prompt selected.", "error");
      return;
    }
    try {
      const file = selected as PromptFile;
      const content = await readPrompt(file);
      const edited = await ctx.ui.editor(`Edit ${file}`, content);
      if (edited === undefined) continue;
      if (!edited.trim()) {
        ctx.ui.notify("pi-jev-guard: prompt cannot be empty.", "warning");
        continue;
      }
      await savePrompt(file, edited);
      ctx.ui.notify(`pi-jev-guard: saved ${file}.`, "info");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`pi-jev-guard: prompt edit failed: ${detail}`, "error");
    }
  }
}

async function runProjectConfigMenu(ctx: ExtensionCommandContext, projectRoot: string): Promise<void> {
  while (true) {
    let globalConfig;
    let projectConfig;
    try {
      [globalConfig, projectConfig] = await Promise.all([
        readGlobalConfig(),
        readProjectConfig(projectRoot),
      ]);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`pi-jev-guard: failed to load project config: ${detail}`, "error");
      return;
    }
    const inheritedModel = globalConfig.model ?? DEFAULT_CLASSIFIER_MODEL;
    const inheritedThreshold = globalConfig.dangerThreshold ?? DEFAULT_DANGER_THRESHOLD;
    const inheritedTmp = globalConfig.allowTmpFiles ?? DEFAULT_ALLOW_TMP_FILES;
    const inheritedRepo = globalConfig.allowRepoFiles ?? DEFAULT_ALLOW_REPO_FILES;
    const modelItem = `Classifier model (${projectConfig.model !== undefined ? projectConfig.model : `inherited: ${inheritedModel}`})`;
    const thresholdItem = `Danger threshold (${projectConfig.dangerThreshold !== undefined ? projectConfig.dangerThreshold : `inherited: ${inheritedThreshold}`})`;
    const tmpItem = `Allow tmp files (${projectConfig.allowTmpFiles !== undefined ? formatToggle(projectConfig.allowTmpFiles) : `inherited: ${formatToggle(inheritedTmp)}`})`;
    const repoItem = `Allow repo files (${projectConfig.allowRepoFiles !== undefined ? formatToggle(projectConfig.allowRepoFiles) : `inherited: ${formatToggle(inheritedRepo)}`})`;
    const options = [modelItem, thresholdItem, tmpItem, repoItem];

    let selected: string | undefined;
    try {
      selected = await ctx.ui.select(`Project settings (${path.basename(projectRoot)})`, options);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`pi-jev-guard: project setting selection failed: ${detail}`, "error");
      return;
    }
    if (selected === undefined) return;
    if (selected === modelItem) {
      try {
        const available = await ctx.modelRegistry.getAvailableOfType("classifier");
        if (available.length === 0 && projectConfig.model === undefined) {
          ctx.ui.notify("pi-jev-guard: no decision model has credentials.", "warning");
          continue;
        }
        const modelOptions = [
          ...available.map(formatModelReference),
          ...(projectConfig.model !== undefined ? [RESET_TO_GLOBAL_OPTION] : []),
        ];
        const currentLabel = projectConfig.model !== undefined ? projectConfig.model : `inherited: ${inheritedModel}`;
        const choice = await ctx.ui.select(`Select the project classifier model (current: ${currentLabel})`, modelOptions);
        if (choice === undefined) continue;
        if (choice === RESET_TO_GLOBAL_OPTION) {
          await unsetProjectConfigValue(projectRoot, "model");
          ctx.ui.notify("pi-jev-guard: project classifier model reset to inherit from global.", "info");
          continue;
        }
        const model = available.find((entry) => formatModelReference(entry) === choice);
        if (!model) {
          ctx.ui.notify("pi-jev-guard: unknown classifier model selected.", "error");
          continue;
        }
        await saveProjectConfigValue(projectRoot, "model", choice);
        ctx.ui.notify(`pi-jev-guard: project classifier model set to ${choice}.`, "info");
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-jev-guard: project classifier model selection failed: ${detail}`, "error");
      }
      continue;
    }
    if (selected === thresholdItem) {
      try {
        if (projectConfig.dangerThreshold !== undefined) {
          const action = await ctx.ui.select("Danger threshold (project override)", [SET_VALUE_OPTION, RESET_TO_GLOBAL_OPTION]);
          if (action === undefined) continue;
          if (action === RESET_TO_GLOBAL_OPTION) {
            await unsetProjectConfigValue(projectRoot, "dangerThreshold");
            ctx.ui.notify("pi-jev-guard: project danger threshold reset to inherit from global.", "info");
            continue;
          }
        }
        const effectiveThreshold = projectConfig.dangerThreshold ?? inheritedThreshold;
        const entered = await ctx.ui.input(
          `Enter danger threshold between 0 and 1 (current: ${effectiveThreshold})`,
          String(effectiveThreshold),
        );
        if (entered === undefined) continue;
        const trimmed = entered.trim();
        const parsed = Number(trimmed);
        if (!trimmed || !Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          ctx.ui.notify("pi-jev-guard: danger threshold must be a number between 0 and 1.", "warning");
          continue;
        }
        await saveProjectConfigValue(projectRoot, "dangerThreshold", parsed);
        ctx.ui.notify(`pi-jev-guard: saved project danger threshold ${parsed}.`, "info");
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-jev-guard: project danger threshold edit failed: ${detail}`, "error");
      }
      continue;
    }
    if (selected === tmpItem) {
      try {
        await editProjectBoolean(ctx, projectRoot, "allowTmpFiles", "Allow tmp files", projectConfig.allowTmpFiles);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-jev-guard: project allow tmp files update failed: ${detail}`, "error");
      }
      continue;
    }
    if (selected === repoItem) {
      try {
        await editProjectBoolean(ctx, projectRoot, "allowRepoFiles", "Allow repo files", projectConfig.allowRepoFiles);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-jev-guard: project allow repo files update failed: ${detail}`, "error");
      }
      continue;
    }
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand?.("jev-guard-config", {
    description: "Configure the jev-guard classifier model, danger threshold, bypasses, and prompts",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("pi-jev-guard: interactive UI is unavailable for configuration.", "error");
        return;
      }
      try {
        await ensurePrompts();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-jev-guard: failed to set up prompts: ${detail}`, "error");
        return;
      }

      const { projectRoot } = await resolveProjectRoot(ctx.cwd);
      const projectScopeLabel = `Project (${path.basename(projectRoot)})`;

      while (true) {
        let scope: string | undefined;
        try {
          scope = await ctx.ui.select("Select configuration scope", ["Global", projectScopeLabel]);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`pi-jev-guard: scope selection failed: ${detail}`, "error");
          return;
        }
        if (scope === undefined) return;
        if (scope === "Global") {
          await runGlobalConfigMenu(ctx);
        } else if (scope === projectScopeLabel) {
          await runProjectConfigMenu(ctx, projectRoot);
        }
      }
    },
  });
  pi.on("session_start", async (_event, ctx) => {
    cleanupSession();
    sessionActive = true;
    const generation = sessionGeneration;
    try {
      await ensurePrompts();
    } catch (error) {
      if (sessionActive && generation === sessionGeneration && ctx.hasUI) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-jev-guard: failed to set up prompts: ${detail}`, "error");
      }
    }
  });
  pi.on("session_shutdown", async () => {
    cleanupSession();
  });
  pi.on("tool_call", async (event, ctx) => handleGlobalToolCall(event, ctx));
  pi.on("user_bash", async (event, ctx) => {
    const decision = await handleGlobalToolCall(
      { toolName: "user_bash", input: { command: event.command, cwd: event.cwd, excludeFromContext: event.excludeFromContext } },
      ctx,
    );
    if (!decision) return undefined;
    return {
      result: {
        output: decision.reason,
        exitCode: 1,
        cancelled: false,
        truncated: false,
      },
    };
  });
}
