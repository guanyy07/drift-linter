<!-- Corpus excerpt: oxc-project/oxc apps/oxfmt/AGENTS.md lines 150-162 @ 1b8ffe7 (2027-01-01 corpus round, see ../README.md) -->

Run tests with:

```sh
# Run unit test in Rust
cargo t
# Run E2E test
pnpm build-dev && pnpm t
# Update snapshots
pnpm t -u

# Run conformance tests (`conformance:fixture`, `conformance:prettier` and `conformance:live`)
pnpm build-dev && pnpm download-externals && pnpm conformance
