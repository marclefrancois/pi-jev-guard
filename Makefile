.DEFAULT_GOAL := help
.PHONY: help check test-one

help: ## List available targets
	@grep -E '^[a-zA-Z_-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "} {printf "  %-10s %s\n", $$1, $$2}'

check: ## Run type check and the full test suite
	npx tsc --noEmit
	npx vitest run

test-one: ## Run one test file (TEST=path)
	npx vitest run $(TEST)
