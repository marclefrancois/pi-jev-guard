# Jev Guard prompt configuration design

## Goal

Let users customize the three classifier prompts used by `pi-jev-guard`, with prompt files stored in the configured Pi agent directory and an interactive slash command to edit them.

## User-approved behavior

- Store prompts in a dedicated `<agent-dir>/jev-guard/` directory.
- Use Pi's configured agent directory, including `PI_CODING_AGENT_DIR`, rather than hardcoding `~/.pi/agent`.
- Copy each bundled prompt to its destination only when the destination file does not exist. Never replace an existing user file during setup.
- Read the user prompt files for each classifier request. An edit therefore applies to the next check without restarting Pi.
- Register `/jev-guard-config`. It opens a selector for the three prompts, then opens Pi's multiline editor with the selected prompt contents.
- After finishing with one prompt, return to prompt selection. Cancelling the selector exits the command.
- Reject an empty or whitespace-only edit and retain the current file. Report the rejection and return to prompt selection.
- Cancelling the editor leaves the file unchanged and returns to prompt selection.
- Report filesystem errors. Prompt setup or read failures must fail closed: the guard blocks the tool call instead of silently using bundled content.
- A save failure keeps the existing file and returns to prompt selection.

## Prompt files

The destination directory is `<agent-dir>/jev-guard/`. It contains one file for each bundled prompt:

- `dangerous-instructions.md`
- `dangerous-true.md`
- `dangerous-false.md`

The bundled files under the extension's `prompts/` directory remain the source for initial copies. Remove only a single trailing newline when loading text if this is required to preserve the current classifier prompt behavior.

## Runtime flow

At session start, create the destination directory and copy any missing files. Before classifying a tool call, load the three configured files and use their content to build the classifier context. If ensuring or reading any prompt fails, return a blocking result and notify the user when UI is available. Do not continue classification with a mixture of bundled and user prompts.

The setup and loading logic should be shared by session initialization, classifier calls, and the configuration command to keep path resolution and copy-if-missing behavior consistent. The path comes from Pi's exported `getAgentDir()` API.

## Command flow

`/jev-guard-config` first ensures that all three prompt files exist, preserving any existing files. It then repeatedly:

1. Show a selector for the three prompt files.
2. Exit if the selector is cancelled.
3. Read the selected file and open `ctx.ui.editor()` with its contents.
4. If the editor is cancelled, keep the file unchanged and return to the selector.
5. If the edited content is empty or whitespace-only, keep the file unchanged, notify the user, and return to the selector.
6. Save valid content to the selected file. Notify on success, or report the error without replacing the existing file, then return to the selector.

The command must handle unavailable UI and filesystem errors without throwing an unhandled error. Where Pi runs without dialog-capable UI, report that interactive editing is unavailable and exit without modifying prompt files.

## Failure behavior and safety

Prompt integrity is security-sensitive because these prompts influence a fail-closed danger classifier. A prompt read or initialization error must block tool execution. Do not silently use defaults after a configured prompt file cannot be read. Initialization and editor operations must not truncate or overwrite existing user prompts except when the user submits a valid non-empty edit. Save behavior should avoid leaving a partially written prompt if writing fails.

## Testing

Use the existing Vitest suite and test through the repository's `make check` target. Add tests for:

- Copying all three bundled prompts into a new dedicated directory.
- Preserving existing prompt files during setup.
- Resolving the configured agent directory.
- Using configured prompt contents in classifier requests, including changes made after extension initialization.
- Blocking a tool call when setup or any prompt read fails.
- Registering `/jev-guard-config` and selecting each prompt for editing.
- Returning to prompt selection after save, editor cancellation, blank-input rejection, and save failure.
- Retaining the existing file for cancelled, blank, and failed edits.
- Exiting cleanly when the selector is cancelled or UI is unavailable.

Tests must isolate filesystem access in a temporary directory or inject filesystem operations; they must not create or modify files in the developer's real Pi agent directory.

## Documentation

Update the README to describe the generated prompt files, their directory, how edits affect the next classification, and how to use `/jev-guard-config`.

## Scope exclusions

- No project-local prompt configuration.
- No reset-to-default command or automatic updates to existing customized files.
- No separate settings file or new dependency.
