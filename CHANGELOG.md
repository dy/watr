# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## v5.13.11

- `optimize` takes less time over a large module: 11.6 MB of text in 4.0 s, was 5.8; 2.4 MB in 1.0 s, was 1.3 (Apple M4 Max). `propagate`, `inlineOnce`, `dedupe`, `packData`, `guardRefine` and `coalesceLocals` ask first what decides whether a walk is needed.
- `deadset` keeps a store whose local a `throw` carries: `(local.set $x (i32.const 1)) (throw $e (local.get $x))` lost it, and the exception carried 0.
- `deadset` answers every constant store of a function by one walk backward, and drops the ones its scans gave up on past 200,000 steps.
- A string literal's bytes are read in one pass: 300,000 of them in 5 ms, was 70.

## v5.13.10

- `vacuum` keeps a `drop` that follows a node popping its operand: of the drops a multi-value call leaves, a pair went and the function no longer validated, or returned another result where a `return` hid the stack.
- `dedupe` keeps a module's name (a global, a function, a type) apart from a local or a label spelled the same: two functions alike but for the global each reads merged into one.
- `propagate` keeps a store that a branch, or a throw a handler takes, leaves with: `$x = 1; $x = (br_if $out) 2` lost its first store, and `$a = $b` was made where `$b` is computed, ahead of the branch between the two.
- `loopify` keeps the block its loop's own exit test branches out of: the loop made of it branched to no label.

## v5.13.9

- `optimize(ast, { kept })`: what the per-function passes make of a function is kept in the caller's Map and taken by the next module that brings the same function. `keep` names the functions, `keptCheck` makes each taken tree again.
- Names made inside a function (`$__inlN_*`, `$__tmN`, `$__ctN*`) are numbered within it: a module prints the same whatever was optimized before it.
- `tailmerge` on a function that carried a `$__tm0` of an earlier pipeline nested a second block of that label, and its exits branched to the inner one.
- `propagate` (`sinkSets`) keeps a sunk value's local writes ahead of the writes it crosses: a value moved into a later block wrote a local over that block's own write of it, and a read after took the earlier value.
- `branch` keeps the value a decided `br_if` or `br_table` carries: a branch taken lost it and the module was invalid, one not taken lost the value's effects.
- `deadset` starts a store in a branch's operand from the branch: such a store was dropped as dead where the taken branch reaches its reader.

## v5.13.8

- The encoder takes a function's locals in one splice: encoding took the locals times the body.
- Forwarding (`forwardPropagate`, `sinkSets`) stops where its statement would nest past 256 levels: a run of 2,500 statements overflowed the stack.
- `deadset` scans a run of `if`s in a loop, and answers a local's const stores by one walk backward past 2,000 steps.
- `propagate`, `cse` and value numbering keep one state a scope instead of a copy an arm: 10,000 guarded returns optimize in 0.4 s, was 6.7 s.

## v5.13.7

- Compare the leaves of two `outline` sites by their spelling, as the group's key does: a constant an emitter wrote as a number and the same constant the parser read as a string are one token. 5.13.6 (tagged, not published) compared them by type and kept such sites apart.

## v5.13.6

- Share an `outline` helper only between sites that are one expression: the group's key takes the position each local repeats at, and a site takes the first site's body only where the two compare equal node for node. `A[i*16+j]*x[j]` beside `A[j*16+i]*x[j]` shared a helper and the second read the first's local; two expressions past 64 characters whose 32-bit keys collide shared the first's constant.

## v5.13.5

- Count an `if` arm's write of a local as made on every path only where the arm read nothing of the local first, in `coalesceLocals`: with both arms writing it, one of them by adding to its implicit zero (`(else (local.set $r (f64.add (local.get $r) …)))`), the local joined an earlier temp's slot and read that temp's value where it reads zero.

## v5.13.4

- Forward into a loop nested in an expression (a `drop`'s or a `local.set`'s block) only what a loop at statement level admits: a copy was read as its source after the loop wrote that source, from the second round on (a three-round sum gave 201 where it gives 3).

## v5.13.3

- Order an integer min/max update (`if (x < m) m = x`) with the input that carries the previous iteration's result last where it reaches the update through copies, past a bail-out, or in an arm of a loop (a recurrence's unrolled second cell), and for i64 as for i32: the edit-distance recurrence's carried chain goes from 5 operations to 3, 0.82× the time of jz's levenshtein bench. Floats keep their order, since a ±0 tie depends on it.

## v5.13.2

- Count references once in `inline` and walk only the callers of the callee each round inlines, where every round walked the whole module twice: 1.6–2.3× faster on jz's bench programs (webaudio 5.15 → 2.27 s), with identical output.

## v5.13.1

- Keep a constant store that a branch carries out of its block in `deadset`: `(br $b (local.get $x))`, a `br_if` value and a `br_table` value read the local before the jump, and the store before them was dropped.

## v5.13.0

- Keep the names of a typed function's inline params: `(func (type $t) (param $a i32) ...)`, as wasm2wat and binaryen print it, read `$a` as unknown.
- Read a function's signature from its head in the polyfill: in a flat body, a block's `(result ...)` made `multi_value` rewrite a single-result function, and a `call_indirect (type ...)` or a block's `(param ...)` made `gc` check the wrong parameters at an export.
- Encode a heap type's index as s33: `(ref $t)`, `ref.null`, `ref.test`, `ref.cast`, `br_on_cast` and typed `select` wrote type 64-127 in one byte, which reads back negative (`Unknown heap type -63`).
- Lower a folded block, loop, if or try_table whose body is flat in the `gc` polyfill: its instructions were read as the block's immediates and left unlowered.
- `polyfill(ast, { exports })` and `--exports` keep only the named exports, so a GC module whose helper exports take `externref` (the JS glue's) lowers for a native host that calls `_start`. The rejection says so.
- `--help` lists every polyfill feature, `gc` and `ref_cast` included, from the feature table.
- Polyfill a single field, as `parse('(func ...)')` gives it: the table or helper function a pass adds went inside the field.

## v5.12.0

- `gc` polyfill lowers a closed GC module to `i32` references over a linear-memory heap, so it runs without GC, wasm2c included (#12): reference-typed fields and elements, `externref` and the any/extern conversions, i31 beside heap references, casts against the subtype hierarchy, packed fields, `array.fill`/`copy`/`new_data`/`new_elem`/`init_data`/`init_elem`, `call_ref`, GC globals.
- `gc` polyfill rejects, by name, an import or export through which the host would pass in `externref` or `funcref`.
- Name the abstract heap type when a printer leaks its binary code into text: `ref.null -19` says to write `eq`.
- Compile a flat `try_table`, and flat constant expressions in global initializers and segment offsets (a flat initializer read 0).

## v5.11.12

- Alias no local to itself in `lsr`: a self-copy before a loop made resolving a read of it loop forever.

## v5.11.11

- Add `lsr` (opt-in): an address affine in a loop counter becomes a pointer advanced with the counter, where that lowers the loop's instructions without spilling.

## v5.11.10

- Keep an exported global mutable and its reads: the host may write it, and its mutability is part of the export's type.
- Fold comparisons of two float constants (a NaN answers false, but to `ne`).
- Drop a low-word mask under `i32.wrap_i64`.

## v5.11.9

- Preserve UTF-8 and Unicode escapes when packing data, and keep string codecs linear for large segments.
- Fold constant arithmetic through local definitions with bounded traversal and preserved write effects.
- Preserve signed zero in optimizer equality and structural hashes, including function deduplication, common expressions, outlining and branch tails.
- Preserve stores before calls that can throw to the enclosing function's handler.
- Preserve argument side effects before an inlined function reads shared state.
- Encode block type indices as signed LEB128, including the 63/64 and 127/128 boundaries.

## v5.10.2

- Fix optimizer evaluation order, trap preservation, numeric-local tracking, and effect-state leakage between calls.
- Improve local propagation and final local layout without changing the public API.
- Reduce encoder allocations with packed code buffers and work-stack traversal; handle large locals vectors without exceeding the host argument limit.
- Add regression coverage for buffer growth, input/output reuse, and optimizer effects; propagation-test failures now fail `npm test`.

[Compare](https://github.com/dy/watr/compare/v5.10.1...v5.10.2)

## v5.10.1

- compile: instruction encoding now reverses normalized instruction arrays and
  consumes them with `pop()`, replacing quadratic front removal with linear
  traversal. Native and Wasm-hosted compilers produce identical binaries.
- test: run the official specification suite in local, CI, Wasm-hosted, and
  prepublish test paths.

[Compare](https://github.com/dy/watr/compare/v5.10.0...v5.10.1)

## v5.10.0

- optimize: `inline`/`inlineWrappers` now report which functions they actually
  rewrote; the driver's post-inline `propagate` sweep runs on just those
  instead of re-scanning the whole module. `propagate` is per-function-local,
  so a function neither pass touched was already at its fixpoint. The round
  loop's own post-round sweep guarantees that untouched functions are already
  settled.
- compile: `;;@ file:line:col` source-location comments (Binaryen convention) →
  `.sourceMap` (source map v3) on the compiled binary; optional `:symbol` 4th
  field lands in `names`; bare `;;@` clears (#11)
- compile: `sourceMapURL(wasm, url)` appends a `sourceMappingURL` custom section
- compile: errors report the annotated original position — `at 4:5 (src.ts:3:1)`
- cli: `--source-map [file]` writes the map + embeds its URL

[Compare](https://github.com/dy/watr/compare/v5.9.3...v5.10.0)

## v5.7.16

- optimize: propagate tiny constants assigned while evaluating an `if`
  condition into both dominated arms, including expression-position `if`s

[Compare](https://github.com/dy/watr/compare/v5.7.15...v5.7.16)

## v5.7.8

- optimize: speed profile partially unrolls large branch-heavy scalar loops ×2
  with an exact odd-trip guard; nested labels and control transfers fail closed
- test: keep inline-reset regressions observable when later propagation could
  safely replace the guarded local with a select

[Compare](https://github.com/dy/watr/compare/v5.7.7...v5.7.8)

## v5.7.7

- fix: tolerate process shims without an `env` object in the count-oracle gate

[Compare](https://github.com/dy/watr/compare/v5.7.6...v5.7.7)

## v5.7.6

- fix: gate the local-use count oracle through `process.env` so self-hosted builds do not import `globalThis`

[Compare](https://github.com/dy/watr/compare/v5.7.5...v5.7.6)

## v5.7.5

- fix: inlining no longer resets a scratch local whose write dominates its reads within the same conditional arm
- preserve per-call zero initialization across joins, zero-trip loops, and branch-bypassed assignments

[Compare](https://github.com/dy/watr/compare/v5.7.4...v5.7.5)

## v5.4.1

- fix: `fold` reads hex-float constants (`0x1p-1022`) through `f64.parse` — `Number()` yielded NaN, poisoning constant products (broke subnormal `Math.pow` scaling in jz-compiled modules)

[Compare](https://github.com/dy/watr/compare/v5.4.0...v5.4.1)

## v5.4.0

- `walkN` / `walkPostN` public walkers — arrays-only traversal (leaves skipped), for callbacks that never act on string/number leaves
- `optimize`: `seltree` — dense `br_table` of speculable arms compiles to a branchless select tree (speed profile)
- `optimize`: `ifset` — one-armed conditional update lowers to a branchless `select` (speed profile)
- `optimize`: `deadset` — const `local.set` overwritten on every path before any read is dropped
- `optimize`: `zeroinit` — `local.set` of the spec-default zero is dropped
- `optimize`: `narrowLocals` + `intguard` — ToInt32 machinery retires over provably-int locals, gated on net convert profit
- `optimize`: `inlineWrappers` — adapter frames dissolve into their target at the wrapper site
- `optimize`: `identity` folds exact `trunc∘convert` f64 round-trips and impossible `convert_i32` vs const compares
- fix: `br_if` pair merge no longer speculates a load past its guard (the first `br_if` of a scan is the second's bounds check)
- fix: `guardRefine` else-arm facts no longer leak past the join
- self-host compile ~12% faster overall (hot-walk specialization + arrays-only walkers, byte-identical output)

[Compare](https://github.com/dy/watr/compare/v5.3.0...v5.4.0)

## v4.7.0

### Fixed

- **`optimize`: `branch` preserves the block type when folding a constant
  `if`.** Collapsing `(if (result T) <const-cond> (then …) (else …))` to the
  taken branch dropped the `(result T)` (and any `(param …)`), so a branch that
  leaves a value on the stack became a void `(block …)` — the value then dangled
  past the block, producing invalid wasm (`expected 0 elements on the stack for
  fallthru, found 1`). The folded branch now keeps the `if`'s block type. Surfaces
  on a typed `if` whose taken arm yields a value, e.g. a `Math.min`-style
  `(block (result f64) … (select …))` under an always-true condition.

### Added

- **`optimize`: `loopify` pass** (on by default) — collapses the canonical
  `while`-loop encoding
  ```
  (block $A (loop $B (br_if $A (i32.eqz cond)) …body… (br $B)))
  ```
  into `(loop $B (if cond (then …body… (br $B))))`. Drops the outer block
  framing, the `br_if`, and a leading `i32.eqz`; trades them for an `if`/`end`.
  Saves ~3 B per while-loop. Only fires when the outer block / loop are both
  void and $A is never targeted from within the body. Skip for typed
  block/loop pairs (preserves a real stack signature).
- **`optimize`: `fold` covers reinterprets and numeric conversions.**
  `(i64.reinterpret_f64 (f64.const …))`, `(f64.convert_i32_s (i32.const …))`
  and friends now fold at compile time — bit-exact (including NaN payloads)
  via `ArrayBuffer`-backed views, so `Math.fround` semantics for f32 are
  preserved. Common in numeric kernels that serialize f64 values through an
  i64 channel (e.g. tagged-pointer schemes).

## v4.6.0

### Added

- **`optimize`: `inlineOnce` pass** (on by default) — inlines functions called
  from exactly one place into their lone caller, then deletes them. Never
  duplicates code and never inflates (drops a func entry, a `call`, and often a type
  entry, paying back only a `block`/`local.set` wrapper); collapses helper chains to
  a fixpoint. Renames the callee's params/locals/labels to avoid shadowing.
- **`optimize`: `mergeBlocks` pass** (on by default) — unwraps untyped
  `(block $L …)` whose label is never branched to, splicing the body into its
  enclosing scope. Tracks label shadowing so an inner `block $L` doesn't mask the
  outer one's use, and skips blocks with `(param …)`/`(result …)`/`(type …)` since
  those imply a real stack signature.
- **`optimize`: `coalesceLocals` pass** (on by default) — shares local slots
  between same-type locals whose live ranges don't overlap. Live ranges are
  computed by a single execution-order walk (children of `local.set`/`local.tee`
  are visited before the set, so a read-then-write inside a set-rhs is correctly
  flagged) and extended to cover any enclosing `loop`. Locals whose first
  reference is a `local.get`, or whose first reference is inside an `if`/`else`
  branch, are never coalesced *into* an existing slot — they would otherwise
  observe the previous occupant's residue instead of the implicit zero / their
  own set on the alternate path.

### Changed

- **`optimize`: `propagate` is now on by default and can no longer inflate.** It
  used to be opt-in because copying a constant to many use sites could *grow* the
  module; now it only ever substitutes (a) a pure single-use local (always shrinks —
  drops the `set`, the lone `get` and the `local` decl) or (b) a constant narrow
  enough that inlining it is byte-neutral at worst. It also descends into nested
  `block`/`loop`/`then`/`else` scopes (so the `(block (result …) (local.set $p arg) …
  (local.get $p))` wrappers `inlineOnce` leaves behind get collapsed), runs a second
  sweep right after the inliners within each round, and correctly drops a tracked
  value once a local it reads is rewritten.
- **`optimize`: round size guard now measures encoded bytes, not AST node count.**
  Passes like `globals` / `inlineOnce` are node-count-neutral yet move real bytes,
  so the old `count()` guard couldn't see them. Each round is now kept only if
  `compile(ast).length` didn't grow (past a small tolerance in non-strict mode); a
  round that produces invalid wat (compile throws) also reverts instead of escaping.
- **`optimize`: `globals` pass is now size-aware.** It used to inline *every*
  immutable global constant unconditionally — turning many cheap `global.get`s
  (~2 B) into fat immediates (`i32.const` up to 4 B, `f64.const` 9 B) and *growing*
  large modules. Now a global is only propagated when `reads·constSize ≤ reads·2 +
  declSize`, and a global whose every read was replaced has its now-dead decl
  removed here too.

### Fixed

- `optimize`: `unbranch` no longer drops the value operand of a trailing
  `(br $L v…)` it removes when the block carries a `(result …)`.

## v4.0.0

### Breaking Changes

- **Default export changed**: `watr` (instant compile+instantiate) replaces `compile`
  ```js
  // v3.x
  import compile from 'watr'
  const binary = compile('(module ...)')

  // v4.x
  import watr from 'watr'
  const { add } = watr`(func (export "add") ...)`  // returns exports!

  // v4.x: to get binary, use named import
  import { compile } from 'watr'
  const binary = compile('(module ...)')
  ```

### Added

- **Template literal API**: `watr\`...\`` for instant WASM functions
- **Auto-import JS functions**: `watr\`(call ${console.log} (i32.const 42))\``
- **Value interpolation**: numbers, BigInts, identifiers, Uint8Arrays, code strings
- **CLI**: `npx watr input.wat` compiles to `.wasm`, `--print`/`--minify` for formatting
- **REPL**: Interactive playground at https://dy.github.io/watr/repl/
- **Error positions**: Line:column in error messages
- **JSDoc**: Comprehensive documentation for all exports
- Parser: Better comment handling with nesting support
- Parser: Depth tracking for unclosed parens/quotes
- Printer: Comment preservation option
- Printer: Proper `try_table` formatting

### Changed

- Internal: Restructured `const.js` with mnemonic encoding
- Internal: Cleaner immediate type handling

### Fixed

- Trailing line comments parsing
- Hex float precision
- Range checks for i32/i64 constants

## [3.3.0] - 2024

### Added

- Multiple memories support
- Tag section
- Custom sections (`@custom`)
- Annotations parsing
- String IDs in parser

### Fixed

- Memory alignment handling
- Official test suite compliance

## [3.2.1] - 2024

### Fixed

- Minor bug fixes

## [3.2.0] - 2024

### Added

- TypeScript declarations
- Submodule exports (`watr/parse`, `watr/print`, `watr/compile`)

## [3.1.0] - 2024

### Added

- Typed function references
- Tail calls
- Relaxed SIMD
- Reference types (`table.get/set/grow/fill`)
- Better error messages with validation

### Changed

- Reorganized internal instruction handling
- Optimized compiler passes

## [3.0.0] - 2024

### Breaking Changes

- Complete rewrite of compiler internals
- Dropped support for legacy abbreviation forms

### Added

- GC proposal support (structs, arrays, recursive types)
- Official WebAssembly test suite compliance
- Named memories and tables
- Full elem/data section syntax

### Changed

- Switched to official tests as primary test suite
- Reorganized internal node processing

## [2.x] - Legacy

Early versions with MVP + basic proposal support.
See git history for details.

---

[Unreleased]: https://github.com/dy/watr/compare/v3.3.0...HEAD
[3.3.0]: https://github.com/dy/watr/compare/v3.2.1...v3.3.0
[3.2.1]: https://github.com/dy/watr/compare/v3.2.0...v3.2.1
[3.2.0]: https://github.com/dy/watr/compare/v3.1.0...v3.2.0
[3.1.0]: https://github.com/dy/watr/compare/v3.0.0...v3.1.0
[3.0.0]: https://github.com/dy/watr/compare/v2.4.1...v3.0.0
