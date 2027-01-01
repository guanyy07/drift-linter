<!-- Corpus excerpt: oven-sh/bun src/AGENTS.md lines 359-365 @ 2d6f191 (2027-01-01 corpus round, see ../README.md) -->

**Arena gotcha:** values allocated in `bun_alloc::MimallocArena` (the AST
allocator and similar) do **not** run `Drop` when the arena resets — the
backing pages are bulk-freed. If a type owns a heap allocation, refcount, or
fd, free it explicitly before the arena resets. Don't rely on `Drop` for
correctness in arena-backed code.

