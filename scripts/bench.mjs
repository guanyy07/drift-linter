// Synthetic-repo benchmark for lintRepo: builds a temp tree, then lints it
// repeatedly (warm OS cache). Includes rule discovery, package collection
// and the suffix index; node_modules/.git/dist are skipped as in real runs.
// Numbers are machine-dependent; reproduce with `npm run bench`.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintRepo } from "../dist/src/index.js";

function syntheticRepo(fileCount, refCount) {
  const root = mkdtempSync(join(tmpdir(), "drift-bench-"));
  writeFileSync(join(root, "package.json"),
    JSON.stringify({ name: "bench", scripts: { build: "tsc", test: "node --test" } }));
  // The synthetic rule file is long by construction; the token budget
  // is not what this bench measures.
  writeFileSync(join(root, ".drift-linter.json"),
    JSON.stringify({ maxRuleFileTokens: 0 }));
  const dirs = 50;
  for (let d = 0; d < dirs; d++) mkdirSync(join(root, `src/pkg${d}`), { recursive: true });
  for (let i = 0; i < fileCount; i++)
    writeFileSync(join(root, `src/pkg${i % dirs}/mod${i}.ts`), "export {};\n");
  const lines = ["# Rules", "Build: `npm run build`. Test: `npm test`."];
  for (let i = 0; i < refCount; i++)
    lines.push(`- Module ${i}: \`src/pkg${i % dirs}/mod${i}.ts\``);
  writeFileSync(join(root, "AGENTS.md"), lines.join("\n"));
  return root;
}

console.log(`node ${process.version} · lintRepo on synthetic tree (warm cache, incl. fs walk)`);
for (const [files, refs, iterations] of [[1000, 100, 20], [10000, 500, 5]]) {
  const root = syntheticRepo(files, refs);
  try {
    const check = lintRepo(root); // warmup + sanity
    if (check.diagnostics.length) throw new Error(`synthetic repo should be clean, got ${check.diagnostics.length}`);
    const start = performance.now();
    for (let i = 0; i < iterations; i++) lintRepo(root);
    const ms = performance.now() - start;
    console.log(
      `${String(files).padStart(6)} files · ${refs} references · ${iterations} runs · ${(ms / iterations).toFixed(1)} ms/op`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
