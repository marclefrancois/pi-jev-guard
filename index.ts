import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import { matchesKey } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext, SessionManager, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  formatModelReference,
  loadClassifierModel,
  loadDangerThreshold,
  saveClassifierModel,
  saveDangerThreshold,
  type ClassifierModelReference,
} from "./model-config.ts";
import { ensurePrompts, loadPrompts, promptFiles, readPrompt, savePrompt, type PromptFile, type Prompts } from "./prompt-config.ts";

const CLASSIFIER_MODEL_MENU_ITEM = "Classifier model";
const DANGER_THRESHOLD_MENU_ITEM = "Danger threshold";
const WIDGET_KEY = "pi-jev-guard";
const CTRL_G_REPEAT_DELAY_MS = 300;
const ALLOWED_WIDGET_FLASH_MS = 100;
let activeWidgetCleanup: (() => void) | undefined;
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
  const showAllowedWidget = (
    toolName: string,
    input: Record<string, unknown>,
    probability: number,
    count: number,
    classifierModelName: string,
    dangerThreshold: number,
  ) => {
    if (!isCurrent() || ctx.mode !== "tui") return;
    activeWidgetCleanup?.();
    widgetContext = ctx;
    let expanded = false;
    let closed = false;
    let repeatTimer: ReturnType<typeof setTimeout> | undefined;
    let repeatKey: string | undefined;
    const inputText = describeInput(input);
    const percent = Math.round(probability * 100);
    const score = `${percent}% (${probability})`;
    const thresholdSummary = formatThreshold(dangerThreshold);
    const render = () => {
      if (closed || !isCurrent()) return;
      const countSummary = count > 1 ? ` · ×${count} consecutive` : "";
      const summary = `✅ pi-jev-guard · Allowed${countSummary} · ${toolName} · danger ${score} ≤ ${thresholdSummary} · Ctrl+Shift+G expand/collapse`;
      ctx.ui.setWidget(WIDGET_KEY, expanded
        ? [summary, `Allowed: danger score is at or below ${thresholdSummary} threshold.`, `Tool: ${toolName}`, `Classifier model: ${classifierModelName}`, "Input:", ...inputText.split("\n")]
        : [summary]);
    };
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (repeatTimer) clearTimeout(repeatTimer);
      repeatTimer = undefined;
      repeatKey = undefined;
      unsubscribe();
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
  let modelReference: ClassifierModelReference;
  let dangerThreshold: number;
  try {
    modelReference = await loadClassifierModel();
    dangerThreshold = await loadDangerThreshold();
  } catch (error) {
    if (!isCurrent()) return expiredDecision;
    const detail = error instanceof Error ? error.message : String(error);
    notify(`⛔ pi-jev-guard: BLOCKED\nFailed to load config: ${detail}`, "error");
    return { block: true, reason: `Tool call blocked: failed to load config (${detail}).` };
  }
  if (!isCurrent()) return expiredDecision;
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
    const signature = event.toolName === "bash" || event.toolName === "user_bash"
      ? `command:${String((event.input as Record<string, unknown>).command ?? "")}`
      : `${event.toolName}:${describeInput(event.input)}`;
    consecutiveAllowedCount = signature === lastAllowedSignature ? consecutiveAllowedCount + 1 : 1;
    lastAllowedSignature = signature;

    if (ctx.mode === "tui") {
      activeWidgetCleanup?.();
      if (allowedWidgetFlashTimer) clearTimeout(allowedWidgetFlashTimer);
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      widgetContext = ctx;
      const count = consecutiveAllowedCount;
      const timer = setTimeout(() => {
        if (!isCurrent() || allowedWidgetFlashTimer !== timer) return;
        allowedWidgetFlashTimer = undefined;
        showAllowedWidget(event.toolName, event.input, probability, count, modelName, dangerThreshold);
      }, ALLOWED_WIDGET_FLASH_MS);
      allowedWidgetFlashTimer = timer;
    }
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

  let approved = false;
  try {
    approved = await ctx.ui.confirm(
      `Confirm potentially dangerous ${event.toolName} call (${percent}%)`,
      summary,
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

export default function (pi: ExtensionAPI) {
  pi.registerCommand?.("jev-guard-config", {
    description: "Configure the jev-guard classifier model, danger threshold, and prompts",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("pi-jev-guard: interactive UI is unavailable for prompt editing.", "error");
        return;
      }
      try {
        await ensurePrompts();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`pi-jev-guard: failed to set up prompts: ${detail}`, "error");
        return;
      }

      while (true) {
        let selected: string | undefined;
        try {
          selected = await ctx.ui.select("Select a setting to edit", [CLASSIFIER_MODEL_MENU_ITEM, DANGER_THRESHOLD_MENU_ITEM, ...promptFiles]);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`pi-jev-guard: prompt selection failed: ${detail}`, "error");
          return;
        }
        if (selected === undefined) return;
        if (selected === CLASSIFIER_MODEL_MENU_ITEM) {
          try {
            await selectClassifierModel(ctx);
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`pi-jev-guard: classifier model selection failed: ${detail}`, "error");
          }
          continue;
        }
        if (selected === DANGER_THRESHOLD_MENU_ITEM) {
          try {
            await editDangerThreshold(ctx);
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`pi-jev-guard: danger threshold edit failed: ${detail}`, "error");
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
