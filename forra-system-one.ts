import type {
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierOptions,
  ClassifierResult,
  Usage,
} from "@earendil-works/pi-ai";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";

// Temporary adapter: Forra serves System One at /api/system-one/predict, while Pi's built-in
// typesafe-system-one API always posts to {baseUrl}/systemone. Delete this module when Forra
// serves the /api/system-one/systemone alias and models.json can declare the provider instead.
export const FORRA_SYSTEM_ONE_PROVIDER = "forra-system-one";
export const FORRA_PREDICT_API = "forra-system-one-predict";
const FORRA_SYSTEM_ONE_BASE_URL = "https://interne.scout.mirego.com/api/system-one";
const LABEL = "Forra System One";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function parseUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) return undefined;
  const input = tokenCount(value.input_tokens);
  const output = tokenCount(value.output_tokens);
  // Forra reports the billed cost directly and prices System One on input tokens only.
  const cost = tokenCount(value.cost);
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
  };
}

function wireQuestions(context: ClassifierContext): Record<string, unknown> {
  return Object.fromEntries(Object.entries(context.questions).map(([id, question]) => {
    if (question.type !== "bool") throw new Error(`${LABEL} adapter supports only bool questions, got ${question.type} for ${id}`);
    return [id, { ...question, type: "noul" }];
  }));
}

function parseAnswers(value: unknown, context: ClassifierContext): ClassifierResult["answers"] {
  if (!isRecord(value)) throw new Error(`${LABEL} returned no answers`);
  return Object.fromEntries(Object.keys(context.questions).map((id) => {
    const answer = value[id];
    if (!isRecord(answer) || answer.type !== "noul" || typeof answer.noul !== "number" || !Number.isFinite(answer.noul)) {
      throw new Error(`${LABEL} did not return a bool answer for ${id}`);
    }
    return [id, { type: "bool", probability: answer.noul }];
  }));
}

function requestHeaders(apiKey: string, optionHeaders: ClassifierOptions["headers"]): Record<string, string> {
  const headers: Record<string, string> = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
  for (const [name, value] of Object.entries(optionHeaders ?? {})) {
    if (value === null) delete headers[name.toLowerCase()];
    else headers[name.toLowerCase()] = value;
  }
  return headers;
}

function errorDetail(status: number, body: unknown): string {
  const message = isRecord(body) && typeof body.error === "string" ? body.error : JSON.stringify(body);
  return `${LABEL} returned ${status}: ${message}`;
}

export async function classifyWithForraPredict(
  model: ClassifierModel<ClassifierApi>,
  context: ClassifierContext,
  options?: ClassifierOptions,
): Promise<ClassifierResult> {
  const result: ClassifierResult = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    answers: {},
    stopReason: "stop",
    timestamp: Date.now(),
  };
  try {
    if (!options?.apiKey) throw new Error(`No API key for provider: ${model.provider}`);
    const questions = wireQuestions(context);
    const fetchFunction = options.fetch ?? globalThis.fetch;
    const response = await fetchFunction(new URL("predict", `${model.baseUrl.replace(/\/+$/u, "")}/`), {
      method: "POST",
      headers: requestHeaders(options.apiKey, options.headers),
      body: JSON.stringify({ model: model.id, state: context.state, questions }),
      signal: options.signal,
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) throw new Error(errorDetail(response.status, body));
    if (!isRecord(body)) throw new Error(`${LABEL} returned an unexpected response`);
    // Set before parsing answers: a request with malformed answers was still billed.
    result.usage = parseUsage(body.usage);
    result.answers = parseAnswers(body.answers, context);
    return result;
  } catch (error) {
    result.answers = {};
    result.stopReason = options?.signal?.aborted ? "aborted" : "error";
    result.errorMessage = error instanceof Error ? error.message : String(error);
    return result;
  }
}

export function forraSystemOneProviderConfig(): ProviderConfig {
  return {
    name: "Forra System One",
    baseUrl: FORRA_SYSTEM_ONE_BASE_URL,
    models: [
      {
        type: "classifier",
        id: "jev-latest",
        name: "Jev (Forra)",
        api: FORRA_PREDICT_API,
        input: ["text"],
        cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 64000,
      },
    ],
    classifiers: {
      [FORRA_PREDICT_API]: { classify: classifyWithForraPredict },
    },
  };
}
