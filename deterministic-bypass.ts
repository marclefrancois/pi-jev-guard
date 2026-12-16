import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { execFile as execFileCallback } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { projectConfigPath, resolveProjectRoot, type ProjectRootResolution } from "./model-config.ts";
import { guardDir } from "./prompt-config.ts";

const execFile = promisify(execFileCallback);

export type BypassReason = "tmp" | "repo" | "tmp + repo";
export type BypassDecision = { allowed: true; reason: BypassReason } | { allowed: false };
export type BypassOptions = {
  cwd?: string;
  allowTmpFiles: boolean;
  allowRepoFiles: boolean;
  resolvedProjectRoot?: ProjectRootResolution;
};

type SupportedShellCommand = "rm" | "mv" | "cp" | "touch" | "mkdir" | "rmdir";

type ShellToken = {
  value: string;
  hasUnquotedGlob: boolean;
  hasMalformedBracket: boolean;
  hasEscapedOrQuoted: boolean;
};

type ParsedOperand = {
  token: ShellToken;
  afterEndOfOptions: boolean;
};

type ParsedSubcommand = {
  command: SupportedShellCommand;
  operands: ParsedOperand[];
  recursive: boolean;
};

type CommandFlagSpec = {
  short: ReadonlySet<string>;
  long: ReadonlySet<string>;
  minOperands: number;
};

const COMMAND_SPECS: Record<SupportedShellCommand, CommandFlagSpec> = {
  rm: {
    short: new Set(["r", "R", "f", "i", "v", "d", "n"]),
    long: new Set(["--recursive", "--force", "--verbose", "--interactive", "--dir"]),
    minOperands: 1,
  },
  mv: {
    short: new Set(["f", "i", "n", "v"]),
    long: new Set(["--force", "--interactive", "--no-clobber", "--verbose"]),
    minOperands: 2,
  },
  cp: {
    short: new Set(["r", "R", "f", "i", "n", "v", "p", "a"]),
    long: new Set(["--recursive", "--force", "--interactive", "--no-clobber", "--verbose", "--preserve", "--archive"]),
    minOperands: 2,
  },
  touch: {
    short: new Set(["c", "a", "m", "f", "v"]),
    long: new Set(["--no-create"]),
    minOperands: 1,
  },
  mkdir: {
    short: new Set(["p", "v"]),
    long: new Set(["--parents", "--verbose"]),
    minOperands: 1,
  },
  rmdir: {
    short: new Set(["p", "v"]),
    long: new Set(["--parents", "--verbose"]),
    minOperands: 1,
  },
};

const STRUCTURED_FILE_TOOLS = new Set(["read", "write", "edit"]);
const SHELL_TOOLS = new Set(["bash", "user_bash"]);
const DIRECTORY_MUTATION_COMMANDS = new Set<SupportedShellCommand>(["mv", "cp", "rm", "rmdir"]);
const MAX_SYMLINK_HOPS = 16;

function isSupportedShellCommand(name: string): name is SupportedShellCommand {
  return Object.prototype.hasOwnProperty.call(COMMAND_SPECS, name);
}

function parseShellCommand(command: string): ParsedSubcommand[] | undefined {
  if (command.includes("\n") || command.includes("\r")) return undefined;

  const subcommandTokens: ShellToken[][] = [];
  let currentTokens: ShellToken[] = [];
  let currentValue = "";
  let inToken = false;
  let hasUnquotedGlob = false;
  let hasMalformedBracket = false;
  let openBracket = false;
  let hasEscapedOrQuoted = false;
  let i = 0;

  const finishToken = () => {
    if (!inToken) return;
    if (openBracket) hasMalformedBracket = true;
    currentTokens.push({
      value: currentValue,
      hasUnquotedGlob,
      hasMalformedBracket,
      hasEscapedOrQuoted,
    });
    currentValue = "";
    inToken = false;
    hasUnquotedGlob = false;
    hasMalformedBracket = false;
    openBracket = false;
    hasEscapedOrQuoted = false;
  };

  const finishSubcommand = (): boolean => {
    finishToken();
    if (currentTokens.length === 0) return false;
    subcommandTokens.push(currentTokens);
    currentTokens = [];
    return true;
  };

  while (i < command.length) {
    const ch = command[i];

    if (ch === " " || ch === "\t") {
      finishToken();
      i++;
      continue;
    }

    if (ch === ";") {
      if (!finishSubcommand()) return undefined;
      i++;
      continue;
    }

    if (ch === "&") {
      if (command[i + 1] === "&") {
        if (!finishSubcommand()) return undefined;
        i += 2;
        continue;
      }
      return undefined;
    }

    if (
      ch === "|" ||
      ch === ">" ||
      ch === "<" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}" ||
      ch === "$" ||
      ch === "`" ||
      ch === "#"
    ) {
      return undefined;
    }

    if (ch === "~" && !inToken) {
      return undefined;
    }

    if (ch === "'") {
      inToken = true;
      hasEscapedOrQuoted = true;
      i++;
      let closed = false;
      while (i < command.length) {
        if (command[i] === "'") {
          closed = true;
          i++;
          break;
        }
        currentValue += command[i];
        i++;
      }
      if (!closed) return undefined;
      continue;
    }

    if (ch === '"') {
      inToken = true;
      hasEscapedOrQuoted = true;
      i++;
      let closed = false;
      while (i < command.length) {
        const inner = command[i];
        if (inner === "$" || inner === "`") return undefined;
        if (inner === '"') {
          closed = true;
          i++;
          break;
        }
        if (inner === "\\") {
          if (i + 1 >= command.length) return undefined;
          const next = command[i + 1];
          if (next === "$" || next === "`") return undefined;
          if (next === '"' || next === "\\") {
            currentValue += next;
          } else {
            currentValue += "\\" + next;
          }
          i += 2;
          continue;
        }
        currentValue += inner;
        i++;
      }
      if (!closed) return undefined;
      continue;
    }

    if (ch === "\\") {
      if (i + 1 >= command.length) return undefined;
      inToken = true;
      hasEscapedOrQuoted = true;
      currentValue += command[i + 1];
      i += 2;
      continue;
    }

    inToken = true;
    if (ch === "*" || ch === "?") {
      hasUnquotedGlob = true;
    } else if (ch === "[") {
      hasUnquotedGlob = true;
      openBracket = true;
    } else if (ch === "]") {
      if (openBracket) {
        openBracket = false;
      }
    }
    currentValue += ch;
    i++;
  }

  if (!finishSubcommand()) return undefined;

  const parsed: ParsedSubcommand[] = [];
  for (const tokens of subcommandTokens) {
    const first = tokens[0];
    if (!first || first.hasUnquotedGlob || !isSupportedShellCommand(first.value)) {
      return undefined;
    }
    const spec = COMMAND_SPECS[first.value];
    const operands: ParsedOperand[] = [];
    let recursive = false;
    let endOfOptions = false;

    for (let idx = 1; idx < tokens.length; idx++) {
      const token = tokens[idx];
      if (!endOfOptions && token.value === "--") {
        endOfOptions = true;
        continue;
      }
      if (!endOfOptions && token.value.startsWith("-")) {
        if (token.value === "-") return undefined;
        if (token.value.startsWith("--")) {
          if (!spec.long.has(token.value)) return undefined;
          if (first.value === "rm" && token.value === "--recursive") {
            recursive = true;
          }
        } else {
          for (let j = 1; j < token.value.length; j++) {
            const flag = token.value[j];
            if (!spec.short.has(flag)) return undefined;
            if (first.value === "rm" && (flag === "r" || flag === "R")) {
              recursive = true;
            }
          }
        }
        continue;
      }
      if (token.value.length === 0) return undefined;
      operands.push({ token, afterEndOfOptions: endOfOptions });
    }

    if (operands.length < spec.minOperands) return undefined;
    parsed.push({ command: first.value, operands, recursive });
  }

  return parsed;
}

async function expandOperand(operand: ParsedOperand, cwd: string): Promise<string[] | undefined> {
  const { token, afterEndOfOptions } = operand;
  if (token.hasMalformedBracket) return undefined;
  if (!token.hasUnquotedGlob) {
    return [token.value];
  }
  if (token.hasEscapedOrQuoted) {
    return undefined;
  }

  const pattern = token.value;
  try {
    const matches: string[] = [];
    if (path.isAbsolute(pattern)) {
      const root = path.parse(pattern).root;
      const relativePattern = path.relative(root, pattern);
      for await (const entry of fs.glob(relativePattern, { cwd: root })) {
        matches.push(path.join(root, entry));
      }
    } else {
      for await (const entry of fs.glob(pattern, { cwd })) {
        if (!afterEndOfOptions && entry.startsWith("-")) {
          return undefined;
        }
        matches.push(path.resolve(cwd, entry));
      }
    }
    return matches.length > 0 ? matches : undefined;
  } catch {
    return undefined;
  }
}

async function canonicalizeExistingOrAncestor(absPath: string): Promise<string | undefined> {
  const trailing: string[] = [];
  let current = path.resolve(absPath);

  while (true) {
    try {
      const real = await fs.realpath(current);
      return trailing.length === 0 ? real : path.join(real, ...trailing.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return undefined;
      }
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

async function resolveSymlinkTarget(absPath: string, depth = 0): Promise<string | undefined> {
  if (depth > MAX_SYMLINK_HOPS) return undefined;

  try {
    return await fs.realpath(absPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") return undefined;
  }

  let linkTarget: string;
  try {
    linkTarget = await fs.readlink(absPath);
  } catch {
    return undefined;
  }

  const resolvedTarget = path.resolve(path.dirname(absPath), linkTarget);
  try {
    const stats = await fs.lstat(resolvedTarget);
    if (stats.isSymbolicLink()) {
      return resolveSymlinkTarget(resolvedTarget, depth + 1);
    }
    return await fs.realpath(resolvedTarget);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return canonicalizeExistingOrAncestor(resolvedTarget);
    }
    return undefined;
  }
}

type ResolvedPathInfo = {
  isSymlink: boolean;
  symlinkPath: string;
  targetPath: string | undefined;
};

async function resolveSafePath(rawPath: string, cwd: string): Promise<ResolvedPathInfo | undefined> {
  const absPath = path.resolve(cwd, rawPath);
  try {
    const stats = await fs.lstat(absPath);
    if (stats.isSymbolicLink()) {
      const canonicalParent = await canonicalizeExistingOrAncestor(path.dirname(absPath));
      if (!canonicalParent) return undefined;
      const symlinkPath = path.join(canonicalParent, path.basename(absPath));
      const targetPath = await resolveSymlinkTarget(absPath);
      return { isSymlink: true, symlinkPath, targetPath };
    }
    const canonical = await fs.realpath(absPath);
    return { isSymlink: false, symlinkPath: canonical, targetPath: canonical };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      const canonical = await canonicalizeExistingOrAncestor(absPath);
      if (!canonical) return undefined;
      return { isSymlink: false, symlinkPath: canonical, targetPath: canonical };
    }
    return undefined;
  }
}

const CASE_INSENSITIVE_PATHS = process.platform === "darwin" || process.platform === "win32";

function normalizeForComparison(filePath: string): string {
  return CASE_INSENSITIVE_PATHS ? filePath.toLowerCase() : filePath;
}

function isStrictlyInside(child: string, root: string): boolean {
  const rel = path.relative(normalizeForComparison(root), normalizeForComparison(child));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSameOrInside(child: string, root: string): boolean {
  return normalizeForComparison(child) === normalizeForComparison(root) || isStrictlyInside(child, root);
}

async function collectTmpRoots(): Promise<string[]> {
  const candidates = [os.tmpdir(), "/tmp", "/private/tmp", process.env.TMPDIR].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  const roots = new Set<string>();
  for (const candidate of candidates) {
    try {
      roots.add(await fs.realpath(candidate));
    } catch {
      // Ignore missing platform-specific tmp roots (e.g. /private/tmp on Linux).
    }
  }
  return [...roots];
}

async function isGitIgnored(canonicalRepoRoot: string, canonicalPath: string): Promise<boolean | undefined> {
  const rel = path.relative(canonicalRepoRoot, canonicalPath);
  try {
    await execFile("git", ["check-ignore", "-q", "--", rel], { cwd: canonicalRepoRoot });
    return true;
  } catch (error) {
    const code = (error as { code?: number | string }).code;
    if (code === 1) {
      return false;
    }
    return undefined;
  }
}

type PathCheckContext = {
  allowTmpFiles: boolean;
  allowRepoFiles: boolean;
  tmpRoots: string[];
  canonicalRepoRoot: string | undefined;
  canonicalAgentGuardDir: string | undefined;
  protectedConfigFiles: Set<string>;
};

async function classifyPath(
  canonicalPath: string,
  isRecursiveRm: boolean,
  isDirectoryMutation: boolean,
  ctx: PathCheckContext,
): Promise<"tmp" | "repo" | undefined> {
  if (ctx.canonicalAgentGuardDir) {
    if (isSameOrInside(canonicalPath, ctx.canonicalAgentGuardDir)) {
      return undefined;
    }
    if (isDirectoryMutation && isStrictlyInside(ctx.canonicalAgentGuardDir, canonicalPath)) {
      return undefined;
    }
  }
  for (const protectedFile of ctx.protectedConfigFiles) {
    if (normalizeForComparison(canonicalPath) === normalizeForComparison(protectedFile)) {
      return undefined;
    }
    if (isDirectoryMutation && isSameOrInside(protectedFile, canonicalPath)) {
      return undefined;
    }
  }

  if (ctx.canonicalRepoRoot && isSameOrInside(canonicalPath, ctx.canonicalRepoRoot)) {
    if (!ctx.allowRepoFiles) return undefined;
    if (!isStrictlyInside(canonicalPath, ctx.canonicalRepoRoot)) return undefined;
    if (isSameOrInside(canonicalPath, path.join(ctx.canonicalRepoRoot, ".git"))) return undefined;
    if (isRecursiveRm) return undefined;

    const ignored = await isGitIgnored(ctx.canonicalRepoRoot, canonicalPath);
    if (ignored !== false) return undefined;
    return "repo";
  }

  if (ctx.allowTmpFiles) {
    for (const tmpRoot of ctx.tmpRoots) {
      if (isStrictlyInside(canonicalPath, tmpRoot)) {
        return "tmp";
      }
    }
  }

  return undefined;
}

async function buildPathCheckContext(
  cwd: string,
  defaultCwd: string,
  options: BypassOptions,
): Promise<PathCheckContext> {
  const { projectRoot, repoRoot } =
    options.resolvedProjectRoot && cwd === defaultCwd
      ? options.resolvedProjectRoot
      : await resolveProjectRoot(cwd);
  const [tmpRoots, canonicalAgentGuardDir, canonicalProjectConfig, canonicalRepoRoot] = await Promise.all([
    options.allowTmpFiles ? collectTmpRoots() : Promise.resolve([]),
    canonicalizeExistingOrAncestor(guardDir()),
    canonicalizeExistingOrAncestor(projectConfigPath(projectRoot)),
    repoRoot ? fs.realpath(repoRoot).catch(() => undefined) : Promise.resolve(undefined),
  ]);

  const protectedConfigFiles = new Set<string>();
  if (canonicalProjectConfig) {
    protectedConfigFiles.add(canonicalProjectConfig);
  }
  if (canonicalRepoRoot) {
    const repoConfig = await canonicalizeExistingOrAncestor(projectConfigPath(canonicalRepoRoot));
    if (repoConfig) {
      protectedConfigFiles.add(repoConfig);
    }
  }

  return {
    allowTmpFiles: options.allowTmpFiles,
    allowRepoFiles: options.allowRepoFiles,
    tmpRoots,
    canonicalRepoRoot,
    canonicalAgentGuardDir,
    protectedConfigFiles,
  };
}

export async function evaluateDeterministicBypass(
  event: Pick<ToolCallEvent, "toolName" | "input">,
  options: BypassOptions,
): Promise<BypassDecision> {
  if (!options.allowTmpFiles && !options.allowRepoFiles) {
    return { allowed: false };
  }

  const input = (event.input ?? {}) as Record<string, unknown>;
  const defaultCwd = options.cwd ? path.resolve(options.cwd) : process.cwd();

  type TargetCheck = {
    rawPath: string;
    isRm: boolean;
    isRecursiveRm: boolean;
    isDirectoryMutation: boolean;
    isMvSource: boolean;
    isMutationDest: boolean;
  };

  let effectiveCwd = defaultCwd;
  const subcommandTargets: TargetCheck[][] = [];

  if (STRUCTURED_FILE_TOOLS.has(event.toolName)) {
    if (typeof input.path !== "string" || input.path.length === 0) {
      return { allowed: false };
    }
    subcommandTargets.push([
      {
        rawPath: input.path,
        isRm: false,
        isRecursiveRm: false,
        isDirectoryMutation: false,
        isMvSource: false,
        isMutationDest: false,
      },
    ]);
  } else if (SHELL_TOOLS.has(event.toolName)) {
    if (typeof input.command !== "string" || input.command.trim().length === 0) {
      return { allowed: false };
    }
    if (event.toolName === "user_bash" && typeof input.cwd === "string" && input.cwd.length > 0) {
      effectiveCwd = path.resolve(input.cwd);
    }
    const subcommands = parseShellCommand(input.command);
    if (!subcommands) {
      return { allowed: false };
    }
    for (const sub of subcommands) {
      const isRm = sub.command === "rm";
      const isRecursiveRm = isRm && sub.recursive;
      const isDirectoryMutation = DIRECTORY_MUTATION_COMMANDS.has(sub.command);
      const isMv = sub.command === "mv";
      const isCopyOrMove = isMv || sub.command === "cp";
      const expandedPaths: string[] = [];

      for (const operand of sub.operands) {
        const expanded = await expandOperand(operand, effectiveCwd);
        if (!expanded) {
          return { allowed: false };
        }
        expandedPaths.push(...expanded);
      }

      if (expandedPaths.length === 0) {
        return { allowed: false };
      }

      const targets: TargetCheck[] = expandedPaths.map((matchedPath, idx) => ({
        rawPath: matchedPath,
        isRm,
        isRecursiveRm,
        isDirectoryMutation,
        isMvSource: isMv && idx < expandedPaths.length - 1,
        isMutationDest: isCopyOrMove && idx === expandedPaths.length - 1,
      }));
      subcommandTargets.push(targets);
    }
  } else {
    return { allowed: false };
  }

  if (subcommandTargets.length === 0) {
    return { allowed: false };
  }

  const ctx = await buildPathCheckContext(effectiveCwd, defaultCwd, options);
  const mutatedTargets: string[] = [];
  let usedTmp = false;
  let usedRepo = false;

  for (const targets of subcommandTargets) {
    const newMutatedDests: string[] = [];

    for (const target of targets) {
      const resolved = await resolveSafePath(target.rawPath, effectiveCwd);
      if (!resolved) {
        return { allowed: false };
      }

      if (mutatedTargets.length > 0) {
        const aliasCandidates = [resolved.symlinkPath];
        if (resolved.targetPath && resolved.targetPath !== resolved.symlinkPath) {
          aliasCandidates.push(resolved.targetPath);
        }
        for (const candidate of aliasCandidates) {
          if (mutatedTargets.some((earlierDest) => isSameOrInside(candidate, earlierDest))) {
            return { allowed: false };
          }
        }
      }

      const pathsToCheck: string[] = [resolved.symlinkPath];
      const forcesSymlinkDereference =
        target.rawPath.endsWith("/") ||
        target.rawPath.endsWith(path.sep) ||
        target.rawPath.endsWith("/.") ||
        target.rawPath.endsWith(`${path.sep}.`);
      if (resolved.isSymlink && (!target.isRm || forcesSymlinkDereference)) {
        if (!resolved.targetPath) {
          return { allowed: false };
        }
        pathsToCheck.push(resolved.targetPath);
      }

      let resolvedToRepo = false;
      for (const candidate of pathsToCheck) {
        const zone = await classifyPath(candidate, target.isRecursiveRm, target.isDirectoryMutation, ctx);
        if (!zone) {
          return { allowed: false };
        }
        if (zone === "tmp") {
          usedTmp = true;
        } else {
          usedRepo = true;
          resolvedToRepo = true;
        }
      }

      if (target.isMvSource && resolvedToRepo) {
        const absPath = path.resolve(effectiveCwd, target.rawPath);
        try {
          const stats = await fs.lstat(absPath);
          if (stats.isDirectory()) {
            return { allowed: false };
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENOENT") {
            return { allowed: false };
          }
        }
      }

      if (target.isMutationDest) {
        newMutatedDests.push(resolved.symlinkPath);
        if (resolved.targetPath && resolved.targetPath !== resolved.symlinkPath) {
          newMutatedDests.push(resolved.targetPath);
        }
      }
    }

    mutatedTargets.push(...newMutatedDests);
  }

  if (usedTmp && usedRepo) return { allowed: true, reason: "tmp + repo" };
  if (usedTmp) return { allowed: true, reason: "tmp" };
  if (usedRepo) return { allowed: true, reason: "repo" };
  return { allowed: false };
}
