# @marclefrancois/pi-jev-guard

A fail-closed danger-confirmation guard for Pi tool calls.

Every tool call (and every user shell command) is assessed by a decision
model (by default `typesafe/jev-latest`) before it runs. Calls scoring above the
configured danger threshold (0.60 by default) require explicit confirmation.
Calls at or below the threshold run normally, with a small widget showing the
score.

## How it works

- The extension hooks `tool_call` and `user_bash`.
- Optional deterministic bypass (`allowTmpFiles`, `allowRepoFiles`, both `false`
  by default) can allow safe file operations in system temporary directories or
  the current Git repository without invoking the classifier.
- Otherwise, each call is serialized (tool name + input, capped at 12 000
  characters) and sent to the classifier as a `bool` question ("could executing
  this tool call cause significant harm...?"). The classifier prompt treats file
  or directory deletion (`rm`, `rm -rf`) as destructive even inside a worktree.
- Danger score ≤ danger threshold (default 0.60) → allowed. A TUI widget shows
  the score; Ctrl+Shift+G toggles the expanded view.
- Danger score > danger threshold (default 0.60) → a confirmation prompt is
  shown. If the user declines, dismisses, or no UI is available, the call is
  **blocked**.
- When a confirmation is required and UI is available, the guard asks the
  current Pi session chat model to explain what is dangerous in that call. The
  explanation uses the same three JEV prompt files
  (`dangerous-instructions.md`, `dangerous-true.md`, `dangerous-false.md`),
  tool name and serialized input that were sent to the classifier. The
  explanation is shown in the confirmation dialog before the raw tool input.
- In TUI mode, a loading line (`⏳ pi-jev-guard · Asking <provider>/<model> to
  explain the danger…`) is shown in the widget while the explanation request
  is pending.
- The explanation request has a hard timeout of 10 seconds.
- Any explanation failure (no chat model, no configured auth, request error,
  timeout, aborted response, empty text) is silently ignored and falls back to
  the existing confirmation without an explanation. It never changes the
  allow/confirm/block decision and never blocks the call.
- No explanation is requested for allowed calls, deterministically bypassed
  calls, or calls blocked because no UI is available.
- No new configuration is required: the guard uses Pi's configured session
  model and credentials through the model registry. No API key is stored in
  `config.json`, and `/jev-guard-config` has no new entry for this.
- Fail-closed: invalid global or project config, prompt setup or read failure,
  classifier unavailable, assessment error, invalid response, or a shut-down
  session all result in a block.
- Classifier usage is recorded in the session (`guard` / `Tools` / "Command
  classifier") but never affects the decision. Explanation usage is recorded
  the same way (`guard` / `Tools` / "Danger explanation") and never affects
  the decision.

## Install

```bash
pi install npm:@marclefrancois/pi-jev-guard
```

## Configuration

The guard supports two configuration levels:

- **Global**: `<agent-dir>/jev-guard/config.json`
- **Project**: `<project-root>/.pi/jev-guard.json`

`<project-root>` is resolved via `git rev-parse --show-toplevel` from the
current working directory, falling back to `cwd` outside a Git repository.

Project settings override global settings field-by-field; any unset field
inherits from the global config, then falls back to its default:

```json
{
  "model": "typesafe/jev-latest",
  "dangerThreshold": 0.6,
  "allowTmpFiles": false,
  "allowRepoFiles": false
}
```

- `model`: `"<provider>/<model-id>"` (default `"typesafe/jev-latest"`).
- `dangerThreshold`: number between `0` and `1` inclusive (default `0.6`).
- `allowTmpFiles`: boolean — enable deterministic bypass for system temporary
  files (default `false`).
- `allowRepoFiles`: boolean — enable deterministic bypass for current Git
  repository files (default `false`).

Both files are read on each assessment. Invalid JSON, unknown keys, or invalid
field types in either global or project config fail closed and block the tool
call. When the classifier is invoked, a missing model or missing credentials
also blocks the call.

### Interactive configuration (`/jev-guard-config`)

Run `/jev-guard-config` in an interactive session to pick a configuration scope:

- **Global**: edit **Classifier model**, **Danger threshold**, **Allow tmp
  files**, **Allow repo files**, and the classifier prompt files.
- **Project (`<project-name>`)**: edit **Classifier model**, **Danger
  threshold**, **Allow tmp files**, and **Allow repo files** for
  `<project-root>/.pi/jev-guard.json`. Unset fields show their inherited value,
  and overridden fields offer **Reset / Inherit from global**. Prompt files are
  global-only and are not edited in project scope.

### Deterministic bypass

Deterministic bypass is opt-in (`allowTmpFiles` and `allowRepoFiles` both
default to `false`). When a tool call qualifies, the guard skips prompt loading
and classifier invocation and shows `Allowed (tmp)`, `Allowed (repo)`, or
`Allowed (tmp + repo)` in the TUI widget. Any tool call that does not qualify
falls back to the classifier.

- **Covered tools**:
  - Structured file tools: `read`, `write`, `edit`.
  - Shell tools (`bash`, `user_bash`): a strict subset limited to `rm`, `mv`,
    `cp`, `touch`, `mkdir`, and `rmdir`, either as a single command or chained
    with `&&` or `;`, with quotes, backslash escapes, and simple globs (`*`,
    `?`, `[...]`). Complex shell syntax (pipes, redirections, subshells,
    command substitution, `$VAR`, `~`, background `&`, newlines, comments, or
    unmatched globs) falls back to the classifier.
- **Tmp zone (`allowTmpFiles`)**: every target path must resolve strictly inside
  a canonical system temporary root (`os.tmpdir()`, `/tmp`, `/private/tmp`, or
  `$TMPDIR`), never the root directory itself. Recursive `rm` (`-r`, `-R`,
  `-rf`) is allowed strictly inside tmp roots.
- **Repo zone (`allowRepoFiles`)**: every target path must resolve strictly
  inside the current Git repository root (never the root itself and never
  `.git` or inside `.git/`), must not be gitignored (`git check-ignore`), and
  must not use recursive `rm` (`-r`, `-R`, `--recursive`), which falls back to
  the classifier.
- **Security guarantees**:
  - Symlinks are canonicalized so paths cannot escape an allowed zone. For
    `rm`, unlinking a symlink checks the symlink path itself; for other
    operations, both the symlink path and its resolved target must be inside an
    allowed zone.
  - Config self-protection: `<project-root>/.pi/jev-guard.json` and
    `<agent-dir>/jev-guard/**` are never bypassed and always fall back to the
    classifier.

### Using a custom TypeSafe System One endpoint

Pi lets you change the base URL of the built-in `typesafe` provider in
`models.json` (for example, `https://<host>/api/system-one`):

1. Get an API token for your System One endpoint.
2. Add the `typesafe` provider override to `<agent-dir>/models.json`
   (`~/.pi/agent` by default, or the directory set by `PI_CODING_AGENT_DIR`):

   ```json
   {
     "providers": {
       "typesafe": {
         "baseUrl": "https://<host>/api/system-one"
       }
     }
   }
   ```

3. Register the API token for the `typesafe` provider via `/login` →
   **TypeSafe**, `pi auth login typesafe --api-key`, or `TYPESAFE_API_KEY`.
4. Keep the default classifier model (`typesafe/jev-latest`).
5. Verify that a harmless command passes, and that `rm -rf` on a nonexistent
   path under your home directory is blocked or asks for confirmation.

**Limits:**
- Usage cost is recorded as `0` because Pi applies the TypeSafe catalog price.
- The entire `typesafe` provider (both the guard and codemode) is redirected to
  the custom base URL.

**Troubleshooting:**
- An HTTP 400 error, `Token does not have the right to access this API resource`,
  means the token does not have access to the endpoint.

## Customizing classifier prompts

The guard stores prompts in `<agent-dir>/jev-guard/`, under Pi's configured
agent directory (including `PI_CODING_AGENT_DIR`):

- `dangerous-instructions.md`
- `dangerous-true.md`
- `dangerous-false.md`

At session start, missing files are copied from the bundled defaults. Existing
files are never overwritten during setup. The guard reads all three files for
each assessment, so edits apply to the next classification without restarting.
If the prompts cannot be set up or read, the guard blocks the call.

Run `/jev-guard-config` in an interactive session and choose **Global** to
select a prompt and edit its current contents. After saving, cancelling the
editor, or rejecting a blank edit, the menu opens again; cancel to return to
scope selection or exit. You can also edit the files directly.

## Development

```bash
npm install
make check       # tsc + vitest
make test-one TEST=test/index.test.ts
```

## License

MIT — see [LICENSE](LICENSE).
