<!-- Corpus excerpt: supabase/supabase apps/kb/AGENTS.md lines 84-90 @ eebd1f8 (2027-01-01 corpus round, see ../README.md) -->
## Federated troubleshooting content

`src/content/troubleshooting/` is never hand-authored — it's gitignored and regenerated on every build by the uncached `fetch:federated-content` turbo task
(`scripts/federated-content/fetch-federated-content.ts`), which fetches it from the private
`supabase/troubleshooting` repo. It has its own collection and route (`src/pages/troubleshooting/[...slug].astro`),
separate from `guides`.

