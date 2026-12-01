---
layout: doc
permalink: /docs
title: "watr documentation: compile, parse, print and optimize WAT"
description: "API reference for watr: compile WebAssembly text to binary, parse to a tree, pretty-print, minify, polyfill post-MVP features and optimize wasm output."
---

# watr

Fast WebAssembly Text Format (WAT) compiler for JavaScript/Node.js.

Supports [phase 5](https://github.com/WebAssembly/proposals/blob/main/finished-proposals.md), [phase 4](https://github.com/WebAssembly/proposals), phase 3 and phase 2 features, full [spec syntax](https://webassembly.github.io/spec/core/text/index.html) and passes the [WebAssembly test suite](https://github.com/WebAssembly/testsuite).<br>
Includes [stringref](https://github.com/WebAssembly/stringref), [rounding mode control](https://github.com/WebAssembly/rounding-mode-control), and [wide arithmetic](https://github.com/WebAssembly/wide-arithmetic).<br>
Enables [polyfills](#available-polyfills) and [optimizations](#available-optimizations).


| Feature | Status | Polyfill |
|---------|--------|----------|
| [MVP](https://webassembly.org/docs/mvp/) | yes | n/a |
| [BigInt / i64](https://github.com/WebAssembly/JS-BigInt-integration) | yes | n/a |
| [Multi-value](https://github.com/WebAssembly/multi-value) | yes | partial (no blocks) |
| [Sign extension](https://github.com/WebAssembly/sign-extension-ops) | yes | yes |
| [Non-trapping conversions](https://github.com/WebAssembly/nontrapping-float-to-int-conversions) | yes | yes |
| [Bulk memory](https://github.com/WebAssembly/bulk-memory-operations) | yes | copy/fill only |
| [Reference types](https://github.com/WebAssembly/reference-types) | yes | funcref; externref in a [GC](#gc-lowering) module |
| [Typed function refs](https://github.com/WebAssembly/function-references) | yes | yes |
| [Tail calls](https://github.com/WebAssembly/tail-call) | yes | yes |
| [Extended const](https://github.com/WebAssembly/extended-const) | yes | yes |
| [Multiple memories](https://github.com/WebAssembly/multi-memory) | yes | n/a |
| [Memory64](https://github.com/WebAssembly/memory64) | yes | no |
| [SIMD](https://github.com/WebAssembly/simd) | yes | no |
| [Relaxed SIMD](https://github.com/WebAssembly/relaxed-simd) | yes | no |
| [Threads](https://github.com/WebAssembly/threads) | yes | no |
| [GC](https://github.com/WebAssembly/gc) | yes | [closed modules](#gc-lowering) |
| [Exceptions](https://github.com/WebAssembly/exception-handling) | yes | no |
| [Annotations](https://github.com/WebAssembly/annotations) | yes | n/a |
| [Wide arithmetic](https://github.com/WebAssembly/wide-arithmetic) | yes | n/a |
| [JS string builtins](https://github.com/WebAssembly/js-string-builtins) | yes | n/a |
| [Stringref](https://github.com/WebAssembly/stringref) | yes | no |
| [Rounding mode control](https://github.com/WebAssembly/rounding-mode-control) | yes | n/a |
| [Half precision](https://github.com/WebAssembly/half-precision) | yes | no |
| [Acquire-release atomics](https://github.com/WebAssembly/acquire-release-atomics) | atomic loads | no |


## Install

```bash
npm install watr
```

## API

### `` watr`...` ``

Compile and instantiate, returns exports.

```js
import watr from 'watr'

// basic
const { add } = watr`(func (export "add") (param i32 i32) (result i32) (i32.add (local.get 0) (local.get 1)))`
add(2, 3) // 5

// auto-import JS functions
const { test } = watr`(func (export "test") (call ${console.log} (i32.const 42)))`
test() // 42

// interpolate numbers
watr`(global (export "pi") f64 (f64.const ${Math.PI}))`       // f64
watr`(func (export "f") (result i64) (i64.const ${123n}))`    // i64 BigInt

// interpolate config
watr`(memory (export "mem") ${pages})`                        // memory size
watr`(func (export "f") (call ${0}))`                         // indices
watr`(func ${id} ...)`                                        // identifiers

// interpolate binary data
watr`(memory (export "mem") (data ${new Uint8Array([1,2,3])}))`
watr`(data (i32.const 0) ${[1, 2, 3, 4]})`

// interpolate code strings
const ops = '(i32.add (i32.const 1) (i32.const 2))'
watr`(func (export "f") (result i32) ${ops})`

// string argument
watr('(func (export "f") (result i32) (i32.const 42))')
```

### `compile(source)`

Compile to binary. Accepts a string, AST, or template literal.

```js
import { compile } from 'watr'

compile(`(func (export "f"))`)                       // string
compile(['func', ['export', '"f"']])                 // AST
compile`(func (export "f") (f64.const ${Math.PI}))` // template
// Uint8Array
```

`polyfill` and `optimize` are heavy, so they ship as separate entries rather
than bloating the core. Compose them with `compile`:

```js
import { compile } from 'watr'
import polyfill from 'watr/polyfill'
import optimize from 'watr/optimize'

compile(polyfill(src))             // polyfill newer features to MVP
compile(optimize(src))             // optimize for size/speed
compile(optimize(polyfill(src)))   // both
```

#### Source maps

`;;@ file:line:col` comments ([Binaryen convention](https://github.com/WebAssembly/design/discussions/1593), C's `#line` analog) mark which original source produced the following instructions: the location applies until the next `;;@`, bare `;;@` clears it, an optional 4th `:symbol` field lands in the map's `names`. When present, the compiled binary exposes `.sourceMap` — a standard [source map v3](https://tc39.es/ecma426/) object mapping binary byte offsets to original positions. Compile errors report the annotated position too, eg. ``Unknown instruction `i32.wrong` at 4:5 (src.ts:3:1)``.

```js
import { compile, sourceMapURL } from 'watr'

let wasm = compile(`(func (export "f") (result i32)
  ;;@ src.ts:3:1
  (i32.const 42)
)`)
wasm.sourceMap // { version: 3, sources: ['src.ts'], names: [], mappings: '...' }

// serve the map next to the binary, or point at a blob —
// sourceMapURL appends a `sourceMappingURL` custom section (offsets stay valid)
const url = URL.createObjectURL(new Blob([JSON.stringify(wasm.sourceMap)]))
wasm = sourceMapURL(wasm, url)
```

CLI: `watr src.wat -o out.wasm --source-map` writes `out.wasm.map` and embeds its URL.

### `polyfill(ast, options?)`

Transform AST to polyfill newer WebAssembly features for older runtimes.

```js
import polyfill from 'watr/polyfill'
import { parse, compile } from 'watr'

// auto-detect and polyfill all
const ast = polyfill(parse(src))
compile(ast)

// specific features
polyfill(ast, 'funcref')              // space-separated string
polyfill(ast, { funcref: true })      // object

// keep only the exports the host calls; the rest become internal
polyfill(ast, { exports: ['_start', 'memory'] })
```

**Available polyfills:**

| Feature | Transforms | Notes |
|---------|------------|-------|
| `funcref` | `ref.func` → `i32.const`, `call_ref`/`return_call_ref` → `call_indirect` | Creates hidden table |
| `sign_ext` | `i32.extend8_s` → shift pairs, etc | Shift left + arithmetic shift right |
| `nontrapping` | `i32.trunc_sat_f32_s` → helper function, etc | Injects helper functions |
| `bulk_memory` | `memory.copy`/`fill` → loop helpers | Byte-by-byte loops |
| `return_call` | `return_call` → `return` + `call` | Loses tail call optimization |
| `i31ref` | `ref.i31` → `i32.and`, `i31.get_s/u` → shift/mask | 31-bit integers; in a GC module `gc` lowers i31 |
| `extended_const` | `global.get` in initializers → evaluated constant | Compile-time evaluation |
| `multi_value` | Multiple results → single + globals | Partial: functions only, not blocks |
| `gc` | Every reference → `i32`; `struct.*`, `array.*`, `ref.*`, `i31.*`, `br_on_*`, `call_ref`, `any.convert_extern`/`extern.convert_any` → memory ops and checks | [GC lowering](#gc-lowering) |
| `ref_cast` | `ref.test`, `ref.cast`, `br_on_cast(_fail)` → type tag range checks | Runs the `gc` lowering |

**Not polyfillable:**

| Feature | Reason |
|---------|--------|
| SIMD | Scalar emulation too slow |
| Threads/Atomics | Requires host support |
| Memory64 | Cannot emulate 64-bit address space |
| Exception handling | Complex control flow transforms |
| `externref` from the host | An `i32` can't hold a host reference; `externref` inside a GC module is lowered |
| GC tables | `table.get`/`set`/`grow`/`fill` move references between a table and `i32` values |

#### GC lowering

`gc` turns a GC module into one with `i32` references over a linear-memory heap, for runtimes without GC, wasm2c included. It assumes a closed module: the host hands it no references.

| Value | Becomes |
|-------|---------|
| null | `0` |
| struct, array | address of `[tag:i32 field*]` or `[tag:i32 len:i32 elem*]`, 8-aligned; packed `i8`/`i16` fields take 1 and 2 bytes |
| `i31ref` | `(x << 1) \| 1`, odd, so it is never an address |
| `funcref` | slot in a function table whose slot 0 stays empty: a call through null traps |
| `externref` | the value it converts: `any.convert_extern` and `extern.convert_any` vanish |

* Locals, params, results, globals, fields, elements, block types and type definitions follow; struct and array types, `sub`, `final` and `rec` leave the type section.
* A tag is the preorder number of the object's canonical type in the subtype forest, so `ref.test`, `ref.cast` and `br_on_cast(_fail)` check one range. Types match iso-recursively, as GC casts see them.
* Traps stay traps: null access, out-of-bounds index, failed cast, segment overrun, a dropped segment.
* The heap is a bump allocator that never frees, growing its memory by doubling. It gets a memory of its own: memory 0 when the module has none (the output is MVP), one more memory otherwise, so it never meets the module's own allocator. Data and elem segments that arrays read are copied into it.
* A global initialized with a GC value becomes mutable and is built by a start function, before the module's own start.
* An import or export through which the host would pass in `externref` or `funcref` (an imported function's result, an imported global, an exported function's parameter, an exported mutable global, a tag) is rejected. References the module hands out cross as `i32` handles the host can only give back.
* A module may export helpers its own host never calls, as a JS compiler's WASI output does for JS glue. `exports` (CLI `--exports`) keeps only the named exports, so a native host that calls `_start` gets a closed module; the boundary still checks what stays.
* Not lowered: tables of GC references and GC allocations in elem segments, custom descriptors, null tests on `exnref`. `call_indirect` compares lowered signatures, so function types that differ only in references or recursion groups no longer trap as mismatched.
* Exception handling passes through; function bodies come out in flat (stack) form.

```sh
watr module.wat --polyfill --exports _start,memory -o module.wasm
wasm2c module.wasm -o module.c   # WABT 1.0.42
wasm2c --enable-multi-memory --enable-exceptions module.wasm -o module.c   # WABT 1.0.39
```

WABT 1.0.42 enables multi-memory and exceptions by default and rejects their `--enable-` flags; 1.0.39 needs `--enable-multi-memory` when the module had a memory of its own and `--enable-exceptions` when it has tags. `wasm2c --help` shows which a version takes. For a GC binary without its text: wasm2wat can't read packed fields (1.0.42 included), binaryen's `wasm-dis` can, and `watr --polyfill` takes its output.

### `optimize(ast, options?)`

Optimize AST for smaller size and better performance.

```js
import optimize from 'watr/optimize'
import { parse, print, compile } from 'watr'

// auto-detect and apply all optimizations
const ast = optimize(parse(src))
compile(ast)

// specific optimizations
optimize(ast, 'fold')                   // constant folding only
optimize(ast, 'treeshake fold')         // multiple optimizations
optimize(ast, { fold: true })           // object form

// can accept string directly
print(optimize('(func (i32.add (i32.const 1) (i32.const 2)))'))
// (func (i32.const 3))
```

`optimize(ast)` runs every default-on pass below, up to 3 rounds, until a fixpoint
or a round would inflate the encoded `compile(ast)` byte size (the round is then
reverted). Passes that can grow output, change observable behavior, or only make
sense when you control the host are **opt-in** (marked ◌); the rest are on by default.

| Optimization | Description | Example |
|--------------|-------------|---------|
| `treeshake` | Remove unused definitions | Functions/globals/types/tables not exported or reachable |
| `fold` | Constant folding (incl. reinterpret/convert) | `(i32.add (i32.const 1) (i32.const 2))` → `(i32.const 3)`; `(i64.reinterpret_f64 (f64.const 256))` → `(i64.const 4643211215818981376)` |
| `deadcode` | Remove unreachable code | Code after `unreachable`, `br`, `return` |
| `locals` | Remove unused locals | Locals never read or only-written |
| `identity` | Remove identity ops | `(i32.add x (i32.const 0))` → `x` |
| `strength` | Strength reduction | `(i32.mul x (i32.const 2))` → `(i32.shl x (i32.const 1))` |
| `branch` | Simplify constant branches | `(if (i32.const 1) A B)` → `A` |
| `bool` | Simplify zero/nonzero conditions | Remove `x != 0` and double `eqz` wrappers in conditions; preserve canonical 0/1 values elsewhere |
| `conditions` ◌ | Short-circuit condition diamonds → branch chains | Evaluate each operand once, only when reached; runs once before local propagation |
| `propagate` | Forward single-use locals & tiny consts | `(local.set $x (i32.const 1)) … (local.get $x)` → `(i32.const 1)` |
| `valueNumber` ◌ | One computation per value, through locals | Two chains of locals holding the same values under different names (a helper inlined twice) compute once; runs once before the rounds |
| `lazySelect` ◌ | Defer costly pure expressions to exclusive conditional arms | Speed profile only; bounded code duplication, at most one evaluation per taken path; runs once before local reuse |
| `schedule` ◌ | Order straight-line statements by the work depending on them | Independent long computations (calls, divisions) start together and overlap; runs once before the rounds |
| `lsr` ◌ | Loop strength reduction of memory addresses | `(f64.load (i32.add $a (i32.shl $i 3)))` in a loop stepping `$i` → a pointer set before the loop and advanced beside each step; kept only where it lowers instructions per iteration without pushing integer values past the register file; runs once after the rounds |
| `inline` ◌ | Inline tiny functions | Single-expression functions without locals — may duplicate bodies |
| `inlineOnce` | Inline functions called from exactly one site | Drops the callee and its `call` site; never duplicates |
| `vacuum` | Remove no-ops | Nops, drop-of-pure, empty branches |
| `mergeBlocks` | Unwrap blocks whose label is never targeted | `(block $L body)` with no `br $L` inside → `body` (saves `block`/`end` framing) |
| `coalesce` | Share local slots between non-overlapping same-type locals | Two `i32` locals with disjoint live ranges → one local |
| `sortLocals` | Order local declarations for the encoding (once, after every other pass) | Group by type so the locals vector is one entry per type; past 128 declarations the most-used locals take the one-byte indices |
| `peephole` | Algebraic identities | `x - x` → `0`, `x & 0` → `0` |
| `globals` | Propagate immutable global constants | `global.get` of never-written global → its constant (size-aware) |
| `offset` | Fold offsets into load/store | `(i32.load (i32.add ptr (i32.const 4)))` → `(i32.load offset=4 ptr)` |
| `unbranch` | Remove redundant trailing `br` | `br $label` at end of its own block |
| `loopify` | Collapse `block`+`loop`+`br_if` while-idiom | `(block $A (loop $B (br_if $A (i32.eqz cond)) … (br $B)))` → `(loop $B (if cond (then … (br $B))))` |
| `stripmut` | Strip `mut` from never-written globals | Enables further `globals` propagation |
| `brif` | Convert if-then-br to br_if | `(if cond (then (br $l)))` → `(br_if $l cond)` |
| `foldarms` ◌ | Merge identical trailing if arms | `(if C (then A X) (else B X))` → `(if C (then A) (else B)) X` |
| `dedupe` | Eliminate duplicate functions | Replace duplicates with a single canonical function |
| `reorder` ◌ | Reorder functions by call frequency | Hot functions first for smaller LEB indices |
| `dedupTypes` | Merge identical type definitions | Remove structurally duplicate `(type …)` nodes |
| `packData` | Pack data segments | Trim trailing zeros, merge adjacent constant-offset segments |
| `minifyImports` ◌ | Shorten import module/field names | `a`, `b`, `aa`… — only safe when you control the host |

◌ = opt-in (`optimize(ast, 'foldarms')` or `optimize(ast, { foldarms: true })`).

`conditions` can trade bytes for fewer branches, so it runs before the size guard’s
entry measurement. Functions with relative branch depths, flat instructions or
exception scopes retain their original form. Labeled `if` nodes also retain their scopes.

**`pin`** — array (or `Set`) of function names `inline`/`inlineOnce` must never dissolve, even
when single-caller. Use it when a later pass of yours rewrites those `call` nodes and needs them
intact — e.g. a downstream auto-vectorizer that maps `$math.exp`/`$math.log` calls to their f64x2
mirrors after `optimize` runs. Keeps the no-inline policy with the caller, not hardcoded in watr.

```js
optimize(ast, { pin: ['$math.exp', '$math.log'] })   // these calls survive inlining
```

**`pure`** — array (or `Set`) of function names whose calls read and write nothing and cannot
trap, which `valueNumber` and `schedule` then share and move like arithmetic. A function the
optimizer can prove read-only on its own (no store, no global write, no unknown call) is shared
too, in place, and keeps its order among effects: its reads can trap. Vouching is the caller's
knowledge, e.g. a math runtime whose loads read constant tables.

```js
optimize(ast, { valueNumber: true, schedule: true, pure: ['$math.pow', '$math.exp'] })
```

**`kept`** — a `Map` the caller holds from one `optimize` to the next. What the per-function
passes make of a function is kept in it, and a later module that brings the same function takes
the kept tree where it answers what those passes read of a module the same way: the effects of
the functions it calls, the constant f64 globals it reads. For a compiler whose runtime is
linked into every program it compiles: the output is the same with and without it.
`keep: name => boolean` names the functions worth keeping (all, by default), and
`keptCheck: true` makes every taken tree again and throws where the two differ. Under `''` the
Map holds the counts `[entries, taken, made, sweeps]`. It is bounded: past 3,072 entries the ones
nothing took since the last sweep are dropped. Ignored with the region hooks.

```js
const kept = new Map()
for (const program of programs) optimize(program, { kept, keep: name => name.startsWith('$__') })
```

**Shared LICM engine** — `hoistInvariants(func, { analyze, callType?, prefix? })`
from `watr/optimize` mutates a folded function in place. `analyze(loop, nested)`
returns a predicate `(expression, privateLocals) => boolean`. Accepting an expression
promises an invariant result, no observable effects, and safe speculative execution,
including when the loop executes zero times. The engine checks private local writes,
extracts maximal expressions, deduplicates them without conflating Wasm literals,
and creates typed temporaries. `callType(name)` supplies a proven single-result call
type when the predicate admits calls. Proofs are rebuilt after inner-loop rewrites;
no caller metadata is stored on instructions. This is the same engine used by the
standalone `licm` pass, whose conservative proof excludes loads and calls.

**Profiles** — named presets that layer pass overrides under your own opts (an explicit
key always wins over the profile, same rule as `pin`). Never consulted by `optimize(ast)`
or `optimize(ast, true)` — profiles are opt-in, so default behavior is unchanged.

| Profile | Trade | Passes |
|---------|-------|--------|
| `speed` | a little size for less per-call dispatch overhead | `outline`, `tailmerge`, `rettail` off |

```js
optimize(ast, { profile: 'speed' })                  // object form
optimize(ast, 'speed')                               // string form
optimize(ast, { profile: 'speed', outline: true })   // override one pass on top
```

`speed` turns off three passes that trade an inline computation for a shared call/branch:
`outline` extracts a repeated pure expression across function boundaries into one helper
(a `call` at every occurrence instead of the computation); `tailmerge`/`rettail` share
byte-identical early-exit epilogues behind a `block`+`br_if`. Keeping everything inline
costs bytes but removes that dispatch from every hot call site. Measured on a helper-call-
heavy self-hosted-compiler wasm module (jz compiling itself, 22-program corpus): geomean
compile-time ratio 1.43x → 1.32x (~8% faster) for ~19% more bytes — `outline` alone drives
~99% of it; `tailmerge`/`rettail` add negligible bytes but let one more corpus case compile
without exhausting its bump allocator. Not every workload shares this shape (`licm` and
`devirt` were measured on the same corpus and didn't help — a regression and a no-op,
respectively) — `speed` is an opt-in trade, not a replacement default.

### `parse(source, options?)`

Parse to AST.

```js
import { parse } from 'watr'

parse('(i32.add (i32.const 1) (i32.const 2))')
// ['i32.add', ['i32.const', 1], ['i32.const', 2]]

// options: comments, annotations
parse('(func ;; note\n)', { comments: true })
// ['func', [';', ' note']]
```

### `print(tree, options?)`

Format WAT code or AST to string. Accepts a string or AST array.

```js
import { print } from 'watr'

// prettify string
print('(module(func(export "add")(param i32 i32)(result i32)local.get 0 local.get 1 i32.add))')
// (module
//   (func (export "add") (param i32 i32) (result i32)
//     local.get 0
//     local.get 1
//     i32.add))

// print AST
print(['module', ['func', ['export', '"f"'], ['result', 'i32'], ['i32.const', 42]]])
// (module
//   (func (export "f") (result i32)
//     (i32.const 42)))

// minify
print('(module\n  (func (result i32)\n    (i32.const 42)))', { indent: false, newline: false })
// (module (func (result i32) (i32.const 42)))

// options: indent (default '  '), newline (default '\n'), comments (default true)
```

## Syntax

```wat
;; folded
(i32.add (i32.const 1) (i32.const 2))

;; flat
i32.const 1
i32.const 2
i32.add

;; abbreviations
(func (export "f") ...)           ;; inline export
(func (import "m" "n") ...)       ;; inline import
(memory 1 (data "hello"))         ;; inline data

;; numbers
42  0x2a  0b101010                ;; integers
3.14  6.02e23  0x1.8p+1           ;; floats
inf  -inf  nan  nan:0x123         ;; special
1_000_000                         ;; underscores

;; comments
(; block ;)
```

## Features

#### [BigInt / i64](https://github.com/WebAssembly/JS-BigInt-integration)

```js
watr`(func (export "f") (result i64) (i64.const ${9007199254740993n}))`
watr`(func (export "g") (param i64) (result i64) (i64.mul (local.get 0) (i64.const 2n)))`
```

#### [Multi-value](https://github.com/WebAssembly/multi-value)

```wat
(func (result i32 i32) (i32.const 1) (i32.const 2))
(func (param i32 i32) (result i32 i32) (local.get 1) (local.get 0))  ;; swap
(block (result i32 i32) (i32.const 1) (i32.const 2))
```

#### [Sign extension](https://github.com/WebAssembly/sign-extension-ops)

```wat
(i32.extend8_s (i32.const 0xff))         ;; -1
(i32.extend16_s (i32.const 0xffff))      ;; -1
(i64.extend8_s (i64.const 0xff))         ;; -1
(i64.extend16_s (i64.const 0xffff))      ;; -1
(i64.extend32_s (i64.const 0xffffffff))  ;; -1
```

#### [Non-trapping conversions](https://github.com/WebAssembly/nontrapping-float-to-int-conversions)

```wat
(i32.trunc_sat_f32_s (f32.const 1e30))   ;; clamps instead of trapping
(i32.trunc_sat_f32_u (f32.const -1.0))   ;; 0 instead of trap
(i64.trunc_sat_f64_s (f64.const inf))    ;; max i64 instead of trap
```

#### [Bulk memory](https://github.com/WebAssembly/bulk-memory-operations)

```wat
(memory.copy (i32.const 0) (i32.const 100) (i32.const 10))  ;; dst src len
(memory.fill (i32.const 0) (i32.const 0xff) (i32.const 64)) ;; dst val len
(memory.init $data (i32.const 0) (i32.const 0) (i32.const 4))
(data.drop $data)
(table.copy (i32.const 0) (i32.const 1) (i32.const 2))
(table.init $elem (i32.const 0) (i32.const 0) (i32.const 2))
(elem.drop $elem)
```

#### [Multiple memories](https://github.com/WebAssembly/multi-memory)

```wat
(memory $a 1)
(memory $b 2)
(i32.load $a (i32.const 0))
(i32.store $b (i32.const 0) (i32.const 42))
(memory.copy $a $b (i32.const 0) (i32.const 0) (i32.const 10))
```

#### [Memory64](https://github.com/WebAssembly/memory64)

```wat
(memory i64 1)                           ;; 64-bit memory
(memory i64 1 100)                       ;; with max
(i64.load (i64.const 0))                 ;; 64-bit addresses
(i32.store (i64.const 0x100000000) (i32.const 42))
```

#### [SIMD](https://github.com/WebAssembly/simd)

```wat
(v128.const i32x4 1 2 3 4)
(v128.const f32x4 1.0 2.0 3.0 4.0)
(i32x4.add (local.get 0) (local.get 1))
(f32x4.mul (local.get 0) (local.get 1))
(i8x16.shuffle 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15
  (local.get 0) (local.get 1))
(i32x4.extract_lane 0 (local.get 0))
(i32x4.replace_lane 0 (local.get 0) (i32.const 99))
```

#### [Relaxed SIMD](https://github.com/WebAssembly/relaxed-simd)

```wat
(i32x4.relaxed_trunc_f32x4_s (local.get 0))
(f32x4.relaxed_madd (local.get 0) (local.get 1) (local.get 2))  ;; a * b + c
(f32x4.relaxed_nmadd (local.get 0) (local.get 1) (local.get 2)) ;; -(a * b) + c
(i8x16.relaxed_swizzle (local.get 0) (local.get 1))
(f32x4.relaxed_min (local.get 0) (local.get 1))
```

#### [Tail calls](https://github.com/WebAssembly/tail-call)

```wat
(func $factorial (param $n i64) (param $acc i64) (result i64)
  (if (result i64) (i64.le_u (local.get $n) (i64.const 1))
    (then (local.get $acc))
    (else (return_call $factorial
      (i64.sub (local.get $n) (i64.const 1))
      (i64.mul (local.get $n) (local.get $acc))))))

(return_call_indirect (type $fn) (local.get 0) (i32.const 0))
```

#### [Extended const](https://github.com/WebAssembly/extended-const)

```wat
(global $base i32 (i32.const 1000))
(global $offset i32 (i32.add (global.get $base) (i32.const 100)))
(global i64 (i64.mul (i64.const 1024) (i64.const 1024)))
```

#### [Reference types](https://github.com/WebAssembly/reference-types)

```wat
(table $t 10 funcref)
(table.get $t (i32.const 0))
(table.set $t (i32.const 0) (ref.func $f))
(table.size $t)
(table.grow $t (ref.null func) (i32.const 5))
(table.fill $t (i32.const 0) (ref.null func) (i32.const 10))
(global $ext (mut externref) (ref.null extern))
(ref.is_null (local.get 0))
```

#### [Typed function refs](https://github.com/WebAssembly/function-references)

```wat
(type $fn (func (param i32) (result i32)))
(func $double (type $fn) (i32.mul (local.get 0) (i32.const 2)))
(call_ref $fn (i32.const 21) (ref.func $double))  ;; 42
(ref.null $fn)
(ref.is_null (ref.null $fn))
(block (result (ref null $fn)) (ref.null $fn))
```

#### [GC](https://github.com/WebAssembly/gc)

```wat
;; struct
(type $point (struct (field $x f64) (field $y f64)))
(struct.new $point (f64.const 1.0) (f64.const 2.0))
(struct.get $point $x (local.get $p))
(struct.set $point $y (local.get $p) (f64.const 3.0))

;; array
(type $arr (array (mut i32)))
(array.new $arr (i32.const 0) (i32.const 10))  ;; value, length
(array.get $arr (local.get $a) (i32.const 0))
(array.set $arr (local.get $a) (i32.const 0) (i32.const 42))
(array.len (local.get $a))

;; recursive types
(rec
  (type $node (struct (field $val i32) (field $next (ref null $node)))))

;; casts
(ref.cast (ref $point) (local.get 0))
(br_on_cast $label anyref (ref $point) (local.get 0))
```

#### [Exceptions](https://github.com/WebAssembly/exception-handling)

```wat
(tag $e (param i32))
(throw $e (i32.const 42))
(try_table (result i32) (catch $e 0)
  (call $might_throw)
  (i32.const 0))
(try_table (catch_all 0) (call $fn))
```

#### [JS string builtins](https://github.com/WebAssembly/js-string-builtins)

```wat
(import "wasm:js-string" "length" (func $strlen (param externref) (result i32)))
(import "wasm:js-string" "charCodeAt" (func $charAt (param externref i32) (result i32)))
(import "wasm:js-string" "fromCharCode" (func $fromChar (param i32) (result externref)))
(import "wasm:js-string" "concat" (func $concat (param externref externref) (result externref)))
```

#### [Threads](https://github.com/WebAssembly/threads)

```wat
(memory 1 10 shared)
(i32.atomic.load (i32.const 0))
(i32.atomic.store (i32.const 0) (i32.const 42))
(i32.atomic.rmw.add (i32.const 0) (i32.const 1))
(i32.atomic.rmw.cmpxchg (i32.const 0) (i32.const 0) (i32.const 1))
(memory.atomic.wait32 (i32.const 0) (i32.const 0) (i64.const -1))
(memory.atomic.notify (i32.const 0) (i32.const 1))
(atomic.fence)
```

#### [Wide arithmetic](https://github.com/WebAssembly/wide-arithmetic)

```wat
;; 128-bit addition: (a_lo, a_hi) + (b_lo, b_hi) -> (lo, hi)
(i64.add128 (local.get 0) (local.get 1) (local.get 2) (local.get 3))
(i64.sub128 (local.get 0) (local.get 1) (local.get 2) (local.get 3))
;; wide multiply: a * b -> (lo, hi)
(i64.mul_wide_s (local.get 0) (local.get 1))
(i64.mul_wide_u (local.get 0) (local.get 1))
```

#### [Annotations](https://github.com/WebAssembly/annotations)

```wat
(@custom "name" "content")
(@name "my_module")
(@metadata.code.branch_hint "\00") if ... end  ;; unlikely
(@metadata.code.branch_hint "\01") if ... end  ;; likely
;;@ src.ts:3:1 ;; source location → compile(src).sourceMap
```


## See Also

* [Examples](https://github.com/dy/watr/tree/main/test/example)
* [Playground](https://dy.github.io/watr/play/)
* [WebAssembly Spec](https://webassembly.github.io/spec/)
