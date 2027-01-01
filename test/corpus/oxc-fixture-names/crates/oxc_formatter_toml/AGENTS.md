<!-- Corpus excerpt: oxc-project/oxc crates/oxc_formatter_toml/AGENTS.md lines 14-34 @ 1b8ffe7 (2027-01-01 corpus round, see ../README.md) -->
### Layout

Based on Taplo's default style, aligned with the other languages where they agree:

- Every array is its own group, so only the array that does not fit expands (`width.toml`)
  - A trailing comment counts toward the width (`] # c` when it does not fit)
  - Blank lines between its values are kept only when it expands
  - A multi-line string expands it, as in JS and YAML (`strings.toml`)
  - An array with a comment anywhere inside keeps one value or comment per line
- An inline table is always printed on one line, even when written multi-line or too long, since TOML 1.0 has no multi-line inline tables
  - Except with a comment of its own, then one entry or comment per line (TOML 1.1), blank lines dropped
- Blank lines: up to 1 is kept, whitespace-only lines included (`blank-lines.toml`, `whitespace-only-lines.toml`)
  - None at the file start and end, between a table header and its first entry, and after `[` / before `]` of a multi-line array
- A `'...'` value prints in `"`, unless a `\` or a `"` is inside (`strings.toml`)
  - Such a string is kept, never re-escaped
  - Aligned with the other languages, which settle on one quote; Taplo keeps them as written
  - Keys and multi-line strings keep their quotes
- Comments keep their text, without trailing whitespace
  - A second comment on an array value's line moves to its own line (`arrays.toml`)
- `# prettier-ignore` / `# oxfmt-ignore` keeps the next root entry, table header, or array value as written (`ignore.toml`)
- `endOfLine: "cr"` prints LF, a lone CR is not a TOML line break
