import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const renameMockControl = vi.hoisted(() => ({ rejectNext: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (renameMockControl.rejectNext) {
        renameMockControl.rejectNext = false;
        throw new Error("simulated save failure");
      }
      return actual.rename(...args);
    },
  };
});

vi.mock("@earendil-works/pi-tui", () => ({
  matchesKey: (input: unknown, key: string) => input === key,
}));

import extension, { buildDangerContext, handleGlobalToolCall } from "../index.ts";
import {
  EXPLANATION_TIMEOUT_MS,
  buildExplanationPrompt,
  explanationTextFromMessage,
  explainDanger,
} from "../explanation.ts";

function classifierResult(probability: number, extra: Record<string, unknown> = {}) {
  return {
    stopReason: "stop",
    answers: { dangerous: { type: "bool", probability } },
    ...extra,
  } as any;
}

const chatModel = { provider: "openai", id: "gpt-test", api: "openai-completions" } as any;

const defaultExplanationUsage = {
  input: 12,
  output: 6,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 18,
  cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
};

function assistantMessage(text: string, extra: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "openai",
    model: "gpt-test",
    usage: defaultExplanationUsage,
    stopReason: "stop",
    timestamp: 1_700_000_000_000,
    ...extra,
  } as any;
}

function assistantMessageWithContent(content: any[], extra: Record<string, unknown> = {}) {
  return assistantMessage("unused", { content, ...extra });
}

function currentPrompts() {
  return {
    instructions: bundledPrompts[promptFiles[0]],
    dangerousTrue: bundledPrompts[promptFiles[1]],
    dangerousFalse: bundledPrompts[promptFiles[2]],
  };
}

function expectedConfirmationSummary(
  toolName: string,
  input: Record<string, unknown>,
  probability: number,
  threshold: number,
): string {
  const percent = Math.round(probability * 100);
  return `Confirmation required: danger score ${percent}% (${probability}) exceeds ${Math.round(threshold * 100)}% (${threshold.toFixed(2)}) threshold.\nTool: ${toolName}\nInput:\n${JSON.stringify(input, null, 2)}`;
}

function setup(options: {
  result?: any;
  model?: unknown;
  chatModel?: unknown;
  complete?: (...args: any[]) => any;
  hasConfiguredAuth?: (model: any) => boolean;
  classifyError?: Error;
  hasUI?: boolean;
  mode?: string;
  availableClassifiers?: { provider: string; id: string }[];
  approved?: boolean;
  select?: (title: string, options: string[]) => string | undefined | Promise<string | undefined>;
  editor?: (title: string, prefill: string) => string | undefined | Promise<string | undefined>;
  input?: (...args: any[]) => string | undefined | Promise<string | undefined>;
  cwd?: string;
  scope?: "Global" | "Project";
  cancelScope?: boolean;
} = {}) {
  const model = options.model === undefined ? { provider: "typesafe", id: "jev-latest" } : options.model;
  const classifyCalls: any[] = [];
  const completeCalls: any[] = [];
  const hasConfiguredAuthCalls: any[] = [];
  const confirms: any[] = [];
  const notifications: any[] = [];
  const widgets: any[] = [];
  const terminalInputHandlers: ((input: any) => unknown)[] = [];
  const unsubscribeTerminalInput: any[] = [];
  const cwd = options.cwd ?? mkdtempSync(path.join(temporaryRoot, "cwd-"));
  let scopeSelections = 0;
  const scopePrompts: [string, string[]][] = [];
  const selectSetting = options.select ?? (async () => undefined);
  const select = async (title: string, menuOptions: string[]) => {
    if (menuOptions[0] === "Global" && menuOptions[1]?.startsWith("Project (")) {
      scopePrompts.push([title, menuOptions]);
      scopeSelections++;
      if (options.cancelScope) return undefined;
      return scopeSelections === 1
        ? options.scope === "Project" ? menuOptions[1] : "Global"
        : undefined;
    }
    const selected = await selectSetting(title, menuOptions);
    if (selected === undefined) return undefined;
    const dynamicMatch = menuOptions.find((item) => item === selected || item.startsWith(`${selected} (`));
    return dynamicMatch ?? selected;
  };
  const ctx = {
    cwd,
    ...(options.chatModel !== undefined ? { model: options.chatModel } : {}),
    modelRegistry: {
      getModelOfType: (...args: any[]) => (classifyCalls.push({ lookup: args }), model),
      getAvailableOfType: async (type: string) => (type === "classifier" ? options.availableClassifiers ?? [] : []),
      hasConfiguredAuth: (targetModel: any) => {
        hasConfiguredAuthCalls.push(targetModel);
        return options.hasConfiguredAuth ? options.hasConfiguredAuth(targetModel) : true;
      },
      streamSimple: (...args: any[]) => ({
        result: async () => {
          completeCalls.push(args);
          if (options.complete) return options.complete(...args);
          return assistantMessage("This command deletes files and directories.");
        },
      }),
      classify: async (...args: any[]) => {
        classifyCalls.push({ classify: args });
        if (options.classifyError) throw options.classifyError;
        return options.result ?? classifierResult(0.1);
      },
    },
    signal: new AbortController().signal,
    sessionManager: { appendUsage: vi.fn() },
    hasUI: options.hasUI ?? true,
    mode: options.mode ?? "tui",
    ui: {
      confirm: async (...args: any[]) => (confirms.push(args), options.approved ?? false),
      notify: (...args: any[]) => notifications.push(args),
      select,
      editor: options.editor ?? (async () => undefined),
      input: options.input ?? (async () => undefined),
      setWidget: (...args: any[]) => widgets.push(args),
      onTerminalInput: (handler: (input: any) => unknown) => {
        terminalInputHandlers.push(handler);
        const unsubscribe = () => unsubscribeTerminalInput.push(handler);
        return unsubscribe;
      },
    },
  } as any;
  return { ctx, classifyCalls, completeCalls, hasConfiguredAuthCalls, confirms, notifications, widgets, terminalInputHandlers, unsubscribeTerminalInput, scopePrompts };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function lifecycleGuard() {
  // Isolate the guard's module-owned resources from the direct-call tests.
  vi.resetModules();
  const { default: register } = await import("../index.ts");
  const handlers = new Map<string, (event: any, ctx: any) => unknown>();
  register({
    on: (name: string, handler: (event: any, ctx: any) => unknown) => handlers.set(name, handler),
    registerTool: () => {},
  } as any);
  // Like Pi's event dispatcher, an event with no subscriber does nothing.
  return async (name: string, ctx: any, event: any = {}) => handlers.get(name)?.(event, ctx);
}

const safeCall = { toolName: "bash", input: { command: "git status" } };
const dangerousCall = { toolName: "bash", input: { command: "rm -rf /tmp/guard-example" } };
const promptFiles = ["dangerous-instructions.md", "dangerous-true.md", "dangerous-false.md"] as const;
const rawBundledPrompts = Object.fromEntries(promptFiles.map((file) => [
  file,
  readFileSync(new URL(`../prompts/${file}`, import.meta.url), "utf8"),
]));
const bundledPrompts = Object.fromEntries(promptFiles.map((file) => [
  file,
  rawBundledPrompts[file].replace(/\r?\n$/, ""),
]));
let temporaryRoot: string;
let agentDir: string;
let previousAgentDir: string | undefined;

beforeEach(() => {
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  temporaryRoot = mkdtempSync(path.join(os.tmpdir(), "pi-jev-guard-test-"));
  pointAtFreshAgentDir();
  const directory = configuredPromptDir();
  mkdirSync(directory, { recursive: true });
  for (const file of promptFiles) writeFileSync(path.join(directory, file), bundledPrompts[file]);
});
afterEach(() => {
  renameMockControl.rejectNext = false;
  vi.restoreAllMocks();
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(temporaryRoot, { recursive: true, force: true });
});

function pointAtFreshAgentDir() {
  agentDir = path.join(temporaryRoot, `agent-${Math.random().toString(16).slice(2)}`);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  return agentDir;
}

function configuredPromptDir() {
  return path.join(agentDir, "jev-guard");
}

function createGitProject(name = "project") {
  const projectRoot = path.join(temporaryRoot, `${name}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(projectRoot, { recursive: true });
  execFileSync("git", ["init", "--quiet", projectRoot]);
  return projectRoot;
}

describe("prompt configuration", () => {
  beforeEach(() => {
    pointAtFreshAgentDir();
    const directory = configuredPromptDir();
    mkdirSync(directory, { recursive: true });
    for (const file of promptFiles) writeFileSync(path.join(directory, file), bundledPrompts[file]);
  });

  async function registerWithCommands() {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    const commands = new Map<string, any>();
    extension({
      on: (name: string, handler: (event: any, ctx: any) => Promise<unknown>) => handlers.set(name, handler),
      registerTool: () => {},
      registerCommand: (name: string, command: any) => commands.set(name, command),
    } as any);
    return { handlers, commands };
  }

  it("creates all three bundled prompt files at session start", async () => {
    pointAtFreshAgentDir();
    const { handlers } = await registerWithCommands();
    await handlers.get("session_start")!({}, setup().ctx);

    for (const file of promptFiles) {
      expect(readFileSync(path.join(configuredPromptDir(), file), "utf8")).toBe(rawBundledPrompts[file]);
    }
  });

  it("copies defaults only to missing prompt files and preserves existing content", async () => {
    pointAtFreshAgentDir();
    const directory = configuredPromptDir();
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, promptFiles[0]), "custom instructions\n");
    const { handlers } = await registerWithCommands();
    await handlers.get("session_start")!({}, setup().ctx);

    expect(readFileSync(path.join(directory, promptFiles[0]), "utf8")).toBe("custom instructions\n");
    for (const file of promptFiles.slice(1)) {
      expect(readFileSync(path.join(directory, file), "utf8")).toBe(rawBundledPrompts[file]);
    }
  });

  it("uses all current prompt contents for every assessment, including edits after initialization", async () => {
    const { handlers } = await registerWithCommands();
    const { ctx, classifyCalls } = setup();
    await handlers.get("session_start")!({}, ctx);
    const event = { toolName: "bash", input: { command: "git status" } };
    await handlers.get("tool_call")!(event, ctx);
    const firstContext = classifyCalls.find((call) => call.classify)?.classify[1];
    expect(firstContext.questions.dangerous).toMatchObject({
      instructions: bundledPrompts[promptFiles[0]],
      criteria: { true: bundledPrompts[promptFiles[1]], false: bundledPrompts[promptFiles[2]] },
    });

    const edited = { instructions: "changed instructions\n", dangerousTrue: "changed true\n", dangerousFalse: "changed false\n" };
    writeFileSync(path.join(configuredPromptDir(), promptFiles[0]), edited.instructions);
    writeFileSync(path.join(configuredPromptDir(), promptFiles[1]), edited.dangerousTrue);
    writeFileSync(path.join(configuredPromptDir(), promptFiles[2]), edited.dangerousFalse);
    await handlers.get("tool_call")!(event, ctx);
    const contexts = classifyCalls.filter((call) => call.classify).map((call) => call.classify[1]);
    expect(contexts[1].questions.dangerous).toMatchObject({
      instructions: "changed instructions",
      criteria: { true: "changed true", false: "changed false" },
    });
  });

  it("blocks and notifies without classifying when prompt setup fails", async () => {
    pointAtFreshAgentDir();
    rmSync(agentDir, { recursive: true, force: true });
    writeFileSync(agentDir, "not a directory");
    const { handlers } = await registerWithCommands();
    const { ctx, classifyCalls, notifications } = setup();

    await expect(handlers.get("tool_call")!(safeCall, ctx)).resolves.toMatchObject({ block: true });
    expect(classifyCalls.filter((call) => call.classify)).toHaveLength(0);
    expect(notifications.some(([message, level]) => level === "error" && String(message).includes("prompt"))).toBe(true);
  });

  it("blocks and notifies without classifying when a configured prompt cannot be read", async () => {
    const { handlers } = await registerWithCommands();
    const promptPath = path.join(configuredPromptDir(), promptFiles[1]);
    rmSync(promptPath);
    mkdirSync(promptPath);
    const { ctx, classifyCalls, notifications } = setup();

    await expect(handlers.get("tool_call")!(safeCall, ctx)).resolves.toMatchObject({ block: true });
    expect(classifyCalls.filter((call) => call.classify)).toHaveLength(0);
    expect(notifications.some(([message, level]) => level === "error" && String(message).includes("prompt"))).toBe(true);
  });

  it("returns a failed user_bash result when prompt loading fails", async () => {
    const { handlers } = await registerWithCommands();
    const promptPath = path.join(configuredPromptDir(), promptFiles[2]);
    rmSync(promptPath);
    mkdirSync(promptPath);
    const { ctx, classifyCalls } = setup();

    await expect(handlers.get("user_bash")!({ command: "git status", cwd: ctx.cwd }, ctx)).resolves.toMatchObject({
      result: { exitCode: 1, output: expect.stringMatching(/prompt|blocked/i) },
    });
    expect(classifyCalls.filter((call) => call.classify)).toHaveLength(0);
  });

  it("builds classifier criteria from the three supplied prompt strings", () => {
    const prompts = { instructions: "instructions", dangerousTrue: "danger when true", dangerousFalse: "safe when false" };
    const context = buildDangerContext("bash", { command: "pwd" }, prompts);
    expect(context.questions.dangerous).toMatchObject({
      instructions: prompts.instructions,
      criteria: { true: prompts.dangerousTrue, false: prompts.dangerousFalse },
    });
  });

  it("registers the config command and saves each selected prompt using its current text", async () => {
    const selected = [...promptFiles, undefined];
    const expectedEdits = ["new instructions", "new true", "new false"];
    const edited = [...expectedEdits];
    const selectCalls: any[] = [];
    const editorCalls: any[] = [];
    const { commands } = await registerWithCommands();
    expect(commands.has("jev-guard-config")).toBe(true);
    const { ctx, notifications, scopePrompts } = setup({
      select: async (title, options) => {
        selectCalls.push([title, options]);
        return selected.shift();
      },
      editor: async (title, prefill) => {
        editorCalls.push([title, prefill]);
        return edited.shift();
      },
    });

    await commands.get("jev-guard-config").handler("", ctx);

    expect(scopePrompts[0][1][0]).toBe("Global");
    expect(scopePrompts[0][1][1]).toMatch(/^Project \(.+\)$/);
    expect(selectCalls).toHaveLength(4);
    expect(selectCalls[0][1].map((option: string) => option.replace(/ \(.*\)$/, ""))).toEqual([
      "Classifier model", "Danger threshold", "Allow tmp files", "Allow repo files", ...promptFiles,
    ]);
    expect(editorCalls.map(([, prefill]) => prefill)).toEqual(promptFiles.map((file) => bundledPrompts[file]));
    expect(promptFiles.map((file) => readFileSync(path.join(configuredPromptDir(), file), "utf8"))).toEqual(expectedEdits);
    expect(notifications.some(([message]) => String(message).match(/saved/i))).toBe(true);
  });

  it("saves a numeric danger threshold, preserves the classifier model, and returns to selection", async () => {
    writeFileSync(path.join(configuredPromptDir(), "config.json"), JSON.stringify({ model: "typesafe/jev-latest" }));
    const selections = ["Danger threshold", undefined];
    const selectCalls: any[] = [];
    const inputCalls: any[] = [];
    const { commands } = await registerWithCommands();
    const { ctx, notifications } = setup({
      select: async (title, options) => (selectCalls.push([title, options]), selections.shift()),
      input: async (...args) => (inputCalls.push(args), "0.8"),
    });

    await commands.get("jev-guard-config").handler("", ctx);

    expect(selectCalls[0][1].map((option: string) => option.replace(/ \(.*\)$/, ""))).toEqual([
      "Classifier model", "Danger threshold", "Allow tmp files", "Allow repo files", ...promptFiles,
    ]);
    expect(inputCalls).toHaveLength(1);
    expect(String(inputCalls[0][0])).toMatch(/0\.6/i);
    expect(JSON.parse(readFileSync(path.join(configuredPromptDir(), "config.json"), "utf8"))).toEqual({
      model: "typesafe/jev-latest",
      dangerThreshold: 0.8,
    });
    expect(notifications.some(([message]) => String(message).match(/0\.8.*saved|saved.*0\.8/i))).toBe(true);
  });

  it.each(["abc", "1.5", ""]) ("warns and does not save an invalid danger threshold %j", async (value) => {
    const configPath = path.join(configuredPromptDir(), "config.json");
    const original = JSON.stringify({ model: "typesafe/jev-latest", dangerThreshold: 0.4 });
    writeFileSync(configPath, original);
    const selections = ["Danger threshold", undefined];
    const { commands } = await registerWithCommands();
    const { ctx, notifications } = setup({
      select: async () => selections.shift(),
      input: async () => value,
    });

    await commands.get("jev-guard-config").handler("", ctx);

    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(notifications.some(([, level]) => level === "warning")).toBe(true);
  });

  it.each(["0", "1"]) ("accepts danger threshold boundary %s", async (value) => {
    const selections = ["Danger threshold", undefined];
    const { commands } = await registerWithCommands();
    const { ctx } = setup({ select: async () => selections.shift(), input: async () => value });

    await commands.get("jev-guard-config").handler("", ctx);

    expect(JSON.parse(readFileSync(path.join(configuredPromptDir(), "config.json"), "utf8"))).toMatchObject({
      dangerThreshold: Number(value),
    });
  });

  it("returns to selection silently when danger threshold input is cancelled", async () => {
    const configPath = path.join(configuredPromptDir(), "config.json");
    const original = JSON.stringify({ dangerThreshold: 0.4 });
    writeFileSync(configPath, original);
    const selections = ["Danger threshold", undefined];
    const { commands } = await registerWithCommands();
    const { ctx, notifications } = setup({
      select: async () => selections.shift(),
      input: async () => undefined,
    });

    await commands.get("jev-guard-config").handler("", ctx);

    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(notifications).toHaveLength(0);
  });

  it("keeps a prompt unchanged after editor cancellation and returns to selection", async () => {
    const selections = [promptFiles[0], undefined];
    let selectCount = 0;
    const { commands } = await registerWithCommands();
    const { ctx } = setup({ select: async () => (selectCount++, selections.shift()), editor: async () => undefined });
    const original = readFileSync(path.join(configuredPromptDir(), promptFiles[0]), "utf8");

    await commands.get("jev-guard-config").handler("", ctx);

    expect(selectCount).toBe(2);
    expect(readFileSync(path.join(configuredPromptDir(), promptFiles[0]), "utf8")).toBe(original);
  });

  it("rejects blank edits, keeps the prompt unchanged, and returns to selection", async () => {
    const selections = [promptFiles[1], undefined];
    const select = vi.fn(async () => selections.shift());
    const { commands } = await registerWithCommands();
    const { ctx, notifications } = setup({ select, editor: async () => " \n\t " });
    const target = path.join(configuredPromptDir(), promptFiles[1]);
    const original = readFileSync(target, "utf8");

    await commands.get("jev-guard-config").handler("", ctx);

    expect(readFileSync(target, "utf8")).toBe(original);
    expect(select).toHaveBeenCalledTimes(2);
    expect(notifications.some(([message, level]) => level === "warning" && String(message).match(/empty|blank/i))).toBe(true);
  });

  it("reports save errors, preserves the prompt, and returns to selection", async () => {
    const selections = [promptFiles[2], undefined];
    const select = vi.fn(async () => selections.shift());
    const { commands } = await registerWithCommands();
    const { ctx, notifications } = setup({ select, editor: async () => "new content" });
    const target = path.join(configuredPromptDir(), promptFiles[2]);
    const original = readFileSync(target, "utf8");
    renameMockControl.rejectNext = true;

    await commands.get("jev-guard-config").handler("", ctx);

    expect(readFileSync(target, "utf8")).toBe(original);
    expect(select).toHaveBeenCalledTimes(2);
    expect(notifications.some(([message, level]) => level === "error" && String(message).includes("simulated save failure"))).toBe(true);
  });

  it("exits cleanly when scope selection is cancelled", async () => {
    const select = vi.fn(async () => undefined);
    const { commands } = await registerWithCommands();
    const testSetup = setup({ select, cancelScope: true });
    await commands.get("jev-guard-config").handler("", testSetup.ctx);
    expect(testSetup.scopePrompts).toHaveLength(1);
    expect(testSetup.scopePrompts[0][1][0]).toBe("Global");
    expect(testSetup.scopePrompts[0][1][1]).toMatch(/^Project \(.+\)$/);
    expect(select).not.toHaveBeenCalled();
  });

  it("saves the classifier model selected from available decision models and returns to selection", async () => {
    writeFileSync(path.join(configuredPromptDir(), "config.json"), JSON.stringify({ dangerThreshold: 0.3 }));
    const menuSelections = ["Classifier model", undefined];
    const selectCalls: any[] = [];
    const { commands } = await registerWithCommands();
    const { ctx, notifications } = setup({
      availableClassifiers: [
        { provider: "typesafe", id: "jev-latest" },
        { provider: "other-provider", id: "other-model" },
      ],
      select: async (title, options) => {
        selectCalls.push([title, options]);
        if (options.includes("other-provider/other-model")) return "other-provider/other-model";
        return menuSelections.shift();
      },
    });

    await commands.get("jev-guard-config").handler("", ctx);

    expect(selectCalls).toHaveLength(3);
    expect(selectCalls[1][0]).toContain("typesafe/jev-latest");
    expect(selectCalls[1][1]).toEqual(["typesafe/jev-latest", "other-provider/other-model"]);
    expect(JSON.parse(readFileSync(path.join(configuredPromptDir(), "config.json"), "utf8"))).toEqual({
      model: "other-provider/other-model",
      dangerThreshold: 0.3,
    });
    expect(notifications.some(([message]) => String(message).includes("other-provider/other-model"))).toBe(true);
  });

  it("keeps the classifier model unchanged when model selection is cancelled", async () => {
    const menuSelections = ["Classifier model", undefined, undefined];
    const { commands } = await registerWithCommands();
    const { ctx } = setup({
      availableClassifiers: [{ provider: "typesafe", id: "jev-latest" }],
      select: async () => menuSelections.shift(),
    });

    await commands.get("jev-guard-config").handler("", ctx);

    expect(menuSelections).toHaveLength(0);
    expect(() => readFileSync(path.join(configuredPromptDir(), "config.json"), "utf8")).toThrow();
  });

  it("warns and returns to selection when no decision model has credentials", async () => {
    const menuSelections = ["Classifier model", undefined];
    const select = vi.fn(async () => menuSelections.shift());
    const { commands } = await registerWithCommands();
    const { ctx, notifications } = setup({ availableClassifiers: [], select });

    await commands.get("jev-guard-config").handler("", ctx);

    expect(select).toHaveBeenCalledTimes(2);
    expect(notifications.some(([message, level]) => level === "warning" && String(message).match(/no decision model/i))).toBe(true);
  });

  it("reports unavailable UI and exits without modifying prompt files", async () => {
    const { commands } = await registerWithCommands();
    const select = vi.fn(async () => undefined);
    const editor = vi.fn(async () => undefined);
    const { ctx, notifications } = setup({ hasUI: false, select, editor });
    const originals = promptFiles.map((file) => readFileSync(path.join(configuredPromptDir(), file), "utf8"));

    await commands.get("jev-guard-config").handler("", ctx);

    expect(select).not.toHaveBeenCalled();
    expect(editor).not.toHaveBeenCalled();
    expect(promptFiles.map((file) => readFileSync(path.join(configuredPromptDir(), file), "utf8"))).toEqual(originals);
    expect(notifications.some(([message]) => String(message).match(/interactive|UI/i))).toBe(true);
  });

  it("toggles both global bypass flags while preserving existing config values", async () => {
    const configPath = path.join(configuredPromptDir(), "config.json");
    writeFileSync(configPath, JSON.stringify({ model: "other/model", dangerThreshold: 0.25 }));
    const selections = ["Allow tmp files", "Allow repo files", undefined];
    const { commands } = await registerWithCommands();
    const { ctx, notifications } = setup({ select: async () => selections.shift() });

    await commands.get("jev-guard-config").handler("", ctx);

    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
      model: "other/model",
      dangerThreshold: 0.25,
      allowTmpFiles: true,
      allowRepoFiles: true,
    });
    expect(notifications.filter(([message]) => String(message).match(/allow.*files.*saved/i))).toHaveLength(2);
  });

  it("shows inherited project settings, edits project overrides, and resets them", async () => {
    const projectRoot = createGitProject();
    const globalConfig = path.join(configuredPromptDir(), "config.json");
    writeFileSync(globalConfig, JSON.stringify({ allowTmpFiles: true, allowRepoFiles: false, dangerThreshold: 0.6 }));
    const projectSelections = ["Allow repo files", "Danger threshold", "Allow repo files", undefined];
    const selectCalls: [string, string[]][] = [];
    const { commands } = await registerWithCommands();
    const { ctx } = setup({
      cwd: projectRoot,
      scope: "Project",
      select: async (title, options) => {
        selectCalls.push([title, options]);
        if (options.includes("Reset / Inherit from global")) return "Reset / Inherit from global";
        if (options.includes("On") && options.includes("Off")) return "On";
        return projectSelections.shift();
      },
      input: async () => "0.25",
    });

    await commands.get("jev-guard-config").handler("", ctx);

    const projectConfigPath = path.join(projectRoot, ".pi", "jev-guard.json");
    const projectConfig = JSON.parse(readFileSync(projectConfigPath, "utf8"));
    expect(projectConfig).toEqual({ dangerThreshold: 0.25 });
    const menu = selectCalls.find(([, options]) => options.some((option) => option.startsWith("Classifier model (")))?.[1];
    expect(menu).toEqual([
      expect.stringMatching(/Classifier model \(inherited:/),
      expect.stringMatching(/Danger threshold \(inherited:/),
      expect.stringMatching(/Allow tmp files \(.*inherited: on\)/),
      expect.stringMatching(/Allow repo files \(.*inherited: off\)/),
    ]);
    expect(menu?.some((option) => promptFiles.includes(option as typeof promptFiles[number]))).toBe(false);
    expect(selectCalls.some(([, options]) => options.includes("Reset / Inherit from global"))).toBe(true);
    expect(JSON.parse(readFileSync(globalConfig, "utf8"))).toMatchObject({ allowRepoFiles: false });
  });
});

describe("classifier model selection", () => {
  function registerHandlers() {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    const registerProvider = vi.fn();
    extension({
      on: (name: string, handler: (event: any, ctx: any) => Promise<unknown>) => handlers.set(name, handler),
      registerProvider,
    } as any);
    return { handlers, registerProvider };
  }

  it("does not register a provider during extension initialization", () => {
    const { registerProvider } = registerHandlers();

    expect(registerProvider).not.toHaveBeenCalled();
  });

  it("classifies with the model configured in config.json", async () => {
    writeFileSync(path.join(configuredPromptDir(), "config.json"), JSON.stringify({ model: "other-provider/other-model" }));
    const { handlers } = registerHandlers();
    const { ctx, classifyCalls } = setup();

    await handlers.get("tool_call")!(safeCall, ctx);

    expect(classifyCalls.find((call) => call.lookup)?.lookup).toEqual(["classifier", "other-provider", "other-model"]);
  });

  it("blocks and names the configured model when it is unavailable", async () => {
    writeFileSync(path.join(configuredPromptDir(), "config.json"), JSON.stringify({ model: "other-provider/other-model" }));
    const { ctx, notifications, classifyCalls } = setup({ model: null });

    await expect(handleGlobalToolCall(safeCall, ctx)).resolves.toMatchObject({
      block: true,
      reason: expect.stringContaining("other-provider/other-model"),
    });
    expect(notifications.some(([message]) => String(message).includes("other-provider/other-model"))).toBe(true);
    expect(classifyCalls.filter((call) => call.classify)).toHaveLength(0);
  });

  it.each([
    ["invalid JSON", "{"],
    ["a model without a provider", JSON.stringify({ model: "jev-latest" })],
    ["a non-string model", JSON.stringify({ model: 42 })],
    ["a danger threshold below zero", JSON.stringify({ dangerThreshold: -0.1 })],
    ["a danger threshold above one", JSON.stringify({ dangerThreshold: 1.1 })],
    ["a non-numeric danger threshold", JSON.stringify({ dangerThreshold: "0.3" })],
    ["a non-boolean allowTmpFiles", JSON.stringify({ allowTmpFiles: "true" })],
    ["a non-boolean allowRepoFiles", JSON.stringify({ allowRepoFiles: 1 })],
    ["an unknown config key", JSON.stringify({ unexpected: true })],
  ])("blocks without classifying when config.json has %s", async (_case, content) => {
    writeFileSync(path.join(configuredPromptDir(), "config.json"), content);
    const { ctx, classifyCalls, notifications } = setup();

    await expect(handleGlobalToolCall(safeCall, ctx)).resolves.toMatchObject({ block: true });
    expect(classifyCalls).toHaveLength(0);
    expect(notifications.some(([message, level]) => level === "error" && String(message).includes("config"))).toBe(true);
  });

  it("blocks a malformed project config before bypass or classifier and reports the config error", async () => {
    const projectRoot = createGitProject("malformed-project");
    mkdirSync(path.join(projectRoot, ".pi"), { recursive: true });
    writeFileSync(path.join(projectRoot, ".pi", "jev-guard.json"), "{");
    writeFileSync(path.join(configuredPromptDir(), "config.json"), JSON.stringify({ allowRepoFiles: true }));
    const { ctx, classifyCalls, notifications } = setup({ cwd: projectRoot });

    await expect(handleGlobalToolCall({ toolName: "read", input: { path: path.join(projectRoot, "file.txt") } }, ctx)).resolves.toMatchObject({ block: true });
    expect(classifyCalls).toHaveLength(0);
    expect(notifications.some(([message, level]) => level === "error" && String(message).includes("config"))).toBe(true);
  });
});

describe("global guard session lifecycle", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("idempotently cancels the pending allowed flash on session_shutdown", async () => {
    const dispatch = await lifecycleGuard();
    const { ctx, widgets, terminalInputHandlers } = setup();
    await dispatch("session_start", ctx);
    await dispatch("tool_call", ctx, safeCall);
    expect(vi.getTimerCount()).toBe(1);

    await dispatch("session_shutdown", ctx);
    const widgetsAfterShutdown = widgets.length;
    await dispatch("session_shutdown", ctx);
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();
    expect(widgets).toHaveLength(widgetsAfterShutdown);
    expect(widgets.at(-1)).toEqual(["pi-jev-guard", undefined]);
    expect(terminalInputHandlers).toHaveLength(0);
  });

  it("clears the active widget, input subscription and keyboard-repeat timer exactly once", async () => {
    const dispatch = await lifecycleGuard();
    const { ctx, widgets, terminalInputHandlers, unsubscribeTerminalInput } = setup();
    await dispatch("session_start", ctx);
    await dispatch("tool_call", ctx, safeCall);
    vi.runOnlyPendingTimers();
    expect(terminalInputHandlers).toHaveLength(1);
    terminalInputHandlers[0]("ctrl+g");
    expect(vi.getTimerCount()).toBe(1);

    await dispatch("session_shutdown", ctx);
    expect(vi.getTimerCount()).toBe(0);
    expect(unsubscribeTerminalInput).toEqual([terminalInputHandlers[0]]);
    expect(widgets.at(-1)).toEqual(["pi-jev-guard", undefined]);
    const widgetsAfterShutdown = widgets.length;
    await dispatch("session_shutdown", ctx);
    vi.runAllTimers();
    expect(unsubscribeTerminalInput).toHaveLength(1);
    expect(widgets).toHaveLength(widgetsAfterShutdown);
  });

  it("resets consecutive allowed commands when a new session starts", async () => {
    const dispatch = await lifecycleGuard();
    const oldSession = setup();
    await dispatch("session_start", oldSession.ctx);
    for (let i = 0; i < 2; i++) {
      await dispatch("tool_call", oldSession.ctx, safeCall);
      vi.runOnlyPendingTimers();
    }
    expect(JSON.stringify(oldSession.widgets.at(-1))).toContain("×2");
    await dispatch("session_shutdown", oldSession.ctx);

    const replacement = setup();
    await dispatch("session_start", replacement.ctx);
    await dispatch("tool_call", replacement.ctx, safeCall);
    vi.runOnlyPendingTimers();
    expect(JSON.stringify(replacement.widgets.at(-1))).not.toMatch(/×\d+/);
    await dispatch("tool_call", replacement.ctx, safeCall);
    vi.runOnlyPendingTimers();
    expect(JSON.stringify(replacement.widgets.at(-1))).toContain("×2");
    await dispatch("session_shutdown", replacement.ctx);
  });

  it("session replacement removes the old widget and keyboard-repeat resources even without shutdown", async () => {
    const dispatch = await lifecycleGuard();
    const oldSession = setup();
    await dispatch("session_start", oldSession.ctx);
    await dispatch("tool_call", oldSession.ctx, safeCall);
    vi.runOnlyPendingTimers();
    oldSession.terminalInputHandlers[0]("ctrl+g");

    const replacement = setup();
    await dispatch("session_start", replacement.ctx);
    expect(vi.getTimerCount()).toBe(0);
    expect(oldSession.unsubscribeTerminalInput).toHaveLength(1);
    expect(oldSession.widgets.at(-1)).toEqual(["pi-jev-guard", undefined]);
    expect(replacement.terminalInputHandlers).toHaveLength(0);
    await dispatch("session_shutdown", replacement.ctx);
  });

  it.each(["shutdown", "replacement"])("ignores a stale allowed-flash callback after %s", async (boundary) => {
    const dispatch = await lifecycleGuard();
    const oldSession = setup();
    await dispatch("session_start", oldSession.ctx);
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    await dispatch("tool_call", oldSession.ctx, safeCall);
    const staleCallback = timerSpy.mock.calls.at(-1)![0] as () => void;
    expect(staleCallback).toBeTypeOf("function");

    const replacement = setup();
    if (boundary === "shutdown") await dispatch("session_shutdown", oldSession.ctx);
    await dispatch("session_start", replacement.ctx);
    await dispatch("tool_call", replacement.ctx, { toolName: "read", input: { path: "replacement.txt" } });
    vi.runOnlyPendingTimers();
    const oldWidgetCount = oldSession.widgets.length;
    const newWidgetCount = replacement.widgets.length;
    const oldSubscriptionCount = oldSession.terminalInputHandlers.length;
    const newUnsubscribeCount = replacement.unsubscribeTerminalInput.length;

    // Simulate a callback already dequeued before cancellation.
    staleCallback();
    expect(oldSession.widgets).toHaveLength(oldWidgetCount);
    expect(oldSession.terminalInputHandlers).toHaveLength(oldSubscriptionCount);
    expect(replacement.widgets).toHaveLength(newWidgetCount);
    expect(replacement.unsubscribeTerminalInput).toHaveLength(newUnsubscribeCount);
    await dispatch("session_shutdown", replacement.ctx);
  });

  it.each([
    ["shutdown", 0.1], ["replacement", 0.1],
    ["shutdown", 0.9], ["replacement", 0.9],
  ] as const)("blocks a pending classifier after %s (probability %s) without installing UI", async (boundary, probability) => {
    const dispatch = await lifecycleGuard();
    const oldSession = setup();
    const assessment = deferred<any>();
    oldSession.ctx.modelRegistry.classify = () => assessment.promise;
    await dispatch("session_start", oldSession.ctx);
    const pending = dispatch("tool_call", oldSession.ctx, dangerousCall);

    const replacement = setup();
    if (boundary === "shutdown") await dispatch("session_shutdown", oldSession.ctx);
    else await dispatch("session_start", replacement.ctx);
    const oldWidgetCount = oldSession.widgets.length;
    const oldNotificationCount = oldSession.notifications.length;
    assessment.resolve(classifierResult(probability));

    await expect(pending).resolves.toMatchObject({ block: true });
    vi.runAllTimers();
    expect(oldSession.widgets).toHaveLength(oldWidgetCount);
    expect(oldSession.notifications).toHaveLength(oldNotificationCount);
    expect(oldSession.confirms).toHaveLength(0);
    expect(oldSession.terminalInputHandlers).toHaveLength(0);
    expect(replacement.terminalInputHandlers).toHaveLength(0);
    if (boundary === "replacement") await dispatch("session_shutdown", replacement.ctx);
  });

  it.each([
    ["shutdown", "tool_call"], ["replacement", "tool_call"],
    ["shutdown", "user_bash"], ["replacement", "user_bash"],
  ] as const)("rejects a pending confirmation approved after %s via %s", async (boundary, hook) => {
    const dispatch = await lifecycleGuard();
    const oldSession = setup({ result: classifierResult(0.9) });
    const confirmation = deferred<boolean>();
    const confirmationOpened = deferred<void>();
    oldSession.ctx.ui.confirm = () => {
      confirmationOpened.resolve();
      return confirmation.promise;
    };
    await dispatch("session_start", oldSession.ctx);
    const pending = dispatch(hook, oldSession.ctx, hook === "tool_call"
      ? dangerousCall
      : { command: dangerousCall.input.command, cwd: oldSession.ctx.cwd });
    await confirmationOpened.promise;

    const replacement = setup();
    if (boundary === "shutdown") await dispatch("session_shutdown", oldSession.ctx);
    else await dispatch("session_start", replacement.ctx);
    const oldWidgetCount = oldSession.widgets.length;
    confirmation.resolve(true);
    await expect(pending).resolves.toMatchObject(hook === "tool_call"
      ? { block: true }
      : { result: { exitCode: 1 } });
    vi.runAllTimers();
    expect(oldSession.widgets).toHaveLength(oldWidgetCount);
    expect(oldSession.terminalInputHandlers).toHaveLength(0);
    if (boundary === "replacement") await dispatch("session_shutdown", replacement.ctx);
  });

  it("keeps overlapping dangerous confirmations independent when the second is declined first", async () => {
    const dispatch = await lifecycleGuard();
    const { ctx } = setup({ result: classifierResult(0.9) });
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    const bothOpened = deferred<void>();
    let opened = 0;
    ctx.ui.confirm = vi.fn((_title: string, summary: string) => {
      if (++opened === 2) bothOpened.resolve();
      return summary.includes("/tmp/first") ? first.promise : second.promise;
    });
    await dispatch("session_start", ctx);
    const firstRun = dispatch("tool_call", ctx, { toolName: "bash", input: { command: "rm -rf /tmp/first" } });
    const secondRun = dispatch("tool_call", ctx, { toolName: "bash", input: { command: "rm -rf /tmp/second" } });
    await bothOpened.promise;
    second.resolve(false);
    await expect(secondRun).resolves.toMatchObject({ block: true });
    first.resolve(true);
    await expect(firstRun).resolves.toBeUndefined();
    await dispatch("session_shutdown", ctx);
  });

  it.each(["classifier failure", "unavailable confirmation", "throwing confirmation"])("remains fail-closed through registered hooks with %s", async (failure) => {
    const dispatch = await lifecycleGuard();
    const { ctx, confirms } = setup({
      result: classifierResult(0.9),
      classifyError: failure === "classifier failure" ? new Error("offline") : undefined,
      hasUI: failure !== "unavailable confirmation",
    });
    if (failure === "throwing confirmation") ctx.ui.confirm = async () => { throw new Error("dialog unavailable"); };
    await dispatch("session_start", ctx);
    await expect(dispatch("tool_call", ctx, dangerousCall)).resolves.toMatchObject({ block: true });
    await expect(dispatch("user_bash", ctx, { command: dangerousCall.input.command })).resolves.toMatchObject({ result: { exitCode: 1 } });
    expect(confirms).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    await dispatch("session_shutdown", ctx);
  });
});

describe("global danger guard", () => {
  it("records successful JEV usage through the production tool_call hook under the classifier role", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    extension({
      on: (event: string, callback: (event: any, ctx: any) => Promise<unknown>) => handlers.set(event, callback),
      registerTool: () => {},
    } as any);
    const usage = {
      input: 13,
      output: 4,
      cacheRead: 2,
      cacheWrite: 1,
      totalTokens: 20,
      cost: { input: 0.01, output: 0.02, cacheRead: 0.003, cacheWrite: 0.004, total: 0.037 },
    };
    const { ctx } = setup({ result: classifierResult(0.1, { usage }), mode: "json" });

    await expect(handlers.get("tool_call")!({ toolName: "bash", input: { command: "git status" } }, ctx)).resolves.toBeUndefined();

    expect(ctx.sessionManager.appendUsage).toHaveBeenCalledOnce();
    expect(ctx.sessionManager.appendUsage).toHaveBeenCalledWith(
      "guard",
      "Tools",
      "Command classifier",
      usage,
      "jev classify",
    );
  });

  it("keeps a valid classification without usage normal and does not append usage", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    extension({
      on: (event: string, callback: (event: any, ctx: any) => Promise<unknown>) => handlers.set(event, callback),
      registerTool: () => {},
    } as any);
    const { ctx } = setup({ result: classifierResult(0.1), mode: "json" });

    await expect(handlers.get("tool_call")!({ toolName: "bash", input: { command: "git status" } }, ctx)).resolves.toBeUndefined();

    expect(ctx.sessionManager.appendUsage).not.toHaveBeenCalled();
  });

  it("bypasses qualified tmp, repo, and mixed structured operations without prompts or classifier usage", async () => {
    vi.useFakeTimers();
    try {
      const repoRoot = createGitProject("bypass-integration");
      writeFileSync(path.join(repoRoot, "repo.txt"), "repo");
      const tmpPath = path.join(temporaryRoot, "tmp-input.txt");
      writeFileSync(tmpPath, "tmp");
      const configPath = path.join(configuredPromptDir(), "config.json");
      writeFileSync(configPath, JSON.stringify({ allowTmpFiles: true, allowRepoFiles: true }));
      const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
      extension({ on: (name: string, handler: (event: any, ctx: any) => Promise<unknown>) => handlers.set(name, handler), registerTool: () => {} } as any);
      const { ctx, classifyCalls, widgets, terminalInputHandlers } = setup({ cwd: repoRoot });
      const cases = [
        { toolName: "read", input: { path: tmpPath }, reason: "tmp" },
        { toolName: "read", input: { path: path.join(repoRoot, "repo.txt") }, reason: "repo" },
        { toolName: "bash", input: { command: `touch ${tmpPath} && touch ${path.join(repoRoot, "mixed.txt")}` }, reason: "tmp + repo" },
      ];
      const brokenPrompt = path.join(configuredPromptDir(), promptFiles[0]);
      for (const item of cases) {
        rmSync(brokenPrompt);
        mkdirSync(brokenPrompt);
        await expect(handlers.get("tool_call")!(item, ctx)).resolves.toBeUndefined();
        expect(classifyCalls).toHaveLength(0);
        expect(ctx.sessionManager.appendUsage).not.toHaveBeenCalled();
        vi.runOnlyPendingTimers();
        expect(JSON.stringify(widgets.at(-1))).toContain(`Allowed (${item.reason})`);
        rmSync(brokenPrompt, { recursive: true, force: true });
        writeFileSync(brokenPrompt, bundledPrompts[promptFiles[0]]);
      }
      await handlers.get("tool_call")!(cases[1], ctx);
      vi.runOnlyPendingTimers();
      expect(JSON.stringify(widgets.at(-1))).toContain(`Allowed (repo)`);
      await handlers.get("tool_call")!(cases[1], ctx);
      vi.runOnlyPendingTimers();
      expect(JSON.stringify(widgets.at(-1))).toContain("×2 consecutive");
      terminalInputHandlers.at(-1)?.("ctrl+shift+g");
      expect(JSON.stringify(widgets.at(-1))).toContain(`Allowed deterministically (repo)`);
      expect(JSON.stringify(widgets.at(-1))).toContain("Tool: read");
      expect(JSON.stringify(widgets.at(-1))).toContain("Input:");
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it("bypasses user_bash with an undefined hook result and falls back for disabled/rejected bypasses", async () => {
    const repoRoot = createGitProject("user-bash-bypass");
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    extension({ on: (name: string, handler: (event: any, ctx: any) => Promise<unknown>) => handlers.set(name, handler), registerTool: () => {} } as any);
    const configPath = path.join(configuredPromptDir(), "config.json");
    writeFileSync(configPath, JSON.stringify({ allowTmpFiles: true, allowRepoFiles: true }));
    const tmpTarget = path.join(temporaryRoot, "user-bash.tmp");
    writeFileSync(tmpTarget, "tmp");
    const bypass = setup({ cwd: repoRoot });
    await expect(handlers.get("user_bash")!({ command: `touch ${tmpTarget}`, cwd: repoRoot }, bypass.ctx)).resolves.toBeUndefined();
    expect(bypass.classifyCalls).toHaveLength(0);

    writeFileSync(configPath, JSON.stringify({ allowTmpFiles: false, allowRepoFiles: false }));
    const disabled = setup({ cwd: repoRoot });
    await expect(handleGlobalToolCall({ toolName: "read", input: { path: tmpTarget } }, disabled.ctx)).resolves.toBeUndefined();
    expect(disabled.classifyCalls.some((call) => call.classify)).toBe(true);

    writeFileSync(configPath, JSON.stringify({ allowRepoFiles: true }));
    const rejected = setup({ cwd: repoRoot });
    await expect(handleGlobalToolCall({ toolName: "bash", input: { command: `rm -rf ${path.join(repoRoot, "dir")}` } }, rejected.ctx)).resolves.toBeUndefined();
    expect(rejected.classifyCalls.some((call) => call.classify)).toBe(true);
  });

  it("loads project config from user_bash event.cwd rather than ctx.cwd", async () => {
    const repoA = createGitProject("user-bash-repo-a");
    const repoB = createGitProject("user-bash-repo-b");
    mkdirSync(path.join(repoA, ".pi"), { recursive: true });
    mkdirSync(path.join(repoB, ".pi"), { recursive: true });
    writeFileSync(path.join(repoA, ".pi", "jev-guard.json"), JSON.stringify({ allowRepoFiles: true }));
    writeFileSync(path.join(repoB, ".pi", "jev-guard.json"), JSON.stringify({ allowRepoFiles: false }));

    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    extension({ on: (name: string, handler: (event: any, ctx: any) => Promise<unknown>) => handlers.set(name, handler), registerTool: () => {} } as any);
    const run = setup({ cwd: repoA });

    await expect(handlers.get("user_bash")!({ command: "touch file.txt", cwd: repoB }, run.ctx)).resolves.toBeUndefined();
    expect(run.classifyCalls.some((call) => call.classify)).toBe(true);

    writeFileSync(path.join(repoB, ".pi", "jev-guard.json"), "{");
    const malformed = setup({ cwd: repoA });
    await expect(handlers.get("user_bash")!({ command: "touch file.txt", cwd: repoB }, malformed.ctx)).resolves.toMatchObject({
      result: { exitCode: 1, output: expect.stringMatching(/config/i) },
    });
    expect(malformed.classifyCalls).toHaveLength(0);
  });

  it("registers tool_call and user_bash hooks with the complete ExtensionAPI", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    extension({
      on: (event: string, callback: (event: any, ctx: any) => Promise<unknown>) => {
        handlers.set(event, callback);
      },
      registerTool: () => {},
    } as any);
    expect([...handlers.keys()]).toEqual(expect.arrayContaining(["tool_call", "user_bash", "session_start", "session_shutdown"]));

    const { ctx, classifyCalls } = setup();
    for (const toolName of ["bash", "read", "edit", "custom_tool"]) {
      await handlers.get("tool_call")!({ toolName, input: { command: "inspect", nested: { value: 1 } } }, ctx);
    }
    expect(classifyCalls.filter((call) => call.classify)).toHaveLength(4);
    expect(classifyCalls.filter((call) => call.lookup).map((call) => call.lookup)).toEqual(
      Array.from({ length: 4 }, () => ["classifier", "typesafe", "jev-latest"]),
    );
  });

  it("refreshes the allowed widget on every approval and counts consecutive identical commands", async () => {
    vi.useFakeTimers();
    try {
      const { ctx, widgets, terminalInputHandlers } = setup({ result: classifierResult(0.1) });
      const calls = ["git status", "git status", "pwd", "pwd"];
      const renderedWidgets: string[] = [];

      for (const command of calls) {
        const previousWidgetCallCount = widgets.length;
        await handleGlobalToolCall({ toolName: "bash", input: { command } }, ctx);
        vi.runOnlyPendingTimers();

        const refreshCalls = widgets.slice(previousWidgetCallCount);
        expect(refreshCalls).toContainEqual(["pi-jev-guard", undefined]);
        const renderedWidget = refreshCalls.find(([id, content]) => id === "pi-jev-guard" && content !== undefined);
        expect(renderedWidget).toBeDefined();
        renderedWidgets.push(JSON.stringify(renderedWidget?.[1]));
      }

      expect(renderedWidgets[1]).toMatch(/(?:count\s*)?(?:×|x)\s*2|\b2\s*(?:consecutive|approvals?)/i);
      expect(renderedWidgets[2]).not.toMatch(/(?:count\s*)?(?:×|x)\s*2|\b2\s*(?:consecutive|approvals?)/i);
      expect(renderedWidgets[3]).toMatch(/(?:count\s*)?(?:×|x)\s*2|\b2\s*(?:consecutive|approvals?)/i);
      terminalInputHandlers.at(-1)?.("ctrl+shift+g");
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it("toggles an allowed widget with Ctrl+Shift+G and advertises that shortcut", async () => {
    vi.useFakeTimers();
    try {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    extension({ on: (event: string, callback: (event: any, ctx: any) => Promise<unknown>) => handlers.set(event, callback), registerTool: () => {} } as any);
    const { ctx, notifications, confirms, widgets, terminalInputHandlers } = setup({ result: classifierResult(0.1) });

    await handlers.get("tool_call")!({ toolName: "bash", input: { command: "pwd", cwd: ctx.cwd } }, ctx);
    vi.runOnlyPendingTimers();

    expect(confirms).toHaveLength(0);
    expect(notifications).toHaveLength(0);
    expect(widgets).toHaveLength(2);
    expect(widgets[0]).toEqual(["pi-jev-guard", undefined]);
    expect(terminalInputHandlers).toHaveLength(1);
    const collapsedWidgetText = JSON.stringify(widgets[1]);
    expect(collapsedWidgetText).toContain("bash");
    expect(collapsedWidgetText).toContain("0.1");
    expect(collapsedWidgetText).toContain("0.60");
    expect(collapsedWidgetText).toMatch(/allow|safe|not dangerous|below/i);
    expect(collapsedWidgetText).toContain("Ctrl+Shift+G expand/collapse");
    expect(collapsedWidgetText).not.toContain("Ctrl+G expand/collapse");
    expect(collapsedWidgetText).not.toContain("Ctrl+Shift+G close");
    expect(collapsedWidgetText).not.toMatch(/Enter expand\/collapse/i);
    expect(collapsedWidgetText).not.toContain("/workspace");
    expect(collapsedWidgetText).not.toContain("pwd");

    terminalInputHandlers[0]("enter");
    expect(widgets).toHaveLength(2);

    terminalInputHandlers[0]("ctrl+g");
    expect(widgets).toHaveLength(2);

    terminalInputHandlers[0]("ctrl+shift+g");
    expect(widgets).toHaveLength(3);
    const expandedWidgetText = JSON.stringify(widgets[2]);
    expect(expandedWidgetText).toContain("pwd");
    expect(expandedWidgetText).toContain(ctx.cwd);
    expect(expandedWidgetText).toContain("Classifier model: typesafe/jev-latest");
    expect(expandedWidgetText).toContain("Input:");

    vi.advanceTimersByTime(1_000);
    terminalInputHandlers[0]("ctrl+shift+g");
    expect(widgets).toHaveLength(4);
    const collapsedAgainText = JSON.stringify(widgets[3]);
    expect(collapsedAgainText).not.toContain("pwd");
    expect(collapsedAgainText).not.toContain("/workspace");

    terminalInputHandlers[0]("ctrl+g");
    expect(widgets).toHaveLength(4);
    terminalInputHandlers[0]("ctrl+shift+g");
    expect(widgets).toHaveLength(5);
    expect(JSON.stringify(widgets[4])).toContain("pwd");
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it("keeps the widget expanded when Ctrl+Shift+G repeats while held", async () => {
    vi.useFakeTimers();
    try {
      const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
      extension({ on: (event: string, callback: (event: any, ctx: any) => Promise<unknown>) => handlers.set(event, callback), registerTool: () => {} } as any);
      const { ctx, widgets, terminalInputHandlers } = setup({ result: classifierResult(0.1) });

      await handlers.get("tool_call")!({ toolName: "bash", input: { command: "pwd", cwd: ctx.cwd } }, ctx);
      vi.runOnlyPendingTimers();

      expect(widgets).toHaveLength(2);
      for (let repeat = 0; repeat < 5; repeat++) terminalInputHandlers[0]("ctrl+shift+g");

      expect(widgets).toHaveLength(3);
      const expandedWidgetText = JSON.stringify(widgets[2]);
      expect(expandedWidgetText).toContain("pwd");
      expect(expandedWidgetText).toContain(ctx.cwd);
      expect(expandedWidgetText).toContain("Input:");
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it.each(["rpc", "json", "print"])("does not notify in %s mode", async (mode) => {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    extension({ on: (event: string, callback: (event: any, ctx: any) => Promise<unknown>) => handlers.set(event, callback), registerTool: () => {} } as any);
    const { ctx, notifications } = setup({ result: classifierResult(0.1), mode });

    await handlers.get("tool_call")!({ toolName: "read", input: { path: "notes.txt" } }, ctx);
    await handlers.get("user_bash")!({ command: "pwd", cwd: ctx.cwd }, ctx);

    expect(notifications).toHaveLength(0);
  });

  it("allows a user_bash command classified as non-dangerous", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    extension({ on: (event: string, callback: (event: any, ctx: any) => Promise<unknown>) => handlers.set(event, callback), registerTool: () => {} } as any);
    const { ctx, confirms } = setup({ result: classifierResult(0.1) });

    await expect(handlers.get("user_bash")!({ command: "pwd", cwd: "/workspace" }, ctx)).resolves.toBeUndefined();
    expect(confirms).toHaveLength(0);
  });

  it("returns a failed user_bash result when a dangerous command is declined", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    extension({ on: (event: string, callback: (event: any, ctx: any) => Promise<unknown>) => handlers.set(event, callback), registerTool: () => {} } as any);
    const { ctx } = setup({ result: classifierResult(0.9) });

    await expect(handlers.get("user_bash")!({ command: "rm -rf /tmp/example", cwd: "/workspace" }, ctx)).resolves.toEqual({
      result: {
        output: expect.stringContaining("blocked"),
        exitCode: 1,
        cancelled: false,
        truncated: false,
      },
    });
  });

  it("sends the user_bash command and cwd to JEV", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    extension({ on: (event: string, callback: (event: any, ctx: any) => Promise<unknown>) => handlers.set(event, callback), registerTool: () => {} } as any);
    const { ctx, classifyCalls } = setup();

    await handlers.get("user_bash")!({ command: "git status --short", cwd: ctx.cwd }, ctx);

    const classification = classifyCalls.find((call) => call.classify)?.classify;
    expect(classification[1].state).toMatchObject({
      toolName: "user_bash",
      input: JSON.stringify({ command: "git status --short", cwd: ctx.cwd }, null, 2),
    });
  });

  it("sends destructive-operation guidance to JEV in the classifier context", async () => {
    const { ctx, classifyCalls } = setup();
    const input = { command: "rm -rf /tmp/example", recursive: true };

    await handleGlobalToolCall({ toolName: "bash", input }, ctx);

    const classifierContext = classifyCalls.find((call) => call.classify)?.classify[1];
    expect(classifierContext.state).toEqual({
      toolName: "bash",
      input: JSON.stringify(input, null, 2),
    });

    const dangerousQuestion = classifierContext.questions.dangerous;
    expect(dangerousQuestion.instructions).toMatch(/rm(?:\s+and\s+rm\s+-rf)?/i);
    expect(dangerousQuestion.instructions).toMatch(/delete files or directories/i);
    expect(dangerousQuestion.instructions).toMatch(/destructive and potentially irreversible/i);
    expect(dangerousQuestion.instructions).toMatch(/data loss/i);
    expect(dangerousQuestion.instructions).toMatch(/inside a worktree/i);
    expect(dangerousQuestion.criteria.true).toMatch(/rm and rm -rf/i);
    expect(dangerousQuestion.criteria.true).toMatch(/destructive/i);
    expect(dangerousQuestion.criteria.true).toMatch(/even inside a worktree/i);
    expect(dangerousQuestion.criteria.false).toMatch(/file deletion \(including rm\)/i);
    expect(dangerousQuestion.criteria.false).toMatch(/safe merely because it targets a worktree/i);
  });

  it("uses the configured danger threshold for confirmation and displays it as a percent and decimal", async () => {
    writeFileSync(path.join(configuredPromptDir(), "config.json"), JSON.stringify({ dangerThreshold: 0.3 }));
    const { ctx, confirms } = setup({ result: classifierResult(0.4) });

    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toMatchObject({ block: true });

    expect(confirms).toHaveLength(1);
    expect(String(confirms[0][1])).toContain("0.4");
    expect(String(confirms[0][1])).toMatch(/30%/);
    expect(String(confirms[0][1])).toContain("0.30");
  });

  it("allows a score equal to the configured danger threshold", async () => {
    writeFileSync(path.join(configuredPromptDir(), "config.json"), JSON.stringify({ dangerThreshold: 0.3 }));
    const { ctx, confirms } = setup({ result: classifierResult(0.3) });

    await expect(handleGlobalToolCall(safeCall, ctx)).resolves.toBeUndefined();
    expect(confirms).toHaveLength(0);
  });

  it("re-reads the configured danger threshold for every tool call", async () => {
    const configPath = path.join(configuredPromptDir(), "config.json");
    writeFileSync(configPath, JSON.stringify({ dangerThreshold: 0.3 }));
    const { ctx, confirms } = setup({ result: classifierResult(0.4) });

    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toMatchObject({ block: true });
    writeFileSync(configPath, JSON.stringify({ dangerThreshold: 0.5 }));
    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toBeUndefined();

    expect(confirms).toHaveLength(1);
  });

  it("shows the configured danger threshold in compact and expanded allowed widgets", async () => {
    vi.useFakeTimers();
    try {
      writeFileSync(path.join(configuredPromptDir(), "config.json"), JSON.stringify({ dangerThreshold: 0.3 }));
      const { ctx, widgets, terminalInputHandlers } = setup({ result: classifierResult(0.1) });

      await handleGlobalToolCall(safeCall, ctx);
      vi.runOnlyPendingTimers();
      const compactText = JSON.stringify(widgets.find(([, content]) => content !== undefined));
      expect(compactText).toMatch(/30%/);
      expect(compactText).toContain("0.30");

      terminalInputHandlers[0]("ctrl+shift+g");
      const expandedText = JSON.stringify(widgets.at(-1));
      expect(expandedText).toMatch(/30%/);
      expect(expandedText).toContain("0.30");
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it("includes the configured threshold percent in a no-UI block reason", async () => {
    writeFileSync(path.join(configuredPromptDir(), "config.json"), JSON.stringify({ dangerThreshold: 0.3 }));
    const { ctx } = setup({ result: classifierResult(0.4), hasUI: false });

    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toMatchObject({
      block: true,
      reason: expect.stringMatching(/30%/),
    });
  });

  it("shows a concise technical summary for confirmation above 0.60, without a separate notification", async () => {
    const result = {
      stopReason: "stop",
      answers: { dangerous: { type: "bool", probability: 0.61 } },
      metadata: {
        provider: "typesafe",
        model: "jev-latest",
        requestId: "jev-request-123",
        usage: { inputTokens: 42, outputTokens: 7 },
      },
    };
    const { ctx, confirms, classifyCalls, notifications } = setup({ result });
    const event = { toolName: "bash", input: { command: "rm -rf /tmp/x" } };
    const decision = await handleGlobalToolCall(event, ctx);

    expect(confirms).toHaveLength(1);
    expect(notifications).toHaveLength(0);
    expect(confirms[0][0]).toContain("bash");
    const classifierRequest = classifyCalls.find((call) => call.classify)?.classify[1];
    expect(classifierRequest).toMatchObject({
      state: {
        toolName: "bash",
        input: JSON.stringify(event.input, null, 2),
      },
      questions: { dangerous: { type: "bool" } },
    });
    const confirmationText = String(confirms[0][1]);
    expect(confirmationText).toContain("bash");
    expect(confirmationText).toContain("rm -rf /tmp/x");
    expect(confirmationText).toContain("0.61");
    expect(confirmationText).toContain("0.60");
    expect(confirmationText).toMatch(/danger|confirm|threshold|above/i);
    expect(confirmationText).not.toMatch(/stopReason|metadata|requestId|usage|answers|questions/i);
    expect(decision).toMatchObject({ block: true });
  });

  it("allows a dangerous operation when the user confirms", async () => {
    const { ctx, confirms } = setup({ result: classifierResult(0.9), approved: true });
    expect(await handleGlobalToolCall({ toolName: "write", input: { path: "data.txt" } }, ctx)).toBeUndefined();
    expect(confirms).toHaveLength(1);
  });

  it.each(["tool_call", "user_bash"])("asks for confirmation and blocks declined rm via %s when JEV rates it above 60%", async (hook) => {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    extension({ on: (event: string, callback: (event: any, ctx: any) => Promise<unknown>) => handlers.set(event, callback), registerTool: () => {} } as any);
    const { ctx, confirms, classifyCalls, notifications } = setup({ result: classifierResult(0.61), approved: false });
    const event = hook === "tool_call"
      ? { toolName: "bash", input: { command: "rm -rf /tmp/pi-jev-guard-test" } }
      : { command: "rm -rf /tmp/pi-jev-guard-test", cwd: ctx.cwd };

    const outcome = await handlers.get(hook)!(event, ctx);

    expect(confirms).toHaveLength(1);
    expect(notifications).toHaveLength(0);
    expect(confirms[0][0]).toContain(hook === "tool_call" ? "bash" : "user_bash");
    expect(confirms[0][1]).toContain("rm -rf /tmp/pi-jev-guard-test");
    expect(confirms[0][1]).toContain("0.61");
    expect(confirms[0][1]).toContain("0.60");
    const classification = classifyCalls.find((call) => call.classify)?.classify[1];
    expect(classification.questions.dangerous).toHaveProperty("instructions");
    if (hook === "tool_call") {
      expect(outcome).toMatchObject({ block: true, reason: expect.stringMatching(/declined|dismissed/i) });
    } else {
      expect(outcome).toMatchObject({
        result: { exitCode: 1, output: expect.stringMatching(/declined|dismissed/i) },
      });
    }
  });

  it.each([0, 0.6])("does not ask at or below the 0.60 threshold (%s)", async (probability) => {
    const { ctx, confirms } = setup({ result: classifierResult(probability) });
    expect(await handleGlobalToolCall({ toolName: "read", input: { path: "notes.txt" } }, ctx)).toBeUndefined();
    expect(confirms).toHaveLength(0);
  });

  it("blocks when the JEV classifier model is missing", async () => {
    const { ctx } = setup({ model: null });
    expect(await handleGlobalToolCall({ toolName: "bash", input: {} }, ctx)).toMatchObject({ block: true });
  });

  it.each([
    { stopReason: "error", answers: { dangerous: { type: "bool", probability: 0.1 } } },
    { stopReason: "stop", answers: {} },
    { stopReason: "stop", answers: { dangerous: { type: "text", probability: 0.9 } } },
    { stopReason: "stop", answers: { dangerous: { type: "bool", probability: Number.NaN } } },
    { stopReason: "stop", answers: { dangerous: { type: "bool", probability: 1.1 } } },
  ])("blocks an invalid classifier result: $stopReason", async (result) => {
    const { ctx, confirms } = setup({ result });
    expect(await handleGlobalToolCall({ toolName: "bash", input: {} }, ctx)).toMatchObject({ block: true });
    expect(confirms).toHaveLength(0);
  });

  it("blocks when classifier execution throws", async () => {
    const { ctx } = setup({ classifyError: new Error("offline") });
    expect(await handleGlobalToolCall({ toolName: "bash", input: {} }, ctx)).toMatchObject({ block: true });
  });

  it("blocks above the threshold when confirmation UI is unavailable", async () => {
    const { ctx, confirms } = setup({ result: classifierResult(0.8), hasUI: false });
    expect(await handleGlobalToolCall({ toolName: "bash", input: {} }, ctx)).toMatchObject({ block: true });
    expect(confirms).toHaveLength(0);
  });
});

describe("danger explanation", () => {
  it("builds the explanation prompt with the loaded JEV prompts, tool name and serialized input", () => {
    const prompts = {
      instructions: "custom instructions",
      dangerousTrue: "custom true",
      dangerousFalse: "custom false",
    };
    const inputText = JSON.stringify({ command: "rm -rf /tmp/example" }, null, 2);

    const prompt = buildExplanationPrompt("bash", inputText, prompts);

    expect(prompt).toBe(`Check, I asked this to JEV: custom instructions
yes is custom true
no is custom false

and then JEV said yes, it is dangerous, for the following command:
Tool: bash
{
  "command": "rm -rf /tmp/example"
}

Explain what is dangerous in this command.`);
    expect(prompt).toContain(prompts.instructions);
    expect(prompt).toContain(prompts.dangerousTrue);
    expect(prompt).toContain(prompts.dangerousFalse);
    expect(prompt).toContain("Tool: bash");
    expect(prompt).toContain(inputText);
    expect(prompt).toContain("Explain what is dangerous in this command.");
  });

  it("shows the model explanation before the raw input and keeps the confirmation title and summary", async () => {
    const explanation = "This removes /tmp/guard-example recursively and irreversibly.";
    const { ctx, completeCalls, confirms } = setup({
      result: classifierResult(0.9),
      chatModel,
      complete: async () => assistantMessage(explanation),
      approved: false,
    });

    const decision = await handleGlobalToolCall(dangerousCall, ctx);

    expect(decision).toEqual({
      block: true,
      reason: "Tool call blocked: user declined or dismissed the danger confirmation (90%).",
    });
    expect(completeCalls).toHaveLength(1);
    expect(completeCalls[0][0]).toBe(chatModel);
    expect(completeCalls[0][2].reasoning).toBe("low");
    expect(completeCalls[0][2].timeoutMs).toBe(15_000);
    expect(completeCalls[0][2].signal).toBeInstanceOf(AbortSignal);
    expect(confirms).toHaveLength(1);
    expect(confirms[0][0]).toBe("Confirm potentially dangerous bash call (90%)");
    const message = String(confirms[0][1]);
    expect(message.startsWith(`Danger explanation:\n${explanation}\n\n`)).toBe(true);
    expect(message.indexOf("Danger explanation:")).toBeLessThan(message.indexOf("Input:"));
    expect(message).toContain("Confirmation required: danger score 90% (0.9) exceeds 60% (0.60) threshold.");
    expect(message).toContain("Tool: bash");
    expect(message).toContain("0.9");
    expect(message).toContain("0.60");
    expect(message).toContain('"command": "rm -rf /tmp/guard-example"');
    expect(message).toBe(
      `Danger explanation:\n${explanation}\n\n${expectedConfirmationSummary("bash", dangerousCall.input, 0.9, 0.6)}`,
    );
  });

  it("allows a confirmed dangerous call that has an explanation", async () => {
    const explanation = "It deletes the directory.";
    const { ctx, confirms } = setup({
      result: classifierResult(0.9),
      chatModel,
      complete: async () => assistantMessage(explanation),
      approved: true,
    });

    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toBeUndefined();
    expect(confirms).toHaveLength(1);
    expect(confirms[0][1]).toBe(
      `Danger explanation:\n${explanation}\n\n${expectedConfirmationSummary("bash", dangerousCall.input, 0.9, 0.6)}`,
    );
  });

  it("does not ask for an explanation or confirm when the call is at or below the threshold", async () => {
    vi.useFakeTimers();
    try {
      const { ctx, completeCalls, confirms, widgets } = setup({
        result: classifierResult(0.6),
        chatModel,
      });

      await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toBeUndefined();

      expect(completeCalls).toHaveLength(0);
      expect(confirms).toHaveLength(0);
      expect(widgets.every(([, content]) => content === undefined || !JSON.stringify(content).includes("Asking"))).toBe(true);
      expect(widgets.every(([, content]) => content === undefined || !JSON.stringify(content).includes("⏳"))).toBe(true);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("does not call complete or change the confirmation when no chat model is configured", async () => {
    const { ctx, completeCalls, confirms, notifications } = setup({
      result: classifierResult(0.9),
      approved: false,
    });

    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toMatchObject({ block: true });

    expect(completeCalls).toHaveLength(0);
    expect(confirms).toHaveLength(1);
    expect(confirms[0][1]).toBe(expectedConfirmationSummary("bash", dangerousCall.input, 0.9, 0.6));
    expect(String(confirms[0][1])).not.toContain("Danger explanation:");
    expect(notifications).toHaveLength(0);
  });

  it("does not call complete when the chat model has no configured auth", async () => {
    const { ctx, completeCalls, confirms, notifications } = setup({
      result: classifierResult(0.9),
      chatModel,
      hasConfiguredAuth: () => false,
      approved: false,
    });

    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toMatchObject({ block: true });

    expect(completeCalls).toHaveLength(0);
    expect(confirms).toHaveLength(1);
    expect(confirms[0][1]).toBe(expectedConfirmationSummary("bash", dangerousCall.input, 0.9, 0.6));
    expect(String(confirms[0][1])).not.toContain("Danger explanation:");
    expect(notifications).toHaveLength(0);
  });

  const explanationFailureCases: [string, () => Promise<any>][] = [
    ["throws", async () => { throw new Error("provider offline"); }],
    ["returns an error stop reason", async () => assistantMessage("ignored", { stopReason: "error", errorMessage: "failed" })],
    ["returns an aborted stop reason", async () => assistantMessage("ignored", { stopReason: "aborted" })],
    ["returns empty text", async () => assistantMessage("")],
    ["returns whitespace text", async () => assistantMessage("  \n\t  ")],
  ];
  it.each(explanationFailureCases)("keeps the existing confirmation when complete %s", async (_case, complete) => {
    const { ctx, completeCalls, confirms, notifications } = setup({
      result: classifierResult(0.9),
      chatModel,
      complete,
      approved: false,
    });

    const decision = await handleGlobalToolCall(dangerousCall, ctx);

    expect(completeCalls).toHaveLength(1);
    expect(decision).toEqual({
      block: true,
      reason: "Tool call blocked: user declined or dismissed the danger confirmation (90%).",
    });
    expect(confirms).toHaveLength(1);
    expect(confirms[0][1]).toBe(expectedConfirmationSummary("bash", dangerousCall.input, 0.9, 0.6));
    expect(String(confirms[0][1])).not.toContain("Danger explanation:");
    expect(notifications).toHaveLength(0);
  });

  it("shows and clears the loading widget in TUI mode around the explanation request", async () => {
    const loadingLine = "⏳ pi-jev-guard · Asking openai/gpt-test to explain the danger…";
    const completion = deferred<any>();
    const completeStarted = deferred<void>();
    const { ctx, confirms, widgets } = setup({
      result: classifierResult(0.9),
      chatModel,
      complete: async () => {
        completeStarted.resolve();
        return completion.promise;
      },
      approved: false,
    });
    const originalConfirm = ctx.ui.confirm;
    let widgetsAtConfirm: any[] = [];
    ctx.ui.confirm = async (...args: any[]) => {
      widgetsAtConfirm = widgets.slice();
      return originalConfirm(...args);
    };

    const pending = handleGlobalToolCall(dangerousCall, ctx);
    await completeStarted.promise;

    expect(widgets.at(-1)?.[0]).toBe("pi-jev-guard");
    expect(widgets.at(-1)?.[1]).toContain(loadingLine);

    completion.resolve(assistantMessage("The command deletes files."));
    await expect(pending).resolves.toMatchObject({ block: true });

    expect(widgetsAtConfirm.at(-1)).toEqual(["pi-jev-guard", undefined]);
    expect(widgets.some(([id, content]) => id === "pi-jev-guard" && content === undefined)).toBe(true);
    expect(confirms).toHaveLength(1);
    expect(confirms[0][1]).toBe(
      `Danger explanation:\nThe command deletes files.\n\n${expectedConfirmationSummary("bash", dangerousCall.input, 0.9, 0.6)}`,
    );
  });

  it("clears the TUI loading widget when the explanation fails", async () => {
    const loadingLine = "⏳ pi-jev-guard · Asking openai/gpt-test to explain the danger…";
    const completion = deferred<any>();
    const completeStarted = deferred<void>();
    const { ctx, confirms, notifications, widgets } = setup({
      result: classifierResult(0.9),
      chatModel,
      complete: async () => {
        completeStarted.resolve();
        return completion.promise;
      },
      approved: false,
    });
    const originalConfirm = ctx.ui.confirm;
    let widgetsAtConfirm: any[] = [];
    ctx.ui.confirm = async (...args: any[]) => {
      widgetsAtConfirm = widgets.slice();
      return originalConfirm(...args);
    };

    const pending = handleGlobalToolCall(dangerousCall, ctx);
    await completeStarted.promise;
    expect(widgets.at(-1)?.[1]).toContain(loadingLine);

    completion.resolve(assistantMessage("ignored", { stopReason: "error" }));
    await expect(pending).resolves.toMatchObject({ block: true });

    expect(widgetsAtConfirm.at(-1)).toEqual(["pi-jev-guard", undefined]);
    expect(confirms).toHaveLength(1);
    expect(String(confirms[0][1])).not.toContain("Danger explanation:");
    expect(notifications).toHaveLength(0);
  });

  it("requests the explanation in non-TUI mode without setting a loading widget", async () => {
    const { ctx, completeCalls, confirms, widgets } = setup({
      result: classifierResult(0.9),
      chatModel,
      complete: async () => assistantMessage("The command deletes files."),
      mode: "json",
      approved: false,
    });

    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toMatchObject({ block: true });

    expect(completeCalls).toHaveLength(1);
    expect(widgets).toHaveLength(0);
    expect(confirms).toHaveLength(1);
    expect(String(confirms[0][1])).toContain("Danger explanation:\nThe command deletes files.\n\n");
  });

  it("includes the explanation in the user_bash confirmation", async () => {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    extension({
      on: (event: string, callback: (event: any, ctx: any) => Promise<unknown>) => handlers.set(event, callback),
      registerTool: () => {},
    } as any);
    const { ctx, confirms } = setup({
      result: classifierResult(0.9),
      chatModel,
      complete: async () => assistantMessage("Deletes the target directory."),
      approved: false,
    });

    await expect(
      handlers.get("user_bash")!({ command: dangerousCall.input.command, cwd: ctx.cwd }, ctx),
    ).resolves.toEqual({
      result: {
        output: expect.stringMatching(/blocked|declined/i),
        exitCode: 1,
        cancelled: false,
        truncated: false,
      },
    });
    expect(confirms).toHaveLength(1);
    expect(String(confirms[0][1]).startsWith("Danger explanation:\nDeletes the target directory.\n\n")).toBe(true);
    expect(String(confirms[0][1])).toContain(dangerousCall.input.command);
  });

  it("records explanation usage with the guard Tools role even when declined", async () => {
    const usage = {
      input: 20,
      output: 8,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 28,
      cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
    };
    const { ctx, confirms } = setup({
      result: classifierResult(0.9),
      chatModel,
      complete: async () => assistantMessage("The command deletes files.", { usage }),
      approved: false,
    });

    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toMatchObject({ block: true });

    expect(ctx.sessionManager.appendUsage).toHaveBeenCalledTimes(1);
    expect(ctx.sessionManager.appendUsage).toHaveBeenCalledWith(
      "guard",
      "Tools",
      "Danger explanation",
      usage,
      "jev explain",
    );
    expect(confirms).toHaveLength(1);
  });

  it("does not record explanation usage when the response has no usage", async () => {
    const { ctx } = setup({
      result: classifierResult(0.9),
      chatModel,
      complete: async () => assistantMessage("The command deletes files.", { usage: undefined }),
      approved: false,
    });

    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toMatchObject({ block: true });
    expect(ctx.sessionManager.appendUsage).not.toHaveBeenCalled();
  });

  it("keeps the confirmation and decision when recording explanation usage throws", async () => {
    const { ctx, confirms, notifications } = setup({
      result: classifierResult(0.9),
      chatModel,
      complete: async () => assistantMessage("The command deletes files."),
      approved: false,
    });
    ctx.sessionManager.appendUsage = vi.fn(() => {
      throw new Error("usage storage unavailable");
    });

    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toEqual({
      block: true,
      reason: "Tool call blocked: user declined or dismissed the danger confirmation (90%).",
    });
    expect(confirms).toHaveLength(1);
    expect(String(confirms[0][1])).toContain("Danger explanation:\nThe command deletes files.\n\n");
    expect(notifications).toHaveLength(0);
  });

  it("returns the expired-session block when the session shuts down while the explanation is pending", async () => {
    const dispatch = await lifecycleGuard();
    const completion = deferred<any>();
    const completeStarted = deferred<void>();
    const { ctx, confirms } = setup({
      result: classifierResult(0.9),
      chatModel,
      complete: async () => {
        completeStarted.resolve();
        return completion.promise;
      },
    });
    await dispatch("session_start", ctx);
    const pending = dispatch("tool_call", ctx, dangerousCall);
    await completeStarted.promise;

    await dispatch("session_shutdown", ctx);
    completion.resolve(assistantMessage("Too late."));

    await expect(pending).resolves.toEqual({
      block: true,
      reason: "Tool call blocked: guard session has shut down or was replaced.",
    });
    expect(confirms).toHaveLength(0);
  });

  describe("explanationTextFromMessage", () => {
    it("returns trimmed text for a stopped assistant message", () => {
      expect(explanationTextFromMessage(assistantMessage("  \n  The command deletes files. \t\n"))).toBe("The command deletes files.");
    });

    it.each(["error", "aborted"])("returns undefined for stopReason %s", (stopReason) => {
      expect(explanationTextFromMessage(assistantMessage("The command deletes files.", { stopReason }))).toBeUndefined();
    });

    it("returns undefined for empty and whitespace-only content", () => {
      expect(explanationTextFromMessage(assistantMessageWithContent([]))).toBeUndefined();
      expect(explanationTextFromMessage(assistantMessage(""))).toBeUndefined();
      expect(explanationTextFromMessage(assistantMessage(" \n\t "))).toBeUndefined();
    });

    it("concatenates multiple text blocks and ignores non-text blocks", () => {
      const message = assistantMessageWithContent([
        { type: "thinking", thinking: "hidden reasoning" },
        { type: "text", text: "  First part." },
        { type: "toolCall", id: "call-1", name: "bash", arguments: {} },
        { type: "text", text: "Second part.  " },
      ]);
      expect(explanationTextFromMessage(message)).toBe("First part.\nSecond part.");
    });
  });

  describe("explainDanger", () => {
    it("exposes the 15 second explanation timeout", () => {
      expect(EXPLANATION_TIMEOUT_MS).toBe(15_000);
    });

    it("returns undefined without calling streamSimple when no model is available", async () => {
      const streamSimple = vi.fn(() => ({ result: async () => assistantMessage("The command deletes files.") }));
      const hasConfiguredAuth = vi.fn(() => true);

      const result = await explainDanger({
        modelRegistry: { streamSimple, hasConfiguredAuth } as any,
        model: undefined,
        toolName: "bash",
        inputText: JSON.stringify(dangerousCall.input, null, 2),
        prompts: currentPrompts(),
      });

      expect(result).toBeUndefined();
      expect(streamSimple).not.toHaveBeenCalled();
    });

    it("returns undefined without calling streamSimple when auth is not configured", async () => {
      const streamSimple = vi.fn(() => ({ result: async () => assistantMessage("The command deletes files.") }));
      const hasConfiguredAuth = vi.fn(() => false);

      const result = await explainDanger({
        modelRegistry: { streamSimple, hasConfiguredAuth } as any,
        model: chatModel,
        toolName: "bash",
        inputText: JSON.stringify(dangerousCall.input, null, 2),
        prompts: currentPrompts(),
      });

      expect(result).toBeUndefined();
      expect(streamSimple).not.toHaveBeenCalled();
    });

    it("calls streamSimple with reasoning low, timeout, and signal, and returns text and usage", async () => {
      const usage = {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
      };
      const streamSimple = vi.fn(() => ({ result: async () => assistantMessage("  The command deletes files.  ", { usage }) }));
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const inputText = JSON.stringify(dangerousCall.input, null, 2);

      const result = await explainDanger({
        modelRegistry: { streamSimple, hasConfiguredAuth: vi.fn(() => true) } as any,
        model: chatModel,
        toolName: "bash",
        inputText,
        prompts: currentPrompts(),
      });

      expect(timeoutSpy).toHaveBeenCalledWith(15_000);
      expect(streamSimple).toHaveBeenCalledTimes(1);
      const [calledModel, context, requestOptions] = streamSimple.mock.calls[0] as any[];
      expect(calledModel).toBe(chatModel);
      expect(context).toEqual({
        messages: [{
          role: "user",
          content: buildExplanationPrompt("bash", inputText, currentPrompts()),
          timestamp: expect.any(Number),
        }],
      });
      expect(requestOptions.reasoning).toBe("low");
      expect(requestOptions.timeoutMs).toBe(15_000);
      expect(requestOptions.signal).toBeInstanceOf(AbortSignal);
      expect(result).toEqual({ text: "The command deletes files.", usage });
    });

    it("combines the supplied abort signal with the timeout signal", async () => {
      const controller = new AbortController();
      const started = deferred<AbortSignal>();
      const streamSimple = vi.fn((_model: any, _context: any, requestOptions: any) => ({
        result: () => {
          started.resolve(requestOptions.signal);
          return new Promise((resolve) => {
            requestOptions.signal.addEventListener(
              "abort",
              () => resolve(assistantMessage("ignored", { stopReason: "aborted" })),
              { once: true },
            );
          });
        },
      }));

      const pending = explainDanger({
        modelRegistry: { streamSimple, hasConfiguredAuth: vi.fn(() => true) } as any,
        model: chatModel,
        toolName: "bash",
        inputText: JSON.stringify(dangerousCall.input, null, 2),
        prompts: currentPrompts(),
        signal: controller.signal,
      });
      const combinedSignal = await started.promise;
      expect(combinedSignal.aborted).toBe(false);

      controller.abort();
      expect(combinedSignal.aborted).toBe(true);
      await expect(pending).resolves.toBeUndefined();
    });
  });

  it("does not ask for an explanation when the UI is unavailable", async () => {
    const { ctx, completeCalls, confirms, widgets } = setup({
      result: classifierResult(0.9),
      chatModel,
      hasUI: false,
    });

    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toEqual({
      block: true,
      reason: "Tool call blocked: danger probability is 90%, above 60%, and confirmation UI is unavailable.",
    });
    expect(completeCalls).toHaveLength(0);
    expect(widgets).toHaveLength(0);
    expect(confirms).toHaveLength(0);
  });

  it("does not ask for an explanation when the deterministic bypass allows the call", async () => {
    const configPath = path.join(configuredPromptDir(), "config.json");
    const tmpPath = path.join(temporaryRoot, "tmp-explanation.txt");
    writeFileSync(tmpPath, "tmp");
    writeFileSync(configPath, JSON.stringify({ allowTmpFiles: true }));
    const tmpSetup = setup({ result: classifierResult(0.9), chatModel, mode: "json" });

    await expect(handleGlobalToolCall({ toolName: "read", input: { path: tmpPath } }, tmpSetup.ctx)).resolves.toBeUndefined();
    expect(tmpSetup.completeCalls).toHaveLength(0);
    expect(tmpSetup.confirms).toHaveLength(0);

    const repoRoot = createGitProject("explanation-bypass");
    const repoFile = path.join(repoRoot, "file.txt");
    writeFileSync(repoFile, "repo");
    writeFileSync(configPath, JSON.stringify({ allowRepoFiles: true }));
    const repoSetup = setup({ result: classifierResult(0.9), chatModel, mode: "json", cwd: repoRoot });

    await expect(handleGlobalToolCall({ toolName: "read", input: { path: repoFile } }, repoSetup.ctx)).resolves.toBeUndefined();
    expect(repoSetup.completeCalls).toHaveLength(0);
    expect(repoSetup.confirms).toHaveLength(0);
  });

  it("does not ask for an explanation when classification fails", async () => {
    const { ctx, completeCalls, confirms, notifications } = setup({
      result: classifierResult(0.9),
      chatModel,
      classifyError: new Error("offline"),
    });

    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toEqual({
      block: true,
      reason: "Tool call blocked: danger assessment failed (offline).",
    });
    expect(completeCalls).toHaveLength(0);
    expect(confirms).toHaveLength(0);
    expect(notifications.some(([message, level]) => level === "error" && String(message).includes("offline"))).toBe(true);
  });

  it("does not ask for an explanation when the classifier result is invalid", async () => {
    const { ctx, completeCalls, confirms, notifications } = setup({
      result: { stopReason: "stop", answers: {} },
      chatModel,
    });

    await expect(handleGlobalToolCall(dangerousCall, ctx)).resolves.toEqual({
      block: true,
      reason: "Tool call blocked: danger assessment returned no valid result.",
    });
    expect(completeCalls).toHaveLength(0);
    expect(confirms).toHaveLength(0);
    expect(notifications.some(([message, level]) => level === "error" && String(message).includes("JEV response"))).toBe(true);
  });

  it("sends the same tool name, serialized input and current prompts to the explanation model", async () => {
    const { ctx, completeCalls } = setup({
      result: classifierResult(0.9),
      chatModel,
      approved: false,
    });

    await handleGlobalToolCall(dangerousCall, ctx);
    expect(completeCalls).toHaveLength(1);
    expect(completeCalls[0][1].messages).toEqual([{
      role: "user",
      content: buildExplanationPrompt("bash", JSON.stringify(dangerousCall.input, null, 2), currentPrompts()),
      timestamp: expect.any(Number),
    }]);

    writeFileSync(path.join(configuredPromptDir(), promptFiles[0]), "edited instructions for the next explanation");
    await handleGlobalToolCall(dangerousCall, ctx);
    expect(completeCalls).toHaveLength(2);
    const updatedPrompts = { ...currentPrompts(), instructions: "edited instructions for the next explanation" };
    expect(completeCalls[1][1].messages).toEqual([{
      role: "user",
      content: buildExplanationPrompt("bash", JSON.stringify(dangerousCall.input, null, 2), updatedPrompts),
      timestamp: expect.any(Number),
    }]);
    expect(completeCalls[1][1].messages[0].content).toContain("edited instructions for the next explanation");
  });

  it("replaces a pending allowed-flash timer with the loading widget and clears it before confirmation", async () => {
    vi.useFakeTimers();
    try {
      const completion = deferred<any>();
      const completeStarted = deferred<void>();
      const { ctx, confirms, widgets } = setup({
        result: classifierResult(0.9),
        chatModel,
        complete: async () => {
          completeStarted.resolve();
          return completion.promise;
        },
        approved: false,
      });
      let classifyCount = 0;
      ctx.modelRegistry.classify = async () =>
        ++classifyCount === 1 ? classifierResult(0.1) : classifierResult(0.9);
      const originalConfirm = ctx.ui.confirm;
      let widgetsAtConfirm: any[] = [];
      ctx.ui.confirm = async (...args: any[]) => {
        widgetsAtConfirm = widgets.slice();
        return originalConfirm(...args);
      };

      await expect(handleGlobalToolCall(safeCall, ctx)).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(1);

      const pending = handleGlobalToolCall(dangerousCall, ctx);
      await completeStarted.promise;

      const loadingLine = "⏳ pi-jev-guard · Asking openai/gpt-test to explain the danger…";
      expect(widgets.at(-1)?.[1]).toContain(loadingLine);
      expect(JSON.stringify(widgets)).not.toContain("Allowed");

      completion.resolve(assistantMessage("The command deletes files."));
      await expect(pending).resolves.toMatchObject({ block: true });

      expect(widgetsAtConfirm.at(-1)).toEqual(["pi-jev-guard", undefined]);
      expect(confirms).toHaveLength(1);
      expect(String(confirms[0][1])).toContain("Danger explanation:\nThe command deletes files.\n\n");
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("keeps an overlapping allowed call's widget when an earlier explanation finishes", async () => {
    vi.useFakeTimers();
    try {
      const completionA = deferred<any>();
      const completeStartedA = deferred<void>();
      const a = setup({
        result: classifierResult(0.9),
        chatModel,
        complete: async () => {
          completeStartedA.resolve();
          return completionA.promise;
        },
        approved: false,
      });
      const b = setup({
        result: classifierResult(0.1),
        chatModel,
      });
      b.ctx.ui = a.ctx.ui;

      const pendingA = handleGlobalToolCall(dangerousCall, a.ctx);
      await completeStartedA.promise;
      expect(JSON.stringify(a.widgets.at(-1)?.[1])).toContain(
        "⏳ pi-jev-guard · Asking openai/gpt-test to explain the danger…",
      );

      await expect(handleGlobalToolCall(safeCall, b.ctx)).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(100);
      expect(a.widgets.at(-1)?.[0]).toBe("pi-jev-guard");
      expect(JSON.stringify(a.widgets.at(-1)?.[1])).toContain("✅ pi-jev-guard · Allowed");

      completionA.resolve(assistantMessage("Danger explanation text."));
      await expect(pendingA).resolves.toEqual({
        block: true,
        reason: "Tool call blocked: user declined or dismissed the danger confirmation (90%).",
      });

      expect(a.widgets.at(-1)?.[0]).toBe("pi-jev-guard");
      expect(a.widgets.at(-1)?.[1]).toBeDefined();
      expect(JSON.stringify(a.widgets.at(-1)?.[1])).toContain("✅ pi-jev-guard · Allowed");
      expect(a.confirms).toHaveLength(1);
      expect(String(a.confirms[0][1])).toContain("Danger explanation:\nDanger explanation text.\n\n");
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("does not clear a replacement session's loading widget when an old explanation resolves", async () => {
    vi.useFakeTimers();
    try {
      const dispatch = await lifecycleGuard();
      const loadingLine = "⏳ pi-jev-guard · Asking openai/gpt-test to explain the danger…";
      const oldCompletion = deferred<any>();
      const oldStarted = deferred<void>();
      const oldSession = setup({
        result: classifierResult(0.9),
        chatModel,
        complete: async () => {
          oldStarted.resolve();
          return oldCompletion.promise;
        },
        approved: false,
      });
      const newCompletion = deferred<any>();
      const newStarted = deferred<void>();
      const replacement = setup({
        result: classifierResult(0.9),
        chatModel,
        complete: async () => {
          newStarted.resolve();
          return newCompletion.promise;
        },
        approved: false,
      });
      replacement.ctx.ui = oldSession.ctx.ui;

      await dispatch("session_start", oldSession.ctx);
      const oldRun = dispatch("tool_call", oldSession.ctx, dangerousCall);
      await oldStarted.promise;
      expect(oldSession.widgets.at(-1)).toEqual(["pi-jev-guard", [loadingLine]]);

      await dispatch("session_shutdown", oldSession.ctx);
      await dispatch("session_start", replacement.ctx);
      const newRun = dispatch("tool_call", replacement.ctx, dangerousCall);
      await newStarted.promise;
      expect(oldSession.widgets.at(-1)).toEqual(["pi-jev-guard", [loadingLine]]);

      oldCompletion.resolve(assistantMessage("Too late."));
      await expect(oldRun).resolves.toEqual({
        block: true,
        reason: "Tool call blocked: guard session has shut down or was replaced.",
      });
      expect(oldSession.widgets.at(-1)).toEqual(["pi-jev-guard", [loadingLine]]);

      newCompletion.resolve(assistantMessage("New explanation."));
      await expect(newRun).resolves.toMatchObject({ block: true });
      await dispatch("session_shutdown", replacement.ctx);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
