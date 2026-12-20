# Unit tests (pure modules and fakes only; no network)
test:
    bun test src

# Full-cycle test against real Karakeep and Readest servers started locally
e2e:
    bun test --timeout 120000 e2e

typecheck:
    bunx tsc --noEmit

lint:
    bunx biome check .

fmt:
    bunx biome format --write .

# Private data and secrets in the tree and the whole history
leak-scan:
    scripts/leak-scan.sh

# Everything CI runs; must pass before every push
gate: lint typecheck test leak-scan

build:
    bun build --compile --minify src/cli.ts --outfile dist/karakeep-readest
