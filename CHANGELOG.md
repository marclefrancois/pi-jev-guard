# Changelog

## [Unreleased]

- Made the danger threshold configurable via `config.json` (`dangerThreshold`, default `0.6`) and the `/jev-guard-config` command.

## [0.1.0] - 2026-11-26

- Initial public release.
- Fail-closed Jev danger guard for `tool_call` and `user_bash`.
- Fixed 0.60 danger threshold with explicit confirmation above it.
- TUI widget showing the allow/block decision (Ctrl+G expand/collapse).
