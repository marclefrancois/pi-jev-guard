import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_ALLOW_REPO_FILES,
  DEFAULT_ALLOW_TMP_FILES,
  DEFAULT_CLASSIFIER_MODEL,
  DEFAULT_DANGER_THRESHOLD,
  loadGuardConfig,
  readGlobalConfig,
  readProjectConfig,
  resolveProjectRoot,
  saveGlobalConfigValue,
  saveProjectConfigValue,
  unsetProjectConfigValue,
} from "../model-config.ts";
import { evaluateDeterministicBypass } from "../deterministic-bypass.ts";

let temporaryRoot: string;
let agentDir: string;
let previousAgentDir: string | undefined;

beforeEach(() => {
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  temporaryRoot = mkdtempSync(path.join(os.tmpdir(), "pi-jev-bypass-test-"));
  agentDir = path.join(temporaryRoot, "agent");
  process.env.PI_CODING_AGENT_DIR = agentDir;
});
afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(temporaryRoot, { recursive: true, force: true });
});

function createRepo(name = "repo") {
  const repoRoot = path.join(temporaryRoot, name);
  mkdirSync(repoRoot, { recursive: true });
  execFileSync("git", ["init", "--quiet", repoRoot]);
  return repoRoot;
}

function event(toolName: string, input: Record<string, unknown>) {
  return { toolName, input } as any;
}

function fileEvent(toolName: string, target: string) {
  return event(toolName, { path: target });
}

const bothZones = { allowTmpFiles: true, allowRepoFiles: true };

describe("guard configuration", () => {
  it("returns default effective config when no global or project config exists", async () => {
    const cwd = mkdtempSync(path.join(temporaryRoot, "outside-"));
    const config = await loadGuardConfig(cwd);
    expect(config).toMatchObject({
      model: { provider: "typesafe", id: "jev-latest" },
      dangerThreshold: DEFAULT_DANGER_THRESHOLD,
      allowTmpFiles: DEFAULT_ALLOW_TMP_FILES,
      allowRepoFiles: DEFAULT_ALLOW_REPO_FILES,
      projectRoot: cwd,
      repoRoot: undefined,
    });
    expect(DEFAULT_CLASSIFIER_MODEL).toBe("typesafe/jev-latest");
  });

  it("resolves a repository subdirectory to its git top-level root and falls back outside git", async () => {
    const repoRoot = createRepo();
    const subdirectory = path.join(repoRoot, "nested", "child");
    mkdirSync(subdirectory, { recursive: true });
    await expect(resolveProjectRoot(subdirectory)).resolves.toEqual({ projectRoot: repoRoot, repoRoot });

    const outside = path.join(temporaryRoot, "not-a-repo");
    mkdirSync(outside);
    await expect(resolveProjectRoot(outside)).resolves.toEqual({ projectRoot: outside, repoRoot: undefined });
  });

  it("applies project overrides field-by-field and inherits unset values from global then defaults", async () => {
    const repoRoot = createRepo();
    await saveGlobalConfigValue("model", "other/model");
    await saveGlobalConfigValue("dangerThreshold", 0.35);
    await saveGlobalConfigValue("allowTmpFiles", true);
    await saveProjectConfigValue(repoRoot, "allowRepoFiles", true);
    await saveProjectConfigValue(repoRoot, "dangerThreshold", 0.8);

    const config = await loadGuardConfig(repoRoot);
    expect(config).toMatchObject({
      model: { provider: "other", id: "model" },
      dangerThreshold: 0.8,
      allowTmpFiles: true,
      allowRepoFiles: true,
      projectRoot: repoRoot,
      repoRoot,
    });
    expect(await readGlobalConfig()).toEqual({ model: "other/model", dangerThreshold: 0.35, allowTmpFiles: true });
    expect(await readProjectConfig(repoRoot)).toEqual({ allowRepoFiles: true, dangerThreshold: 0.8 });

    await unsetProjectConfigValue(repoRoot, "dangerThreshold");
    expect(await loadGuardConfig(repoRoot)).toMatchObject({ dangerThreshold: 0.35 });
    expect(await readProjectConfig(repoRoot)).toEqual({ allowRepoFiles: true });
  });

  it.each([
    ["malformed JSON", "{"],
    ["unknown keys", JSON.stringify({ bypassEverything: true })],
    ["invalid model", JSON.stringify({ model: 42 })],
    ["invalid threshold", JSON.stringify({ dangerThreshold: "0.4" })],
    ["invalid tmp flag", JSON.stringify({ allowTmpFiles: "true" })],
    ["invalid repo flag", JSON.stringify({ allowRepoFiles: 1 })],
  ])("fails closed for %s in global config", async (_name, contents) => {
    mkdirSync(path.join(agentDir, "jev-guard"), { recursive: true });
    writeFileSync(path.join(agentDir, "jev-guard", "config.json"), contents);
    await expect(loadGuardConfig(path.join(temporaryRoot, "outside"))).rejects.toThrow();
    await expect(readGlobalConfig()).rejects.toThrow();
  });

  it.each([
    ["malformed JSON", "{"],
    ["unknown keys", JSON.stringify({ bypassEverything: true })],
    ["invalid model", JSON.stringify({ model: 42 })],
    ["invalid threshold", JSON.stringify({ dangerThreshold: "0.4" })],
    ["invalid tmp flag", JSON.stringify({ allowTmpFiles: "true" })],
    ["invalid repo flag", JSON.stringify({ allowRepoFiles: 1 })],
  ])("fails closed for %s in project config", async (_name, contents) => {
    const repoRoot = createRepo();
    mkdirSync(path.join(repoRoot, ".pi"), { recursive: true });
    writeFileSync(path.join(repoRoot, ".pi", "jev-guard.json"), contents);
    await expect(loadGuardConfig(repoRoot)).rejects.toThrow();
    await expect(readProjectConfig(repoRoot)).rejects.toThrow();
  });

  it("creates project config atomically, preserves other keys, and removes overrides when reset", async () => {
    const repoRoot = createRepo();
    await saveProjectConfigValue(repoRoot, "model", "other/model");
    await saveProjectConfigValue(repoRoot, "allowTmpFiles", true);
    await saveProjectConfigValue(repoRoot, "allowRepoFiles", false);
    const configPath = path.join(repoRoot, ".pi", "jev-guard.json");
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
      model: "other/model",
      allowTmpFiles: true,
      allowRepoFiles: false,
    });
    expect(readdirSync(path.dirname(configPath))).toEqual(["jev-guard.json"]);

    await saveGlobalConfigValue("allowTmpFiles", false);
    await unsetProjectConfigValue(repoRoot, "allowTmpFiles");
    expect(await readProjectConfig(repoRoot)).toEqual({ model: "other/model", allowRepoFiles: false });
    expect(await loadGuardConfig(repoRoot)).toMatchObject({ allowTmpFiles: false });
  });
});

describe("deterministic bypass evaluator", () => {
  it("returns immediately when both zones are disabled", async () => {
    await expect(evaluateDeterministicBypass(fileEvent("read", path.join(os.tmpdir(), "anything")), {
      cwd: temporaryRoot, allowTmpFiles: false, allowRepoFiles: false,
    })).resolves.toEqual({ allowed: false });
  });

  it.each(["read", "write", "edit"])("allows structured %s paths strictly inside a tmp root", async (toolName) => {
    const target = path.join(temporaryRoot, "tmp-file.txt");
    writeFileSync(target, "contents");
    await expect(evaluateDeterministicBypass(fileEvent(toolName, target), {
      cwd: temporaryRoot, allowTmpFiles: true, allowRepoFiles: false,
    })).resolves.toEqual({ allowed: true, reason: "tmp" });
    await expect(evaluateDeterministicBypass(fileEvent(toolName, os.tmpdir()), {
      cwd: temporaryRoot, allowTmpFiles: true, allowRepoFiles: false,
    })).resolves.toEqual({ allowed: false });
  });

  it.each(["read", "write", "edit"])("allows tracked, dirty, untracked, and new repo files for structured %s", async (toolName) => {
    const repoRoot = createRepo();
    writeFileSync(path.join(repoRoot, "tracked.txt"), "tracked\n");
    execFileSync("git", ["-C", repoRoot, "add", "tracked.txt"]);
    execFileSync("git", ["-C", repoRoot, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "initial"]);
    writeFileSync(path.join(repoRoot, "tracked.txt"), "dirty\n");
    writeFileSync(path.join(repoRoot, "untracked.txt"), "untracked\n");
    for (const target of ["tracked.txt", "untracked.txt", "new/nested.txt"]) {
      await expect(evaluateDeterministicBypass(fileEvent(toolName, path.join(repoRoot, target)), {
        cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true,
      })).resolves.toEqual({ allowed: true, reason: "repo" });
    }
  });

  it("rejects repo roots, .git paths, ignored files, non-repo paths, traversals, and prefix lookalikes", async () => {
    const repoRoot = createRepo();
    const sibling = `${repoRoot}-sibling`;
    mkdirSync(sibling);
    writeFileSync(path.join(repoRoot, ".gitignore"), "ignored.txt\n");
    writeFileSync(path.join(repoRoot, "ignored.txt"), "ignored");
    for (const target of [repoRoot, path.join(repoRoot, ".git"), path.join(repoRoot, ".git", "config"), path.join(repoRoot, "ignored.txt"), path.join(sibling, "file"), path.join(repoRoot, "..", path.basename(sibling), "file")]) {
      await expect(evaluateDeterministicBypass(fileEvent("read", target), {
        cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true,
      })).resolves.toEqual({ allowed: false });
    }
    await expect(evaluateDeterministicBypass(fileEvent("read", path.join(temporaryRoot, "outside", "file")), {
      cwd: path.join(temporaryRoot, "outside"), allowTmpFiles: false, allowRepoFiles: true,
    })).resolves.toEqual({ allowed: false });
  });

  it("always falls back for guard configuration files in project and agent directories", async () => {
    const repoRoot = createRepo();
    mkdirSync(path.join(repoRoot, ".pi"), { recursive: true });
    const targets = [path.join(repoRoot, ".pi", "jev-guard.json"), path.join(agentDir, "jev-guard", "config.json")];
    for (const target of targets) {
      for (const toolName of ["read", "write", "edit"]) {
        await expect(evaluateDeterministicBypass(fileEvent(toolName, target), { cwd: repoRoot, ...bothZones })).resolves.toEqual({ allowed: false });
      }
      await expect(evaluateDeterministicBypass(event("bash", { command: `rm ${JSON.stringify(target)}` }), { cwd: repoRoot, ...bothZones })).resolves.toEqual({ allowed: false });
    }
  });

  it("rejects symlink targets and symlinked parent escapes, but permits unlinking an in-zone symlink", async () => {
    const repoRoot = createRepo();
    const outside = path.join(temporaryRoot, "outside.txt");
    writeFileSync(outside, "outside");
    symlinkSync(outside, path.join(repoRoot, "escape.txt"));
    mkdirSync(path.join(repoRoot, "linkdir"));
    symlinkSync(path.join(temporaryRoot, "outside-dir"), path.join(repoRoot, "linkdir", "parent"));
    mkdirSync(path.join(temporaryRoot, "outside-dir"));
    symlinkSync(path.join(repoRoot, "tracked-target.txt"), path.join(repoRoot, "in-zone-link.txt"));

    for (const toolName of ["read", "write", "edit"]) {
      await expect(evaluateDeterministicBypass(fileEvent(toolName, path.join(repoRoot, "escape.txt")), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: false });
      await expect(evaluateDeterministicBypass(fileEvent(toolName, path.join(repoRoot, "linkdir", "parent", "new.txt")), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: false });
      await expect(evaluateDeterministicBypass(fileEvent(toolName, path.join(repoRoot, "in-zone-link.txt")), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: true, reason: "repo" });
    }
    await expect(evaluateDeterministicBypass(event("bash", { command: `rm ${path.join(repoRoot, "escape.txt")}` }), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: true, reason: "repo" });
  });

  it.each([
    ["missing", {}],
    ["empty", { path: "" }],
    ["non-string", { path: 12 }],
  ])("rejects %s structured path input", async (_label, input) => {
    await expect(evaluateDeterministicBypass(event("read", input), { cwd: temporaryRoot, ...bothZones })).resolves.toEqual({ allowed: false });
  });

  it("rejects unsupported structured tools", async () => {
    await expect(evaluateDeterministicBypass(event("custom_tool", { path: path.join(temporaryRoot, "file") }), { cwd: temporaryRoot, ...bothZones })).resolves.toEqual({ allowed: false });
  });

  it.each([
    ["rm", "-f"], ["touch", "-v"], ["mkdir", "-p"], ["rmdir", "-p"], ["rm", "-i"], ["rm", "-n"], ["rm", "-d"], ["rm", "-r"], ["rm", "-R"], ["rm", "-rf"], ["rm", "-fR"], ["rm", "--recursive"], ["rm", "--"],
  ])("accepts supported shell command %s %s in tmp", async (command, flags) => {
    const target = path.join(temporaryRoot, `target-${Math.random()}`);
    await expect(evaluateDeterministicBypass(event("bash", { command: `${command} ${flags} ${target}` }), {
      cwd: temporaryRoot, allowTmpFiles: true, allowRepoFiles: false,
    })).resolves.toEqual({ allowed: true, reason: "tmp" });
  });

  it.each(["&&", ";"])("accepts chained commands joined by %s and combines zone reasons", async (joiner) => {
    const repoRoot = createRepo();
    const command = `touch '${path.join(temporaryRoot, "one file")}' ${joiner} mkdir "${path.join(repoRoot, "new dir")}"`;
    await expect(evaluateDeterministicBypass(event("bash", { command }), { cwd: repoRoot, ...bothZones })).resolves.toEqual({ allowed: true, reason: "tmp + repo" });
  });

  it.each([
    `touch ${path.join(os.tmpdir(), "jev-good")} && cat /etc/passwd`,
    `touch ${path.join(os.tmpdir(), "jev-good")}; rm -rf ${path.join("/", "repo", "dir")}`,
  ])("rejects a partially invalid chain: %s", async (command) => {
    await expect(evaluateDeterministicBypass(event("bash", { command }), { cwd: temporaryRoot, ...bothZones })).resolves.toEqual({ allowed: false });
  });

  it.each([
    (repo: string) => `mv ${path.join(repo, "a")} /outside/b`,
    (repo: string) => `cp /etc/passwd ${path.join(repo, "x")}`,
    (repo: string) => `cp ${path.join(repo, "a")} /outside/`,
  ])("requires every shell operand to be in an enabled zone", async (commandFor) => {
    const repoRoot = createRepo();
    await expect(evaluateDeterministicBypass(event("bash", { command: commandFor(repoRoot) }), { cwd: repoRoot, ...bothZones })).resolves.toEqual({ allowed: false });
  });

  it("rejects shell commands targeting zone roots and .git paths", async () => {
    const repoRoot = createRepo();
    for (const command of [
      `rm -rf ${os.tmpdir()}`,
      `rmdir ${repoRoot}`,
      `touch ${path.join(repoRoot, ".git", "x")}`,
      `rm ${path.join(repoRoot, ".git", "index")}`,
    ]) {
      await expect(evaluateDeterministicBypass(event("bash", { command }), { cwd: repoRoot, ...bothZones })).resolves.toEqual({ allowed: false });
    }
  });

  it("supports quoted paths and backslash escapes while treating quoted globs literally", async () => {
    const repoRoot = createRepo();
    const quoted = path.join(repoRoot, "a file.txt");
    writeFileSync(quoted, "x");
    await expect(evaluateDeterministicBypass(event("bash", { command: `touch '${quoted}'` }), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: true, reason: "repo" });
    await expect(evaluateDeterministicBypass(event("bash", { command: `touch "${quoted}"` }), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: true, reason: "repo" });
    await expect(evaluateDeterministicBypass(event("bash", { command: `touch ${path.join(repoRoot, "a\\ file.txt")}` }), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: true, reason: "repo" });
    await expect(evaluateDeterministicBypass(event("bash", { command: `touch '${path.join(repoRoot, "literal-*.txt")}'` }), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: true, reason: "repo" });
  });

  it.each([
    `touch "${path.join(os.tmpdir(), "$VAR")}"`,
    "touch \"" + path.join(os.tmpdir(), "`echo x`") + "\"", 
  ])("rejects expansion inside double quotes: %s", async (command) => {
    await expect(evaluateDeterministicBypass(event("bash", { command }), { cwd: temporaryRoot, ...bothZones })).resolves.toEqual({ allowed: false });
  });

  it("uses user_bash input cwd to resolve relative operands", async () => {
    const repoRoot = createRepo();
    await expect(evaluateDeterministicBypass(event("user_bash", { command: "touch relative.txt", cwd: repoRoot }), { cwd: temporaryRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: true, reason: "repo" });
  });

  it("expands simple globs, rejects unmatched or malformed patterns, and validates every match", async () => {
    const repoRoot = createRepo();
    writeFileSync(path.join(repoRoot, "first.txt"), "1");
    writeFileSync(path.join(repoRoot, "second.txt"), "2");
    await expect(evaluateDeterministicBypass(event("rm", { path: "unused" }), { cwd: repoRoot, ...bothZones })).resolves.toEqual({ allowed: false });
    await expect(evaluateDeterministicBypass(event("bash", { command: `touch ${path.join(repoRoot, "*.txt")}` }), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: true, reason: "repo" });
    await expect(evaluateDeterministicBypass(event("bash", { command: `touch ${path.join(repoRoot, "missing-*.txt")}` }), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: false });
    await expect(evaluateDeterministicBypass(event("bash", { command: `touch ${path.join(repoRoot, "[broken")}` }), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: false });
    writeFileSync(path.join(repoRoot, ".gitignore"), "ignored-*.txt\n");
    writeFileSync(path.join(repoRoot, "ignored-one.txt"), "ignored");
    await expect(evaluateDeterministicBypass(event("bash", { command: `touch ${path.join(repoRoot, "*.txt")}` }), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: false });
  });

  it.each([
    ["pipe", "touch /tmp/a | touch /tmp/b"],
    ["logical OR", "touch /tmp/a || touch /tmp/b"],
    ["output redirection", "touch /tmp/a > /tmp/b"],
    ["input redirection", "touch < /tmp/a"],
    ["append redirection", "touch /tmp/a >> /tmp/b"],
    ["background", "touch /tmp/a &"],
    ["command substitution", "touch $(echo /tmp/a)"],
    ["backtick substitution", "touch `/bin/echo /tmp/a`"],
    ["subshell", "(touch /tmp/a)"],
    ["brace group", "{ touch /tmp/a; }"],
    ["variable expansion", "touch $VAR"],
    ["braced variable expansion", "touch ${VAR}"],
    ["tilde expansion", "touch ~/file"],
    ["newline", "touch /tmp/a\ntouch /tmp/b"],
    ["comment", "touch /tmp/a # nope"],
    ["unclosed quote", "touch '/tmp/a"],
    ["zero operands", "rm -f"],
    ["one mv operand", "mv /tmp/a"],
    ["one cp operand", "cp /tmp/a"],
    ["unsupported command", "cat /tmp/a"],
    ["unknown flag", "rm --unknown /tmp/a"],
  ])("rejects complex or unsupported shell syntax (%s)", async (_name, command) => {
    await expect(evaluateDeterministicBypass(event("bash", { command }), { cwd: temporaryRoot, ...bothZones })).resolves.toEqual({ allowed: false });
  });

  it.each(["-r", "-R", "-rf", "-fR", "--recursive"])("permits recursive rm %s in tmp, never in repo", async (flag) => {
    const repoRoot = createRepo();
    const tmpCommand = `rm ${flag} ${path.join(temporaryRoot, "nested-dir")}`;
    const repoCommand = `rm ${flag} ${path.join(repoRoot, "nested-dir")}`;
    await expect(evaluateDeterministicBypass(event("bash", { command: tmpCommand }), { cwd: repoRoot, allowTmpFiles: true, allowRepoFiles: false })).resolves.toEqual({ allowed: true, reason: "tmp" });
    await expect(evaluateDeterministicBypass(event("bash", { command: repoCommand }), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: false });
  });

  it("still permits non-recursive file rm and rmdir in a repository", async () => {
    const repoRoot = createRepo();
    for (const command of [`rm ${path.join(repoRoot, "file.txt")}`, `rmdir ${path.join(repoRoot, "empty-dir")}`]) {
      await expect(evaluateDeterministicBypass(event("bash", { command }), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: true, reason: "repo" });
    }
  });

  it("rejects a repo glob whose match can be injected as an rm flag", async () => {
    const repoRoot = createRepo();
    writeFileSync(path.join(repoRoot, "-rf"), "");
    mkdirSync(path.join(repoRoot, "dir"));
    writeFileSync(path.join(repoRoot, "dir", "file.txt"), "contents");
    writeFileSync(path.join(repoRoot, "safe.txt"), "contents");

    await expect(evaluateDeterministicBypass(event("bash", { command: "rm *" }), {
      cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true,
    })).resolves.toEqual({ allowed: false });
    await expect(evaluateDeterministicBypass(event("bash", { command: "rm -- *.txt" }), {
      cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true,
    })).resolves.toEqual({ allowed: true, reason: "repo" });
  });

  it("uses options.cwd for bash rather than event.input.cwd", async () => {
    const outsideNonAllowedDir = os.homedir();
    const eventWithDifferentCwd = event("bash", { command: "rm -f important.txt", cwd: temporaryRoot });

    await expect(evaluateDeterministicBypass(eventWithDifferentCwd, {
      cwd: outsideNonAllowedDir, allowTmpFiles: true, allowRepoFiles: false,
    })).resolves.toEqual({ allowed: false });
  });

  it("protects project and agent config paths when shell operands are their ancestors", async () => {
    const repoRoot = createRepo();
    const projectPiDir = path.join(repoRoot, ".pi");
    const projectConfig = path.join(projectPiDir, "jev-guard.json");
    const tmpConfig = path.join(temporaryRoot, "jev-guard.json");
    mkdirSync(projectPiDir, { recursive: true });
    writeFileSync(projectConfig, "{}");
    writeFileSync(tmpConfig, "{}");

    for (const command of [
      `mv ${JSON.stringify(tmpConfig)} ${JSON.stringify(projectPiDir)}`,
      `cp ${JSON.stringify(tmpConfig)} ${JSON.stringify(projectPiDir)}`,
      `mv ${JSON.stringify(projectPiDir)} ${JSON.stringify(path.join(repoRoot, ".pi-old"))}`,
    ]) {
      await expect(evaluateDeterministicBypass(event("bash", { command }), {
        cwd: repoRoot, allowTmpFiles: true, allowRepoFiles: true,
      })).resolves.toEqual({ allowed: false });
    }

    rmSync(projectPiDir, { recursive: true, force: true });
    for (const command of [
      `mv ${JSON.stringify(tmpConfig)} ${JSON.stringify(projectPiDir)}`,
      `cp ${JSON.stringify(tmpConfig)} ${JSON.stringify(projectPiDir)}`,
    ]) {
      await expect(evaluateDeterministicBypass(event("bash", { command }), {
        cwd: repoRoot, allowTmpFiles: true, allowRepoFiles: true,
      })).resolves.toEqual({ allowed: false });
    }

    mkdirSync(path.join(agentDir, "jev-guard"), { recursive: true });
    writeFileSync(path.join(agentDir, "jev-guard", "config.json"), "{}");
    const renamedAgentDir = path.join(temporaryRoot, "agent-renamed");
    await expect(evaluateDeterministicBypass(event("bash", {
      command: `mv ${JSON.stringify(agentDir)} ${JSON.stringify(renamedAgentDir)}`,
    }), { cwd: repoRoot, allowTmpFiles: true, allowRepoFiles: true })).resolves.toEqual({ allowed: false });
  });

  it("rejects moving repository directories out of the repo but permits file moves", async () => {
    const repoRoot = createRepo();
    const sourceDir = path.join(repoRoot, "src");
    mkdirSync(sourceDir);
    writeFileSync(path.join(sourceDir, "file.txt"), "contents");
    const trash = path.join(temporaryRoot, "trash");

    await expect(evaluateDeterministicBypass(event("bash", {
      command: `mv ${JSON.stringify(sourceDir)} ${JSON.stringify(trash)} && rm -rf ${JSON.stringify(trash)}`,
    }), { cwd: repoRoot, allowTmpFiles: true, allowRepoFiles: true })).resolves.toEqual({ allowed: false });
    await expect(evaluateDeterministicBypass(event("bash", {
      command: `mv ${JSON.stringify(sourceDir)} ${JSON.stringify(path.join(repoRoot, "src-moved"))}`,
    }), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: false });
    await expect(evaluateDeterministicBypass(event("bash", {
      command: `mv ${JSON.stringify(path.join(repoRoot, "a.txt"))} ${JSON.stringify(path.join(repoRoot, "b.txt"))}`,
    }), { cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true })).resolves.toEqual({ allowed: true, reason: "repo" });
  });

  it("rechecks chained copy destinations after earlier commands create symlink aliases", async () => {
    const repoRoot = createRepo();
    const sourceDir = path.join(temporaryRoot, "d");
    const payload = path.join(temporaryRoot, "payload");
    mkdirSync(sourceDir);
    writeFileSync(payload, "payload");
    symlinkSync(path.join("/", `pi-jev-guard-outside-${process.pid}`), path.join(sourceDir, "link"));

    const aliasingChain = `cp -r ${JSON.stringify(sourceDir)} ${JSON.stringify(path.join(repoRoot, "x"))}; cp ${JSON.stringify(payload)} ${JSON.stringify(path.join(repoRoot, "x", "link", "file"))}`;
    await expect(evaluateDeterministicBypass(event("bash", { command: aliasingChain }), {
      cwd: repoRoot, allowTmpFiles: true, allowRepoFiles: true,
    })).resolves.toEqual({ allowed: false });

    const nonOverlappingChain = `cp ${JSON.stringify(payload)} ${JSON.stringify(path.join(repoRoot, "a.txt"))} && touch ${JSON.stringify(path.join(repoRoot, "b.txt"))}`;
    await expect(evaluateDeterministicBypass(event("bash", { command: nonOverlappingChain }), {
      cwd: repoRoot, allowTmpFiles: true, allowRepoFiles: true,
    })).resolves.toEqual({ allowed: true, reason: "tmp + repo" });
  });

  it("parses quoted flags identically to unquoted flags before --", async () => {
    const repoRoot = createRepo();
    const targetDir = path.join(repoRoot, "nested");
    mkdirSync(targetDir);

    for (const command of [
      `rm "-rf" ${JSON.stringify(targetDir)}`,
      `rm '-r' ${JSON.stringify(targetDir)}`,
      `rm "--recursive" ${JSON.stringify(targetDir)}`,
      `cp "-s" ${JSON.stringify(path.join(repoRoot, "a.txt"))} ${JSON.stringify(path.join(repoRoot, "b.txt"))}`,
    ]) {
      await expect(evaluateDeterministicBypass(event("bash", { command }), {
        cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true,
      })).resolves.toEqual({ allowed: false });
    }

    await expect(evaluateDeterministicBypass(event("bash", { command: `rm "--" "-rf"` }), {
      cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true,
    })).resolves.toEqual({ allowed: true, reason: "repo" });
  });

  it("rejects rm on a symlink with trailing slash or /. when target is outside allowed zones", async () => {
    const outsideDir = path.join(os.homedir(), `.pi-jev-guard-nonexistent-${process.pid}`);
    const tmpLink = path.join(temporaryRoot, "escape-link");
    symlinkSync(outsideDir, tmpLink);

    for (const suffix of ["/", "/."]) {
      await expect(evaluateDeterministicBypass(event("bash", { command: `rm -rf ${tmpLink}${suffix}` }), {
        cwd: temporaryRoot, allowTmpFiles: true, allowRepoFiles: false,
      })).resolves.toEqual({ allowed: false });
    }

    await expect(evaluateDeterministicBypass(event("bash", { command: `rm -rf ${tmpLink}` }), {
      cwd: temporaryRoot, allowTmpFiles: true, allowRepoFiles: false,
    })).resolves.toEqual({ allowed: true, reason: "tmp" });
  });

  it("rejects mixed quoted or escaped tokens with unquoted globs", async () => {
    const repoRoot = createRepo();
    writeFileSync(path.join(repoRoot, "afoo.txt"), "1");
    writeFileSync(path.join(repoRoot, "[a]foo.txt"), "2");

    for (const command of [
      `touch '[a]'*.txt`,
      `touch "[a]"*.txt`,
      `touch \\**.txt`,
      `touch a\\*.txt*`,
    ]) {
      await expect(evaluateDeterministicBypass(event("bash", { command }), {
        cwd: repoRoot, allowTmpFiles: false, allowRepoFiles: true,
      })).resolves.toEqual({ allowed: false });
    }
  });

  it.runIf(process.platform === "darwin" || process.platform === "win32")(
    "protects guard config files case-insensitively on case-insensitive platforms",
    async () => {
      const repoRoot = createRepo();
      for (const target of [
        path.join(repoRoot, ".PI", "jev-guard.json"),
        path.join(repoRoot, ".pi", "JEV-GUARD.JSON"),
        path.join(agentDir, "JEV-GUARD", "config.json"),
      ]) {
        await expect(evaluateDeterministicBypass(fileEvent("write", target), {
          cwd: repoRoot, ...bothZones,
        })).resolves.toEqual({ allowed: false });
      }
    },
  );
});
