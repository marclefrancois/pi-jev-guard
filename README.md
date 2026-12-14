# @marclefrancois/pi-jev-guard

A fail-closed danger-confirmation guard for Pi tool calls.

Every tool call (and every user shell command) is assessed by a decision
model (by default `typesafe/jev-latest`) before it runs. Calls scoring above the
configured danger threshold (0.60 by default) require explicit confirmation.
Calls at or below the threshold run normally, with a small widget showing the
score.

## How it works

- The extension hooks `tool_call` and `user_bash`.
- Each call is serialized (tool name + input, capped at 12 000 characters) and
  sent to the classifier as a `bool` question ("could executing this tool call
  cause significant harm...?"). The classifier prompt treats file or directory
  deletion (`rm`, `rm -rf`) as destructive even inside a worktree.
- Danger score ≤ danger threshold (default 0.60) → allowed. A TUI widget shows
  the score; Ctrl+G / Ctrl+Shift+G toggles the expanded view.
- Danger score > danger threshold (default 0.60) → a confirmation prompt is
  shown. If the user declines, dismisses, or no UI is available, the call is
  **blocked**.
- Fail-closed: prompt setup or read failure, invalid `config.json`, classifier unavailable, assessment
  error, invalid response, or a shut-down session all result in a block.
- Classifier usage is recorded in the session (`guard` / `Tools` / "Command
  classifier") but never affects the decision.

## Install

```bash
pi install npm:@marclefrancois/pi-jev-guard
```

## Configuration

The guard reads its settings from `<agent-dir>/jev-guard/config.json`:

```json
{
  "model": "typesafe/jev-latest",
  "dangerThreshold": 0.6
}
```

- `model`: `<provider>/<model-id>`. If the file or the `model` field is missing,
  the guard uses `typesafe/jev-latest`.
- `dangerThreshold`: a number between `0` and `1` (inclusive). If the file or
  the `dangerThreshold` field is missing, the guard uses `0.6`.

The guard reads `config.json` for each assessment. If the file or any configured
value is invalid, the selected model does not exist, or it has no credentials,
the guard blocks the call.

In `/jev-guard-config`, select **Classifier model** to pick one of the decision
models that have credentials, or **Danger threshold** to enter a threshold
between `0` and `1`.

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

Run `/jev-guard-config` in an interactive session to select a prompt and edit
its current contents. After saving, cancelling the editor, or rejecting a blank
edit, the selector opens again; cancel the selector to exit. You can also edit
the files directly.

## Development

```bash
npm install
make check       # tsc + vitest
make test-one TEST=test/index.test.ts
```

## License

MIT — see [LICENSE](LICENSE).
