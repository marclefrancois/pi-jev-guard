import { describe, expect, it } from "vitest";
import {
  FORRA_PREDICT_API,
  FORRA_SYSTEM_ONE_PROVIDER,
  classifyWithForraPredict,
  forraSystemOneProviderConfig,
} from "../forra-system-one.ts";

const model = {
  type: "classifier",
  id: "jev-latest",
  name: "Jev (Forra)",
  api: FORRA_PREDICT_API,
  provider: FORRA_SYSTEM_ONE_PROVIDER,
  baseUrl: "https://forra.example/api/system-one",
  input: ["text"],
  cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 64000,
} as any;

const context = {
  state: { toolName: "bash", input: "rm -rf /" },
  questions: {
    dangerous: { type: "bool", instructions: "Is it dangerous?", criteria: { true: "yes", false: "no" } },
  },
} as any;

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function recordingFetch(response: Response) {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init: init ?? {} });
    return response;
  };
  return { fetch, requests };
}

describe("Forra System One predict classifier", () => {
  it("posts the bool question as noul to /predict and returns the probability and reported cost", async () => {
    const { fetch, requests } = recordingFetch(jsonResponse(200, {
      model: "jev-1.14.0",
      answers: { dangerous: { type: "noul", noul: 0.98 } },
      usage: { input_tokens: 508, output_tokens: 22, cost: 0.000021336 },
    }));

    const result = await classifyWithForraPredict(model, context, { apiKey: "secret-token", fetch });

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://forra.example/api/system-one/predict");
    expect(requests[0].init.method).toBe("POST");
    expect(new Headers(requests[0].init.headers).get("authorization")).toBe("Bearer secret-token");
    expect(JSON.parse(String(requests[0].init.body))).toEqual({
      model: "jev-latest",
      state: context.state,
      questions: {
        dangerous: { type: "noul", instructions: "Is it dangerous?", criteria: { true: "yes", false: "no" } },
      },
    });
    expect(result).toMatchObject({
      provider: FORRA_SYSTEM_ONE_PROVIDER,
      model: "jev-latest",
      stopReason: "stop",
      answers: { dangerous: { type: "bool", probability: 0.98 } },
      usage: { input: 508, output: 22, totalTokens: 530, cost: { total: 0.000021336 } },
    });
  });

  it("returns an error result with the Forra message when the request fails", async () => {
    const { fetch } = recordingFetch(jsonResponse(400, {
      error: "Token does not have the right to access this API resource: POST /api/system-one/predict",
    }));

    const result = await classifyWithForraPredict(model, context, { apiKey: "secret-token", fetch });

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("400");
    expect(result.errorMessage).toContain("Token does not have the right");
    expect(result.answers).toEqual({});
  });

  it("returns an error result when an answer is missing or not a noul probability", async () => {
    const { fetch } = recordingFetch(jsonResponse(200, {
      answers: { dangerous: { type: "choice", choice: "yes" } },
      usage: { input_tokens: 1, output_tokens: 1, cost: 0 },
    }));

    const result = await classifyWithForraPredict(model, context, { apiKey: "secret-token", fetch });

    expect(result.stopReason).toBe("error");
    expect(result.answers).toEqual({});
  });

  it("returns an aborted result when the request is cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return jsonResponse(200, {});
    };

    const result = await classifyWithForraPredict(model, context, { apiKey: "secret-token", fetch, signal: controller.signal });

    expect(result.stopReason).toBe("aborted");
  });

  it("returns an error result without a request when no API key is resolved", async () => {
    const { fetch, requests } = recordingFetch(jsonResponse(200, {}));

    const result = await classifyWithForraPredict(model, context, { fetch });

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toMatch(/API key/i);
    expect(requests).toHaveLength(0);
  });

  it("returns an error result without a request for question types other than bool", async () => {
    const { fetch, requests } = recordingFetch(jsonResponse(200, {}));
    const choiceContext = {
      state: {},
      questions: { kind: { type: "choice", instructions: "Pick", criteria: { a: "A", b: "B" } } },
    } as any;

    const result = await classifyWithForraPredict(model, choiceContext, { apiKey: "secret-token", fetch });

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toMatch(/bool/i);
    expect(requests).toHaveLength(0);
  });

  it("declares the Forra jev-latest classifier model backed by the predict implementation", () => {
    const config = forraSystemOneProviderConfig();

    expect(config.baseUrl).toBe("https://interne.scout.mirego.com/api/system-one");
    expect(config.models).toEqual([
      expect.objectContaining({ type: "classifier", id: "jev-latest", api: FORRA_PREDICT_API, input: ["text"] }),
    ]);
    expect(config.classifiers?.[FORRA_PREDICT_API]?.classify).toBe(classifyWithForraPredict);
  });
});
