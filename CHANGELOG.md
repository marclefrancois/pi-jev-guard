# Changelog

## [Unreleased]

- Made the danger threshold configurable via `config.json` (`dangerThreshold`, default `0.6`) and the `/jev-guard-config` command.
- Added a danger explanation to the confirmation dialog: when a call exceeds the danger threshold and UI is available, the current Pi session chat model explains what is dangerous, using the same JEV prompt files, tool name and input sent to the classifier. The explanation appears before the raw tool input. TUI mode shows a loading line while the request is pending; the request has a 10-second timeout, and any failure silently falls back to the existing confirmation without changing the allow/confirm/block decision. No new configuration is needed (Pi's configured session model and credentials are used).

## [0.1.0] - 2026-11-26

- Initial public release.
- Fail-closed Jev danger guard for `tool_call` and `user_bash`.
- Fixed 0.60 danger threshold with explicit confirmation above it.
- TUI widget showing the allow/block decision (Ctrl+G expand/collapse).
