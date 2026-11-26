import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-tui", () => ({
  matchesKey: (input: unknown, key: string) => input === key,
}));

import extension, { buildDangerContext, handleGlobalToolCall } from "../index.ts";

function classifierResult(probability: number, extra: Record<string, unknown> = {}) {
  return {
    stopReason: "stop",
    answers: { dangerous: { type: "bool", probability } },
    ...extra,
  } as any;
}

function setup(options: {
  result?: any;
  model?: unknown;
  classifyError?: Error;
  hasUI?: boolean;
  mode?: string;
  approved?: boolean;
} = {}) {
  const model = options.model === undefined ? { provider: "typesafe", id: "jev-latest" } : options.model;
  const classifyCalls: any[] = [];
  const confirms: any[] = [];
  const notifications: any[] = [];
  const widgets: any[] = [];
  const terminalInputHandlers: ((input: any) => unknown)[] = [];
  const unsubscribeTerminalInput: any[] = [];
  const ctx = {
    modelRegistry: {
      getModelOfType: (...args: any[]) => (classifyCalls.push({ lookup: args }), model),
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
      setWidget: (...args: any[]) => widgets.push(args),
      onTerminalInput: (handler: (input: any) => unknown) => {
        terminalInputHandlers.push(handler);
        const unsubscribe = () => unsubscribeTerminalInput.push(handler);
        return unsubscribe;
      },
    },
  } as any;
  return { ctx, classifyCalls, confirms, notifications, widgets, terminalInputHandlers, unsubscribeTerminalInput };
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
      : { command: dangerousCall.input.command, cwd: "/workspace" });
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

    await handlers.get("tool_call")!({ toolName: "bash", input: { command: "pwd", cwd: "/workspace" } }, ctx);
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
    expect(expandedWidgetText).toContain("/workspace");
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

      await handlers.get("tool_call")!({ toolName: "bash", input: { command: "pwd", cwd: "/workspace" } }, ctx);
      vi.runOnlyPendingTimers();

      expect(widgets).toHaveLength(2);
      for (let repeat = 0; repeat < 5; repeat++) terminalInputHandlers[0]("ctrl+shift+g");

      expect(widgets).toHaveLength(3);
      const expandedWidgetText = JSON.stringify(widgets[2]);
      expect(expandedWidgetText).toContain("pwd");
      expect(expandedWidgetText).toContain("/workspace");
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
    await handlers.get("user_bash")!({ command: "pwd", cwd: "/workspace" }, ctx);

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

    await handlers.get("user_bash")!({ command: "git status --short", cwd: "/workspace/project" }, ctx);

    const classification = classifyCalls.find((call) => call.classify)?.classify;
    expect(classification[1].state).toMatchObject({
      toolName: "user_bash",
      input: JSON.stringify({ command: "git status --short", cwd: "/workspace/project" }, null, 2),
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
      : { command: "rm -rf /tmp/pi-jev-guard-test", cwd: "/workspace" };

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
