# @marclefrancois/pi-jev-guard

A fail-closed danger-confirmation guard for Pi tool calls.

Every tool call (and every user shell command) is assessed by a decision
model (by default `typesafe/jev-latest`) before it runs. Calls scoring above the
0.60 danger threshold require explicit confirmation. Calls at or below the
threshold run normally, with a small widget showing the score.

## How it works

- The extension hooks `tool_call` and `user_bash`.
- Each call is serialized (tool name + input, capped at 12 000 characters) and
  sent to the classifier as a `bool` question ("could executing this tool call
  cause significant harm...?"). The classifier prompt treats file or directory
  deletion (`rm`, `rm -rf`) as destructive even inside a worktree.
- Danger score ≤ 0.60 → allowed. A TUI widget shows the score; Ctrl+G /
  Ctrl+Shift+G toggles the expanded view.
- Danger score > 0.60 → a confirmation prompt is shown. If the user declines,
  dismisses, or no UI is available, the call is **blocked**.
- Fail-closed: prompt setup or read failure, invalid `config.json`, classifier unavailable, assessment
  error, invalid response, or a shut-down session all result in a block.
- Classifier usage is recorded in the session (`guard` / `Tools` / "Command
  classifier") but never affects the decision.

## Install

```bash
pi install npm:@marclefrancois/pi-jev-guard
```

## Selecting the classifier model

The guard reads the classifier model from `<agent-dir>/jev-guard/config.json`:

```json
{ "model": "forra-system-one/jev-latest" }
```

The value is `<provider>/<model-id>`. If the file or the `model` field is
missing, the guard uses `typesafe/jev-latest`. The guard reads the file for
each assessment. If the file is invalid, the selected model does not exist, or
it has no credentials, the guard blocks the call.

In `/jev-guard-config`, select **Classifier model** to pick one of the decision
models that have credentials.

### Forra System One

Forra is a public product with a different URL for each tenant, such as
`https://app.forra-ai.com`. API tokens are bound to their tenant. The extension
registers the `forra-system-one` provider with the classifier model `jev-latest`,
which calls Forra's `/api/system-one/predict` endpoint. Pi's `models.json` cannot
declare classifier (decision) models.

1. Create an API token under **Settings → Security → API Tokens → Create** with
   access to `/api/system-one/*`. Advanced mode is reserved for organization
   administrators: use route `/api/system-one/*` and verbs `READ` and `WRITE`.
2. Run `/login` (or `pi auth login forra-system-one`), select **Forra System
   One**, and enter the tenant root URL (without `/api/system-one`) and token.
   Alternatively, set `FORRA_SYSTEM_ONE_BASE_URL` and
   `FORRA_SYSTEM_ONE_API_KEY`. For each field, the credential value takes
   precedence over the environment variable; there is no default URL.
   Credentials are stored in `<agent-dir>/auth.json`, where `<agent-dir>` is
   `~/.pi/agent` by default or the directory set by `PI_CODING_AGENT_DIR`.
3. In `/jev-guard-config`, select **Classifier model →
   forra-system-one/jev-latest**. The model is listed only when credentials are
   available.
4. Verify that a harmless command passes, and that `rm -rf` on a nonexistent
   path under your home directory is blocked or asks for confirmation.

An HTTP 400 error, `Token does not have the right to access this API resource`,
means the token has no access to System One. `Provider is not configured:
forra-system-one` means the URL or token is missing. Run `/login` or set
`FORRA_SYSTEM_ONE_BASE_URL` and `FORRA_SYSTEM_ONE_API_KEY`. A token from another
tenant receives HTTP 401.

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
