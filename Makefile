.DEFAULT_GOAL := help
.PHONY: help check test-one release

help: ## List available targets
	@grep -E '^[a-zA-Z_-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "} {printf "  %-10s %s\n", $$1, $$2}'

check: ## Run type check and the full test suite
	npx tsc --noEmit
	npx vitest run

test-one: ## Run one test file (TEST=path)
	npx vitest run $(TEST)

release: ## Bump the patch version, then publish to npm (clean main only)
	@test "$$(git branch --show-current)" = main || { echo "release: switch to main first"; exit 1; }
	@test -z "$$(git status --porcelain)" || { echo "release: working tree is not clean"; exit 1; }
	@npm whoami >/dev/null || { echo "release: run npm login first"; exit 1; }
	$(MAKE) check
	npm version patch -m "Release %s"
	npm publish
