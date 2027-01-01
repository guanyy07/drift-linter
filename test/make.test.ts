import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { applyChangedOnly, extractReferences, lintRepo } from "../src/index.js";

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "drift-make-"));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}
const refs = (root: string) =>
  lintRepo(root).diagnostics.map((d) => [d.rule, d.reference, d.severity]);

test("make: a renamed/missing target is a missing-script error, defined targets pass", () => {
  const root = fixture({
    Makefile: ".PHONY: build test\nbuild:\n\techo build\ntest: build\n\techo test\n",
    "AGENTS.md": "Build with `make build`, test with `make test`, ship with `make deploy`.\n",
  });
  assert.deepEqual(refs(root), [["missing-script", "deploy", "error"]]);
  assert.match(lintRepo(root).diagnostics[0].message, /Make target "deploy"/);
});

test("make: no Makefile anywhere means no flag (generated Makefile may define it)", () => {
  const root = fixture({
    "Makefile.am": "check_PROGRAMS = t\n",
    "AGENTS.md": "Run `make test` and `make install`.\n",
  });
  assert.deepEqual(refs(root), []);
});

test("make: prose is not a command; code spans and fences are", () => {
  const root = fixture({
    Makefile: "build:\n\techo build\n",
    "AGENTS.md": [
      "Please make deploy happen before Friday.", // verb phrase, not a command
      "```bash",
      "make build",
      "make release",
      "```",
    ].join("\n"),
  });
  assert.deepEqual(refs(root), [["missing-script", "release", "error"]]);
});

test("make: multiple targets, flags, assignments and quoted values parse", () => {
  const root = fixture({
    Makefile: "build test lint:\n\techo ok\n",
    "AGENTS.md": [
      "`make -j4 build test`",
      "`make -j 4 lint`",
      "`make FOO=bar build`",
      "`make build FOO=bar`",
      "`make MSG=\"hello world\" test`",
      "`gmake --no-print-directory -sB lint`",
      "`make build missing-one`",
    ].join("\n"),
  });
  assert.deepEqual(refs(root), [["missing-script", "missing-one", "error"]]);
});

test("make: file targets are not checked (pattern/implicit rules may build them)", () => {
  const root = fixture({
    Makefile: "build:\n\techo build\n%.o: %.c\n\tcc -c $<\n",
    "AGENTS.md": "`make app.o` `make dist/app` `make build`\n",
  });
  assert.deepEqual(refs(root), []);
});

test("make: -C / cd scope to exactly that directory's Makefile", () => {
  const root = fixture({
    Makefile: "release:\n\techo root\n",
    "sub/Makefile": "build:\n\techo sub\n",
    "AGENTS.md": [
      "`make -C sub build`",     // defined in sub
      "`make -C sub release`",   // root's target does not mask sub drift
      "`make --directory=sub build`",
      "`make -Csub build`",
      "`cd sub && make build`",
      "```bash",
      "cd sub",
      "make build",
      "```",
    ].join("\n"),
  });
  assert.deepEqual(refs(root), [["missing-script", "release", "error"]]);
});

test("make: -f names the makefile; a missing one is unverifiable", () => {
  const root = fixture({
    Makefile: "build:\n\techo build\n",
    "Makefile.ci": "ci-check:\n\techo ci\n",
    "AGENTS.md": "`make -f Makefile.ci ci-check` `make -f Makefile.ci build` `make -f generated.mk whatever`\n",
  });
  assert.deepEqual(refs(root), [["missing-script", "build", "error"]]);
});

test("make: nested rule files resolve against the ancestor Makefile chain", () => {
  const root = fixture({
    Makefile: "build:\n\techo root\n",
    "packages/web/Makefile": "dev:\n\techo web\n",
    "packages/web/AGENTS.md": "`make dev` `make build` `make deploy`\n",
  });
  assert.deepEqual(refs(root), [["missing-script", "deploy", "error"]]);
});

test("make: GNUmakefile shadows Makefile, as GNU make reads only the first", () => {
  const root = fixture({
    GNUmakefile: "build:\n\techo gnu\n",
    Makefile: "deploy:\n\techo plain\n",
    "AGENTS.md": "`make build` `make deploy`\n",
  });
  assert.deepEqual(refs(root), [["missing-script", "deploy", "error"]]);
});

test("make: .PHONY-only, pattern rules, existing files and implicit sources satisfy", () => {
  const root = fixture({
    Makefile: ".PHONY: phony-only\ntest-%:\n\techo pattern\nbuild:\n\techo build\n",
    existing: "",
    "prog.c": "int main(void){return 0;}\n",
    "AGENTS.md": "`make phony-only` `make test-unit` `make existing` `make prog`\n",
  });
  assert.deepEqual(refs(root), []);
});

test("make: literal includes are followed; unknowable includes fail open", () => {
  const followed = fixture({
    Makefile: "include mk/extra.mk\nbuild:\n\techo build\n",
    "mk/extra.mk": "deploy:\n\techo deploy\n",
    "AGENTS.md": "`make deploy` `make release`\n",
  });
  assert.deepEqual(refs(followed), [["missing-script", "release", "error"]]);

  for (const inc of ["include mk/*.mk", "include $(GENERATED).mk", "-include missing.mk"]) {
    const root = fixture({
      Makefile: `${inc}\nbuild:\n\techo build\n`,
      "AGENTS.md": "`make deploy`\n",
    });
    assert.deepEqual(refs(root), [], inc);
  }
});

test("make: variable-expanded targets and $(eval) fail open", () => {
  for (const mk of [
    "$(TARGETS):\n\techo x\n",
    "build-$(ENV):\n\techo x\n",
    "$(eval $(call RULE,deploy))\n",
  ]) {
    const root = fixture({ Makefile: mk, "AGENTS.md": "`make deploy`\n" });
    assert.deepEqual(refs(root), [], mk);
  }
});

test("make: assignments, conditionals, target-specific vars and continuations parse", () => {
  const root = fixture({
    Makefile: [
      "CC = gcc",
      "CFLAGS := -O2",
      "export PATH := $(PATH):/opt/bin",
      "ifeq ($(OS),Windows_NT)",
      "win-build:",
      "\techo win",
      "endif",
      "test: CFLAGS += -g",
      "test: build \\",
      "      lint",
      "build lint:",
      "\techo ok # comment with a colon: not a rule",
      "double::",
      "\techo twice",
    ].join("\n"),
    "AGENTS.md": "`make win-build` `make test` `make build` `make lint` `make double` `make CC`\n",
  });
  // `CC` is a variable, not a target: referencing it as one is drift.
  assert.deepEqual(refs(root), [["missing-script", "CC", "error"]]);
});

test("make: extractReferences shape (runner, scope, makefile)", () => {
  const out = extractReferences("`make -C sub -f ci.mk build test` and make prose");
  assert.deepEqual(
    out.map((r) => [r.value, r.runner, r.scope, r.makefile]),
    [
      ["build", "make", { type: "dir", dir: "sub" }, "ci.mk"],
      ["test", "make", { type: "dir", dir: "sub" }, "ci.mk"],
    ],
  );
});

test("make: ignoreScripts / severity config apply like other scripts", () => {
  const root = fixture({
    Makefile: "build:\n\techo build\n",
    "AGENTS.md": "`make deploy`\n",
  });
  assert.deepEqual(lintRepo(root, { config: { ignoreScripts: ["deploy"] } }).diagnostics, []);
  assert.deepEqual(
    lintRepo(root, { config: { severity: { "missing-script": "off" } } }).diagnostics, []);
});

test("make: changed-only treats a Makefile edit as touching missing targets", () => {
  const root = fixture({
    Makefile: "build:\n\techo build\n",
    "AGENTS.md": "`make deploy`\n",
  });
  const result = lintRepo(root);
  assert.equal(applyChangedOnly(result, ["Makefile"]).result.diagnostics.length, 1);
  assert.equal(applyChangedOnly(result, ["src/unrelated.ts"]).result.diagnostics.length, 0);
});
