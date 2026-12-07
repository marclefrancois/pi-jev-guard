import { describe, expect, it, vi } from "vitest";
import {
  FORRA_PREDICT_API,
  FORRA_SYSTEM_ONE_PROVIDER,
  FORRA_UNCONFIGURED_BASE_URL,
  classifyWithForraPredict,
  createForraSystemOneProvider,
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

function authContext(values: Record<string, string> = {}) {
  return { env: vi.fn(async (name: string) => values[name]) };
}

function authInput(credential?: unknown, values: Record<string, string> = {}) {
  return {
    ctx: authContext(values),
    credential,
    signal: new AbortController().signal,
  } as any;
}

function loginInteraction(responses: string[]) {
  const prompt = vi.fn(async (_promptOptions: { type: string; message: string }) => {
    const response = responses.shift();
    if (response === undefined) throw new Error("No prompt response configured");
    return response;
  });
  return { interaction: { prompt, notify: vi.fn() } as any, prompt };
}

describe("Forra System One API-key auth", () => {
  it("prompts for the tenant URL as text, then the token as a secret", async () => {
    const provider = createForraSystemOneProvider();
    const { interaction, prompt } = loginInteraction(["https://tenant.forra.example", "secret-token"]);

    await expect(provider.auth.apiKey!.login!(interaction)).resolves.toEqual({
      type: "api_key",
      key: "secret-token",
      env: { FORRA_SYSTEM_ONE_BASE_URL: "https://tenant.forra.example" },
    });
    expect(prompt.mock.calls.map(([promptOptions]) => promptOptions.type)).toEqual(["text", "secret"]);
    expect(prompt.mock.calls[0][0].message).toMatch(/tenant|URL/i);
    expect(prompt.mock.calls[1][0].message).toMatch(/token|API key/i);
  });

  it("trims whitespace and removes all trailing slashes from the tenant URL", async () => {
    const provider = createForraSystemOneProvider();
    const { interaction } = loginInteraction(["  https://tenant.forra.example/path///  ", "secret-token"]);

    await expect(provider.auth.apiKey!.login!(interaction)).resolves.toMatchObject({
      env: { FORRA_SYSTEM_ONE_BASE_URL: "https://tenant.forra.example/path" },
    });
  });

  it.each([
    ["an invalid URL", "not a URL"],
    ["a non-HTTP protocol", "ftp://tenant.forra.example"],
  ])("rejects %s with a clear validation error", async (_description, url) => {
    const provider = createForraSystemOneProvider();
    const { interaction } = loginInteraction([url, "secret-token"]);

    await expect(provider.auth.apiKey!.login!(interaction)).rejects.toThrow(/URL|http|https/i);
  });

  it("rejects an empty or whitespace-only token", async () => {
    const provider = createForraSystemOneProvider();
    const { interaction } = loginInteraction(["https://tenant.forra.example", " \t "]);

    await expect(provider.auth.apiKey!.login!(interaction)).rejects.toThrow(/token|API key/i);
  });

  it("resolves a complete credential to its API key and tenant System One base URL", async () => {
    const provider = createForraSystemOneProvider();
    const input = authInput({
      type: "api_key",
      key: "secret-token",
      env: { FORRA_SYSTEM_ONE_BASE_URL: "https://tenant.forra.example/" },
    });

    await expect(provider.auth.apiKey!.resolve(input)).resolves.toMatchObject({
      auth: { apiKey: "secret-token", baseUrl: "https://tenant.forra.example/api/system-one" },
    });
  });

  it("uses the environment tenant URL when an existing credential has no env values", async () => {
    const provider = createForraSystemOneProvider();
    const input = authInput(
      { type: "api_key", key: "existing-token" },
      { FORRA_SYSTEM_ONE_BASE_URL: "https://tenant.forra.example" },
    );

    await expect(provider.auth.apiKey!.resolve(input)).resolves.toMatchObject({
      auth: { apiKey: "existing-token", baseUrl: "https://tenant.forra.example/api/system-one" },
    });
  });

  it("resolves the key and tenant URL from environment variables without a credential", async () => {
    const provider = createForraSystemOneProvider();
    const input = authInput(undefined, {
      FORRA_SYSTEM_ONE_API_KEY: "environment-token",
      FORRA_SYSTEM_ONE_BASE_URL: "https://tenant.forra.example",
    });

    await expect(provider.auth.apiKey!.resolve(input)).resolves.toMatchObject({
      auth: { apiKey: "environment-token", baseUrl: "https://tenant.forra.example/api/system-one" },
    });
  });

  it.each([
    ["the API key", { FORRA_SYSTEM_ONE_BASE_URL: "https://tenant.forra.example" }],
    ["the tenant URL", { FORRA_SYSTEM_ONE_API_KEY: "environment-token" }],
    ["both values", {}],
  ])("returns undefined when %s is missing", async (_missing, values) => {
    const provider = createForraSystemOneProvider();

    await expect(provider.auth.apiKey!.resolve(authInput(undefined, values))).resolves.toBeUndefined();
  });

  it("checks the same credential and environment availability as resolve without exposing the key", async () => {
    const provider = createForraSystemOneProvider();
    const cases = [
      authInput({
        type: "api_key",
        key: "do-not-expose-this-key",
        env: { FORRA_SYSTEM_ONE_BASE_URL: "https://tenant.forra.example" },
      }),
      authInput(
        { type: "api_key", key: "do-not-expose-this-key" },
        { FORRA_SYSTEM_ONE_BASE_URL: "https://tenant.forra.example" },
      ),
      authInput(undefined, {
        FORRA_SYSTEM_ONE_API_KEY: "do-not-expose-this-key",
        FORRA_SYSTEM_ONE_BASE_URL: "https://tenant.forra.example",
      }),
      authInput({ type: "api_key", key: "do-not-expose-this-key" }),
    ];

    for (const input of cases) {
      const [checked, resolved] = await Promise.all([
        provider.auth.apiKey!.check!(input),
        provider.auth.apiKey!.resolve(input),
      ]);
      expect(checked?.type).toBe(resolved ? "api_key" : undefined);
      expect(String(JSON.stringify(checked ?? null))).not.toContain("do-not-expose-this-key");
    }
  });
});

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

  it("returns a clear configuration error without fetching for the unconfigured base URL sentinel", async () => {
    expect(FORRA_UNCONFIGURED_BASE_URL).toBeTypeOf("string");
    const { fetch, requests } = recordingFetch(jsonResponse(200, {}));
    const unconfiguredModel = { ...model, baseUrl: FORRA_UNCONFIGURED_BASE_URL! };

    const result = await classifyWithForraPredict(unconfiguredModel, context, { apiKey: "secret-token", fetch });

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("Forra System One is not configured: run /login");
    expect(requests).toHaveLength(0);
  });

  it("provides a tenant-independent provider with the Forra classifier implementation", async () => {
    const provider = createForraSystemOneProvider();
    const models = provider.getAllModels();

    expect(FORRA_UNCONFIGURED_BASE_URL).toBeTypeOf("string");
    expect(provider.id).toBe(FORRA_SYSTEM_ONE_PROVIDER);
    expect(models).toEqual([
      expect.objectContaining({ type: "classifier", id: "jev-latest", api: FORRA_PREDICT_API, input: ["text"] }),
    ]);
    expect(provider.classify).toBeTypeOf("function");
    expect(models[0].baseUrl).toBe(FORRA_UNCONFIGURED_BASE_URL);
    expect([provider.baseUrl, ...models.map((entry) => entry.baseUrl)].join(" ")).not.toMatch(/mirego/i);

    const { fetch, requests } = recordingFetch(jsonResponse(200, {
      answers: { dangerous: { type: "noul", noul: 0.7 } },
    }));
    await expect(provider.classify!({ ...models[0], baseUrl: "https://tenant.forra.example/api/system-one" } as any, context, { apiKey: "secret-token", fetch })).resolves.toMatchObject({
      stopReason: "stop",
      answers: { dangerous: { type: "bool", probability: 0.7 } },
    });
    expect(requests[0].url).toBe("https://tenant.forra.example/api/system-one/predict");
  });
});
