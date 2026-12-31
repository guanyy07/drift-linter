// Reproducible demo: runs the built CLI on examples/ (drifted + fixed) and
// a compile round-trip in a temp dir, printing command, output and exit
// code exactly as a user sees them (temp path shown as $TMP). README output
// is pasted from this; CI runs it so docs cannot drift from code.
// Run via `npm run demo` (builds first). Exits non-zero if expectations break.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let failed = false;
function run(args, { expectExit, expectText, display }) {
  console.log(`$ node dist/src/cli.js ${display ?? args.join(" ")}`);
  const r = spawnSync(process.execPath, ["dist/src/cli.js", ...args], {
    cwd: root, encoding: "utf8",
  });
  const out = (r.stdout + r.stderr).replaceAll(tmp, "$TMP");
  process.stdout.write(out.endsWith("\n") || out === "" ? out : out + "\n");
  console.log(`[exit ${r.status}]`);
  console.log();
  if (r.status !== expectExit || (expectText && !out.includes(expectText))) {
    console.error(`demo check failed: expected exit ${expectExit} and text ${JSON.stringify(expectText)}`);
    failed = true;
  }
}

const tmp = mkdtempSync(join(tmpdir(), "drift-demo-"));
try {
  run(["examples/drifted-repo"], { expectExit: 1, expectText: "4 problem(s)" });
  run(["examples/fixed-repo"], { expectExit: 0, expectText: "drift-linter: OK" });
  // Structural rules, warn-only by default: exit 0 despite 4 warnings.
  run(["examples/structural-repo"], { expectExit: 0, expectText: "conflicting-directive" });
  writeFileSync(join(tmp, "rules.md"), "# Rules\n\n- Entry: `src/index.ts`\n- Test: `npm test`\n");
  run(["--compile", join(tmp, "rules.md"), "--out", tmp], {
    expectExit: 0, expectText: "wrote $TMP/AGENTS.md",
    display: "--compile $TMP/rules.md --out $TMP",
  });
  run(["--compile", join(tmp, "rules.md"), "--out", tmp, "--check"], {
    expectExit: 0, expectText: "unchanged $TMP/AGENTS.md",
    display: "--compile $TMP/rules.md --out $TMP --check",
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
