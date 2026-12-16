import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const promptFiles = [
  "dangerous-instructions.md",
  "dangerous-true.md",
  "dangerous-false.md",
] as const;

export type PromptFile = (typeof promptFiles)[number];
export type Prompts = {
  instructions: string;
  dangerousTrue: string;
  dangerousFalse: string;
};

export function guardDir(): string {
  return path.join(getAgentDir(), "jev-guard");
}

export async function ensurePrompts(): Promise<void> {
  const directory = guardDir();
  await fs.mkdir(directory, { recursive: true });
  for (const file of promptFiles) {
    try {
      await fs.copyFile(new URL(`./prompts/${file}`, import.meta.url), path.join(directory, file), constants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export async function readPrompt(file: PromptFile): Promise<string> {
  return fs.readFile(path.join(guardDir(), file), "utf8");
}

export async function loadPrompts(): Promise<Prompts> {
  await ensurePrompts();
  const [instructions, dangerousTrue, dangerousFalse] = await Promise.all(promptFiles.map(readPrompt));
  const stripTrailingNewline = (text: string) => text.replace(/\r?\n$/, "");
  return {
    instructions: stripTrailingNewline(instructions),
    dangerousTrue: stripTrailingNewline(dangerousTrue),
    dangerousFalse: stripTrailingNewline(dangerousFalse),
  };
}

export async function savePrompt(file: PromptFile, content: string): Promise<void> {
  if (!content.trim()) throw new Error("Prompt content cannot be empty.");
  await writeGuardFile(file, content);
}

export async function writeAtomicFile(filePath: string, content: string): Promise<void> {
  const directory = path.dirname(filePath);
  const fileName = path.basename(filePath);
  await fs.mkdir(directory, { recursive: true });
  const temporary = path.join(directory, `.${fileName}.${randomUUID()}.tmp`);
  let handle: fs.FileHandle | undefined;
  let created = false;
  try {
    handle = await fs.open(temporary, "wx");
    created = true;
    await handle.writeFile(content, "utf8");
    await handle.close();
    handle = undefined;
    await fs.rename(temporary, filePath);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (created) await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

export async function writeGuardFile(file: string, content: string): Promise<void> {
  await writeAtomicFile(path.join(guardDir(), file), content);
}
