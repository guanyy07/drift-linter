<!-- Corpus excerpt: oxc-project/oxc crates/oxc_parser/AGENTS.md lines 9-18 @ 1b8ffe7 (2027-01-01 corpus round, see ../README.md) -->
Use:

```text
tasks/coverage/misc/pass/
tasks/coverage/misc/fail/
```

Put valid syntax that must parse successfully in `pass/`, and invalid syntax or diagnostic regressions in `fail/`.

If the regression fixes a tracked OXC issue, name the fixture after the issue. Otherwise, choose a short descriptive name for the syntax or diagnostic category:
