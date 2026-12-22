import {
  contentText,
  type Api,
  type AssistantMessage,
  type Model,
  type Usage,
} from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { Prompts } from "./prompt-config.ts";

export const EXPLANATION_TIMEOUT_MS = 15_000;

export function buildExplanationPrompt(toolName: string, inputText: string, prompts: Prompts): string {
  return `Check, I asked this to JEV: ${prompts.instructions}
yes is ${prompts.dangerousTrue}
no is ${prompts.dangerousFalse}

and then JEV said yes, it is dangerous, for the following command:
Tool: ${toolName}
${inputText}

Explain what is dangerous in this command.`;
}

export function explanationTextFromMessage(message: AssistantMessage): string | undefined {
  if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
  const text = contentText(message.content).trim();
  return text ? text : undefined;
}

export async function explainDanger(options: {
  modelRegistry: Pick<ModelRegistry, "streamSimple" | "hasConfiguredAuth">;
  model: Model<Api> | undefined;
  toolName: string;
  inputText: string;
  prompts: Prompts;
  signal?: AbortSignal;
}): Promise<{ text: string; usage?: Usage } | undefined> {
  try {
    const { modelRegistry, model, toolName, inputText, prompts, signal } = options;
    if (!model) return undefined;
    if (!modelRegistry.hasConfiguredAuth(model)) return undefined;
    const prompt = buildExplanationPrompt(toolName, inputText, prompts);
    const timeoutSignal = AbortSignal.timeout(EXPLANATION_TIMEOUT_MS);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const message = await modelRegistry
      .streamSimple(
        model,
        { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
        { reasoning: "low", signal: combinedSignal, timeoutMs: EXPLANATION_TIMEOUT_MS },
      )
      .result();
    const text = explanationTextFromMessage(message);
    if (!text) return undefined;
    return { text, usage: message.usage };
  } catch {
    return undefined;
  }
}
