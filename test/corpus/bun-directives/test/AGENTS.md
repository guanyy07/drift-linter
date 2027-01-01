<!-- Corpus excerpt: oven-sh/bun test/AGENTS.md lines 17-20 @ 2d6f191 (2027-01-01 corpus round, see ../README.md) -->
## Testing style

Use `bun:test` with files that end in `*.test.{ts,js,jsx,tsx,mjs,cjs}`. If it's a test/js/node/test/{parallel,sequential}/\*.js without a .test.extension, use `bun bd <file>` instead of `bun bd test <file>` since those expect exit code 0 and don't use bun's test runner.

