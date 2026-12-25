/**
 * WAT AST optimizer — size/runtime passes over watr's s-expression IR.
 *
 * Generic Wasm rewrites shared by standalone WAT and compiler frontends.
 *
 * @module wat/optimize
 */

import { numdata, size } from './compile.js'
import { f32 as _f32enc, f64 as _f64enc } from './encode.js'
import { IMM, OPCODE, resultType } from './const.js'
import parse from './parse.js'
import { clone, walk, walkN, walkPost, walkPostN, str as parseString } from './util.js'

// Fixpoint round caps — empirical convergence bounds, not correctness limits.
// Each pass only makes monotonic progress, so hitting a cap merely leaves a few
// residual simplifications for the next compile rather than producing wrong output.
const MAX_PROP_ROUNDS = 6     // forward-prop / set-get / tee fixpoint per scope
const MAX_INLINE_ROUNDS = 16  // single-caller inline-chain depth (deep generated stdlib)
// The deepest a forwarded value may land: forwarding a local's one use into the
// statement that reads it (forwardPropagate, sinkSets) stops where the statement
// it builds would nest past this many levels. A run of statements each reading
// the last, which a compiler writes for a long chain in its source (a sum of
// 10,000 terms as steps on an accumulator), otherwise became one tree 10,000
// levels deep, and every recursive walk after it ran out of stack; each forwarded
// value copied and scanned the whole chain before it, the square of the run.
const FORWARD_DEPTH = 256

// === WAT optimizer passes ===

/**
 * Recursively count AST nodes — fast size heuristic without compiling.
 * @param {any} node
 * @returns {number}
 */
const count = (node) => {
  if (!Array.isArray(node)) return 1
  let n = 1
  for (let i = 0; i < node.length; i++) n += count(node[i])
  return n
}

/**
 * Compile AST and measure binary size in bytes.
 * @param {Array} ast
 * @returns {number}
 */
const binarySize = (ast) => {
  // `size` = byte length without materializing the binary — the size-revert guard only needs
  // the count, and re-encoding the whole module each round is the optimizer's dominant cost on
  // large modules. Exactly compile(ast).length (invariant-tested).
  try { return size(ast) } catch { return Infinity }
}

/**
 * Fast structural equality of two AST nodes.
 * Stops at first difference. Handles BigInt without stringification.
 */
const equal = (a, b) => {
  if (a === b) return a !== 0 || Object.is(a, b)
  if (typeof a !== typeof b) return false
  if (typeof a === 'bigint') return a === b
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!equal(a[i], b[i])) return false
  return true
}

// Number/string AST leaves share a spelling, including the sign of float zero.
const literalKey = v => Object.is(v, -0) ? '-0' : String(v)

/**
 * Locate the parts of an `(if ...)` node:
 *   condIdx → index of the condition expression
 *   cond    → the condition expression itself
 *   thenBranch / elseBranch → the (then ...) / (else ...) sub-arrays, or null
 * The condition sits after any leading `param`/`result` annotations and before
 * the `then`/`else` arms.
 */
const parseIf = (node) => {
  let condIdx = 1
  while (condIdx < node.length) {
    const c = node[condIdx]
    if (Array.isArray(c) && (c[0] === 'then' || c[0] === 'else' || c[0] === 'result' || c[0] === 'param')) {
      condIdx++
      continue
    }
    break
  }
  let thenBranch = null, elseBranch = null
  for (let i = condIdx + 1; i < node.length; i++) {
    const c = node[i]
    if (!Array.isArray(c)) continue
    if (c[0] === 'then') thenBranch = c
    else if (c[0] === 'else') elseBranch = c
  }
  return { condIdx, cond: node[condIdx], thenBranch, elseBranch }
}

// ==================== TREESHAKE ====================

/**
 * Remove unused functions, globals, types, tables.
 * Keeps exports and their transitive dependencies.
 * @param {Array} ast
 * @returns {Array}
 */
const treeshake = (ast) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast

  // Index spaces. Each entry is shared between its $name key and its numeric idx
  // key, so name/index lookups hit the same record. nodeMap covers reverse lookup
  // (used during the filtering pass for unnamed definitions).
  const funcs = new Map(), globals = new Map(), types = new Map()
  const tables = new Map(), memories = new Map()
  const nodeMap = new Map() // node → entry

  const register = (map, node, idx, isImport = false) => {
    const named = typeof node[1] === 'string' && node[1][0] === '$'
    const name = named ? node[1] : idx
    const inlineExported = !isImport && node.some(s => Array.isArray(s) && s[0] === 'export')
    const entry = { node, idx, used: inlineExported, isImport }
    map.set(name, entry)
    if (named) map.set(idx, entry)
    nodeMap.set(node, entry)
    return entry
  }

  let funcIdx = 0, globalIdx = 0, typeIdx = 0, tableIdx = 0, memIdx = 0
  const elems = [], data = [], exports = [], starts = []
  // Highest index referenced by a bare NUMERAL per space, from surviving sites only.
  // Removing entry i shifts every later index down, so numeric refs cap removal:
  // only entries above the cap may be dropped (named refs re-resolve; numerals don't).
  const numRef = { func: -1, global: -1, type: -1, table: -1, memory: -1 }
  // Inline-import defs ((global $g (import …) …)) occupy the import-first region of the
  // binary index space, so declaration-order idx diverges from binary idx — numeric
  // comparisons are unreliable there. Numeric refs + inline imports → freeze the space.
  const inlineImport = { func: false, global: false, type: false }

  for (const node of ast.slice(1)) {
    if (!Array.isArray(node)) continue
    const kind = node[0]
    const inlImp = node.some(s => Array.isArray(s) && s[0] === 'import')
    if (kind === 'type')   register(types,   node, typeIdx++)
    else if (kind === 'func')   register(funcs,   node, funcIdx++), inlImp && (inlineImport.func = true)
    else if (kind === 'global') register(globals, node, globalIdx++), inlImp && (inlineImport.global = true)
    else if (kind === 'table')  register(tables,  node, tableIdx++)
    else if (kind === 'memory') register(memories, node, memIdx++)
    else if (kind === 'import') {
      // Each import sub-item occupies its own slot in the relevant index space.
      for (const sub of node) {
        if (!Array.isArray(sub)) continue
        if (sub[0] === 'func')        register(funcs,    sub, funcIdx++,   true)
        else if (sub[0] === 'global') register(globals,  sub, globalIdx++, true)
        else if (sub[0] === 'table')  register(tables,   sub, tableIdx++,  true)
        else if (sub[0] === 'memory') register(memories, sub, memIdx++,    true)
      }
    }
    else if (kind === 'export') exports.push(node)
    else if (kind === 'start') starts.push(node)
    else if (kind === 'elem') elems.push(node)
    else if (kind === 'data') data.push(node)
  }

  // Worklist: entries (funcs, globals, tables, types) whose node awaits a ref scan.
  const work = []
  const enqueue = (entry) => { if (entry && !entry.scanned) work.push(entry) }
  // Resolve a ref, coercing bare numerals ('3' → 3) onto the shared idx key and
  // recording the numeric-removal cap for the space.
  const deref = (map, space, ref) => {
    if (typeof ref === 'string' && ref[0] !== '$' && ref !== '' && !isNaN(ref)) ref = +ref
    if (typeof ref === 'number') numRef[space] = Math.max(numRef[space], ref)
    return map.get(ref)
  }
  const markFunc   = (ref) => { const e = deref(funcs, 'func', ref); if (e) e.used = true, enqueue(e) }
  const markGlobal = (ref) => { const e = deref(globals, 'global', ref); if (e) e.used = true, enqueue(e) }
  const markTable  = (ref) => { const e = deref(tables, 'table', ref); if (e) e.used = true, enqueue(e) }
  const markMemory = (ref) => { const e = deref(memories, 'memory', ref); if (e) e.used = true }
  const markType   = (ref) => { const e = deref(types, 'type', ref); if (e) e.used = true, enqueue(e) }

  // Roots: explicit exports, start funcs, elem/data segments, inline-exported items.
  for (const exp of exports) {
    for (const sub of exp) {
      if (!Array.isArray(sub)) continue
      const [kind, ref] = sub
      if (kind === 'func') markFunc(ref)
      else if (kind === 'global') markGlobal(ref)
      else if (kind === 'table') markTable(ref)
      else if (kind === 'memory') markMemory(ref)
    }
  }
  // A start func with an empty body is a no-op: drop the (start) root itself and
  // let ordinary liveness collect the func (renumbering absorbs the index shift).
  const START_HEAD = new Set(['export', 'type', 'param', 'result', 'local'])
  const emptyBody = (fn) => {
    let b = typeof fn[1] === 'string' && fn[1][0] === '$' ? 2 : 1
    while (b < fn.length && Array.isArray(fn[b]) && START_HEAD.has(fn[b][0])) b++
    return b >= fn.length
  }
  const deadStarts = new Set()
  for (const st of starts) {
    const e = deref(funcs, 'func', st[1])
    if (e && !e.isImport && emptyBody(e.node)) deadStarts.add(st)
    else markFunc(st[1])
  }
  const elemTarget = new Map() // active elem node → target table entry (write-only edge, not liveness)
  const elemKind = new Map()   // elem node → 'active' | 'passive' | 'declare'
  for (const elem of elems) {
    // (elem declare? (table t)? offset-expr? reftype? item*) — items are bare
    // $names/numerals or (item …)/(ref.func …) exprs; offsets may read globals.
    let target, active = false
    if (elem.includes('declare')) elemKind.set(elem, 'declare')
    for (const part of elem.slice(1)) {
      if (Array.isArray(part)) {
        // the TARGET ref is a write edge — it caps the index space (deref) but does
        // not make the table live; only reads (code/exports) do
        if (part[0] === 'table') target = deref(tables, 'table', part[1])
        else {
          if (part[0] === 'offset' || (part[0] !== 'item' && typeof part[0] === 'string' && !part[0].startsWith('ref'))) active = true
          walkN(part, n => {
            if (Array.isArray(n) && n[0] === 'ref.func') markFunc(n[1])
            else if (Array.isArray(n) && n[0] === 'global.get') markGlobal(n[1])
            else if (typeof n === 'string' && n[0] === '$') markFunc(n)
          })
        }
      }
      else if (typeof part === 'string' && part !== 'func' && part !== 'declare' && (part[0] === '$' || !isNaN(part))) markFunc(part)
    }
    if (active) elemTarget.set(elem, target ?? tables.get(0))
    if (!elemKind.has(elem)) elemKind.set(elem, active ? 'active' : 'passive')
  }
  for (const d of data) {
    const first = d[1]
    if (Array.isArray(first) && first[0] === 'memory') markMemory(first[1])
    else if (typeof first === 'string' && first[0] === '$') markMemory(first)
    else if (Array.isArray(first)) markMemory(0)
    walkN(d, n => { if (Array.isArray(n) && n[0] === 'global.get') markGlobal(n[1]) })
  }
  for (const m of [funcs, globals, tables, memories]) for (const e of m.values()) if (e.used) enqueue(e)

  // Drain worklist: each live node (func body, global/table init, type def) is
  // walked exactly once. IMM (the instruction registry's immediate types) says
  // which index space an op's first immediate addresses — one source of truth
  // for call/ref.func/global.get/struct.new/call_ref/…, named or numeric.
  let elemIdxUsed = false // table.init/elem.drop consume element indices — forbids elem removal
  let flatForm = false     // bare instruction tokens in bodies — operands unattributable
  const refFunced = new Set() // funcs referenced by ref.func in live code — they must STAY declared
  while (work.length) {
    const entry = work.pop()
    if (entry.scanned) continue
    entry.scanned = true
    if (entry.isImport) continue
    walk(entry.node, (n, parent, idx) => {
      if (Array.isArray(n)) {
        const op = n[0]
        if (op === 'table.init' || op === 'elem.drop' || op === 'array.new_elem' || op === 'array.init_elem') elemIdxUsed = true
        else if (op === 'ref.func') refFunced.add(deref(funcs, 'func', n[1]))
      }
      // a bare token OUTSIDE op position is flat-form usage whose operands we can't
      // attribute — freeze segment removal and index renumbering
      else if (typeof n === 'string' && idx !== 0 && OPCODE[n] !== undefined) {
        flatForm = true
        if (n === 'table.init' || n === 'elem.drop' || n === 'array.new_elem' || n === 'array.init_elem' || n === 'ref.func') elemIdxUsed = true
      }
      if (!Array.isArray(n)) {
        // Bare $name (flat-form immediate, label, any position): the flat style
        // gives no structure to say which space it addresses — mark them all.
        // A named global.set target is exempt: a write alone doesn't keep a
        // global alive (its decl + sets are dropped together below).
        if (typeof n === 'string' && n[0] === '$' && !(parent?.[0] === 'global.set' && idx === 1))
          markFunc(n), markGlobal(n), markTable(n), markMemory(n), markType(n)
        return
      }
      const [op, ref] = n
      if (op === 'type') return markType(ref)
      if (op === 'call_indirect' || op === 'return_call_indirect') {
        for (const sub of n) if (typeof sub === 'string' && sub[0] === '$') return markTable(sub)
        return markTable(0) // implicit table 0
      }
      if (op === 'global.set') { if (!(typeof ref === 'string' && ref[0] === '$')) markGlobal(ref); return }
      const imm = typeof op === 'string' ? IMM[op] : null
      if (imm) {
        if (imm.startsWith('funcidx')) markFunc(ref)
        else if (imm.startsWith('globalidx')) markGlobal(ref)
        else if (imm.startsWith('typeidx')) markType(ref)
        else if (imm.startsWith('tableidx')) markTable(ref)
      }
      if (typeof op === 'string' && (op.startsWith('memory.') || op.includes('.load') || op.includes('.store'))) {
        markMemory(0)
      }
    })
  }

  // Removal gate. func/global/table indices are RENUMBERED after filtering, so their
  // numeric refs don't gate removal — unless bodies use flat tokens (operands
  // unattributable) or inline imports skew declaration order vs binary order. Types
  // keep the cap: type refs embed in type definitions, ref annotations and field
  // types, far beyond what the renumberer rewrites.
  const renumberable = (space) => (space === 'func' || space === 'global' || space === 'table') && !flatForm && !inlineImport[space]
  const cap = (space) => inlineImport[space] && numRef[space] >= 0 ? Infinity : numRef[space]
  const droppable = (sub, space) => {
    const e = nodeMap.get(sub)
    return e && !e.used && (renumberable(space) || e.idx > cap(space))
  }

  // Dead tables: never read by code or exports — their active elem segments only fill
  // unobservable slots, so table + segments go together (funcs those segments pinned
  // are re-judged next round). Element-index consumers forbid segment removal.
  const dropNodes = new Set()
  if (!elemIdxUsed) {
    for (const e of new Set(tables.values())) {
      if (e.used || e.isImport || e.idx <= cap('table')) continue
      dropNodes.add(e.node)
      for (const [elem, t] of elemTarget) if (t === e) dropNodes.add(elem)
    }
    // With no element-index consumers, a passive segment is unreachable outright and a
    // declare segment carries no runtime data — BUT both also serve as the declaration
    // that validates in-code ref.func. Droppable only when every ref.func'd function in
    // the segment stays anchored elsewhere (export or surviving active segment).
    const elemFuncs = (elem) => {
      const out = []
      walk(elem, n => { const e = typeof n === 'string' && n !== 'declare' && n !== 'func' && (n[0] === '$' || !isNaN(n)) ? deref(funcs, 'func', n) : Array.isArray(n) && n[0] === 'ref.func' ? deref(funcs, 'func', n[1]) : null; if (e) out.push(e) })
      return out
    }
    const anchored = new Set()
    for (const [elem, kind] of elemKind) if (kind === 'active' && !dropNodes.has(elem)) for (const e of elemFuncs(elem)) anchored.add(e)
    for (const exp of exports) for (const sub of exp) if (Array.isArray(sub) && sub[0] === 'func') { const e = deref(funcs, 'func', sub[1]); if (e) anchored.add(e) }
    for (const [elem, kind] of elemKind) {
      if (kind !== 'passive' && kind !== 'declare') continue
      if (elemFuncs(elem).every(e => !refFunced.has(e) || anchored.has(e))) dropNodes.add(elem)
    }
  }

  // Filter: keep used definitions. nodeMap handles unnamed entries directly.
  const result = ['module']
  const deadGlobals = new Set() // named write-only globals whose decl is dropped
  for (const node of ast.slice(1)) {
    if (!Array.isArray(node)) { result.push(node); continue }
    if (dropNodes.has(node) || deadStarts.has(node)) continue
    const kind = node[0]
    if (kind === 'func' || kind === 'global' || kind === 'type') {
      if (!droppable(node, kind)) result.push(node)
      else if (kind === 'global' && typeof node[1] === 'string' && node[1][0] === '$') deadGlobals.add(node[1])
    } else if (kind === 'import') {
      // Keep import unless every tracked sub-item is droppable (untracked kinds — tag — stay).
      const subs = node.filter(sub => Array.isArray(sub) && nodeMap.has(sub))
      if (!subs.length || subs.some(sub => !droppable(sub, sub[0]))) result.push(node)
    } else {
      result.push(node)
    }
  }
  // Neuter writes to dropped write-only globals: (global.set $dead V) → (drop V)
  // (vacuum erases the drop when V is pure).
  if (deadGlobals.size) walkPostN(result, n => {
    if (Array.isArray(n) && n[0] === 'global.set' && deadGlobals.has(n[1])) return ['drop', n[2]]
  })

  // Renumber surviving bare-numeric refs for the shifted spaces. New indices come
  // from the RESULT's declaration order (imports interleave in watr's index model);
  // named refs re-resolve on their own.
  const remap = { func: new Map(), global: new Map(), table: new Map() }
  const counters = { func: 0, global: 0, table: 0 }
  const note = (node, space) => { const e = nodeMap.get(node); e ? remap[space].set(e.idx, counters[space]++) : counters[space]++ }
  for (const node of result.slice(1)) {
    if (!Array.isArray(node)) continue
    const k = node[0]
    if (k === 'func' || k === 'global' || k === 'table') note(node, k)
    else if (k === 'import') for (const sub of node)
      if (Array.isArray(sub) && (sub[0] === 'func' || sub[0] === 'global' || sub[0] === 'table')) note(sub, sub[0])
  }
  const shifted = (space) => renumberable(space) && [...remap[space]].some(([o, n]) => o !== n)
  if (shifted('func') || shifted('global') || shifted('table')) {
    const isNum = (r) => typeof r === 'number' || (typeof r === 'string' && r !== '' && r[0] !== '$' && !isNaN(r))
    const renum = (space, ref) => {
      if (!renumberable(space) || !isNum(ref)) return ref
      const n = remap[space].get(+ref)
      return n === undefined ? ref : typeof ref === 'number' ? n : String(n)
    }
    walkPostN(result, n => {
      if (!Array.isArray(n)) return
      const op = n[0]
      if (op === 'start' || op === 'ref.func' || op === 'call' || op === 'return_call') n[1] = renum('func', n[1])
      else if (op === 'global.get' || op === 'global.set') n[1] = renum('global', n[1])
      else if (op === 'export' && Array.isArray(n[2]) && remap[n[2][0]]) n[2][1] = renum(n[2][0], n[2][1])
      else if (op === 'elem') for (let i = 1; i < n.length; i++) {
        const part = n[i]
        if (Array.isArray(part) && part[0] === 'table') part[1] = renum('table', part[1])
        else if (typeof part === 'string' && part !== 'func' && part !== 'declare' && isNum(part)) n[i] = renum('func', part)
      }
      else if (op === 'call_indirect' || op === 'return_call_indirect') { if (isNum(n[1])) n[1] = renum('table', n[1]) }
      else if (op === 'table.init') { if (n.length > 2) n[1] = renum('table', n[1]) }
      else if (typeof op === 'string' && IMM[op] && IMM[op].startsWith('tableidx')) {
        n[1] = renum('table', n[1])
        if (IMM[op] === 'tableidx_tableidx') n[2] = renum('table', n[2])
      }
    })
  }
  return result
}

// ==================== CONSTANT FOLDING ====================

/** IEEE 754 roundTiesToEven (bankers' rounding) */
const roundEven = (x) => x - Math.floor(x) !== 0.5 ? Math.round(x) : 2 * Math.round(x / 2)

// Bit-exact reinterpret helpers (preserve NaN payloads).
//
// SELF-HOST CONTRACT: this file runs inside the jz kernel, whose BigInt is a
// raw mod-2^64 i64 carrier — BigInt64Array views are a legacy f64-value shim
// (reads return the FLOAT, not the bits), decimal stringification of >2^53
// values and asIntN/asUintN are unfaithful, and adding 2^64 wraps to +0.
// Everything here therefore sticks to the verified-faithful surface:
// Uint32Array aliasing, hex toString(16)/parseInt(,16)/padStart, BigInt('0x…')
// construction, BigInt ===/< comparison, and string arithmetic for two's
// complement. The signed canonicalization `v > MAX_I64 → v − 2^64` is exact
// natively AND a no-op in-kernel (2^64 ≡ 0 there) — correct in both worlds.
const _rb8 = new ArrayBuffer(8)
const _rf64 = new Float64Array(_rb8)
const _ru32 = new Uint32Array(_rb8)   // LE halves: [0]=lo, [1]=hi
const _rb4 = new ArrayBuffer(4)
const _rf32 = new Float32Array(_rb4)
const _ri32 = new Int32Array(_rb4)
const _hex8 = (u) => (u >>> 0).toString(16).padStart(8, '0')
/** Two's complement of a 16-digit hex magnitude — pure string math. */
const _twosComp16 = (mag) => {
  let out = '', carry = 1
  for (let i = 15; i >= 0; i--) {
    const d = (15 - parseInt(mag[i], 16)) + carry
    out = (d & 15).toString(16) + out
    carry = d >> 4
  }
  return out
}
/** Bits of an i64 BigInt (any sign) as a 16-digit hex string. Takes BigInt,
 *  returns STRING — safe to call across kernel function boundaries (strings
 *  are tagged; raw BigInts lose their kind at returns/polymorphic slots). */
const _i64Hex16 = (v) => {
  const h = v.toString(16)
  return h[0] === '-' ? _twosComp16(h.slice(1).padStart(16, '0')) : h.padStart(16, '0')
}
// ============================== i64 VALUE CONTRACT ==========================
// Within this optimizer an i64 const VALUE is the canonical STRING
// '0x' + 16 lowercase hex digits (the raw bits). Strings survive every kernel
// boundary; a BigInt held in a polymorphic slot ({type,value}), an untyped
// param, or a return value is kind-erased in-kernel and every subsequent
// BigInt op on it misdispatches. BigInt math is constructed AND consumed
// inside single folder bodies only; folders return hex strings (or null).
const ZERO64 = '0x0000000000000000', ONE64 = '0x0000000000000001', NEG164 = '0xffffffffffffffff'
/** Canonicalize any i64.const node value (number | decimal/hex string | bigint).
 *  EVERY _i64Hex16 argument here is a freshly-constructed BigInt: passing the
 *  raw polymorphic `val` through would poison _i64Hex16's param kind for ALL
 *  callers in-kernel (param types are per-function — one kind-erased call site
 *  degrades v.toString(16) to dynamic dispatch on raw bits everywhere). */
const _i64Canon = (val) => {
  if (typeof val === 'string') {
    const s = val.replaceAll('_', '')
    if (s.length === 18 && s[1] === 'x') return '0x' + s.slice(2).toLowerCase()
    // BigInt() rejects signed-hex ('-0x1' / '+0x2'); split the sign off the magnitude.
    const neg = s[0] === '-', mag = (s[0] === '-' || s[0] === '+') ? s.slice(1) : s
    return '0x' + _i64Hex16(neg ? -BigInt(mag) : BigInt(mag))
  }
  // bigint stragglers (native-only defensive) route through String → fresh BigInt.
  if (typeof val === 'bigint') return '0x' + _i64Hex16(BigInt(String(val)))
  return '0x' + _i64Hex16(BigInt(Math.trunc(val) || 0))
}
/** Signed-order key: flip the sign bit, then equal-length hex compares
 *  lexicographically in signed order. Pure strings — kernel-safe. */
const _sb = (h) => (parseInt(h[2], 16) ^ 8).toString(16) + h.slice(3)
/** Hex-string i64 ops used by several folders — all pure string/number math. */
const _i64Lo = (h) => parseInt(h.slice(10), 16) | 0
const _i64HiU = (h) => parseInt(h.slice(2, 10), 16) >>> 0
/** Hex-encode an i64 fold result (BigInt, any sign/world — see folder note). */
const _i64Arith = (r) => r == null ? null : '0x' + _i64Hex16(r)
/** SIGNED i64 BigInt from canon hex — exact natively; the subtract arm is
 *  dead in-kernel, where BigInt('0x…') already arrives as the signed carrier. */
const _sgn = (h) => {
  let v = BigInt(h)
  if (v > 0x7fffffffffffffffn) v = v - 0x8000000000000000n - 0x8000000000000000n
  return v
}
const i64FromF64 = (x) => { _rf64[0] = x; return '0x' + _hex8(_ru32[1]) + _hex8(_ru32[0]) }
const f64FromI64 = (h) => {
  _ru32[1] = parseInt(h.slice(2, 10), 16)
  _ru32[0] = parseInt(h.slice(10), 16)
  return _rf64[0]
}
const i32FromF32 = (x) => { _rf32[0] = x; return _ri32[0] }
const f32FromI32 = (x) => { _ri32[0] = x | 0; return _rf32[0] }

/** Build i32 comparison folder: returns 1/0 */
const i32c = (fn) => (a, b) => fn(a, b) ? 1 : 0
const fcmp = (a, b, nan, r) => (Number.isNaN(a) || Number.isNaN(b) ? nan : r) ? 1 : 0
/** Build unsigned i32 comparison folder */
const u32c = (fn) => (a, b) => fn(a >>> 0, b >>> 0) ? 1 : 0
/** Signed i64 comparison folder — biased-hex lexicographic (kernel-safe). */
const i64c = (fn) => (a, b) => fn(_sb(a), _sb(b)) ? 1 : 0
/** Unsigned i64 comparison folder — canonical hex compares lexicographically. */
const u64c = (fn) => (a, b) => fn(a, b) ? 1 : 0

/**
 * Constant folders, keyed by op. Each entry is the fold function; the result
 * value-type is derived once via `resultType` (see `fold`).
 */
const FOLDABLE = {
  // i32 arithmetic
  'i32.add': (a, b) => (a + b) | 0,
  'i32.sub': (a, b) => (a - b) | 0,
  'i32.mul': (a, b) => Math.imul(a, b),
  'i32.div_s': (a, b) => b !== 0 ? (a / b) | 0 : null,
  'i32.div_u': (a, b) => b !== 0 ? ((a >>> 0) / (b >>> 0)) | 0 : null,
  'i32.rem_s': (a, b) => b !== 0 ? (a % b) | 0 : null,
  'i32.rem_u': (a, b) => b !== 0 ? ((a >>> 0) % (b >>> 0)) | 0 : null,
  'i32.and': (a, b) => a & b,
  'i32.or':  (a, b) => a | b,
  'i32.xor': (a, b) => a ^ b,
  'i32.shl':   (a, b) => a << (b & 31),
  'i32.shr_s': (a, b) => a >> (b & 31),
  'i32.shr_u': (a, b) => a >>> (b & 31),
  'i32.rotl': (a, b) => { b &= 31; return ((a << b) | (a >>> (32 - b))) | 0 },
  'i32.rotr': (a, b) => { b &= 31; return ((a >>> b) | (a << (32 - b))) | 0 },
  'i32.eq':   i32c((a, b) => a === b),
  'i32.ne':   i32c((a, b) => a !== b),
  'i32.lt_s': i32c((a, b) => a < b),
  'i32.lt_u': u32c((a, b) => a < b),
  'i32.gt_s': i32c((a, b) => a > b),
  'i32.gt_u': u32c((a, b) => a > b),
  'i32.le_s': i32c((a, b) => a <= b),
  'i32.le_u': u32c((a, b) => a <= b),
  'i32.ge_s': i32c((a, b) => a >= b),
  'i32.ge_u': u32c((a, b) => a >= b),
  'i32.eqz':   (a) => a === 0 ? 1 : 0,
  'i32.clz':   (a) => Math.clz32(a),
  'i32.ctz':   (a) => a === 0 ? 32 : 31 - Math.clz32(a & -a),
  'i32.popcnt': (a) => { let c = 0; while (a) { c += a & 1; a >>>= 1 } return c },
  'i32.wrap_i64':   (a) => _i64Lo(a),
  'i32.extend8_s':  (a) => (a << 24) >> 24,
  'i32.extend16_s': (a) => (a << 16) >> 16,

  // i64 — hex-string in, hex-string out, BOTH-WORLDS-EXACT arithmetic.
  // BigInts construct locally (in-expression — kernel kind erasure never
  // applies), but two further kernel facts shape every folder:
  //   (1) the kernel's BigInt is the mod-2^64 i64 CARRIER: BigInt('0xffff…')
  //       arrives NEGATIVE there, so sign-sensitive ops (>>, /, %, unsigned
  //       division) diverge unless the value is sign-canonicalized first;
  //   (2) BigInt.asIntN/asUintN are unfaithful in-kernel — never used.
  // Ring ops {+,−,×,&,|,^,<<} are mod-2^64-compatible: compute then mask with
  // `& 0xffffffffffffffffn` (native: the wrap; kernel: AND with −1 ≡ no-op).
  // `_sgn` yields the SIGNED value in both worlds (the subtract arm is dead
  // in-kernel — same dead-arm trick as slebSize). shr_u is pure u32-half
  // number math. div_u/rem_u fold only below 2^63 (signed==unsigned there);
  // above, they skip — sound degradation, never a wrong constant.
  'i64.add': (a, b) => _i64Arith((BigInt(a) + BigInt(b)) & 0xffffffffffffffffn),
  'i64.sub': (a, b) => _i64Arith((BigInt(a) - BigInt(b)) & 0xffffffffffffffffn),
  'i64.mul': (a, b) => _i64Arith((BigInt(a) * BigInt(b)) & 0xffffffffffffffffn),
  'i64.div_s': (a, b) => b !== ZERO64 && !(a === '0x8000000000000000' && b === NEG164)
    ? _i64Arith((_sgn(a) / _sgn(b)) & 0xffffffffffffffffn) : null,
  'i64.div_u': (a, b) => b !== ZERO64 && !(_i64HiU(a) >>> 31) && !(_i64HiU(b) >>> 31)
    ? _i64Arith(BigInt(a) / BigInt(b)) : null,
  'i64.rem_s': (a, b) => b !== ZERO64
    ? _i64Arith((_sgn(a) % _sgn(b)) & 0xffffffffffffffffn) : null,
  'i64.rem_u': (a, b) => b !== ZERO64 && !(_i64HiU(a) >>> 31) && !(_i64HiU(b) >>> 31)
    ? _i64Arith(BigInt(a) % BigInt(b)) : null,
  'i64.and': (a, b) => _i64Arith(BigInt(a) & BigInt(b) & 0xffffffffffffffffn),
  'i64.or':  (a, b) => _i64Arith((BigInt(a) | BigInt(b)) & 0xffffffffffffffffn),
  'i64.xor': (a, b) => _i64Arith((BigInt(a) ^ BigInt(b)) & 0xffffffffffffffffn),
  'i64.shl':   (a, b) => _i64Arith((BigInt(a) << (BigInt(b) & 63n)) & 0xffffffffffffffffn),
  'i64.shr_s': (a, b) => _i64Arith((_sgn(a) >> (BigInt(b) & 63n)) & 0xffffffffffffffffn),
  'i64.shr_u': (a, b) => {
    const s = parseInt(b.slice(10), 16) & 63
    const hi = _i64HiU(a), lo = parseInt(a.slice(10), 16) >>> 0
    const rh = s >= 32 ? 0 : hi >>> s
    const rl = s === 0 ? lo : s >= 32 ? hi >>> (s - 32) : ((lo >>> s) | (hi << (32 - s))) >>> 0
    return '0x' + _hex8(rh) + _hex8(rl)
  },
  'i64.eq':   (a, b) => a === b ? 1 : 0,
  'i64.ne':   (a, b) => a !== b ? 1 : 0,
  'i64.lt_s': i64c((a, b) => a < b),
  'i64.lt_u': u64c((a, b) => a < b),
  'i64.gt_s': i64c((a, b) => a > b),
  'i64.gt_u': u64c((a, b) => a > b),
  'i64.le_s': i64c((a, b) => a <= b),
  'i64.le_u': u64c((a, b) => a <= b),
  'i64.ge_s': i64c((a, b) => a >= b),
  'i64.ge_u': u64c((a, b) => a >= b),
  'i64.eqz': (a) => a === ZERO64 ? 1 : 0,
  'i64.extend_i32_s': (a) => '0x' + _hex8(a >> 31) + _hex8(a),
  'i64.extend_i32_u': (a) => '0x00000000' + _hex8(a),
  'i64.extend8_s':  (a) => { const v = (_i64Lo(a) << 24) >> 24; return '0x' + _hex8(v >> 31) + _hex8(v) },
  'i64.extend16_s': (a) => { const v = (_i64Lo(a) << 16) >> 16; return '0x' + _hex8(v >> 31) + _hex8(v) },
  'i64.extend32_s': (a) => { const v = _i64Lo(a); return '0x' + _hex8(v >> 31) + _hex8(v) },

  // f32/f64 (NaN/precision-aware via Math.fround)
  'f32.add': (a, b) => Math.fround(a + b),
  'f32.sub': (a, b) => Math.fround(a - b),
  'f32.mul': (a, b) => Math.fround(a * b),
  'f32.div': (a, b) => Math.fround(a / b),
  'f32.neg':   (a) => Math.fround(-a),
  'f32.abs':   (a) => Math.fround(Math.abs(a)),
  'f32.sqrt':  (a) => Math.fround(Math.sqrt(a)),
  'f32.ceil':  (a) => Math.fround(Math.ceil(a)),
  'f32.floor': (a) => Math.fround(Math.floor(a)),
  'f32.trunc': (a) => Math.fround(Math.trunc(a)),
  'f32.nearest': (a) => Math.fround(roundEven(a)),

  // IEEE comparisons: a NaN answers false to all but ne. The NaN test goes
  // first: in-kernel `===` compares a NaN's bits, not its value.
  'f32.eq': (a, b) => fcmp(a, b, false, a === b),
  'f32.ne': (a, b) => fcmp(a, b, true, a !== b),
  'f32.lt': (a, b) => fcmp(a, b, false, a < b),
  'f32.le': (a, b) => fcmp(a, b, false, a <= b),
  'f32.gt': (a, b) => fcmp(a, b, false, a > b),
  'f32.ge': (a, b) => fcmp(a, b, false, a >= b),
  'f64.eq': (a, b) => fcmp(a, b, false, a === b),
  'f64.ne': (a, b) => fcmp(a, b, true, a !== b),
  'f64.lt': (a, b) => fcmp(a, b, false, a < b),
  'f64.le': (a, b) => fcmp(a, b, false, a <= b),
  'f64.gt': (a, b) => fcmp(a, b, false, a > b),
  'f64.ge': (a, b) => fcmp(a, b, false, a >= b),

  'f64.add': (a, b) => a + b,
  'f64.sub': (a, b) => a - b,
  'f64.mul': (a, b) => a * b,
  'f64.div': (a, b) => a / b,
  'f64.neg':   (a) => -a,
  'f64.abs':   Math.abs,
  'f64.sqrt':  Math.sqrt,
  'f64.ceil':  Math.ceil,
  'f64.floor': Math.floor,
  'f64.trunc': Math.trunc,
  'f64.nearest': roundEven,

  // Bit-exact reinterprets (preserve NaN payloads)
  'i32.reinterpret_f32': i32FromF32,
  'f32.reinterpret_i32': f32FromI32,
  'i64.reinterpret_f64': i64FromF64,
  'f64.reinterpret_i64': f64FromI64,

  // Numeric conversions (value-preserving where representable)
  'f32.convert_i32_s': (a) => Math.fround(a | 0),
  'f32.convert_i32_u': (a) => Math.fround(a >>> 0),
  // (hi|0)·2^32 + lo is the exact signed value with ONE rounding at the add —
  // correct f64 conversion semantics, pure number math (kernel-safe).
  'f32.convert_i64_s': (a) => Math.fround((_i64HiU(a) | 0) * 4294967296 + parseInt(a.slice(10), 16)),
  'f32.convert_i64_u': (a) => Math.fround(_i64HiU(a) * 4294967296 + parseInt(a.slice(10), 16)),
  'f64.convert_i32_s': (a) => (a | 0),
  'f64.convert_i32_u': (a) => (a >>> 0),
  'f64.convert_i64_s': (a) => (_i64HiU(a) | 0) * 4294967296 + parseInt(a.slice(10), 16),
  'f64.convert_i64_u': (a) => _i64HiU(a) * 4294967296 + parseInt(a.slice(10), 16),
  'f32.demote_f64':    (a) => Math.fround(a),
  'f64.promote_f32':   (a) => Math.fround(a),
}

/**
 * Parse a WAT `nan` / `nan:canonical` / `nan:arithmetic` / `nan:0xPAYLOAD`
 * literal to a JS number with the exact bit pattern. `Number('nan:0x…')`
 * collapses to canonical NaN, destroying the payload that NaN-boxing schemes
 * (jz, etc.) encode their pointer/sentinel bits into. Returns null if `s` is
 * not a NaN literal so callers can fall through to plain Number parsing.
 */
/** Full 64-bit hex of a WAT f64 NaN literal — pure string/number math, the
 *  payload double is NEVER materialized. In the self-host kernel a NaN-box bit
 *  pattern held as a raw f64 VALUE is indistinguishable from a live pointer
 *  (String / property reads misread it), so reinterpret folding must move the
 *  bits as TEXT. Returns '0x…' (16 digits) or null when `s` isn't a NaN literal. */
const _nanBitsHex = (s) => {
  const i = s?.indexOf?.('nan')
  if (i < 0 || i == null) return null
  const tail = s.slice(i + 4).replaceAll('_', '')
  const payload = (s[i + 3] === ':' && tail !== 'canonical' && tail !== 'arithmetic' ? BigInt(tail) : 0x8000000000000n)
  const h = payload.toString(16).padStart(16, '0')
  const hi = (parseInt(h.slice(0, 8), 16) | 0x7ff00000 | (s[0] === '-' ? 0x80000000 : 0)) >>> 0
  return '0x' + _hex8(hi) + h.slice(8)
}

const _parseNanF64 = (s, i = s?.indexOf?.('nan')) => {
  if (i < 0 || i == null) return null
  const tail = s.slice(i + 4).replaceAll('_', '')
  const payload = (s[i + 3] === ':' && tail !== 'canonical' && tail !== 'arithmetic' ? BigInt(tail) : 0x8000000000000n)
  // Assemble exponent/sign on the u32 halves — kernel-safe (BigInt <</| are not).
  const h = payload.toString(16).padStart(16, '0')
  _ru32[1] = (parseInt(h.slice(0, 8), 16) | 0x7ff00000 | (s[0] === '-' ? 0x80000000 : 0)) >>> 0
  _ru32[0] = parseInt(h.slice(8), 16)
  return _rf64[0]
}
const _parseNanF32 = (s, i = s?.indexOf?.('nan')) => {
  if (i < 0 || i == null) return null
  let tail = s.slice(i + 4).replaceAll('_', ''),
      bits = (s[i + 3] === ':' && tail !== 'canonical' && tail !== 'arithmetic' ? parseInt(tail) : 0x400000)
  _ri32[0] = (bits | 0x7f800000 | (s[0] === '-' ? 0x80000000 : 0)) | 0
  return _rf32[0]
}

/**
 * Extract constant value from node.
 * @param {any} node
 * @returns {{type: string, value: number|bigint}|null}
 */
const getConst = (node) => {
  if (!Array.isArray(node) || node.length !== 2) return null
  const [op, val] = node
  if (op === 'i32.const') return { type: 'i32', value: (typeof val === 'string' ? parseInt(val.replaceAll('_', '')) : val) | 0 }
  if (op === 'i64.const') return { type: 'i64', value: _i64Canon(val) }
  if (op === 'f32.const') {
    const n = _parseNanF32(val)
    // f32.parse, not Number(): WAT hex-float text ('0x1p-120') is not JS
    // number syntax — Number() yields NaN and the fold poisons the constant.
    return { type: 'f32', value: n !== null ? n : Math.fround(typeof val === 'string' ? _f32enc.parse(val) : Number(val)) }
  }
  if (op === 'f64.const') {
    const n = _parseNanF64(val)
    // f64.parse, not Number(): Number('0x1p-1022') is NaN — folding
    // (f64.mul (f64.const 0x1p-1022) (f64.const 0x1p53)) then produced NaN
    // instead of 0x1p-969, breaking $math.pow's subnormal scaling (and any
    // hex-float constant arithmetic) under `fold`.
    const v = n !== null ? n : (typeof val === 'string' ? _f64enc.parse(val) : Number(val))
    // Normalize ANY NaN to the literal NaN — Number.isNaN, NOT `v !== v`:
    // in-kernel `!==` routes through __eq's bit-equality, where a sign-set
    // qNaN (what x64 wasm arithmetic produces) compares EQUAL to itself (the
    // arm that keeps negative i64-carrier BigInts working), so the !== guard
    // misses it. Number.isNaN unboxes to f64 and uses f64.ne — catches every
    // payload. The literal-NaN assignment rewrites the carrier to the
    // canonical atom, so the value can ride kind-erased slots safely (the
    // linux-x64-only selfhost OOB; arm64 arithmetic NaNs are already
    // canonical). Native no-op.
    return { type: 'f64', value: Number.isNaN(v) ? NaN : v }
  }
  return null
}

/**
 * Create const node from value.
 * @param {string} type
 * @param {number|bigint} value
 * @returns {Array}
 */
const makeConst = (type, value) => {
  if (type === 'i32') return ['i32.const', value | 0]
  if (type === 'i64') return ['i64.const', typeof value === 'number' ? value : _i64Canon(value)]   // canonical hex: kernel-safe print, exact round-trip
  // NaN travels as the `nan` TOKEN, never a raw number: the canonical-NaN bit
  // pattern (0x7FF8…) IS the NaN-box ATOM prefix, so a raw NaN node value
  // inside the self-host kernel reads as a pointer and dereferences OOB
  // (same contract as emitNum — folding Math.sqrt(-1) used to trap the
  // kernel's L2 compile). ±Infinity is outside the box space — safe raw.
  if (type === 'f32') { const v = Math.fround(value); return ['f32.const', Number.isNaN(v) ? 'nan' : v] }
  if (type === 'f64') return ['f64.const', Number.isNaN(value) ? 'nan' : value]
  return null
}

/**
 * Fold constant expressions.
 * @param {Array} ast
 * @returns {Array}
 */
// NaN-payload reinterprets fold at the TEXT level — the payload double must never
// ride as a raw f64 value (see _nanBitsHex). Applies in both directions: nan:
// literal → i64 bits, and NaN-pattern i64 → nan: literal. These are MANDATORY
// (correctness, not size — the i64 sleb may out-size the f64 form), so the driver
// runs them once up front, keeping the rounds size-monotone for the guard.
const nanFoldNode = (node) => {
      if (!Array.isArray(node) || node.length !== 2) return
      if (node[0] === 'i64.reinterpret_f64') {
        const inner = node[1]
        if (Array.isArray(inner) && inner.length === 2 && inner[0] === 'f64.const' && typeof inner[1] === 'string') {
          const bits = _nanBitsHex(inner[1])
          if (bits) return ['i64.const', bits]
        }
      }
      if (node[0] === 'f64.reinterpret_i64') {
        const c = getConst(node[1])
        if (c && c.type === 'i64') {
          const h = c.value.slice(2)
          const hi = parseInt(h.slice(0, 8), 16) >>> 0
          const lo = parseInt(h.slice(8), 16) >>> 0
          const isNaN64 = (hi & 0x7ff00000) === 0x7ff00000 && ((hi & 0xfffff) !== 0 || lo !== 0)
          if (isNaN64) return ['f64.const',
            ((hi & 0x80000000) !== 0 ? '-' : '') + 'nan:0x' + (hi & 0xfffff).toString(16).padStart(5, '0') + h.slice(8)]
        }
      }
}

// Associative-chain reassociation: (op (op x C1) C2) → (op x (C1 <combine> C2))
// when x is NOT itself const (the all-const case is ordinary folding). sub is
// non-commutative but still associates against its own const RHS:
// (x − C1) − C2 = x − (C1 + C2), so sub's combine step is add, not sub.
const CHAIN_COMBINE = {
  'i32.add': 'i32.add', 'i32.sub': 'i32.add', 'i32.and': 'i32.and', 'i32.or': 'i32.or', 'i32.xor': 'i32.xor',
  'i64.add': 'i64.add', 'i64.sub': 'i64.add', 'i64.and': 'i64.and', 'i64.or': 'i64.or', 'i64.xor': 'i64.xor',
}
const chainFoldNode = (node) => {
  if (node.length !== 3) return
  const op = node[0], inner = node[1]
  if (!Array.isArray(inner) || inner.length !== 3) return
  let combineOp = null
  if (inner[0] === op) combineOp = CHAIN_COMBINE[op]
  else if (CHAIN_COMBINE[op]) {
    // mixed add/sub chains associate too: (sub (add x C1) C2) = add x (C1−C2),
    // (add (sub x C1) C2) = sub x (C1−C2) — the output keeps the INNER op
    const t = op.slice(0, 4)
    if ((op === t + 'add' && inner[0] === t + 'sub') || (op === t + 'sub' && inner[0] === t + 'add'))
      combineOp = t + 'sub'
  }
  if (!combineOp) return
  if (getConst(inner[1])) return // fully const — the ordinary fold path handles it
  const c1 = getConst(inner[2]), c2 = getConst(node[2])
  if (!c1 || !c2) return
  const r = FOLDABLE[combineOp](c1.value, c2.value)
  if (r === null || r === undefined) return
  const out = makeConst(resultType(op), r)
  // never inflate: 2 opcodes + 2 consts become 1 opcode + 1 const — gate on the
  // consts alone (strictly conservative; the opcode is always a net win)
  if (constInstrSize(out) > constInstrSize(inner[2]) + constInstrSize(node[2])) return
  return [inner[0], inner[1], out]
}

const foldNode = (node) => {
    if (!Array.isArray(node)) return
    const nan = nanFoldNode(node)
    if (nan) return nan
    const chain = chainFoldNode(node)
    if (chain) return chain
    const fn = FOLDABLE[node[0]]
    if (!fn) return
    // Arity comes from the NODE — every WAT op is fixed-arity, so node.length
    // fully determines unary vs binary (never Function.length: self-host closures
    // don't carry a faithful one).
    // Unary
    if (node.length === 2) {
      const a = getConst(node[1])
      if (!a) return
      // abs/neg change only the sign bit, including a NaN's payload.
      if ((node[0].endsWith('.abs') || node[0].endsWith('.neg')) && Number.isNaN(a.value)) return
      const r = fn(a.value)
      if (r === null || r === undefined) return
      // Never inflate: a fixed-width f32/f64.const (5/9 B) or wide-sleb i64.const can
      // out-size the 1-byte op + small const it replaces — (f32.convert_i32_s
      // (i32.const 22)) is 4 B, (f32.const 22) is 5 B. The driver's mayInline fast
      // path (and standalone pass callers) rely on fold being monotonic.
      const out = makeConst(resultType(node[0]), r)
      if (constInstrSize(out) > 1 + constInstrSize(node[1])) return
      return out
    }
    // Binary
    if (node.length === 3) {
      const a = getConst(node[1]), b = getConst(node[2])
      if (!a || !b) return
      const r = fn(a.value, b.value)
      if (r === null || r === undefined) return
      // same monotonicity gate: e.g. (i64.shl (i64.const 1) (i64.const 63)) is 5 B,
      // its folded i64.const is 11 B
      const out = makeConst(resultType(node[0]), r)
      if (constInstrSize(out) > 1 + constInstrSize(node[1]) + constInstrSize(node[2])) return
      return out
    }
}
/** Constant folding as a standalone pass. */
const fold = (ast) => walkPostN(ast, foldNode)

// ==================== IDENTITY REMOVAL ====================

/**
 * Create identity checker for commutative binary ops:
 *   neutral op x → x  and  x op neutral → x
 */
const commutativeIdentity = (neutral) => (a, b) => {
  const ca = getConst(a), cb = getConst(b)
  if (ca?.value === neutral) return b
  if (cb?.value === neutral) return a
  return null
}

/**
 * Create identity checker for right-neutral binary ops:
 *   x op neutral → x
 */
const rightIdentity = (neutral) => (a, b) => getConst(b)?.value === neutral ? a : null

/** Identity operations that can be simplified */
const IDENTITIES = {
  // x + 0 → x, 0 + x → x
  'i32.add': commutativeIdentity(0),
  'i64.add': commutativeIdentity(ZERO64),
  // x - 0 → x
  'i32.sub': rightIdentity(0),
  'i64.sub': rightIdentity(ZERO64),
  // x * 1 → x, 1 * x → x
  'i32.mul': commutativeIdentity(1),
  'i64.mul': commutativeIdentity(ONE64),
  // x / 1 → x
  'i32.div_s': rightIdentity(1),
  'i32.div_u': rightIdentity(1),
  'i64.div_s': rightIdentity(ONE64),
  'i64.div_u': rightIdentity(ONE64),
  // x & -1 → x, -1 & x → x (all bits set)
  'i32.and': commutativeIdentity(-1),
  'i64.and': commutativeIdentity(NEG164),
  // x | 0 → x, 0 | x → x
  'i32.or': commutativeIdentity(0),
  'i64.or': commutativeIdentity(ZERO64),
  // x ^ 0 → x, 0 ^ x → x
  'i32.xor': commutativeIdentity(0),
  'i64.xor': commutativeIdentity(ZERO64),
  // x << 0 → x, x >> 0 → x
  'i32.shl': rightIdentity(0),
  'i32.shr_s': rightIdentity(0),
  'i32.shr_u': rightIdentity(0),
  'i64.shl': rightIdentity(ZERO64),
  'i64.shr_s': rightIdentity(ZERO64),
  'i64.shr_u': rightIdentity(ZERO64),
  // f + 0 → x (careful with -0.0, skip for floats)
  // f * 1 → x (careful with NaN, skip for floats)
}

// Unary cast round-trips `outer(inner(x)) → x`. Each pair is bit-for-bit identity:
//   reinterpret∘reinterpret — a value bit-cast to the other repr and back is unchanged.
//   wrap_i64∘extend_i32_{s,u} — extend fills the high 32 bits, wrap drops them, low 32 = x.
// Generic wasm identities (Binaryen folds them); a NaN-box language leans on them heavily,
// since (un)boxing a pointer is exactly a wrap∘reinterpret∘reinterpret∘extend chain that
// collapses to nothing once these fire bottom-up.
const ROUNDTRIP = {
  'i64.reinterpret_f64': 'f64.reinterpret_i64',
  'f64.reinterpret_i64': 'i64.reinterpret_f64',
  'i32.reinterpret_f32': 'f32.reinterpret_i32',
  'f32.reinterpret_i32': 'i32.reinterpret_f32',
  'i32.wrap_i64': new Set(['i64.extend_i32_u', 'i64.extend_i32_s']),
}

// Exact numeric round-trips through f64: every i32 converts to f64 EXACTLY, so
// truncating back is the identity — the value is always in range, so the sat and
// trapping forms behave alike and both qualify. Same-signedness only, except
// trunc_s∘convert_u for the i64 result (u-converted values are non-negative and
// fit i64 signed). f32 is excluded (a 24-bit mantissa loses wide i32s). Value is
// either the operand itself (i32 result) or a pure register extend (i64 result).
const TRUNC_OF_CONVERT = {
  'i32.trunc_sat_f64_s': { 'f64.convert_i32_s': null },
  'i32.trunc_f64_s': { 'f64.convert_i32_s': null },
  'i32.trunc_sat_f64_u': { 'f64.convert_i32_u': null },
  'i32.trunc_f64_u': { 'f64.convert_i32_u': null },
  'i64.trunc_sat_f64_s': { 'f64.convert_i32_s': 'i64.extend_i32_s', 'f64.convert_i32_u': 'i64.extend_i32_u' },
  'i64.trunc_f64_s': { 'f64.convert_i32_s': 'i64.extend_i32_s', 'f64.convert_i32_u': 'i64.extend_i32_u' },
  'i64.trunc_sat_f64_u': { 'f64.convert_i32_u': 'i64.extend_i32_u' },
  'i64.trunc_f64_u': { 'f64.convert_i32_u': 'i64.extend_i32_u' },
}

// An i32 expression that is non-negative as a SIGNED i32 (< 2^31), read off its
// own opcode: a zero-extending narrow load tops out at 0xFFFF, a zero-fill shift
// by 1..31 clears the sign bit, a mask by a non-negative constant cannot set it,
// a comparison or eqz is 0 or 1, and a tee carries its value through. One level
// of operand inspection, no range analysis — everything else answers false.
const NON_NEG_OPS = new Set(['i32.load8_u', 'i32.load16_u', 'i32.eqz',
  'i32.eq', 'i32.ne', 'i32.lt_s', 'i32.lt_u', 'i32.le_s', 'i32.le_u', 'i32.gt_s', 'i32.gt_u', 'i32.ge_s', 'i32.ge_u',
  'i64.eq', 'i64.ne', 'i64.lt_s', 'i64.lt_u', 'i64.le_s', 'i64.le_u', 'i64.gt_s', 'i64.gt_u', 'i64.ge_s', 'i64.ge_u',
  'f32.eq', 'f32.ne', 'f32.lt', 'f32.le', 'f32.gt', 'f32.ge',
  'f64.eq', 'f64.ne', 'f64.lt', 'f64.le', 'f64.gt', 'f64.ge'])
const nonNegI32 = (n) => {
  if (!Array.isArray(n)) return false
  const op = n[0]
  if (NON_NEG_OPS.has(op)) return true
  if (op === 'i32.const') { const c = getConst(n); return c != null && c.value >= 0 }
  if (op === 'local.tee' && n.length === 3) return nonNegI32(n[2])
  if (op === 'i32.shr_u' && n.length === 3) { const c = getConst(n[2]); return c != null && (c.value & 31) >= 1 }
  if (op === 'i32.and' && n.length === 3) {
    for (let i = 1; i <= 2; i++) { const c = getConst(n[i]); if (c != null && c.value >= 0) return true }
  }
  return false
}
// The truncation whose sign disagrees with its convert: exact only where the
// value stays in BOTH ranges, i.e. the converted i32 is non-negative. A wider
// uint32 converts above INT32_MAX (signed truncation saturates there instead of
// returning the bit pattern), and a negative i32 converts below zero (unsigned
// truncation saturates to 0).
const TRUNC_OF_CONVERT_MIXED = {
  'i32.trunc_sat_f64_s': 'f64.convert_i32_u', 'i32.trunc_f64_s': 'f64.convert_i32_u',
  'i32.trunc_sat_f64_u': 'f64.convert_i32_s', 'i32.trunc_f64_u': 'f64.convert_i32_s',
}

/** Simplify exact unary conversions without walking or mutating their operands. */
export const simplifyCast = (node) => {
  if (node.length !== 2 || !Array.isArray(node[1]) || node[1].length !== 2) return
  const [op, inner] = node
  const inv = ROUNDTRIP[op]
  if (inv && (typeof inv === 'string' ? inner[0] === inv : inv.has(inner[0]))) return inner[1]
  const toc = TRUNC_OF_CONVERT[op]
  if (toc && inner[0] in toc) return toc[inner[0]] ? [toc[inner[0]], inner[1]] : inner[1]
  if (TRUNC_OF_CONVERT_MIXED[op] === inner[0] && nonNegI32(inner[1])) return inner[1]
  // Every i32 is exactly representable in f64 and is already integral.
  if ((op === 'f64.ceil' || op === 'f64.floor' || op === 'f64.trunc' || op === 'f64.nearest') &&
      (inner[0] === 'f64.convert_i32_s' || inner[0] === 'f64.convert_i32_u')) return inner
}

// An f64 compare of a convert_i32 result against a constant NO i32 can convert to
// (NaN, ±inf, fractional, outside the i32 range) has one statically-known outcome:
// unequal. eq → 0, ne → 1. The convert's operand is untouched (stays evaluated via
// the replacement only when pure — the caller checks).
const I32S_MIN = -2147483648, I32S_MAX = 2147483647
const impossibleForConvert = (convOp, v) => {
  if (typeof v !== 'number') return false        // hex-string payloads: leave to fold
  if (v !== v || !Number.isFinite(v) || !Number.isInteger(v)) return true
  return convOp === 'f64.convert_i32_u' ? (v < 0 || v > 4294967295) : (v < I32S_MIN || v > I32S_MAX)
}
// Recognized f64.const payload for the impossible-compare rules — plain numbers and
// the explicit text forms only. Hex-float text (Number() can't parse it) must NOT
// alias into NaN and misfold an integral value like 0x1p3.
const f64ConstValue = (raw) => {
  const s = typeof raw === 'string' ? raw.replaceAll('_', '') : raw
  return typeof s === 'number' ? s
    : s === 'inf' ? Infinity : s === '-inf' ? -Infinity
    : typeof s === 'string' && s.startsWith('nan') ? NaN
    : typeof s === 'string' && /^-?\d+\.?\d*([eE][-+]?\d+)?$/.test(s) ? Number(s)
    : undefined
}
const impossibleConvertCompare = (convOp, raw) => {
  const v = f64ConstValue(raw)
  return v !== undefined && impossibleForConvert(convOp, v)
}

/**
 * Remove identity operations.
 * @param {Array} ast
 * @returns {Array}
 */
// Integer comparison complements: eqz(REL a b) ≡ INVERT(REL) a b — ints partition the
// whole domain with no third outcome. Floats are EXCLUDED: eqz(lt(NaN,x))=1 but ge(NaN,x)=0.
const INVERT = {
  'i32.eq': 'i32.ne', 'i32.ne': 'i32.eq', 'i32.lt_s': 'i32.ge_s', 'i32.ge_s': 'i32.lt_s',
  'i32.lt_u': 'i32.ge_u', 'i32.ge_u': 'i32.lt_u', 'i32.gt_s': 'i32.le_s', 'i32.le_s': 'i32.gt_s',
  'i32.gt_u': 'i32.le_u', 'i32.le_u': 'i32.gt_u',
  'i64.eq': 'i64.ne', 'i64.ne': 'i64.eq', 'i64.lt_s': 'i64.ge_s', 'i64.ge_s': 'i64.lt_s',
  'i64.lt_u': 'i64.ge_u', 'i64.ge_u': 'i64.lt_u', 'i64.gt_s': 'i64.le_s', 'i64.le_s': 'i64.gt_s',
  'i64.gt_u': 'i64.le_u', 'i64.le_u': 'i64.gt_u',
}
// Instructions after which control never reaches the next one.
const LEAVES = new Set(['unreachable', 'return', 'br', 'br_table', 'throw', 'throw_ref', 'rethrow',
  'return_call', 'return_call_indirect', 'return_call_ref'])

const identityNode = (node) => {
    if (!Array.isArray(node)) return
    // Zero tests use unary opcodes: eqz for equality, eqz(eqz(x)) for
    // inequality (one byte smaller). Keep calls/tees evaluated exactly once.
    if ((node[0] === 'i32.eq' || node[0] === 'i64.eq' || node[0] === 'i32.ne' || node[0] === 'i64.ne') && node.length === 3) {
      for (let k = 1; k <= 2; k++) {
        const c = getConst(node[k])
        if (c && c.type === node[0].slice(0, 3) && (c.value === 0 || c.value === ZERO64)) {
          const zero = [node[0].slice(0, 3) + '.eqz', node[3 - k]]
          return node[0].endsWith('.ne') ? ['i32.eqz', zero] : zero
        }
      }
    }
    // (i32.eqz (REL a b)) → (INVREL a b) — one byte, same operands, same order
    if (node[0] === 'i32.eqz' && node.length === 2 && Array.isArray(node[1]) && INVERT[node[1][0]] && node[1].length === 3)
      return [INVERT[node[1][0]], node[1][1], node[1][2]]
    // Stores consume only their lane width. Eliminate a cast that changes
    // none of those bits, retaining address/value evaluation and all memargs.
    const store = node[0], value = node[node.length - 1]
    if (Array.isArray(value) && value.length === 2) {
      let op
      if ((store === 'i32.store' || store === 'i32.store8' || store === 'i32.store16') && value[0] === 'i32.wrap_i64')
        op = store === 'i32.store' ? 'i64.store32' : 'i64' + store.slice(3)
      else if ((store === 'i64.store8' || store === 'i64.store16' || store === 'i64.store32') &&
               (value[0] === 'i64.extend_i32_s' || value[0] === 'i64.extend_i32_u'))
        op = store === 'i64.store32' ? 'i32.store' : 'i32' + store.slice(3)
      if (op) { node[0] = op; node[node.length - 1] = value[1]; return node }
    }
    // Narrowing store ignores the value's high bits — an and-mask that keeps
    // every stored bit is dead: (iNN.storeW addr (and X M)) → (iNN.storeW addr X)
    // when (M & widthMask) == widthMask. Byte codecs mask before every store.
    {
      const w = STORE_KEEP[node[0]]
      if (w !== undefined) {
        const v = node[node.length - 1]   // value is last (offset/align attrs precede addr)
        if (Array.isArray(v) && (v[0] === 'i32.and' || v[0] === 'i64.and') && v.length === 3) {
          for (const k of [1, 2]) {
            const m = getConst(v[k])
            if (m && (m.type === 'i32' || m.type === 'i64')) {
              const mv = BigInt(m.value)
              if ((mv & w) === w) { node[node.length - 1] = v[k === 1 ? 2 : 1]; return node }
            }
          }
        }
      }
    }
    // Hoist a trailing convert out of a LABEL-LESS block:
    //   (block (result f64) … (f64.convert_i32_s X)) → (f64.convert_i32_s (block (result i32) … X))
    // No label ⇒ no br can produce the block's result, so the tail IS its only value;
    // a br to an OUTER label abandons this block and types against that outer one.
    // Byte-neutral, but it surfaces the convert to def positions — local-narrowing's
    // all-defs-convert gate then sees through emit wrapper blocks.
    if (node[0] === 'block' && Array.isArray(node[1]) && node[1][0] === 'result' && node[1][1] === 'f64') {
      const tail = node[node.length - 1]
      if (Array.isArray(tail) && (tail[0] === 'f64.convert_i32_s' || tail[0] === 'f64.convert_i32_u') && node.length > 2)
        return [tail[0], ['block', ['result', 'i32'], ...node.slice(2, -1), tail[1]]]
    }
    // The same hoist through a label-less if, when every arm that completes ends in
    // the same convert — the other may only leave (a throw, a trap, a branch out):
    //   (if (result f64) C (then … (f64.convert_i32_s X)) (else … (unreachable)))
    //   → (f64.convert_i32_s (if (result i32) C (then … X) (else … (unreachable))))
    // A diverging arm pushes nothing, so it types against i32 as it did against f64.
    if (node[0] === 'if' && node.length === 5 && Array.isArray(node[1]) && node[1][0] === 'result' &&
        node[1].length === 2 && node[1][1] === 'f64') {
      const [, , cond, a, b] = node
      const tail = (arm) => Array.isArray(arm) && arm.length > 1 ? arm[arm.length - 1] : null
      const conv = (arm) => { const t = tail(arm); return Array.isArray(t) && t.length === 2 && (t[0] === 'f64.convert_i32_s' || t[0] === 'f64.convert_i32_u') ? t[0] : null }
      const leaves = (arm) => { const t = tail(arm); return LEAVES.has(Array.isArray(t) ? t[0] : t) }
      const ca = conv(a), cb = conv(b)
      const op = ca && cb ? (ca === cb ? ca : null) : ca && leaves(b) ? ca : cb && leaves(a) ? cb : null
      if (op) {
        const strip = (arm) => conv(arm) ? [...arm.slice(0, -1), tail(arm)[1]] : arm
        return [op, ['if', ['result', 'i32'], cond, strip(a), strip(b)]]
      }
    }
    const cast = simplifyCast(node)
    if (cast) return cast
    // wrap of a 64-bit OR with a HIGH-ONLY constant: wrap keeps the low 32 bits,
    // which the constant doesn't touch — (i32.wrap_i64 (i64.or C_hi X)) →
    // (i32.wrap_i64 X) when (C & 0xFFFFFFFF) == 0. The NaN-box pointer BOX is
    // exactly or(tagHi, extend_i32_u ptr); with ROUNDTRIP's wrap∘extend (the
    // family re-runs on a hit) the whole box unwinds to the raw pointer.
    if (node[0] === 'i32.wrap_i64' && node.length === 2 &&
        Array.isArray(node[1]) && node[1][0] === 'i64.or' && node[1].length === 3) {
      for (const k of [1, 2]) {
        // getConst i64 values are canonical '0x'+16-hex STRINGS (self-host
        // contract — no BigInt): low 32 bits zero ⟺ trailing 8 hex zeros.
        const c = getConst(node[1][k])
        if (c && typeof c.value === 'string' && c.value.length === 18 && c.value.endsWith('00000000'))
          return ['i32.wrap_i64', node[1][k === 1 ? 2 : 1]]
      }
    }
    // wrap of a 64-bit AND whose constant keeps every low bit: the mask touches
    // only the bits wrap drops — (i32.wrap_i64 (i64.and X 0x…FFFFFFFF)) → (i32.wrap_i64 X).
    if (node[0] === 'i32.wrap_i64' && node.length === 2 &&
        Array.isArray(node[1]) && node[1][0] === 'i64.and' && node[1].length === 3) {
      for (const k of [1, 2]) {
        const c = getConst(node[1][k])
        if (c && typeof c.value === 'string' && c.value.length === 18 && c.value.slice(10).toLowerCase() === 'ffffffff')
          return ['i32.wrap_i64', node[1][k === 1 ? 2 : 1]]
      }
    }
    if (node.length !== 3) return
    // f64 eq/ne of a convert_i32 result against an impossible constant — statically
    // unequal. The convert operand is dropped, so it must be pure.
    if (node[0] === 'f64.eq' || node[0] === 'f64.ne') {
      for (const [conv, cst] of [[node[1], node[2]], [node[2], node[1]]]) {
        if (Array.isArray(conv) && (conv[0] === 'f64.convert_i32_s' || conv[0] === 'f64.convert_i32_u') &&
            Array.isArray(cst) && cst[0] === 'f64.const' && isDiscardable(conv[1]) &&
            impossibleConvertCompare(conv[0], cst[1]))
          return ['i32.const', node[0] === 'f64.ne' ? 1 : 0]
      }
      // f64 eq/ne of an IF-form (result f64) against a const distributes into
      // the arms when BOTH simplify — the checked-read consumer shape
      // (`reg[a] !== 0`, hash-sentinel compares): the hit arm
      // `f64.convert_i32_*(X)` becomes a raw i32 compare (the convert is
      // injective; a const outside its range is statically unequal) and the
      // UNDEF/NaN miss arm folds to a constant — the outer f64 compare, the
      // convert and the NaN materialization all die. Each arm's expression
      // stays on its own path (no duplication, no reorder; the const is pure),
      // so purity of the arms is irrelevant.
      const ne = node[0] === 'f64.ne'
      for (const [iff, cst] of [[node[1], node[2]], [node[2], node[1]]]) {
        if (!Array.isArray(iff) || iff[0] !== 'if' || iff.length !== 5) continue
        if (!Array.isArray(cst) || cst[0] !== 'f64.const') continue
        const [, res, cond, thenA, elseA] = iff
        if (!Array.isArray(res) || res[0] !== 'result' || res[1] !== 'f64') continue
        if (!Array.isArray(thenA) || thenA[0] !== 'then' || thenA.length !== 2) continue
        if (!Array.isArray(elseA) || elseA[0] !== 'else' || elseA.length !== 2) continue
        const K = f64ConstValue(cst[1])
        const arm = (A) => {
          if (!Array.isArray(A)) return null
          if (A[0] === 'f64.const' && A.length === 2) {
            const v = f64ConstValue(A[1])
            if (v !== v) return ['i32.const', ne ? 1 : 0]   // any NaN payload: unequal
            if (v === undefined || K === undefined) return null
            return ['i32.const', (ne ? v !== K : v === K) ? 1 : 0]
          }
          if ((A[0] === 'f64.convert_i32_s' || A[0] === 'f64.convert_i32_u') && A.length === 2) {
            if (impossibleConvertCompare(A[0], cst[1])) return ['i32.const', ne ? 1 : 0]
            if (K === undefined || !Number.isInteger(K)) return null
            if (A[0] === 'f64.convert_i32_u' ? (K < 0 || K > 4294967295) : (K < I32S_MIN || K > I32S_MAX)) return null
            return [ne ? 'i32.ne' : 'i32.eq', A[1], ['i32.const', K | 0]]
          }
          return null
        }
        const tA = arm(thenA[1]), tB = arm(elseA[1])
        if (tA && tB) return ['if', ['result', 'i32'], cond, ['then', tA], ['else', tB]]
      }
    }
    const fn = IDENTITIES[node[0]]
    if (!fn) return
    const result = fn(node[1], node[2])
    if (result === null) return  // no optimization, keep original
    return result
}
/** Identity elimination as a standalone pass. */
// Bits a narrowing store keeps — an and-mask preserving all of them is dead.
const STORE_KEEP = {
  'i32.store8': 0xffn, 'i32.store16': 0xffffn,
  'i64.store8': 0xffn, 'i64.store16': 0xffffn, 'i64.store32': 0xffffffffn,
}
const identity = (ast) => walkPostN(ast, identityNode)

// ==================== STRENGTH REDUCTION ====================

/**
 * Strength reduction: replace expensive ops with cheaper equivalents.
 * @param {Array} ast
 * @returns {Array}
 */
const strengthNode = (node) => {
    if (!Array.isArray(node) || node.length !== 3) return
    const [op, a, b] = node

    // Same-direction shifts compose only before the word-width boundary:
    // each Wasm count is masked separately, so summing then masking is wrong.
    if ((op === 'i32.shl' || op === 'i32.shr_u' || op === 'i32.shr_s' ||
         op === 'i64.shl' || op === 'i64.shr_u' || op === 'i64.shr_s') &&
        Array.isArray(a) && a[0] === op && a.length === 3) {
      const outer = getConst(b), inner = getConst(a[2])
      if (outer && inner) {
        const width = op.startsWith('i64') ? 64 : 32
        const count = Number(BigInt(outer.value) & BigInt(width - 1)) +
          Number(BigInt(inner.value) & BigInt(width - 1))
        if (count < width) return [op, a[1], [width === 64 ? 'i64.const' : 'i32.const', count]]
      }
    }

    // x * 2^n → x << n
    if (op === 'i32.mul') {
      const cb = getConst(b)
      if (cb && cb.value > 0 && (cb.value & (cb.value - 1)) === 0) {
        const shift = Math.log2(cb.value)
        if (Number.isInteger(shift)) return ['i32.shl', a, ['i32.const', shift]]
      }
      const ca = getConst(a)
      if (ca && ca.value > 0 && (ca.value & (ca.value - 1)) === 0) {
        const shift = Math.log2(ca.value)
        if (Number.isInteger(shift)) return ['i32.shl', b, ['i32.const', shift]]
      }
    }
    if (op === 'i64.mul') {
      // hex value → LOCAL BigInt (in-expression construction is kernel-safe);
      // shift counts emit as plain numbers.
      const cb = getConst(b)
      if (cb) {
        const vb = BigInt(cb.value)
        if (vb > 0n && (vb & (vb - 1n)) === 0n)
          return ['i64.shl', a, ['i64.const', vb.toString(2).length - 1]]
      }
      const ca = getConst(a)
      if (ca) {
        const va = BigInt(ca.value)
        if (va > 0n && (va & (va - 1n)) === 0n)
          return ['i64.shl', b, ['i64.const', va.toString(2).length - 1]]
      }
    }

    // (x << K) >> K, K ∈ {24, 16} → i32.extend{8,16}_s — the byte/short
    // sign-extension idiom (byte codecs mask-and-extend per sample); one op,
    // engines lower it to a single sxtb/sxth.
    if (op === 'i32.shr_s' && Array.isArray(a) && a[0] === 'i32.shl' && a.length === 3) {
      const kOut = getConst(b), kIn = getConst(a[2])
      if (kOut && kIn && kOut.value === kIn.value) {
        if (kOut.value === 24) return ['i32.extend8_s', a[1]]
        if (kOut.value === 16) return ['i32.extend16_s', a[1]]
      }
    }

    // x / 2^n → x >> n (unsigned only, signed division is more complex)
    if (op === 'i32.div_u') {
      const cb = getConst(b)
      if (cb && cb.value > 0 && (cb.value & (cb.value - 1)) === 0) {
        const shift = Math.log2(cb.value)
        if (Number.isInteger(shift)) return ['i32.shr_u', a, ['i32.const', shift]]
      }
    }
    if (op === 'i64.div_u') {
      const cb = getConst(b)
      if (cb) {
        const vb = BigInt(cb.value)
        if (vb > 0n && (vb & (vb - 1n)) === 0n)
          return ['i64.shr_u', a, ['i64.const', vb.toString(2).length - 1]]
      }
    }

    // x % 2^n → x & (2^n - 1) (unsigned only)
    if (op === 'i32.rem_u') {
      const cb = getConst(b)
      if (cb && cb.value > 0 && (cb.value & (cb.value - 1)) === 0) {
        return ['i32.and', a, ['i32.const', cb.value - 1]]
      }
    }
    if (op === 'i64.rem_u') {
      const cb = getConst(b)
      if (cb) {
        const vb = BigInt(cb.value)
        if (vb > 0n && (vb & (vb - 1n)) === 0n)
          return ['i64.and', a, ['i64.const', '0x' + _i64Hex16(vb - 1n)]]
      }
    }
}
/** Strength reduction as a standalone pass. */
const strength = (ast) => walkPostN(ast, strengthNode)

// ==================== BRANCH SIMPLIFICATION ====================

/**
 * Simplify branches with constant conditions.
 * @param {Array} ast
 * @returns {Array}
 */
const branch = (ast) => {
  // if-arm value threading: (if C (then (local.set $x A)) (else (local.set $x B)))
  // → (local.set $x (if (result T) C (then A) (else B))) — the set happens on both
  // paths anyway, and the value-form if is one select-promotion away from collapsing.
  // Needs the local's declared type for the result annotation, hence the per-func walk.
  walkN(ast, (fn) => {
    if (!Array.isArray(fn) || fn[0] !== 'func') return
    const ltype = new Map()
    for (const c of fn)
      if (Array.isArray(c) && (c[0] === 'local' || c[0] === 'param') && typeof c[1] === 'string' && typeof c[2] === 'string') ltype.set(c[1], c[2])
    if (!ltype.size) return
    walkPostN(fn, (node) => {
      if (!Array.isArray(node) || node[0] !== 'if' || node.length !== 4) return
      const { cond, thenBranch, elseBranch } = parseIf(node)
      if (!Array.isArray(cond) || !(thenBranch?.length >= 2) || !(elseBranch?.length >= 2)) return
      const a = thenBranch[thenBranch.length - 1], b = elseBranch[elseBranch.length - 1]
      if (!Array.isArray(a) || a[0] !== 'local.set' || a.length !== 3 || !Array.isArray(a[2])) return
      if (!Array.isArray(b) || b[0] !== 'local.set' || b.length !== 3 || b[1] !== a[1] || !Array.isArray(b[2])) return
      const t = ltype.get(a[1])
      if (typeof t !== 'string' || !/^([if](32|64)|v128)$/.test(t)) return
      // an early exit inside an arm would skip the hoisted set — arms must be branch-free
      let jumps = false
      walk([thenBranch, elseBranch], n => {
        const o = Array.isArray(n) ? n[0] : n
        if (o === 'br' || o === 'br_if' || o === 'br_table' || o === 'return' || o === 'unreachable' ||
            o === 'throw' || o === 'return_call' || o === 'return_call_indirect' || o === 'try_table') jumps = true
      })
      if (jumps) return
      return ['local.set', a[1], ['if', ['result', t], cond,
        ['then', ...thenBranch.slice(1, -1), a[2]],
        ['else', ...elseBranch.slice(1, -1), b[2]]]]
    })
  })
  // dead local round-trip: (if C (then STMTS (local.set $x A))) with NO else, sitting
  // as the function's second-to-last statement, immediately followed by the function's
  // own tail (local.get $x) — when that trailing get is $x's ONLY read anywhere in the
  // function, $x never needs to leave the stack at all: fuse the pair into one tail
  // if-expression (explicit else = keep $x), dropping the local.set that fed the
  // trailing get. A `(i32.eqz Y)` condition additionally swaps arms to drop the eqz
  // (i32 only — an i64 value is not a valid if condition).
  walkN(ast, (fn) => {
    if (!Array.isArray(fn) || fn[0] !== 'func') return
    const bodyStart = typeof fn[1] === 'string' && fn[1][0] === '$' ? 2 : 1
    const results = fn.reduce((k, c) => Array.isArray(c) && c[0] === 'result' ? k + c.length - 1 : k, 0)
    if (results !== 1 || fn.length < bodyStart + 2) return
    const last = fn[fn.length - 1], prev = fn[fn.length - 2]
    if (!Array.isArray(last) || last[0] !== 'local.get' || last.length !== 2) return
    const x = last[1]
    if (typeof x !== 'string' || x[0] !== '$') return
    if (fn.some(c => Array.isArray(c) && c[0] === 'param' && c[1] === x)) return
    if (!Array.isArray(prev) || prev[0] !== 'if') return
    const { cond, thenBranch, elseBranch } = parseIf(prev)
    if (elseBranch || !Array.isArray(cond) || !(thenBranch?.length >= 2)) return
    const a = thenBranch[thenBranch.length - 1]
    if (!Array.isArray(a) || a[0] !== 'local.set' || a.length !== 3 || a[1] !== x || !Array.isArray(a[2])) return
    let t = null
    for (const c of fn) if (Array.isArray(c) && (c[0] === 'local' || c[0] === 'param') && c[1] === x) t = c[2]
    if (typeof t !== 'string' || !/^([if](32|64)|v128)$/.test(t)) return
    // an early exit inside the arm would skip the fused tail value — must be branch-free
    let jumps = false
    walk(thenBranch, n => {
      const o = Array.isArray(n) ? n[0] : n
      if (o === 'br' || o === 'br_if' || o === 'br_table' || o === 'return' || o === 'unreachable' ||
          o === 'throw' || o === 'return_call' || o === 'return_call_indirect' || o === 'try_table') jumps = true
    })
    if (jumps) return
    // $x must be dead outside this exact pair: its only static read anywhere in the
    // function is the trailing get we're about to consume (a `local.tee $x` inside
    // `cond` is a legitimate write for the condition test, untouched by this fusion)
    const uses = countLocalUses(fn).get(x)
    if (!uses || uses.gets !== 1) return
    let ifCond = cond
    let thenArm = ['then', ...thenBranch.slice(1, -1), a[2]]
    let elseArm = ['else', ['local.get', x]]
    if (Array.isArray(cond) && cond.length === 2 && cond[0] === 'i32.eqz') {
      ifCond = cond[1]
      const swappedThen = ['then', ...elseArm.slice(1)]
      elseArm = ['else', ...thenArm.slice(1)]
      thenArm = swappedThen
    }
    fn.splice(fn.length - 2, 2, ['if', ['result', t], ifCond, thenArm, elseArm])
  })
  return walkPostN(ast, (node) => {
    if (!Array.isArray(node)) return
    const op = node[0]

    // (if (i32.const 0) then else) → else
    // (if (i32.const N) then else) → then (N != 0)
    if (op === 'if') {
      const { condIdx, cond, thenBranch, elseBranch } = parseIf(node)
      const c = getConst(cond)
      // (if (result T) c (then A) (else B)) → (select A B c) for small pure numeric
      // arms — drops ~3 B of block framing per site. select evaluates BOTH arms, so
      // each must be pure AND trap-free (no int div/rem, no float→int trunc), and
      // cheap enough that speculating it costs nothing.
      if (!c) {
        if (!Array.isArray(cond)) return
        const rt = node.find(p => Array.isArray(p) && p[0] === 'result')
        if (!rt || rt.length !== 2 || !/^[if](32|64)$/.test(rt[1])) return
        if (thenBranch?.length !== 2 || elseBranch?.length !== 2) return
        const a = thenBranch[1], b = elseBranch[1]
        if (!isPure(a) || !isPure(b) || count(a) > 6 || count(b) > 6) return
        // speculation gate: the if ran only the TAKEN arm — select runs both, so a
        // trap-capable op in either arm (int div/rem, float trunc, and LOADS — an
        // out-of-bounds address on the untaken path is a brand-new trap) is out
        if (hasTrap(a) || hasTrap(b) || readsMemory(a) || readsMemory(b)) return
        // evaluation-order gate: the if evaluated its CONDITION first, select
        // evaluates it LAST — an arm must not read anything the condition writes
        // (a tee'd local, a set global, memory a callee stores to), else the arm
        // sees pre-condition state (a NaN-boxed local read before its tee fed the
        // kernel a stale pointer — one wrong byte in a self-hosted compile)
        if (!isPure(cond) && readsChangedBy(['block', a, b], cond)) return
        return ['select', a, b, cond]
      }
      const taken = c.value !== 0 && c.value !== ZERO64 ? thenBranch : elseBranch
      if (taken && taken.length > 1) {
        const contents = taken.slice(1)
        // Preserve the if's block type (result/param). A typed `if` leaves a value
        // on the stack; collapsing it to the taken branch must keep that branch's
        // value in a same-typed block, else the contents land in a void context and
        // the value is left dangling → "expected 0 elements on the stack for fallthru".
        const blockType = node.slice(1, condIdx).filter(p => Array.isArray(p) && (p[0] === 'result' || p[0] === 'param'))
        if (blockType.length) return ['block', ...blockType, ...contents]
        return contents.length === 1 ? contents[0] : ['block', ...contents]
      }
      return ['nop']
    }

    // (br_if $label (i32.const 0)) → nop
    // (br_if $label (i32.const N)) → br $label (N != 0)
    // A test decided keeps the branch's other operands: the values it carries go with
    // the `br` where it is taken, and stay where they are where it is not (a `br_if`
    // not taken leaves its value on the stack, `(drop (br_if $l v (i32.const 0)))` is `(drop v)`).
    if (op === 'br_if' && node.length >= 3) {
      const cond = node[node.length - 1]
      const c = getConst(cond)
      if (!c) return
      const values = node.slice(2, -1)
      if (c.value === 0 || c.value === ZERO64) return values.length === 0 ? ['nop'] : values.length === 1 ? values[0] : undefined
      return ['br', node[1], ...values]
    }

    // (br_table $l0 … $lN-1 $dflt (i32.const K)) → br to the selected label —
    // K indexes UNSIGNED (negative/huge → default), matching the runtime
    // semantics. A chainTable'd dispatch whose scrutinee folds post-inline
    // must keep folding like the if-chain it replaced, or its dead arms
    // freeze (a dead guard arm's import resurrects into the live set).
    if (op === 'br_table' && node.length >= 3) {
      const c = getConst(node[node.length - 1])
      if (!c) return
      const labels = node.slice(1, -1).filter(x => typeof x === 'string' && x[0] === '$')
      if (!labels.length) return
      const k = Number(c.value) >>> 0
      // (the value the table carries goes with the branch it takes)
      return ['br', labels[k < labels.length - 1 ? k : labels.length - 1], ...node.slice(1, -1).filter(Array.isArray)]
    }

    // (select a b (i32.const 0)) → b
    // (select a b (i32.const N)) → a (N != 0)
    // `select` evaluates BOTH arms before choosing, so a side effect in the DISCARDED
    // arm (a `local.tee`/`local.set`, store, or call) must still happen — folding to the
    // kept arm would drop it (e.g. `p=0` compiled as the else arm of `cond?0:p`). Only
    // fold when the discarded arm is pure; otherwise leave the select for a later pass.
    if (op === 'select' && node.length >= 4) {
      const cond = node[node.length - 1]
      const c = getConst(cond)
      if (!c) return
      const zero = c.value === 0 || c.value === ZERO64
      const keep = zero ? node[2] : node[1], discard = zero ? node[1] : node[2]
      if (!isDiscardable(discard)) return
      return keep
    }
  })
}

/**
 * One-armed conditional update → branchless select (speed profile):
 *   (if C (then (local.set $X V))) → (local.set $X (select V (local.get $X) C))
 * The dominant if-shape wasm-opt still converted in watr output (bit-test
 * power-scaling chains, conditional accumulators, heapsort child-picks).
 * `select` runs V unconditionally and evaluates C LAST, so:
 *   - V must be pure, trap-free, memory-read-free and cheap (token cap 12 —
 *     a couple of ALU ops; count() counts tokens, a 2-op expr is ~8);
 *   - V must have a numeric result, proven by its opcode or local declaration,
 *     so the untyped select validates (reference locals remain branches);
 *   - an impure C must not write $X or anything V reads (both V and the
 *     synthesized `local.get $X` would see pre-condition state);
 *   - C must not branch itself (an `if`, a block value): materializing a
 *     branchy condition for a select runs slower than the branch.
 * Default OFF: converting makes the update unconditional — a latency-for-
 * predictability trade that belongs to the speed profile (mirrors jz's
 * boolConvertToSelect tiering); it is also a small size win (~2 B/site).
 */
const BRANCH_OPS = new Set(['if', 'block', 'loop', 'br', 'br_if', 'br_table'])
const branches = (node) => { let b = false; walkN(node, (n) => { if (Array.isArray(n) && BRANCH_OPS.has(n[0])) b = true }); return b }
const ifset = (ast) => {
  walkN(ast, (fn) => {
    if (!Array.isArray(fn) || fn[0] !== 'func') return
    const numeric = new Set()
    for (const c of fn)
      if (Array.isArray(c) && (c[0] === 'local' || c[0] === 'param') &&
          typeof c[1] === 'string' && /^[if](32|64)$/.test(c[2])) numeric.add(c[1])
    walkPostN(fn, (node) => {
      if (!Array.isArray(node) || node[0] !== 'if') return
      const { cond, thenBranch, elseBranch } = parseIf(node)
      if (!Array.isArray(cond) || elseBranch || thenBranch?.length !== 2) return
      if (node.some(p => Array.isArray(p) && p[0] === 'result')) return
      const st = thenBranch[1]
      if (!(Array.isArray(st) && st[0] === 'local.set' && st.length === 3 &&
            typeof st[1] === 'string' && Array.isArray(st[2]))) return
      const X = st[1], v = st[2]
      if (!(typeof v[0] === 'string' && /^[if](32|64)\./.test(v[0])) &&
          !(v[0] === 'local.get' && numeric.has(v[1]))) return
      if (!isPure(v) || count(v) > 12 || hasTrap(v) || readsMemory(v)) return
      // A condition that branches itself (a short-circuit `&&` lowered to an
      // `if (result i32)`, a block value) keeps the branch: the select would
      // materialize the branchy value and then choose, and V8 runs that
      // slower than the branch (heapsort's child pick, 6.5 → 4.2 ms).
      if (branches(cond)) return
      if (!isPure(cond) && readsChangedBy(['block', v, ['local.get', X]], cond)) return
      return ['local.set', X, ['select', v, ['local.get', X], cond]]
    })
  })
  return ast
}

/**
 * Drop redundant zero-initializations: wasm locals are spec-zeroed at entry,
 * so `(local.set $x (T.const 0))` is a no-op when $x provably still holds
 * zero — no earlier set/tee of $x in program order AND the set is not inside
 * a loop (a back-edge could re-execute it after a later write; structured
 * wasm has no other backward control flow, and a branch to an enclosing
 * block only ever jumps forward/outward). Params are never zero-initialized
 * and are excluded. Frontends emit these for `let x = 0` declarations whose
 * zero is already the wasm default (~4 B/site).
 */
const zeroinit = (ast) => {
  walkN(ast, (fn) => {
    if (!Array.isArray(fn) || fn[0] !== 'func') return
    const params = new Set()
    for (const c of fn) if (Array.isArray(c) && c[0] === 'param' && typeof c[1] === 'string') params.add(c[1])
    const written = new Set()
    const rec = (n, loopDepth) => {
      if (!Array.isArray(n)) return
      const op = n[0]
      if ((op === 'local.set' || op === 'local.tee') && typeof n[1] === 'string') {
        // children first (a set's VALUE may itself contain sets)
        for (let i = 2; i < n.length; i++) rec(n[i], loopDepth)
        // Float -0 is NOT the spec default (+0): `-0 === 0` in JS, so an equality
        // test would wrongly drop `f64.const -0` and flip the value's sign bit
        // (caught by the jz sort -0-before-+0 pin). Integer zeros are bit-unique.
        const zeroConst = (c) => Array.isArray(c) && typeof c[0] === 'string' && c[0].endsWith('.const') &&
          (/^[i](32|64)\.const$/.test(c[0])
            ? (c[1] === 0 || c[1] === '0' || c[1] === 0n)
            : /^[f](32|64)\.const$/.test(c[0]) && (Object.is(c[1], 0) || c[1] === '0'))
        if (op === 'local.set' && loopDepth === 0 && !written.has(n[1]) && !params.has(n[1]) &&
            n.length === 3 && zeroConst(n[2])) {
          n.length = 1
          n[0] = 'nop'
          return
        }
        written.add(n[1])
        return
      }
      const ld = op === 'loop' ? loopDepth + 1 : loopDepth
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        // flat sibling form: `local.set` `$x` tokens (folded node heads sit at
        // i 0) — must mark the write or a later nested zero-set is unsound.
        if ((c === 'local.set' || c === 'local.tee') && typeof n[i + 1] === 'string' && n[i + 1][0] === '$') {
          written.add(n[i + 1])
          continue
        }
        rec(c, ld)
      }
    }
    for (let i = 1; i < fn.length; i++) rec(fn[i], 0)
  })
  return ast
}

/** f64→i32 local narrowing: a non-param f64 local whose EVERY write stores a
 *  `f64.convert_i32_s(E)` holds an exact-i32 value for its whole life. Retype it
 *  i32: writes store E directly (tees re-box around the i32 tee), every read
 *  re-materializes the convert — value-identical at each use (the convert is
 *  exact both ways) — and the now-SYNTACTIC converts at the reads let
 *  trunc∘convert, ne-vs-impossible and intguard collapse the ToInt32 machinery
 *  consuming the local (the loop-carried `x = ops[i](x, k)` accumulator being
 *  the canonical shape). Signed only; functions with numeric (index-form) local
 *  refs are skipped — narrowing renumbers nothing but tracks by name. */
const narrowLocals = (ast) => {
  walkN(ast, (fn) => {
    if (!Array.isArray(fn) || fn[0] !== 'func') return
    const decls = new Map()
    for (const c of fn)
      if (Array.isArray(c) && c[0] === 'local' && typeof c[1] === 'string' && c[2] === 'f64') decls.set(c[1], c)
    if (!decls.size) return
    const bad = new Set(), written = new Set()
    // Profit gate: narrowing strips a convert at every WRITE but adds one at every
    // f64-context READ. A read only pays off when it feeds the int machinery this
    // pass family retires — a trunc-family consumer (directly or through the
    // ToInt32-guard tee that intguard collapses) or an eq/ne compare (folds against
    // impossible consts). Narrow only when wins ≥ costs and something is won —
    // op-neutral at worst, never churn (op-count ratchets caught the unconditional
    // version adding converts to stores/f64 math in hot loops).
    const TRUNC_PARENT = new Set(['i64.trunc_sat_f64_s', 'i32.trunc_sat_f64_s', 'i64.trunc_f64_s', 'i32.trunc_f64_s',
      'i64.trunc_sat_f64_u', 'i32.trunc_sat_f64_u', 'i64.trunc_f64_u', 'i32.trunc_f64_u', 'f64.ne', 'f64.eq'])
    const wins = new Map(), costs = new Map()
    const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1)
    let indexRefs = false
    const scan = (n, up, upup) => {
      if (!Array.isArray(n) || indexRefs) return
      if ((n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] !== 'string') { indexRefs = true; return }
      if ((n[0] === 'local.set' || n[0] === 'local.tee') && decls.has(n[1])) {
        written.add(n[1])
        if (Array.isArray(n[2]) && n[2][0] === 'f64.convert_i32_s') bump(wins, n[1])
        else bad.add(n[1])
      }
      if (n[0] === 'local.get' && decls.has(n[1])) {
        // classify by consumer; a tee is transparent — it passes the value through
        // (the ToInt32 guard idiom tees into a temp before trunc/ne read it back)
        const consumer = up && up[0] === 'local.tee' ? upup : up
        bump(TRUNC_PARENT.has(consumer?.[0]) ? wins : costs, n[1])
      }
      for (let i = 1; i < n.length; i++) scan(n[i], n, up)
    }
    for (let i = 1; i < fn.length; i++) scan(fn[i], null, null)
    if (indexRefs) return
    const targets = new Set([...written].filter(x =>
      !bad.has(x) && (wins.get(x) || 0) > 0 && (wins.get(x) || 0) >= (costs.get(x) || 0)))
    if (!targets.size) return
    for (const t of targets) decls.get(t)[2] = 'i32'
    const rw = (n) => {
      if (!Array.isArray(n)) return
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (!Array.isArray(c)) continue
        if (c[0] === 'local.get' && targets.has(c[1])) { n[i] = ['f64.convert_i32_s', c]; continue }
        if (c[0] === 'local.set' && targets.has(c[1])) { c[2] = c[2][1]; rw(c); continue }
        if (c[0] === 'local.tee' && targets.has(c[1])) { c[2] = c[2][1]; n[i] = ['f64.convert_i32_s', c]; rw(c); continue }
        rw(c)
      }
    }
    rw(fn)
  })
  return ast
}

/** ToInt32/ToNumber machinery collapse over provably-i32 values — the untyped-ABI
 *  ceremonies a NaN-box producer emits around params it could not type, retired
 *  once inlining/narrowing surfaces the i32 evidence. Three shapes:
 *
 *  1. ToInt32 guard. The canonical `|0` lowering wraps a non-leaf value V as
 *       (select (i32.wrap_i64 (i64.trunc_sat_f64_s (local.tee $t V)))
 *               (i32.const 0)
 *               (f64.ne (local.get $t) (f64.const inf)))
 *     — exact ToInt32 with a +inf guard, V evaluated once via the tee. When V is
 *     `f64.convert_i32_*(E)` the round-trip is exact and the guard unsatisfiable,
 *     so the whole select IS E — but node-local identities can't fire through the
 *     tee (the guard reads $t back), and dropping the tee is only sound when $t
 *     has no other reader: a per-function counted rewrite. (The tee-less leaf
 *     variant collapses via the plain trunc∘convert / ne-vs-impossible identities.)
 *
 *  2. ToInt32 guard over an exact-int RING tree: V = an f64 {+,−,neg} tree whose
 *     leaves are converts (direct, tee-wrapped, or single-def locals) or small int
 *     consts. ToInt32 is reduction mod 2^32 — a ring hom — and ≤16 int32 leaves
 *     keep every partial f64 sum below 2^37 ≪ 2^53 (each add/sub exact), so the
 *     select IS the same tree in i32 ops. Local-backed leaves keep their reads and
 *     lower via i32.trunc_sat (exact on convert-valued f64s, signedness follows
 *     the def); the narrow/identity rounds then strip those too. f64.mul stays
 *     out: a product of two int32s can round, so wrap(product) ≠ i32.mul. Guard
 *     const must be non-int-valued (inf/nan/fraction) — an int SUM can equal an
 *     in-i32-range const the per-convert impossibility test would admit.
 *
 *  3. ToNumber fast path `t==t ? t : __slow(t)` — an if whose condition self-
 *     compares a never-NaN value (a convert: direct tee, or a single-def local):
 *     the else arm is unreachable, the if IS the value (writes preserved).
 *     Dead-else deletion is what unblocks seltree on +/− dispatch arms.
 *
 *  5. Checked-read collapse (see rule 4 inline for the whole-temp sweep both
 *     share): V = (if (result f64) C (then cv(X)) (else NaN)) — a bounds-guarded
 *     element read yielding an undefined NaN box when out of range. Under the
 *     ToInt32 guard the round-trip is exact on BOTH paths (cv exact, guard
 *     unsatisfiable; ToInt32(NaN) = 0), so the select IS
 *     (if (result i32) C X (i32.const 0)) — convert, trunc, tee and guard all
 *     retired. Each cluster is self-contained (its ne reads its own tee before
 *     any other write — select evaluates arm→zero→cond), so N clusters sharing
 *     one scratch temp all collapse independently once EVERY touch of the temp
 *     is accounted to a cluster. A guarded `tee t (f64.const c)` folds the same
 *     way to i32.const ToInt32(c).
 *
 *  Guard/else consts resolve through immutable f64 const globals: size-tier
 *  producers pool `inf` / the undef NaN into globals, and the literal-only
 *  match left every one of these shapes untouched. */
// Immutable f64 const globals of a module (name → raw const token). Sound for
// the whole pipeline when taken up front: no pass makes a global mutable.
const constF64Globals = (ast) => {
  const g64 = new Map()
  const mod = !Array.isArray(ast) ? null
    : ast[0] === 'module' ? ast
    // wrapped ([comment…, (module …)]) or a bare field list (module-less roots
    // some producers feed optimize() directly)
    : ast.find(n => Array.isArray(n) && n[0] === 'module') ?? ast
  if (mod) for (const n of mod) {
    if (!Array.isArray(n) || n[0] !== 'global' || typeof n[1] !== 'string') continue
    const j = Array.isArray(n[2]) && n[2][0] === 'export' ? 3 : 2   // inline export before the type
    if (n[j] === 'f64' && Array.isArray(n[j + 1]) && n[j + 1][0] === 'f64.const') g64.set(n[1], n[j + 1][1])
  }
  return g64
}
const intguard = (ast, opts) => {
  let uid = 0
  // Immutable f64 const globals (name → raw const token) — the -Os const pool.
  // The pipeline runs this pass per-function, so the module scan happens once
  // in optimize() (constF64Globals) and arrives via opts; a direct module-
  // rooted call scans here.
  const g64 = opts?.constF64 ?? constF64Globals(ast)
  const isCv = (v) => Array.isArray(v) && (v[0] === 'f64.convert_i32_s' || v[0] === 'f64.convert_i32_u')
  const constOf = (n) => !Array.isArray(n) ? undefined
    : n[0] === 'f64.const' ? n[1]
    : n[0] === 'global.get' ? g64.get(n[1])
    : undefined
  const isNanRaw = (raw) => typeof raw === 'string' ? (raw.startsWith('nan') || raw.startsWith('-nan')) : Number.isNaN(raw)
  // (if (result f64) C (then cv(X)) (else NaN-const/global)) — the checked read.
  // `blockForm` additionally admits the producer's BRANCHLESS emission
  //   (block (result f64) (local.set $bi IDX) (local.set $bn (i32.lt_u …))
  //     (select (cv (load …(select (get $bi) 0 (get $bn))…)) UNDEF (get $bn)))
  // — the address clamp is the identity under the hoisted condition, so the
  // whole block IS `sets…; if $bn then load(unclamped) else NaN` (the OOB path
  // skips a discarded load of a mapped address). Returned as {…, pre} — the
  // set prefix the rewrite must keep ahead of the collapsed if.
  const checkedRead = (V, blockForm = false) => {
    if (!Array.isArray(V)) return null
    if (V[0] === 'if') {
      if (V.length !== 5 ||
          !Array.isArray(V[1]) || V[1][0] !== 'result' || V[1][1] !== 'f64' ||
          !Array.isArray(V[3]) || V[3][0] !== 'then' || V[3].length !== 2 ||
          !Array.isArray(V[3][1]) || (V[3][1][0] !== 'f64.convert_i32_s' && V[3][1][0] !== 'f64.convert_i32_u') ||
          !Array.isArray(V[4]) || V[4][0] !== 'else' || V[4].length !== 2) return null
      const u = constOf(V[4][1])
      if (u === undefined || !isNanRaw(u)) return null
      return { cvOp: V[3][1][0], X: V[3][1][1], C: V[2] }
    }
    if (!blockForm || V[0] !== 'block' || !Array.isArray(V[1]) || V[1][0] !== 'result' || V[1][1] !== 'f64') return null
    const pre = V.slice(2, -1)
    if (!pre.every(s => Array.isArray(s) && s[0] === 'local.set')) return null
    const sel = V[V.length - 1]
    // an earlier unclamp may already have turned the tail select into the
    // if-form — same block, same prefix, recurse on the tail
    if (Array.isArray(sel) && sel[0] === 'if') {
      const inner = checkedRead(sel, false)
      return inner ? { ...inner, pre } : null
    }
    if (!Array.isArray(sel) || sel[0] !== 'select' || sel.length !== 4 ||
        !Array.isArray(sel[3]) || sel[3][0] !== 'local.get') return null
    const bn = sel[3][1]
    const u = constOf(sel[2])
    if (u === undefined || !isNanRaw(u)) return null
    let cvN = sel[1]
    if (!Array.isArray(cvN) || (cvN[0] !== 'f64.convert_i32_s' && cvN[0] !== 'f64.convert_i32_u') || cvN.length !== 2) return null
    const ld = cvN[1]
    if (!Array.isArray(ld) || !/\.load/.test(ld[0])) return null
    const ai = typeof ld[1] === 'string' && ld[1].startsWith('offset=') ? 2 : 1
    if (ld.length !== ai + 1) return null
    const addr = ld[ai]
    if (!Array.isArray(addr) || addr[0] !== 'i32.add' || addr.length !== 3) return null
    const isClamp = (s) => Array.isArray(s) && s[0] === 'select' && s.length === 4 &&
      Array.isArray(s[1]) && s[1][0] === 'local.get' &&
      Array.isArray(s[2]) && s[2][0] === 'i32.const' && +s[2][1] === 0 &&
      Array.isArray(s[3]) && s[3][0] === 'local.get' && s[3][1] === bn
    const unwrap = (x) => {
      if (isClamp(x)) return ['local.get', x[1][1]]
      if (Array.isArray(x) && x[0] === 'i32.shl' && x.length === 3 && isClamp(x[1])) return ['i32.shl', ['local.get', x[1][1][1]], x[2]]
      return null
    }
    for (const k of [1, 2]) {
      const uw = unwrap(addr[k])
      if (!uw) continue
      const newAddr = ['i32.add', k === 1 ? uw : addr[1], k === 1 ? addr[2] : uw]
      const newLoad = ai === 2 ? [ld[0], ld[1], newAddr] : [ld[0], newAddr]
      return { cvOp: cvN[0], X: newLoad, C: ['local.get', bn], pre }
    }
    return null
  }
  const asI32If = (r) => {
    const iff = ['if', ['result', 'i32'], r.C, ['then', r.X], ['else', ['i32.const', 0]]]
    return r.pre?.length ? ['block', ['result', 'i32'], ...r.pre, iff] : iff
  }
  // Pure i32 expression — safe to move under a condition (no loads/calls/traps).
  const isPureI32 = (E) => !Array.isArray(E)
    ? false
    : E[0] === 'local.get' || E[0] === 'i32.const' ? true
    : /^i32\.(add|sub|mul|and|or|xor|shl|shr_[su]|rotl|rotr|eqz|eq|ne|[lg][te]_[su]|clz|ctz|popcnt|extend(8|16)_s)$/.test(E[0]) &&
      E.slice(1).every(x => typeof x === 'string' || isPureI32(x))
  // Single-read ring: an f64 {+,−,neg} tree over ONE checked read plus pure
  // int leaves. An OOB read's NaN propagates to the tree top, so ToInt32 of
  // the WHOLE tree is 0 exactly when the read's bounds fail — the bounds
  // condition hoists: (if C i32-tree 0). Leaves stay ≤16 (sums < 2^37 ≪ 2^53,
  // every f64 add/sub exact); non-read leaves must be pure — they move under
  // the hoisted condition and may no longer evaluate on the OOB path.
  const ring1 = (V, st) => {
    if (!Array.isArray(V) || ++st.n > 16) return null
    // block-form read leaf: its set-prefix rides st.read.pre — the rewrite
    // keeps it ahead of the hoisted condition; every other leaf is pure, so
    // evaluating it after the sets matches the original order
    const cr = st.read ? null : checkedRead(V, true)
    if (cr) { st.read = cr; return cr.X }
    if (isCv(V)) return isPureI32(V[1]) ? V[1] : null
    const raw = constOf(V)   // literal or pooled global
    if (raw !== undefined) {
      const v = f64ConstValue(raw)
      return typeof v === 'number' && Number.isInteger(v) && Math.abs(v) <= 0x7fffffff ? ['i32.const', v | 0] : null
    }
    if ((V[0] === 'f64.add' || V[0] === 'f64.sub') && V.length === 3) {
      const a = ring1(V[1], st); if (!a) return null
      const b = ring1(V[2], st); if (!b) return null
      return [V[0] === 'f64.add' ? 'i32.add' : 'i32.sub', a, b]
    }
    if (V[0] === 'f64.neg' && V.length === 2) { const a = ring1(V[1], st); return a && ['i32.sub', ['i32.const', 0], a] }
    return null
  }
  // ToInt32 of an f64 const — trunc_sat to i64, wrap (the guarded-select semantics)
  const constToI32 = (v) => {
    if (Number.isNaN(v)) return 0
    const t = Math.trunc(v)
    const cl = t >= 9223372036854775807 ? 9223372036854775807n
      : t <= -9223372036854775808 ? -9223372036854775808n : BigInt(t)
    return Number(BigInt.asIntN(32, cl)) | 0
  }
  walkN(ast, (fn) => {
    if (!Array.isArray(fn) || fn[0] !== 'func') return
    let counts = null   // lazy — most functions contain no matching shape
    let defs = null     // lazy: name → its ONE (set|tee) RHS, or null when multi-written
    let params = null   // lazy: param names — their INITIAL value is the caller's
    const paramSet = () => {
      if (!params) {
        params = new Set()
        for (const d of fn) if (Array.isArray(d) && d[0] === 'param')
          for (const k of d) if (typeof k === 'string' && k[0] === '$') params.add(k)
      }
      return params
    }
    // A PARAM never qualifies: "one write" does not mean "always holds that
    // write" — the pre-write reads see the caller's value (a fractional f64
    // argument through `p = ~p` broke the convert fact; fuzz seed 794). True
    // locals default to 0.0 pre-def, which every rule here treats soundly.
    const singleDef = (t) => {
      if (paramSet().has(t)) return null
      if (!defs) {
        defs = new Map()
        const walk = (d) => {
          if (!Array.isArray(d)) return
          if ((d[0] === 'local.set' || d[0] === 'local.tee') && typeof d[1] === 'string')
            defs.set(d[1], defs.has(d[1]) ? null : d[2])
          for (let i = 1; i < d.length; i++) walk(d[i])
        }
        walk(fn)
      }
      return defs.get(t) || null
    }
    // a local that provably holds a convert: its ONE def is one
    const cvLocal = (t) => { const d = singleDef(t); return d && isCv(d) ? d : null }
    // convert result fits the trunc's domain: same signedness is the plain
    // round-trip; s∘u additionally holds when the converted value provably
    // sits in [0, 2^31) — narrow loads and const-masked/shifted values.
    const smallU32 = (X) => Array.isArray(X) && (
      X[0] === 'i32.load8_u' || X[0] === 'i32.load16_u' ||
      (X[0] === 'i32.and' && [X[1], X[2]].some(a => { const k = getConst(a); return k && k.value >= 0 && k.value <= 0x7fffffff })) ||
      (X[0] === 'i32.shr_u' && (() => { const k = getConst(X[2]); return k && (k.value & 31) >= 1 })()) ||
      (X[0] === 'i32.const' && (() => { const k = getConst(X); return k && k.value >= 0 })()))
    const truncFitsCv = (truncOp, cvOp, X) =>
      truncOp === (cvOp === 'f64.convert_i32_u' ? 'i32.trunc_sat_f64_u' : 'i32.trunc_sat_f64_s') ||
      (truncOp === 'i32.trunc_sat_f64_s' && cvOp === 'f64.convert_i32_u' && smallU32(X))
    const rec = (n) => {
      if (!Array.isArray(n)) return
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (!Array.isArray(c)) continue
        rec(c)
        // 5b. bare trunc over a checked read (index contexts skip the ToInt32
        //     guard): trunc_sat(if C cv(X) NaN) — trunc∘cv is the identity,
        //     trunc_sat(NaN) = 0 — IS (if (result i32) C X 0).
        if ((c[0] === 'i32.trunc_sat_f64_s' || c[0] === 'i32.trunc_sat_f64_u') && c.length === 2) {
          const cr = checkedRead(c[1], true)
          if (cr && truncFitsCv(c[0], cr.cvOp, cr.X)) { n[i] = asI32If(cr); continue }
        }
        // 3. ToNumber fast path: if (t==t) t else … over a never-NaN t.
        //    Sound for ANY else content — it never executes (a pre-def read sees
        //    the local's 0.0 default: not NaN either, same then-arm). The tee
        //    form keeps its write by becoming the replacement value.
        if (c[0] === 'if' && c.length === 5 &&
            Array.isArray(c[1]) && c[1][0] === 'result' && c[1][1] === 'f64' &&
            Array.isArray(c[2]) && c[2][0] === 'f64.eq' &&
            Array.isArray(c[3]) && c[3][0] === 'then' && c[3].length === 2 &&
            Array.isArray(c[3][1]) && c[3][1][0] === 'local.get' &&
            Array.isArray(c[4]) && c[4][0] === 'else') {
          const t = c[3][1][1], l = c[2][1], r = c[2][2]
          if (Array.isArray(r) && r[0] === 'local.get' && r[1] === t &&
              Array.isArray(l) && (
                (l[0] === 'local.tee' && l[1] === t && isCv(l[2])) ||
                (l[0] === 'local.get' && l[1] === t && cvLocal(t)))) {
            n[i] = l
            continue
          }
        }
        if (c[0] !== 'select' || c.length !== 4) continue
        const [, arm, zero, cond] = c
        if (!Array.isArray(arm) || arm[0] !== 'i32.wrap_i64' ||
            !Array.isArray(arm[1]) || arm[1][0] !== 'i64.trunc_sat_f64_s' ||
            !Array.isArray(arm[1][1]) || arm[1][1][0] !== 'local.tee') continue
        const tee = arm[1][1], t = tee[1], V = tee[2]
        const z = getConst(zero)
        if (!z || z.value !== 0) continue
        if (!Array.isArray(cond) || cond[0] !== 'f64.ne' ||
            !Array.isArray(cond[1]) || cond[1][0] !== 'local.get' || cond[1][1] !== t) continue
        const gRaw = constOf(cond[2])
        if (gRaw === undefined) continue
        // 1. direct convert — the round-trip identity
        // (A guard-only collapse for shared temps — `trunc_sat(tee t CV)`, no
        //  count gate — was tried and REVERTED: −350 B but a reproducible +9%
        //  on the dispatch tree. The kept select is one predicted cmov; the
        //  trunc form serializes through the f64 register. Leaner ≠ faster.)
        if (isCv(V)) {
          if (!impossibleConvertCompare(V[0], gRaw)) continue
          counts ??= tallyLocals(fn, new Map(), 1)
          const u = counts.get(t)
          if (!u || u.gets !== 1 || u.tees !== 1 || (u.sets || 0) !== 0) continue
          n[i] = V[1]
          continue
        }
        // 2. exact-int ring tree. Guard const must be impossible for ANY int
        //    value (not just an i32 convert) — the sum range is wider than i32.
        const gc = f64ConstValue(gRaw)
        if (gc === undefined || (Number.isFinite(gc) && Number.isInteger(gc))) continue
        const ring = (E, st) => {
          if (!Array.isArray(E) || ++st.n > 16) return null
          if (isCv(E)) return E[1]
          if (E[0] === 'local.tee' && typeof E[1] === 'string' && isCv(E[2]))
            return [E[2][0] === 'f64.convert_i32_u' ? 'i32.trunc_sat_f64_u' : 'i32.trunc_sat_f64_s', E]
          if (E[0] === 'local.get' && typeof E[1] === 'string') {
            const d = singleDef(E[1])
            return d && isCv(d) ? [d[0] === 'f64.convert_i32_u' ? 'i32.trunc_sat_f64_u' : 'i32.trunc_sat_f64_s', E] : null
          }
          if (E[0] === 'f64.const') {
            const v = f64ConstValue(E[1])
            return typeof v === 'number' && Number.isInteger(v) && Math.abs(v) <= 0x7fffffff ? ['i32.const', v | 0] : null
          }
          if ((E[0] === 'f64.add' || E[0] === 'f64.sub') && E.length === 3) {
            const a = ring(E[1], st); if (!a) return null
            const b = ring(E[2], st); if (!b) return null
            return [E[0] === 'f64.add' ? 'i32.add' : 'i32.sub', a, b]
          }
          if (E[0] === 'f64.neg' && E.length === 2) {
            const a = ring(E[1], st)
            return a && ['i32.sub', ['i32.const', 0], a]
          }
          return null
        }
        const r = ring(V, { n: 0 })
        if (!r) continue
        counts ??= tallyLocals(fn, new Map(), 1)
        const u = counts.get(t)
        if (!u || u.gets !== 1 || u.tees !== 1 || (u.sets || 0) !== 0) continue
        n[i] = r
      }
    }
    rec(fn)
    // 4. Whole-temp collapse — the multi-use ToInt32 pair. A body using the
    //    same coerced value TWICE tees `cv(x)` once and re-reads it through a
    //    SECOND guarded select; rule 1's per-site count rightly refuses, and a
    //    round later `merge`/`coalesce` share the temp across arms, poisoning
    //    every later gate (the round-2-shapes trap). When EVERY use of t is
    //      A. the defining guard  select(wrap(trunc64(tee t CV)), 0, ne(t, C))
    //      B. a secondary guard   select(wrap(trunc64(get t)),   0, ne(t, C))
    //      C. a bare i32.trunc_sat_f64_*(get t) matching CV's signedness
    //    with impossible C consts, ALL sites rewrite atomically: A → tee t′ X,
    //    B/C → get t′ over a fresh i32 t′ (X = CV's operand) — the RAW form:
    //    no guard, no trunc, no convert. (NOT the guard→trunc swap that
    //    measured +9% — see rule 1's note.) Pre-def reads are sound: t read
    //    before its tee gave 0.0 → guard picks wrap(trunc(0)) = 0; t′ gives
    //    its i32 default 0 — identical. Runs the round the shape is born,
    //    before merge ever sees the temps.
    // Rules 2 and 5 ride the same sweep: def kinds widen to the exact ring (with
    // or without one checked read), the checked read (`tee t
    // (if C cv(X) NaN)`) and the guarded const (`tee t (f64.const c)`), and a
    // temp whose EVERY touch is a def-cluster (no B/C uses) collapses each
    // cluster in place with no temp at all — each cluster's ne reads its own
    // tee (select evaluates arm→zero→cond; nested clusters complete inside the
    // outer arm before the outer tee lands), so pairing survives any nesting
    // and any number of defs. B/C uses still require exactly ONE def — with
    // several, which value flows to a use is a dataflow question this
    // syntactic pass doesn't answer.
    const sites = new Map()   // t → { defs: [{n,i,kind,…}], uses: [{n,i,C|trunc}], gets, tees }
    const entry = (t) => { let e = sites.get(t); if (!e) sites.set(t, e = { defs: [], uses: [], gets: 0, tees: 0 }); return e }
    const guardShape = (c) => {
      if (c[0] !== 'select' || c.length !== 4) return null
      const [, arm, zero, cond] = c
      if (!Array.isArray(arm) || arm[0] !== 'i32.wrap_i64' ||
          !Array.isArray(arm[1]) || arm[1][0] !== 'i64.trunc_sat_f64_s' || !Array.isArray(arm[1][1])) return null
      const z = getConst(zero)
      if (!z || z.value !== 0) return null
      if (!Array.isArray(cond) || cond[0] !== 'f64.ne' ||
          !Array.isArray(cond[1]) || cond[1][0] !== 'local.get') return null
      const C = constOf(cond[2])
      if (C === undefined) return null
      return { inner: arm[1][1], t: cond[1][1], C }
    }
    const sweep = (n) => {
      if (!Array.isArray(n)) return
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (!Array.isArray(c)) continue
        const g = guardShape(c)
        if (g) {
          const inner = g.inner
          if (inner[0] === 'local.tee' && inner[1] === g.t) {
            const V = inner[2], e = entry(g.t)
            const gc = f64ConstValue(g.C)
            const nonInt = gc !== undefined && !(Number.isFinite(gc) && Number.isInteger(gc))
            const rec2 = (d) => { e.defs.push(d); e.gets += 1; e.tees += 1; sweep(V) }
            if (Array.isArray(V) && isCv(V) && impossibleConvertCompare(V[0], g.C)) { rec2({ n, i, kind: 'cv', cv: V }); continue }
            const cr = checkedRead(V, true)
            if (cr && impossibleConvertCompare(cr.cvOp, g.C)) { rec2({ n, i, kind: 'read', cr }); continue }
            if (Array.isArray(V) && V[0] === 'f64.const' && gc !== undefined) {
              const v = f64ConstValue(V[1])
              if (v !== undefined) { e.defs.push({ n, i, kind: 'const', v, gc }); e.gets += 1; e.tees += 1; continue }
            }
            if (nonInt) {
              const st = { n: 0 }, tree = ring1(V, st)
              if (tree) { rec2({ n, i, kind: 'ring', C: st.read?.C, pre: st.read?.pre, tree }); continue }
            }
            // unmatched guarded tee: keep the cluster, but ACCOUNT for it — its
            // ne reads its own tee, so sibling clusters stay independently
            // collapsible (per-cluster pairing survives; only stray reads of t
            // outside any cluster block the temp).
            rec2({ n, i, kind: null })
            continue
          }
          if (inner[0] === 'local.get' && inner[1] === g.t) {
            const e = entry(g.t)
            e.uses.push({ n, i, C: g.C })
            e.gets += 2
            continue
          }
        }
        if ((c[0] === 'i32.trunc_sat_f64_s' || c[0] === 'i32.trunc_sat_f64_u') && c.length === 2 &&
            Array.isArray(c[1]) && c[1][0] === 'local.get' && typeof c[1][1] === 'string') {
          const e = entry(c[1][1])
          e.uses.push({ n, i, trunc: c[0] })
          e.gets += 1
          continue
        }
        sweep(c)
      }
    }
    sweep(fn)
    const newLocals = []
    for (const [t, e] of sites) {
      if (!e.defs.length || paramSet().has(t)) continue
      counts ??= tallyLocals(fn, new Map(), 1)
      const u = counts.get(t)
      if (!u || (u.sets || 0) !== 0 || u.gets !== e.gets) continue
      if (!e.uses.length) {
        // self-contained: every GET of t is a cluster ne, each reading its own
        // tee (select evaluates arm→zero→cond) — collapse the recognized
        // clusters, keep the rest. Stray TEES elsewhere are harmless: a tee is
        // a write consumed in place; only an unaccounted get could observe a
        // cluster's value, and the gets gate excludes that.
        for (const d of e.defs)
          if (d.kind) d.n[d.i] = d.kind === 'cv' ? d.cv[1]
            : d.kind === 'read' ? asI32If(d.cr)
            : d.kind === 'ring' ? (d.C ? asI32If({ C: d.C, X: d.tree, pre: d.pre }) : d.tree)
            : ['i32.const', d.v !== d.gc ? constToI32(d.v) : 0]
        continue
      }
      // B/C uses read the def's VALUE across sites — the strict whole-temp
      // discipline stands: one recognized def, every tee accounted.
      if (u.tees !== e.tees || e.defs.length !== 1 || (e.defs[0].kind !== 'cv' && e.defs[0].kind !== 'read')) continue
      const d = e.defs[0]
      const cvOp = d.kind === 'cv' ? d.cv[0] : d.cr.cvOp
      const truncOk = cvOp === 'f64.convert_i32_u' ? 'i32.trunc_sat_f64_u' : 'i32.trunc_sat_f64_s'
      if (e.uses.some(x => (x.trunc && x.trunc !== truncOk) ||
          (x.C !== undefined && !impossibleConvertCompare(cvOp, x.C)))) continue
      const tI = `$__ig${uid++}`
      newLocals.push(['local', tI, 'i32'])
      d.n[d.i] = ['local.tee', tI, d.kind === 'cv' ? d.cv[1] : asI32If(d.cr)]
      for (const x of e.uses) x.n[x.i] = ['local.get', tI]
    }
    if (newLocals.length) {
      // splice AFTER the rewrites — recorded sites may index into fn itself
      let at = 1
      for (let i = 1; i < fn.length; i++) {
        const d = fn[i]
        if (!Array.isArray(d)) { if (typeof d === 'string' && d[0] === '$') at = i + 1; continue }
        if (d[0] === 'param' || d[0] === 'local' || d[0] === 'result' || d[0] === 'export' || d[0] === 'type') at = i + 1
      }
      fn.splice(at, 0, ...newLocals)
    }
  })
  return ast
}

/** Select-clamped checked read → predicted-branch if-form. The branch-free
 *  form a NaN-box producer emits so SIMD lifts can consume loop bodies:
 *    (select
 *      (T.load (i32.add BASE (i32.shl (select (get $bi) (i32.const 0) (get $bn)) S)))
 *      UNDEF
 *      (local.get $bn))
 *  — the address CLAMPS to 0 out of range and the outer select discards the
 *  loaded junk. Where a vector lift consumed the loop this shape is gone by
 *  now; every SURVIVING cluster is an un-vectorized site paying ~6 extra ops
 *  ON THE ADDRESS DEPENDENCY CHAIN per access (split-radix FFT inner loops:
 *  40+ sites). The if-form
 *    (if (result T) (local.get $bn) (then (T.load (i32.add BASE (shl (get $bi) S)))) (else UNDEF))
 *  costs one predicted branch (in-bounds always taken in real loops) and
 *  shortens the address chain — the exact trade select-clamp made for the
 *  lift, unwound where no lift happened. Exact: in-branch $bi < len so the
 *  clamp is the identity; the OOB path skips a discarded in-memory load
 *  (base+0 — valid, effect-free) and yields UNDEF either way.
 *  Opt-in (speed profile): on hot predicted loops branchy beats branch-free,
 *  but that is a THROUGHPUT judgement the size tiers never asked for. */
const unclamp = (ast) => {
  walkN(ast, (fn) => {
    if (!Array.isArray(fn) || fn[0] !== 'func') return
    const rec = (n) => {
      if (!Array.isArray(n)) return
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (!Array.isArray(c)) continue
        rec(c)
        if (c[0] !== 'select' || c.length !== 4) continue
        const [, loadN, undefN, cond] = c
        if (!Array.isArray(cond) || cond[0] !== 'local.get') continue
        const bn = cond[1]
        // the value arm is the load itself, or an int-element read materialized
        // as f64 — `f64.convert_i32_*(load)` (the interpreter/register-file
        // shape); the convert rides into the then-arm, which leaves EXACTLY the
        // if-form checked read intguard rule 5 collapses under a ToInt32 guard
        let cvW = null, ld = loadN
        if (Array.isArray(loadN) && (loadN[0] === 'f64.convert_i32_s' || loadN[0] === 'f64.convert_i32_u') && loadN.length === 2) {
          cvW = loadN[0]; ld = loadN[1]
        }
        if (!Array.isArray(ld) || !/\.load/.test(ld[0])) continue
        // else-arm must be effect-free (const or global read)
        if (!(Array.isArray(undefN) && (undefN[0].endsWith('.const') || undefN[0] === 'global.get'))) continue
        // address: BASE + (clampSel << S) | BASE + clampSel, either operand order,
        // optional offset= memarg on the load
        const ai = typeof ld[1] === 'string' && ld[1].startsWith('offset=') ? 2 : 1
        if (ld.length !== ai + 1) continue
        const addr = ld[ai]
        if (!Array.isArray(addr) || addr[0] !== 'i32.add' || addr.length !== 3) continue
        // the clamp's guard slot: the bound read back (`local.get $bn`), or the
        // DEFINING tee itself (`local.tee $bn (i32.lt_u …)` — first evaluation
        // of the bound, len tee and all). A tee moves into the if condition:
        // the index and preceding base evaluate BEFORE that tee in the select
        // form. Their reads must survive its writes (including slot reuse).
        // Any shared inner tees
        // (`$o` = the element count reused by the arm's store guard) keep
        // defining for their later readers.
        let teeCond = null
        const isClamp = (s) => Array.isArray(s) && s[0] === 'select' && s.length === 4 &&
          Array.isArray(s[1]) && s[1][0] === 'local.get' &&
          getConst(s[2])?.value === 0 &&
          Array.isArray(s[3]) && (
            (s[3][0] === 'local.get' && s[3][1] === bn) ||
            (s[3][0] === 'local.tee' && s[3][1] === bn && (teeCond = s[3], true)))
        const unwrap = (x) => {
          if (isClamp(x)) return ['local.get', x[1][1]]
          if (Array.isArray(x) && x[0] === 'i32.shl' && x.length === 3 && isPure(x[2]) && !hasTrap(x[2]) && isClamp(x[1])) return ['i32.shl', ['local.get', x[1][1][1]], x[2]]
          return null
        }
        for (const k of [1, 2]) {
          teeCond = null
          const u = unwrap(addr[k])
          if (!u) continue
          const base = addr[3 - k]
          if (!isPure(base) || hasTrap(base)) continue
          if (teeCond && readsChangedBy(k === 2 ? ['block', base, u] : u, teeCond)) continue
          const newAddr = ['i32.add', k === 1 ? u : addr[1], k === 1 ? addr[2] : u]
          const newLoad = ai === 2 ? [ld[0], ld[1], newAddr] : [ld[0], newAddr]
          const ty = cvW ? 'f64' : ld[0].slice(0, 3) === 'v12' ? 'v128' : ld[0].slice(0, 3)
          n[i] = ['if', ['result', ty], teeCond ?? cond,
            ['then', cvW ? [cvW, newLoad] : newLoad], ['else', undefN]]
          break
        }
      }
    }
    rec(fn)
  })
  return ast
}

/** Branchless dispatch: a small DENSE br_table whose arms are cheap speculable
 *  values br'ing one shared exit lowers to a select TREE — every arm computes,
 *  bit-tests on the index pick one. An unpredictable index costs a mispredict
 *  (~15–20 cycles) per br_table hit; N tiny arms + ceil(log2 N) select levels
 *  run branch-free in less (arm latencies overlap on a superscalar core). The
 *  matched shape is the ladder devirt-style dispatchers emit:
 *    (block $out (result T) …pre
 *      (block $dflt (block $lN-1 … (block $l0 (br_table $l0 … $lN-1 $dflt IDX))
 *        (br $out V0)) … (br $out VN-1))
 *      GENERIC)
 *  Gates: 4 ≤ N ≤ 8 and dense (the br_table's labels are exactly the chain, in
 *  order, once each); every arm speculable — pure never-trapping ops (sat-truncs
 *  yes; div/rem/memory/calls/control no; a local.tee only when every use of the
 *  teed name lives inside that same arm); per-arm token cap. GENERIC stays
 *  behind the one in-range branch — always taken for real streams, so predicted.
 *  Holes, impure arms, or oversized arms keep the br_table. */
const SELTREE_OK = /^(i32|i64|f64|f32)\.(const|add|sub|mul|min|max|abs|neg|sqrt|ceil|floor|nearest|copysign|and|or|xor|shl|shr_[su]|rotl|rotr|eqz|eq|ne|[lg][te](_[su])?|clz|ctz|popcnt|extend(8|16|32)_s|extend_i32_[su]|wrap_i64|convert_i32_[su]|convert_i64_[su]|trunc_sat_f(32|64)_[su]|reinterpret_(i32|i64|f32|f64)|promote_f32|demote_f64)$/
/**
 * Dense if/else-if chain over ONE i32 scrutinee → br_table — the C-compiler
 * switch lowering. An interpreter's dispatch (`if (op==0) … else if (op==1) …`)
 * pays a chained mispredict per step where a jump table pays one indirect
 * branch; native compilers make exactly this transform for a handful of dense
 * arms, and it is where C's bytecode-VM advantage lives. Matches
 *   (if [(result T)] (i32.eq S (i32.const K)) (then …) (else (if … (else D))))
 * where S is the SAME `local.get` at every level (re-evaluated once by the
 * table — pure), the Ks are distinct and dense (span ≤ 2× count, holes route
 * to default), the chain is ≥ CHAIN_MIN arms, and every level agrees on the
 * result shape (all void, or all one (result T) with a default arm). Rewrites
 * to nested blocks + one br_table; a result chain brs each arm's value out.
 * Arms keep their bodies verbatim, so brs/returns inside them stay valid
 * (labels are only ADDED around, never renamed).
 *
 * COST GATE — light arms keep the chain. The table's one indirect branch
 * mispredicts (~15-20 cy) on every unpredictable hit, where the compare chain
 * pays only ~min(p,1-p) per level visited — each level of an N-way chain is a
 * (N-1)/N-biased, individually predictable branch. When every arm is a TINY
 * value-yield (loads/ALU only — the tagged-union record-dispatch shape), the
 * branch IS the whole cost and the chain wins on shuffled streams (measured
 * 3.6× on an 8-way shape-polymorphic reader). Arms that do real work — stores,
 * calls, nested control — amortize the indirect branch, and their streams
 * (interpreter loops) correlate enough for the BTB, so the table keeps its
 * bytecode-VM win.
 */
/**
 * The first number free in `fn` for a name `prefix<number>…`: one past the largest any of its names carries, `from`
 * where none does. A pass that makes names numbers them by this, so a function's text after it is a matter of the
 * function alone: a counter of the whole compile numbered each by the functions before it, and the same function
 * came out of two modules under two spellings.
 */
const freshIn = (fn, prefix, from = 0) => {
  let next = from
  const at = prefix.length
  // (walkN hands over the nodes alone: a name is a string among a node's operands)
  walkN(fn, (n) => {
    if (!Array.isArray(n)) return
    for (let k = 1; k < n.length; k++) {
      const x = n[k]
      if (typeof x !== 'string' || x.length <= at || !x.startsWith(prefix)) continue
      let v = 0, i = at
      for (; i < x.length; i++) { const d = x.charCodeAt(i) - 48; if (d < 0 || d > 9) break; v = v * 10 + d }
      if (i > at && v >= next) next = v + 1
    }
  })
  return next
}

const CHAIN_MIN = 5
const LIGHT_ARM_CAP = 48
const hasLoadNode = (x) => Array.isArray(x) &&
  ((typeof x[0] === 'string' && x[0].includes('.load')) || x.slice(1).some(hasLoadNode))
const armLight = (body) => {
  let n = 0
  const walk = (x) => {
    if (!Array.isArray(x)) return true
    const o = x[0]
    if (typeof o === 'string' && (o === 'call' || o === 'call_indirect' || o === 'loop' || o === 'if' ||
      o === 'br_table' || o.includes('.store') || o.startsWith('memory.'))) return false
    if (++n > LIGHT_ARM_CAP) return false
    for (let i = 1; i < x.length; i++) if (!walk(x[i])) return false
    return true
  }
  return body.every(walk)
}
const chainTable = (ast) => {
  const scrutOf = (c) => {
    if (!Array.isArray(c)) return null
    const name = (x) => Array.isArray(x) && x[0] === 'local.get' && typeof x[1] === 'string' ? x[1] : null
    if (c[0] === 'i32.eqz' && c.length === 2) {
      const s = name(c[1])
      return s == null ? null : { s, k: 0 }
    }
    if (c[0] !== 'i32.eq' || c.length !== 3) return null
    const [, a, b] = c
    const k = (x) => Array.isArray(x) && x[0] === 'i32.const' && Number.isInteger(+x[1]) ? +x[1] : null
    const na = name(a), kb = k(b)
    if (na != null && kb != null) return { s: na, k: kb }
    const nb = name(b), ka = k(a)
    if (nb != null && ka != null) return { s: nb, k: ka }
    return null
  }
  // (a chain's labels are numbered within its function: each of the module's, or the node handed in)
  const scan = (fn) => { let next = -1; walkN(fn, (n, parent, idx) => {
    if (!parent || !Array.isArray(n) || n[0] !== 'if') return
    const arms = []
    let scrut = null, resT = void 0, node = n, dflt = null
    while (true) {
      let j = 1, rT = null
      if (Array.isArray(node[j]) && node[j][0] === 'result') {
        if (node[j].length !== 2) return            // multivalue — out of scope
        rT = node[j][1]; j++
      }
      const cond = node[j]
      const thn = node.find(c => Array.isArray(c) && c[0] === 'then')
      const els = node.find(c => Array.isArray(c) && c[0] === 'else')
      const m = scrutOf(cond)
      if (!m || !thn) break
      if (scrut == null) scrut = m.s
      else if (scrut !== m.s) break
      if (resT === void 0) resT = rT
      else if (resT !== rT) break
      arms.push({ k: m.k, body: thn.slice(1) })
      if (els && els.length === 2 && Array.isArray(els[1]) && els[1][0] === 'if') { node = els[1]; continue }
      dflt = els ? els.slice(1) : null
      break
    }
    if (arms.length < CHAIN_MIN) return
    // Cost gate (doc above): all arms light AND some arm loads memory ⇒ keep
    // the chain. A loading arm is unspeculable, so seltree could never lower
    // the table branch-free — it would stay an indirect branch eating a
    // mispredict per unpredictable hit, where the biased chain wins. All-pure
    // light arms fall THROUGH to the table: seltree (its dual, same profile)
    // then lowers it to the branchless select tree — the best form.
    if (arms.every(a => armLight(a.body)) && (!dflt || armLight(dflt)) &&
        (arms.some(a => a.body.some(hasLoadNode)) || (dflt && dflt.some(hasLoadNode)))) return
    if (resT != null && !dflt) return               // a value chain needs a default value
    const ks = arms.map(a => a.k)
    if (new Set(ks).size !== ks.length) return
    const L = Math.min(...ks), H = Math.max(...ks)
    if (H - L + 1 > arms.length * 2) return         // too sparse — the table pays holes
    if (next < 0) next = freshIn(fn, '$__ct')
    const id = next++
    const end = `$__ct${id}e`, dLab = `$__ct${id}d`
    const armLab = arms.map((_, i) => `$__ct${id}_${i}`)
    const byK = new Map(arms.map((a, i) => [a.k, i]))
    const vec = []
    for (let v = L; v <= H; v++) vec.push(byK.has(v) ? armLab[byK.get(v)] : (dflt ? dLab : end))
    const idxE = L === 0 ? ['local.get', scrut] : ['i32.sub', ['local.get', scrut], ['i32.const', L]]
    // guard below-range: br_table clamps ONLY the high side (u≥len → default);
    // L>0 makes negatives huge-unsigned → default too, so the sub is safe
    let core = ['block', armLab[0], ['br_table', ...vec, dflt ? dLab : end, idxE]]
    const armOut = (body) => resT != null
      ? [...body.slice(0, -1), ['br', end, body[body.length - 1]]]
      : [...body, ['br', end]]
    for (let i = 0; i < arms.length; i++) {
      const wrap = i + 1 < arms.length ? ['block', armLab[i + 1]] : (dflt ? ['block', dLab] : null)
      if (wrap) { wrap.push(core, ...armOut(arms[i].body)); core = wrap }
      else core = ['block', end, core, ...armOut(arms[i].body)]   // void, no default: last arm falls out
    }
    parent[idx] = dflt
      ? (resT != null
        ? ['block', end, ['result', resT], core, ...dflt]
        : ['block', end, core, ...dflt])
      : core
  }) }
  if (Array.isArray(ast) && ast[0] === 'module') { for (const n of ast) if (Array.isArray(n) && n[0] === 'func') scan(n) }
  else scan(ast)
  return ast
}

/** Partially unroll ×2 a large, branch-heavy canonical bottom-tested loop.
 *
 * Input shape (the normal structured lowering of a for/while loop):
 *   (block $break (loop $again BODY (br_if $again COND)))
 * becomes:
 *   (block $break (loop $again BODY (br_if $break (i32.eqz COND))
 *                              BODY (br_if $again COND)))
 * The first guard is the original iteration test negated, so odd trip counts,
 * condition side effects and traps preserve order exactly. Restrict to a loop
 * that is last in its break block and whose body has no nested labels/control
 * transfers; duplicating named label scopes or continue/break targets would
 * require alpha-renaming. The ≥4-if / large-bound gates target scalar codecs
 * and state machines where two independent iterations overlap branch latency,
 * while leaving compact/predictable loops alone. Runs once after inlining. */
const unroll2 = (ast) => {
  const nodeCount = n => !Array.isArray(n) ? 1 : 1 + n.slice(1).reduce((s, x) => s + nodeCount(x), 0)
  const hasUnsafeControl = n => {
    if (!Array.isArray(n)) return false
    const op = n[0]
    if (op === 'block' || op === 'loop' || op === 'br' || op === 'br_if' ||
        op === 'return' || op === 'return_call' || op === 'return_call_indirect' ||
        op === 'unreachable' || op === 'throw' || op === 'try' || op === 'try_table') return true
    for (let i = 1; i < n.length; i++) if (hasUnsafeControl(n[i])) return true
    return false
  }
  const ifCount = n => {
    if (!Array.isArray(n)) return 0
    let c = n[0] === 'if' ? 1 : 0
    for (let i = 1; i < n.length; i++) c += ifCount(n[i])
    return c
  }
  const largeBound = n => {
    if (!Array.isArray(n)) return false
    if (n[0] === 'i32.const' && Number.isInteger(+n[1]) && Math.abs(+n[1]) >= 128) return true
    for (let i = 1; i < n.length; i++) if (largeBound(n[i])) return true
    return false
  }
  const rec = n => {
    if (!Array.isArray(n)) return
    for (let i = 1; i < n.length; i++) rec(n[i])
    if (n[0] !== 'block' || typeof n[1] !== 'string') return
    const lp = n[n.length - 1]
    if (!Array.isArray(lp) || lp[0] !== 'loop' || typeof lp[1] !== 'string' || lp.length < 4) return
    const tail = lp[lp.length - 1]
    if (!Array.isArray(tail) || tail[0] !== 'br_if' || tail[1] !== lp[1] || !largeBound(tail[2])) return
    const body = lp.slice(2, -1)
    if (body.some(hasUnsafeControl) || body.reduce((s, x) => s + ifCount(x), 0) < 4 ||
        body.reduce((s, x) => s + nodeCount(x), 0) > 1200) return
    lp.splice(2, lp.length - 2,
      ...body,
      ['br_if', n[1], ['i32.eqz', clone(tail[2])]],
      ...body.map(clone),
      tail)
  }
  rec(ast)
  return ast
}

// Whether evaluating straight-line `n` writes local `t` before it reads it (or never reads it):
// operands evaluate before their instruction, left to right.
const writesBeforeReads = (n, t) => {
  let seen = 0   // 1: written first, -1: read first
  const walk = (x) => {
    if (!Array.isArray(x) || seen) return
    for (let i = 1; i < x.length; i++) walk(x[i])
    if (seen || x[1] !== t) return
    if (x[0] === 'local.get') seen = -1
    else if (x[0] === 'local.tee' || x[0] === 'local.set') seen = 1
  }
  walk(n)
  return seen !== -1
}

const seltree = (ast) => {
  let uid = 0
  walkN(ast, (fn) => {
    if (!Array.isArray(fn) || fn[0] !== 'func') return
    let fnCounts = null
    const speculable = (n, teed) => {
      // immediates (const values incl. NaN-as-null, names, memarg strings) are data,
      // not instructions — the ladder matcher only ever feeds nested (folded) arms
      if (!Array.isArray(n)) return true
      const op = n[0]
      if (op === 'local.get') return typeof n[1] === 'string'
      if (op === 'local.tee' || op === 'local.set') {
        if (typeof n[1] !== 'string') return false
        teed.add(n[1])                       // written unconditionally once speculated — locality-gated below
        return speculable(n[2], teed)
      }
      if (op === 'drop') return n.length === 2 && speculable(n[1], teed)
      if (op === 'block') {
        // label-less value block only — a label could be a br target from inside
        if (!Array.isArray(n[1]) || n[1][0] !== 'result') return false
        for (let i = 2; i < n.length; i++) if (!speculable(n[i], teed)) return false
        return true
      }
      if (op === 'select') return n.length === 4 && n.slice(1).every(c => speculable(c, teed))
      if (typeof op !== 'string' || !SELTREE_OK.test(op)) return false
      for (let i = 1; i < n.length; i++) if (!speculable(n[i], teed)) return false
      return true
    }
    const rec = (b) => {
      if (!Array.isArray(b)) return
      for (let i = 1; i < b.length; i++) rec(b[i])
      if (b[0] !== 'block' || typeof b[1] !== 'string' || !Array.isArray(b[2]) || b[2][0] !== 'result' || b.length < 5) return
      const out = b[1], T = b[2][1]
      const ladder = b[b.length - 2], generic = b[b.length - 1]
      // unwind the ladder outside-in: labels [dflt, lN-1 … l1], arms [VN-1 … V0]
      const labels = [], arms = []
      let cur = ladder
      while (Array.isArray(cur) && cur[0] === 'block' && typeof cur[1] === 'string' && cur.length === 4 &&
             Array.isArray(cur[3]) && cur[3][0] === 'br' && cur[3][1] === out && cur[3].length === 3) {
        labels.push(cur[1]); arms.push(cur[3][2]); cur = cur[2]
      }
      if (!Array.isArray(cur) || cur[0] !== 'block' || typeof cur[1] !== 'string' ||
          cur.length !== 3 || !Array.isArray(cur[2]) || cur[2][0] !== 'br_table') return
      const N = arms.length
      if (N < 4 || N > 8) return
      arms.reverse()
      const dfltLabel = labels[0]
      const armLabels = [cur[1], ...labels.slice(1).reverse()]
      const bt = cur[2], idx = bt[bt.length - 1], btLabels = bt.slice(1, -1)
      if (!Array.isArray(idx) || btLabels.length !== N + 1 || btLabels[N] !== dfltLabel) return
      for (let k = 0; k < N; k++) if (btLabels[k] !== armLabels[k]) return   // dense, in order, no holes
      // idx needs NO speculation gate: it evaluated unconditionally before the
      // br_table and still does (teed once as the in-range cond) — any expression,
      // loads included, keeps its exact original evaluation.
      const owners = new Map()   // local an arm writes → the arms writing it
      for (const arm of arms) {
        const teed = new Set()
        if (!speculable(arm, teed) || count(arm) > 96) return
        for (const t of teed) (owners.get(t) ?? owners.set(t, []).get(t)).push(arm)
      }
      // Every touch of a local an arm writes lies in the arms. Arms sharing one
      // (a value numbered alike on exclusive paths) must each write it before
      // reading it: speculating the others then clobbers nothing a reader sees.
      const armCounts = arms.map(arm => tallyLocals(arm, new Map(), 1))
      for (const t of owners.keys()) {
        fnCounts ??= tallyLocals(fn, new Map(), 1)
        const u = fnCounts.get(t)
        let gets = 0, tees = 0, sets = 0, touching = 0
        for (const c of armCounts) { const a = c.get(t); if (a) { touching++; gets += a.gets; tees += a.tees; sets += a.sets || 0 } }
        if (!u || u.gets !== gets || u.tees !== tees || (u.sets || 0) !== sets) return
        if (touching > 1 && !arms.every(arm => writesBeforeReads(arm, t))) return
      }
      const st = `$__st${uid++}`
      let declEnd = 1
      for (let i = 1; i < fn.length; i++) {
        const c = fn[i]
        if (!Array.isArray(c)) { if (typeof c === 'string' && c[0] === '$') declEnd = i + 1; continue }
        if (c[0] === 'param' || c[0] === 'local' || c[0] === 'result' || c[0] === 'export' || c[0] === 'type') declEnd = i + 1
      }
      fn.splice(declEnd, 0, ['local', st, 'i32'])
      const bits = N > 4 ? 3 : 2   // ceil(log2 N) for the gated 4…8 range
      const tree = (bit, base) => bit < 0
        ? (base < N ? arms[base] : clone(arms[N - 1]))
        : ['select', tree(bit - 1, base | (1 << bit)), tree(bit - 1, base), ['i32.and', ['local.get', st], ['i32.const', 1 << bit]]]
      b.length -= 2
      b.push(['if', ['result', T],
        ['i32.lt_u', ['local.tee', st, idx], ['i32.const', N]],
        ['then', tree(bits - 1, 0)],
        ['else', generic]])
    }
    rec(fn)
  })
  return ast
}

// ==================== GUARD-AWARE TAG REFINEMENT ====================

/**
 * Fold NaN-box tag reads under dominating tag guards (jz-domain knowledge).
 *
 * jz reads a value's 4-bit NaN-box tag in three equivalent forms:
 *   A. (i32.and (i32.wrap_i64 (i64.shr_u PTR (i64.const 47))) (i32.const 15))
 *   B. (i32.wrap_i64 (i64.and (i64.shr_u PTR (i64.const 47)) (i64.const 15)))
 *   C. (call $__ptr_type PTR)
 * where PTR is (i64.reinterpret_f64 (local.get $X)) or an i64 local copy of it.
 *
 * After `inlineOnce` splices a generic helper (e.g. $__len's 5-way tag
 * dispatch) into an arm already guarded by `tag(X) == K`, the recomputed tag
 * is a known constant — but no structural pass can see it: forms A and B
 * differ shape-wise, and the value flows through reinterpret/copy locals.
 * This pass tracks tag-of-X facts through if-arms and folds tag reads to
 * constants; the regular fold/branch/vacuum passes then delete the dead
 * dispatch arms. This is the single biggest source of wasm-opt's remaining
 * slack on jz output (~10% on typed-array modules).
 *
 * Soundness model — facts and aliases are keyed by the f64 SOURCE local $X
 * (tags live in the value's bits, so only local writes can invalidate, never
 * calls/stores):
 *   - any local.set/tee of $X kills its fact and every alias derived from it
 *   - leaving a block kills facts/aliases for locals written inside it
 *     (a br may have skipped the write)
 *   - entering a loop kills facts for locals written anywhere in it
 *     (the back edge re-enters after the write)
 *   - then/else facts are layered over a snapshot and restored on exit;
 *     writes inside either arm kill outer facts afterward
 *   - within straight-line code, sequential registration is exact: wasm has
 *     no goto, so execution between branch points is linear
 */
const guardRefine = (ast) => {
  if (!Array.isArray(ast)) return ast
  // (a function handed in, as the rounds hand one, or each of a module's)
  if (ast[0] === 'func') { refineGuards(ast); foldStrProbes(ast); return ast }
  for (const node of ast) if (Array.isArray(node) && node[0] === 'func') { refineGuards(node); foldStrProbes(node) }
  return ast
}

// jz NaN-box contract: `__is_str_key(reinterpret_f64(V))` asks "is V an SSO/heap
// string box?" — a value produced by f64.convert_i32_* or a finite (non-NaN)
// numeric const is a plain number, never a box: statically 0. This is what lets
// an inlined polymorphic `+` arm drop its cold string-concat branch once the
// caller proved the args int (devirt's i32 spills).
const foldStrProbes = (fn) => {
  const numericF64 = (n) => {
    if (!Array.isArray(n)) return false
    if (n[0] === 'local.tee') return numericF64(n[2])   // tee passes the value through
    if (n[0] === 'f64.convert_i32_s' || n[0] === 'f64.convert_i32_u') return true
    if (n[0] === 'f64.const') {
      const v = f64ConstValue(n[1])
      return typeof v === 'number' && Number.isFinite(v)
    }
    return false
  }
  const foldableProbe = (n) => Array.isArray(n) && n[0] === 'call' && n[1] === '$__is_str_key' &&
    Array.isArray(n[2]) && n[2][0] === 'i64.reinterpret_f64' && numericF64(n[2][1])
  // collect the reinterpret operands of an or-tree made ONLY of foldable probes
  const probeOps = (n, out) => {
    if (foldableProbe(n)) { out.push(n[2]); return true }
    if (Array.isArray(n) && n[0] === 'i32.or' && n.length === 3) return probeOps(n[1], out) && probeOps(n[2], out)
    return false
  }
  const rec = (n) => {
    if (!Array.isArray(n)) return
    for (let i = 1; i < n.length; i++) {
      let c = n[i]
      if (!Array.isArray(c)) continue
      // Whole polymorphic dispatch — matched PRE-order, before the per-probe
      // fallback below turns the cond's calls into effect-blocks the or/if can
      // never const-fold through: `if (is_str(a) || is_str(b)) STRING-arm else
      // NUMERIC-arm` with every probe statically 0 → the numeric arm, with the
      // probes' operand tees (live defs the arm reads back) preserved as drops.
      if (c[0] === 'if') {
        const ops = []
        const { cond, thenBranch, elseBranch } = parseIf(c)
        const resultDecl = c.find(x => Array.isArray(x) && x[0] === 'result')
        if (cond && thenBranch && elseBranch && resultDecl && probeOps(cond, ops)) {
          const elseVal = elseBranch.length === 2 ? elseBranch[1] : ['block', resultDecl, ...elseBranch.slice(1)]
          const drops = ops.filter(o => !isDiscardable(o)).map(o => ['drop', o])
          c = n[i] = drops.length ? ['block', resultDecl, ...drops, elseVal] : elseVal
          if (!Array.isArray(c)) continue
        }
      }
      rec(c)
      // NO standalone-probe fold: a half-folded cond (one probe an effect-block,
      // one a call — narrowing may qualify the second only a round later) is a
      // shape the if-match above can never reclaim. Untouched probes stay pristine
      // for whichever LATER round can fold the whole dispatch.
    }
  }
  rec(fn)
}

const EMPTY_SET = new Set()

const refineGuards = (fn) => {
  const ptrAlias = new Map()  // i64 local → f64 source local (reinterpret copy)
  const tagAlias = new Map()  // i32 local → f64 source local (holds tag(X))
  const eqFact = new Map()    // f64 local → known tag K
  const neFact = new Map()    // f64 local → Set of excluded tags

  const intVal = (n) => {
    if (!Array.isArray(n) || n.length !== 2 || (n[0] !== 'i32.const' && n[0] !== 'i64.const')) return null
    const v = typeof n[1] === 'string' ? Number(n[1].replaceAll('_', '')) : Number(n[1])
    return Number.isFinite(v) ? v : null
  }
  const i32Val = (n) => Array.isArray(n) && n[0] === 'i32.const' ? intVal(n) : null

  // PTR node → f64 source local, or null.
  const ptrSrc = (n) => {
    if (!Array.isArray(n)) return null
    if (n[0] === 'i64.reinterpret_f64' && Array.isArray(n[1]) && n[1][0] === 'local.get' && typeof n[1][1] === 'string') return n[1][1]
    if (n[0] === 'local.get' && typeof n[1] === 'string') return ptrAlias.get(n[1]) ?? null
    return null
  }
  // tag-of-X node (forms A/B/C or a tag-alias local read) → X, or null.
  const tagSrc = (n) => {
    if (!Array.isArray(n)) return null
    const op = n[0]
    if (op === 'local.get' && typeof n[1] === 'string') return tagAlias.get(n[1]) ?? null
    if (op === 'call' && n[1] === '$__ptr_type' && n.length === 3) return ptrSrc(n[2])
    const shifted = (m) => Array.isArray(m) && m[0] === 'i64.shr_u' && intVal(m[2]) === 47 ? ptrSrc(m[1]) : null
    if (op === 'i32.and' && n.length === 3) {  // form A (mask either side)
      const [a, b] = i32Val(n[2]) === 15 ? [n[1], null] : i32Val(n[1]) === 15 ? [n[2], null] : [null, null]
      if (a && Array.isArray(a) && a[0] === 'i32.wrap_i64') return shifted(a[1])
    }
    if (op === 'i32.wrap_i64' && Array.isArray(n[1]) && n[1][0] === 'i64.and') {  // form B
      const m = n[1]
      if (intVal(m[2]) === 15) return shifted(m[1])
      if (intVal(m[1]) === 15) return shifted(m[2])
    }
    return null
  }

  const killLocal = (name) => {
    ptrAlias.delete(name); tagAlias.delete(name); eqFact.delete(name); neFact.delete(name)
    for (const [p, x] of ptrAlias) if (x === name) ptrAlias.delete(p)
    for (const [t, x] of tagAlias) if (x === name) tagAlias.delete(t)
  }
  // Write-sets are queried per if/loop/block; memoize bottom-up so each node is
  // visited once per function, not once per enclosing construct. Keyed by node
  // identity — sound because walkSeq only ever *replaces* whole subtrees
  // (parent[idx] = const), never adds writes to an existing one.
  const writesMemo = new Map()
  const writesOf = (n) => {
    if (!Array.isArray(n)) return EMPTY_SET
    let s = writesMemo.get(n)
    if (s) return s
    s = new Set()
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string') s.add(n[1])
    for (let i = 1; i < n.length; i++) for (const w of writesOf(n[i])) s.add(w)
    writesMemo.set(n, s)
    return s
  }
  const snap = () => [new Map(eqFact), new Map([...neFact].map(([k, s]) => [k, new Set(s)])), new Map(ptrAlias), new Map(tagAlias)]
  const reset = (m, src) => { m.clear(); for (const [k, v] of src) m.set(k, v) }
  // restore must hand out FRESH copies of neFact's inner Sets: the live map's
  // sets are mutated in place by addFacts, so aliasing the snapshot's sets in
  // would let an arm's fact mutate the snapshot itself — the SECOND restore of
  // the same snapshot then resurrects the arm-local fact past the join, and a
  // sibling's tag compare folds on a fact that only held inside one arm
  // (miscompile: an array receiver's tag==ARRAY folded to false because an
  // UNRELATED else-arm had recorded ne{ARRAY} into the aliased set).
  const restore = ([e, n, p, t]) => {
    reset(eqFact, e)
    neFact.clear(); for (const [k, s] of n) neFact.set(k, new Set(s))
    reset(ptrAlias, p); reset(tagAlias, t)
  }

  // Facts implied by `cond` being truthy (sense=true) / falsy (sense=false).
  const condFacts = (cond, sense, out) => {
    if (!Array.isArray(cond)) return out
    const op = cond[0]
    if (op === 'i32.eqz') return condFacts(cond[1], !sense, out)
    if (op === 'i32.and' && sense && cond.length === 3) { condFacts(cond[1], true, out); condFacts(cond[2], true, out); return out }
    if (op === 'i32.or' && !sense && cond.length === 3) { condFacts(cond[1], false, out); condFacts(cond[2], false, out); return out }
    if ((op === 'i32.eq' || op === 'i32.ne') && cond.length === 3) {
      let x = tagSrc(cond[1]), k = i32Val(cond[2])
      if (x == null || k == null) { x = tagSrc(cond[2]); k = i32Val(cond[1]) }
      if (x != null && k != null) out.push({ x, k, eq: (op === 'i32.eq') === sense })
      return out
    }
    const x = tagSrc(cond)  // bare tag as condition: truthy ⇒ tag≠0, falsy ⇒ tag==0
    if (x != null) out.push({ x, k: 0, eq: !sense })
    return out
  }
  const addFacts = (fs) => {
    for (const { x, k, eq } of fs) {
      if (eq) eqFact.set(x, k)
      else { let s = neFact.get(x); if (!s) neFact.set(x, s = new Set()); s.add(k) }
    }
  }

  const walkSeq = (node, parent, idx) => {
    if (!Array.isArray(node)) return
    const op = node[0]

    if (op === 'local.set' || op === 'local.tee') {
      if (Array.isArray(node[2])) walkSeq(node[2], node, 2)
      const name = node[1]
      if (typeof name !== 'string') return
      killLocal(name)
      const v = node[2]
      if (Array.isArray(v)) {
        if (v[0] === 'i64.reinterpret_f64' && Array.isArray(v[1]) && v[1][0] === 'local.get' && typeof v[1][1] === 'string') ptrAlias.set(name, v[1][1])
        else if (v[0] === 'local.get' && typeof v[1] === 'string' && ptrAlias.has(v[1])) ptrAlias.set(name, ptrAlias.get(v[1]))
        else { const tx = tagSrc(v); if (tx != null) tagAlias.set(name, tx) }
      }
      return
    }

    if (op === 'if') {
      const { condIdx } = parseIf(node)
      if (Array.isArray(node[condIdx])) walkSeq(node[condIdx], node, condIdx)
      const cond = node[condIdx]  // re-read: the walk may have folded it
      const { thenBranch, elseBranch } = parseIf(node)
      const writes = writesOf(node)
      const pre = snap()
      addFacts(condFacts(cond, true, []))
      if (thenBranch) for (let i = 1; i < thenBranch.length; i++) walkSeq(thenBranch[i], thenBranch, i)
      restore(pre)
      addFacts(condFacts(cond, false, []))
      if (elseBranch) for (let i = 1; i < elseBranch.length; i++) walkSeq(elseBranch[i], elseBranch, i)
      restore(pre)
      for (const w of writes) killLocal(w)
      return
    }

    if (op === 'loop') {
      const writes = writesOf(node)
      for (const w of writes) killLocal(w)
      for (let i = 1; i < node.length; i++) walkSeq(node[i], node, i)
      for (const w of writes) killLocal(w)
      return
    }

    if (op === 'block') {
      for (let i = 1; i < node.length; i++) walkSeq(node[i], node, i)
      for (const w of writesOf(node)) killLocal(w)
      return
    }

    // Whole-node tag read under an equality fact → constant.
    const tx = tagSrc(node)
    if (tx != null && eqFact.has(tx) && parent) { parent[idx] = ['i32.const', eqFact.get(tx)]; return }

    // eq/ne against a constant under a ne-fact (eq-facts are covered by the
    // tag-read fold above plus the regular `fold` pass).
    if ((op === 'i32.eq' || op === 'i32.ne') && node.length === 3) {
      let x = tagSrc(node[1]), k = i32Val(node[2])
      if (x == null || k == null) { x = tagSrc(node[2]); k = i32Val(node[1]) }
      if (x != null && k != null && neFact.get(x)?.has(k) && parent) {
        parent[idx] = ['i32.const', op === 'i32.eq' ? 0 : 1]
        return
      }
    }

    for (let i = 1; i < node.length; i++) walkSeq(node[i], node, i)
  }

  for (let i = 1; i < fn.length; i++) walkSeq(fn[i], fn, i)
}

// ==================== DEAD CODE ELIMINATION ====================

/** Control flow terminators */
const TERMINATORS = new Set(['unreachable', 'return', 'br', 'br_table'])

/**
 * Remove dead code after control flow terminators.
 * @param {Array} ast
 * @returns {Array}
 */
const deadcode = (ast) => {
  // Process each function body
  walkN(ast, (node) => {
    if (!Array.isArray(node)) return
    const kind = node[0]

    // Process blocks: func, block, loop, if branches
    if (kind === 'func' || kind === 'block' || kind === 'loop') {
      eliminateDeadInBlock(node)
    }
    if (kind === 'if') {
      // Process then/else branches
      for (let i = 1; i < node.length; i++) {
        if (Array.isArray(node[i]) && (node[i][0] === 'then' || node[i][0] === 'else')) {
          eliminateDeadInBlock(node[i])
        }
      }
    }
  })

  return ast
}

/**
 * Remove instructions after the first terminator within a block.
 *
 * Depth-aware of WAT's flat (unfolded) control style, which parse keeps as bare
 * sibling STRINGS: 'block'/'loop'/'if' open a sub-block whose matching bare 'end'
 * closes a live branch-landing label — a terminator inside it only ends that
 * sub-block's own tail, and anything after a bare 'end'/'else' is reachable again
 * (Duff's-device br_table dispatch relies on exactly this). So a cut only starts
 * at depth 0 and is cancelled by any later flat landing token.
 * Bare 'br'/'br_table' strings carry their immediates as following siblings, so
 * they never start a cut (their extent is unknowable here); folded arrays and the
 * immediate-less 'return'/'unreachable' do.
 * @param {Array} block
 */
const eliminateDeadInBlock = (block) => {
  let cut = -1, depth = 0
  for (let i = 1; i < block.length; i++) {
    const node = block[i], op = Array.isArray(node) ? node[0] : node
    if (typeof op !== 'string') continue
    // skip head annotations
    if (op === 'param' || op === 'result' || op === 'local' || op === 'type' || op === 'export') continue
    if (typeof node === 'string') {
      if (op === 'block' || op === 'loop' || op === 'if') { depth++; continue }
      if (op === 'end') { depth && depth--, cut = -1; continue }
      if (op === 'else') { cut = -1; continue }
    }
    if (depth || cut >= 0) continue
    if (TERMINATORS.has(op) && (Array.isArray(node) || op === 'return' || op === 'unreachable')) cut = i + 1
  }
  if (cut > 0 && cut < block.length) block.splice(cut)
}

// ==================== LOCAL REUSE ====================

/**
 * Reuse locals of the same type to reduce total local count.
 * Basic version: deduplicate unused locals.
 * @param {Array} ast
 * @returns {Array}
 */
const localReuse = (ast) => {
  walkN(ast, (node) => {
    if (!Array.isArray(node) || node[0] !== 'func') return

    // Collect local declarations and their types
    const localDecls = []
    const localTypes = new Map() // $name → type
    const usedLocals = new Set()

    // Find all local declarations and usages
    for (let i = 1; i < node.length; i++) {
      const sub = node[i]
      if (!Array.isArray(sub)) continue

      if (sub[0] === 'local') {
        localDecls.push({ node: sub, idx: i })
        // (local $name type) or (local type)
        if (typeof sub[1] === 'string' && sub[1][0] === '$') {
          localTypes.set(sub[1], sub[2])
        }
      }
      if (sub[0] === 'param') {
        // Params are also locals
        if (typeof sub[1] === 'string' && sub[1][0] === '$') {
          localTypes.set(sub[1], sub[2])
          usedLocals.add(sub[1]) // params always used
        }
      }
    }

    // Find which locals are actually used
    let numericRef = false
    walkN(node, (n) => {
      if (!Array.isArray(n)) return
      const op = n[0]
      if (op === 'local.get' || op === 'local.set' || op === 'local.tee') {
        const ref = n[1]
        if (typeof ref === 'string') { usedLocals.add(ref); if (ref[0] !== '$') numericRef = true }
        else if (typeof ref === 'number') { usedLocals.add(String(ref)); numericRef = true }
      }
    })

    // Remove unused named declarations — but any bare-numeric ref pins the whole
    // index layout (removal would shift every later slot), so only the trailing
    // prune below applies then.
    if (!numericRef) for (let i = localDecls.length - 1; i >= 0; i--) {
      const { idx, node: decl } = localDecls[i]
      const name = typeof decl[1] === 'string' && decl[1][0] === '$' ? decl[1] : null
      if (name && !usedLocals.has(name)) {
        node.splice(idx, 1)
      }
    }

    // Trailing UNNAMED slots prune from the end only — no later index can shift.
    let params = 0
    for (const sub of node) if (Array.isArray(sub) && sub[0] === 'param')
      params += typeof sub[1] === 'string' && sub[1][0] === '$' ? 1 : sub.length - 1
    const decls = []
    for (let i = 1; i < node.length; i++) if (Array.isArray(node[i]) && node[i][0] === 'local') decls.push(node[i])
    let slot = params
    const slotOf = new Map() // decl → first slot index
    for (const d of decls) {
      slotOf.set(d, slot)
      slot += typeof d[1] === 'string' && d[1][0] === '$' ? 1 : d.length - 1
    }
    for (let i = decls.length - 1; i >= 0; i--) {
      const d = decls[i]
      if (typeof d[1] === 'string' && d[1][0] === '$') {
        if (usedLocals.has(d[1]) || usedLocals.has(String(slotOf.get(d)))) break
        node.splice(node.indexOf(d), 1)
        continue
      }
      let len = d.length
      while (len > 1 && !usedLocals.has(String(slotOf.get(d) + len - 2))) len--
      if (len === d.length) break
      d.length = len
      if (len === 1) node.splice(node.indexOf(d), 1)
      else break
    }
  })

  return ast
}

// ==================== PROPAGATION & LOCAL ELIMINATION ====================

/** Operators with side effects: calls, mutators, control flow, exceptions, drops. */
const IMPURE_OPS = new Set([
  // A block signature may consume implicit stack inputs: it is not movable or
  // discardable as a closed expression, even if its explicit children are pure.
  'param', 'type',
  'call', 'call_indirect', 'return_call', 'return_call_indirect',
  'table.set', 'table.grow', 'table.fill', 'table.copy', 'table.init',
  'struct.set', 'struct.new',
  'array.set', 'array.new', 'array.new_fixed', 'array.new_data', 'array.new_elem',
  'array.init_data', 'array.init_elem', 'ref.i31',
  'global.set', 'local.set', 'local.tee',
  'unreachable', 'return',
  'br', 'br_if', 'br_table', 'br_on_null', 'br_on_non_null', 'br_on_cast', 'br_on_cast_fail',
  'throw', 'rethrow', 'throw_ref', 'try_table',
  'data.drop', 'elem.drop',
])

/** Loads are value-pure between stores, but hasTrap prevents discarding or
 *  speculating them: even a dead read can trap out of bounds. */
const IMPURE_SUBSTRINGS = ['.store', 'memory.', '.atomic.']
/** `memory.size` is a read like a load — no effect, no trap — and `readsMemory` already
 * orders it against `memory.grow`; the `memory.` substring is for the mutators. */
const impureOp = (op) => IMPURE_OPS.has(op) || (op !== 'memory.size' && IMPURE_SUBSTRINGS.some(s => op.includes(s)))

/**
 * Pure means: no side effects, no traps we care about, no control flow.
 * Conservative — returns false for anything that might trap, mutate state, or branch.
 */
const isPure = (node) => {
  // A bare string can be a stack-style INSTRUCTION token ('return', 'drop', …), not
  // just an immediate — judge it by the same op tables as the folded form.
  if (typeof node === 'string') return !impureOp(node)
  if (!Array.isArray(node)) return true
  const op = node[0]
  if (typeof op !== 'string') return false
  if (impureOp(op)) return false
  for (let i = 1; i < node.length; i++) {
    const c = node[i]
    if ((Array.isArray(c) || typeof c === 'string' && OPCODE[c] !== undefined) && !isPure(c)) return false
  }
  return true
}

// ==================== INSTRUCTION EFFECTS ====================

const isLoad = (op) => op.includes('.load')

/** Writes memory or a table. */
export const isMemWrite = (op) => op.includes('.store') || op === 'memory.copy' || op === 'memory.fill' || op === 'memory.init' || op === 'memory.grow' ||
  (op.includes('.atomic.') && !op.endsWith('.load')) || op === 'table.set' || op === 'table.grow' || op === 'table.fill' || op === 'table.copy' || op === 'table.init'

const TRAP_OPS = new Set(['unreachable', 'ref.as_non_null', 'ref.cast', 'table.get',
  'struct.get', 'struct.get_s', 'struct.get_u', 'array.get', 'array.get_s', 'array.get_u', 'array.len'])

/** May trap: a read, integer division, a non-saturating truncation, a checked reference. Stores
 *  trap too, and are ordered as writes; a call's traps are its callee's. */
const mayTrapOp = (op) => typeof op === 'string' && (isLoad(op) || TRAP_OPS.has(op) ||
  /^(i32|i64)\.(div_s|div_u|rem_s|rem_u)$|\.trunc_f(32|64)_[su]$/.test(op))

/** Pre-order over the array nodes under `node`: `enter` returns false to skip a node's children. */
const visit = (node, enter, parent = null, idx = -1) => {
  if (!Array.isArray(node) || enter(node, parent, idx) === false) return
  for (let i = 1; i < node.length; i++) visit(node[i], enter, node, i)
}

/** The index of a function's first instruction, past its name and header. */
const findBodyStart = (fn) => {
  let i = typeof fn[1] === 'string' && fn[1][0] === '$' ? 2 : 1
  while (i < fn.length && Array.isArray(fn[i]) && HEADER.has(fn[i][0])) i++
  return i
}
const HEADER = new Set(['export', 'import', 'type', 'param', 'result', 'local'])

/** The first child of a block, loop or arm past its label and signature. */
const seqStart = (n) => {
  let i = typeof n[1] === 'string' && n[1][0] === '$' ? 2 : 1
  while (i < n.length && Array.isArray(n[i]) && SIGNATURE.has(n[i][0])) i++
  return i
}
const SIGNATURE = new Set(['type', 'param', 'result'])

const SEQ = { block: seqStart, loop: seqStart, try_table: seqStart, then: () => 1, else: () => 1 }

// Operands a node takes; a folded node carries them as children, a flat one pops them.
const OPERANDS = { 'local.set': 1, 'local.tee': 1, 'global.set': 1, drop: 1, select: 3, br_if: 1 }
const TYPED = /^(i32|i64|f32|f64|v128|i8x16|i16x8|i32x4|i64x2|f32x4|f64x2)\./
// A partially folded binary op still pops its missing input from the stack.
const BINARY = /\.(add|sub|mul|div|rem|and|andnot|or|xor|shl|shr|rotl|rotr|min|max|pmin|pmax|copysign|eq|ne|lt|gt|le|ge|shuffle|swizzle|replace_lane|narrow|extmul|dot|q15mulr|avgr|store\d*|load\d+_lane)(_|$)/
const TERNARY = /\.(bitselect|relaxed_madd|relaxed_nmadd|relaxed_laneselect)$/
const takesStack = (n) => {
  let args = 0
  for (let i = 1; i < n.length; i++) if (Array.isArray(n[i]) && !SIGNATURE.has(n[i][0])) args++
  const op = n[0]
  if (op in OPERANDS) return args < OPERANDS[op]
  if (typeof op !== 'string' || !TYPED.test(op) || op.endsWith('.const')) return false
  return args === 0 || args === 1 && BINARY.test(op) || args < 3 && TERNARY.test(op)
}

/** Whether a function writes an instruction in the flat form: a bare token in an instruction
 *  sequence other than `drop` or `nop`, or a node that pops its operands (the sets that unpack
 *  a multi-value call). A pass that reads effects and data flow off folded nodes skips it. */
const hasFlatCode = (fn) => {
  let found = false
  const check = (seq, from) => { for (let i = from; i < seq.length; i++) if (typeof seq[i] === 'string' && seq[i] !== 'drop' && seq[i] !== 'nop') found = true }
  check(fn, findBodyStart(fn))
  visit(fn, (n) => {
    if (found) return false
    if (n !== fn && takesStack(n)) { found = true; return false }
    const start = n === fn ? null : SEQ[n[0]]
    if (start) check(n, start(n))
  })
  return found
}

// ==================== INTERPROCEDURAL EFFECT SUMMARY ====================
// Transitive per-function write effects: does calling $f (and everything it can
// reach) write linear memory, or which globals can it set? Any escape from the
// analyzable world — an imported func, call_indirect, a table/exception op, a
// numeric or unresolvable callee — marks the function unknown (= writes
// everything). Computed once per optimize() entry; passes only ever use it to
// RELAX a conservative default, and optimization never adds effects to a body
// that didn't have them, so a stale summary stays sound.
let CALLFX = null

const computeCallEffects = (ast) => {
  const fx = new Map() // name → { wMem, wGlob:Set, unknown, calls:Set }
  if (!Array.isArray(ast) || ast[0] !== 'module') return fx
  for (const n of ast.slice(1)) {
    if (!Array.isArray(n)) continue
    if (n[0] === 'import') {
      const f = n.find(c => Array.isArray(c) && c[0] === 'func')
      if (f && typeof f[1] === 'string' && f[1][0] === '$')
        fx.set(f[1], { wMem: true, rMem: true, wGlob: new Set(), rGlob: new Set(), unknown: true, calls: new Set() })
      continue
    }
    if (n[0] !== 'func' || typeof n[1] !== 'string' || n[1][0] !== '$') continue
    const e = { wMem: false, rMem: false, wGlob: new Set(), rGlob: new Set(), unknown: false, calls: new Set() }
    const op = (o, tgt) => {
      if (o === 'call' || o === 'return_call') { typeof tgt === 'string' && tgt[0] === '$' ? e.calls.add(tgt) : e.unknown = true }
      else if (o === 'call_indirect' || o === 'return_call_indirect' || o === 'throw' || o === 'throw_ref') e.unknown = true
      else if (o === 'global.set') { typeof tgt === 'string' ? e.wGlob.add(tgt) : e.unknown = true }
      else if (o === 'global.get') { typeof tgt === 'string' ? e.rGlob.add(tgt) : e.unknown = true }
      else if (o.includes('.store') || o === 'memory.copy' || o === 'memory.fill' ||
               o === 'memory.init' || o === 'memory.grow' || o.includes('table.') || o.includes('.atomic')) e.wMem = e.rMem = true
      else if (o.includes('.load') || o === 'memory.size') e.rMem = true
    }
    walkN(n, (c, parent, idx) => {
      if (!Array.isArray(c)) {
        // bare flat tokens carry the same effects as their folded forms
        if (idx === 0 || typeof c !== 'string' || OPCODE[c] === undefined) return
        op(c, parent[idx + 1])
        return
      }
      if (typeof c[0] === 'string') op(c[0], c[1])
    })
    fx.set(n[1], e)
  }
  // propagate through call edges to a fixpoint (effects only grow — terminates)
  for (let dirty = true; dirty;) {
    dirty = false
    for (const e of fx.values()) {
      if (e.unknown) continue
      for (const callee of e.calls) {
        const t = fx.get(callee)
        if (!t) { e.unknown = true; dirty = true; break }
        if (t.unknown && !e.unknown) { e.unknown = true; dirty = true; break }
        if (t.wMem && !e.wMem) { e.wMem = true; dirty = true }
        if (t.rMem && !e.rMem) { e.rMem = true; dirty = true }
        for (const g of t.wGlob) if (!e.wGlob.has(g)) { e.wGlob.add(g); dirty = true }
        for (const g of t.rGlob) if (!e.rGlob.has(g)) { e.rGlob.add(g); dirty = true }
      }
    }
  }
  return fx
}

/**
 * What a call to each function is, for value numbering and scheduling: 'pure' when the caller
 * vouches for it (`pure`: reads and writes nothing, cannot trap), 'read' when its transitive
 * effects write nothing (a value of its arguments and the state it reads), else null.
 */
const callKinds = (ast, pure) => {
  const fx = CALLFX ?? computeCallEffects(ast), vouched = pure instanceof Set ? pure : new Set(pure || [])
  return (name) => {
    if (vouched.has(name)) return 'pure'
    const e = fx.get(name)
    return e && !e.unknown && !e.wMem && e.wGlob.size === 0 ? 'read' : null
  }
}
const funcsOf = (ast) => ast[0] === 'func' ? [ast] : ast.filter(n => Array.isArray(n) && n[0] === 'func')

// ==================== VALUE NUMBERING ====================

/**
 * Value numbering: two expressions that compute one value compute it once.
 *
 * A helper inlined twice with the same arguments (`spow(L / 10000, nv)` in the
 * numerator and the denominator of one fraction) leaves two chains of locals
 * that hold the same values under different names: `a1 = L / c; v1 = |a1|;
 * p1 = pow(v1, e)` and then `a2 = L / c; v2 = |a2|; p2 = pow(v2, e)`. CSE
 * dedupes identical subtrees, and `L / c` is one; but `|a2|` is not `|a1|` to
 * it, so the chains stay two and the kernel runs twice. This pass numbers
 * values instead of names: a local's number is its definition's, an
 * expression's is its operator over its operands' numbers, a load's adds the
 * state clock (every store, global write, impure call and region boundary
 * advances it). An expression whose number was computed before, into a local
 * that still holds it, becomes a read of that local; a computation with no
 * holder gets one when a later site will read it: a statement of its own
 * before the statement it sits in (so scheduling can move it), or
 * a tee in place when it reads a local that statement assigns, can trap,
 * calls a read-only function, or sits under a condition. Only computations
 * worth a local are shared: a call, a division, a square root, or three
 * operators and more.
 *
 * Regions keep it sound. A loop's body may run any number of times, so
 * every local it assigns is unknown on entry and on exit. An `if` arm is
 * unknown to the other arm and to what follows: the arms start from the
 * same state, and every local either assigns is unknown after the `if`. A
 * block that a branch targets ends the same way. Straight-line code inside
 * a region shares freely. Impure calls and stores touch no local, so the
 * numbering survives them; state-dependent values, keyed by the clock, do not.
 *
 * `call(name)` says what a call is: 'pure' (reads and writes nothing and
 * cannot trap: a value of its arguments), 'read' (writes nothing: a value
 * under the clock, which may trap), or null (anything). A function written in
 * the flat form is left alone: its effects are not on its folded nodes.
 */

const SCALAR = new Set(['i32', 'i64', 'f32', 'f64'])
const VN_CONTROL = new Set(['block', 'loop', 'if', 'then', 'else', 'br', 'br_if', 'br_table', 'return', 'return_call', 'unreachable'])
/** Operators that touch no local and no memory: their operands are straight-line code. */
const VN_TRANSPARENT = new Set(['drop', 'nop', 'result'])
const COMPARE = /^(eq|ne|lt|gt|le|ge|lt_s|lt_u|gt_s|gt_u|le_s|le_u|ge_s|ge_u|eqz)$/
const OPERAND_OPS = /^(add|sub|mul|div|div_s|div_u|rem_s|rem_u|and|or|xor|not|andnot|shl|shr_s|shr_u|rotl|rotr|min|max|pmin|pmax|copysign|abs|neg|sqrt|ceil|floor|trunc|nearest|eqz|clz|ctz|popcnt|bitselect|eq|ne|lt|gt|le|ge|lt_s|lt_u|gt_s|gt_u|le_s|le_u|ge_s|ge_u)$/
const laneScalar = (p) => p === 'f64x2' ? 'f64' : p === 'f32x4' ? 'f32' : p === 'i64x2' ? 'i64' : 'i32'

/** An operator whose value comes from its operands: numeric, lane or select; loads join it under the memory clock. */
const valueOp = (op) => (TYPED.test(op) && !isMemWrite(op) && !op.includes('atomic')) || op === 'select'

/** The type an expression produces, from its operator; null for a call (see `consumerType`). */
const selfType = (n, types) => {
  const op = n[0]
  if (op === 'local.get' || op === 'local.tee') return types.get(n[1]) ?? null
  if (op === 'select') return Array.isArray(n[1]) ? selfType(n[1], types) : null
  if (op === 'if' || op === 'block') { const r = n.find(c => Array.isArray(c) && c[0] === 'result'); return r ? r[1] : null }
  const m = TYPED.exec(op)
  if (!m) return null
  const p = m[1], rest = op.slice(p.length + 1)
  if (SCALAR.has(p)) return COMPARE.test(rest) ? 'i32' : p
  if (rest.startsWith('extract_lane')) return laneScalar(p)
  if (rest === 'any_true' || rest === 'all_true' || rest === 'bitmask') return 'i32'
  return 'v128'
}

/** The type an operand position takes, from the operator that consumes it. */
const consumerType = (parent, idx, types) => {
  const op = parent[0]
  if (op === 'local.set' || op === 'local.tee') return types.get(parent[1]) ?? null
  const m = TYPED.exec(op)
  if (!m) return null
  const p = m[1], rest = op.slice(p.length + 1)
  if (SCALAR.has(p)) return OPERAND_OPS.test(rest) ? p : null
  if (rest === 'splat') return laneScalar(p)
  if (rest === 'replace_lane') return idx === 3 ? laneScalar(p) : 'v128'
  return OPERAND_OPS.test(rest) ? 'v128' : null
}

/** Whether a shared computation is worth a local: a call, a division, a root, or three operators and more. */
const vnWorth = (n) => {
  let ops = 0, heavy = false
  visit(n, (c) => {
    const op = c[0]
    if (op === 'call' || /\.(div|div_s|div_u|sqrt)$/.test(op)) heavy = true
    else if (op !== 'local.get' && !op.endsWith('.const')) ops++
  })
  return heavy || ops >= 3
}

/** Every local the subtree assigns. */
const vnAssigned = (n, out = new Set()) => {
  visit(n, (c) => { if ((c[0] === 'local.set' || c[0] === 'local.tee') && typeof c[1] === 'string') out.add(c[1]) })
  return out
}

/** Whether a branch inside the block targets its label: a br, a br_table row, or a try_table catch clause. */
const CATCHES = new Set(['catch', 'catch_ref', 'catch_all', 'catch_all_ref'])
const vnTargeted = (block) => {
  const label = typeof block[1] === 'string' && block[1].startsWith('$') ? block[1] : null
  if (!label) return false
  let hit = false
  visit(block, (c) => {
    if (hit) return false
    if ((c[0] === 'br' || c[0] === 'br_if') && c[1] === label) hit = true
    else if (c[0] === 'br_table' || CATCHES.has(c[0])) for (let i = 1; i < c.length && typeof c[i] === 'string'; i++) if (c[i] === label) hit = true
  })
  return hit
}

/** The children of an `if`: its condition, its `then` and its `else` (null when absent). */
const ifParts = (n) => {
  let cond = null, then = null, els = null
  for (let i = 1; i < n.length; i++) {
    const c = n[i]
    if (!Array.isArray(c) || c[0] === 'result') continue
    if (c[0] === 'then') then = c
    else if (c[0] === 'else') els = c
    else cond = i
  }
  return { cond, then, els }
}

/**
 * @param fn a `(func …)` node, rewritten in place
 * @param call what a call to a function is: 'pure', 'read' or null (see above)
 */
function numberValues(fn, call) {
  if (!Array.isArray(fn) || fn[0] !== 'func' || hasFlatCode(fn)) return
  const bodyStart = findBodyStart(fn)
  if (bodyStart < 0) return
  const types = new Map()
  for (let i = 2; i < bodyStart; i++) {
    const c = fn[i]
    if (Array.isArray(c) && (c[0] === 'param' || c[0] === 'local') && typeof c[1] === 'string' && c[1].startsWith('$')) types.set(c[1], c[2])
  }

  // Region facts, computed once per node: the tree is fixed through the
  // analysis, and the rewrite adds holders only, which it tracks by name.
  const assignedMemo = new Map(), targetedMemo = new Map()
  const assignedOf = (n) => { let s = assignedMemo.get(n); if (!s) assignedMemo.set(n, s = vnAssigned(n)); return s }
  const targetedOf = (n) => { let t = targetedMemo.get(n); if (t == null) targetedMemo.set(n, t = vnTargeted(n)); return t }
  const armsAssigned = (then, els) => { const out = new Set(then ? assignedOf(then) : []); if (els) for (const x of assignedOf(els)) out.add(x); return out }

  // Analysis: a number per keyed node, a site count per number. Locals carry
  // the number of their last definition; a kill gives them a fresh one.
  const vnOf = new Map(), sites = new Map(), keys = new Map(), unstable = new Set()
  let next = 1, clock = 0
  const fresh = () => next++
  // What each local holds, one map an if's arms share: a write is logged with what
  // it replaced, and the else arm starts from the then arm's taken back. Copied
  // for each arm (and again in the rewrite), a run of n ifs over many locals took
  // n times the locals (a balanced && of 5,000 links: 10 s of 21 here).
  const locals = new Map(), llog = []
  const lset = (name, v) => { llog.push(name, locals.get(name)); locals.set(name, v) }
  const lundo = (mark) => { while (llog.length > mark) { const prev = llog.pop(), name = llog.pop(); if (prev === undefined) locals.delete(name); else locals.set(name, prev) } }
  const readLocal = (name) => { let v = locals.get(name); if (v == null) lset(name, v = fresh()); return v }
  const kill = (names) => { for (const name of names) lset(name, fresh()) }
  const record = (n, v, site = n[0] !== 'local.get' && n[0] !== 'local.tee') => {
    if (unstable.has(n)) return v
    if (vnOf.has(n)) { if (vnOf.get(n) !== v) { vnOf.delete(n); unstable.add(n) } return v }
    vnOf.set(n, v)
    if (site) sites.set(v, (sites.get(v) || 0) + 1)
    return v
  }
  const analyzeChildren = (n, from = 1) => { for (let i = from; i < n.length; i++) analyze(n[i]) }
  /** Analyze a `local.set`: the local takes its value's number; returns that number (null when it has none). */
  const analyzeSet = (n) => { const v = analyze(n[2]); lset(n[1], v ?? fresh()); return v }
  /** Analyze a node in evaluation order; returns its value number, or null when it has none. */
  const analyze = (n) => {
    if (!Array.isArray(n)) return null
    const op = n[0]
    if (op === 'local.get') return record(n, readLocal(n[1]))
    if (op === 'local.set') { analyzeSet(n); return null }
    if (op === 'local.tee') {
      const v = analyze(n[2])
      lset(n[1], v ?? fresh())
      return v != null ? record(n, v) : null
    }
    if (op === 'loop') { kill(assignedOf(n)); clock++; analyzeChildren(n); kill(assignedOf(n)); clock++; return null }
    if (op === 'if') {
      // A conditional whose condition and arms are single values is a value
      // itself (a select that evaluates one arm); any other arm is a region.
      const { cond, then, els } = ifParts(n)
      const vc = cond != null ? analyze(n[cond]) : null
      const mark = llog.length, clockBefore = clock
      const arm = (a) => { if (a.length === 2 && Array.isArray(a[1])) return analyze(a[1]); analyzeChildren(a); return null }
      const vt = then ? arm(then) : null
      lundo(mark); clock = clockBefore
      const ve = els ? arm(els) : null
      // Either arm's assignments (a tee inside a value) hold only on its own path.
      kill(armsAssigned(then, els))
      if (vc != null && vt != null && ve != null) return record(n, keyed(`if #${vc} #${vt} #${ve}`))
      clock++
      return null
    }
    if (op === 'block') {
      if (targetedOf(n)) { analyzeChildren(n); kill(assignedOf(n)); clock++; return null }
      // A block of pure `local.set`s ending in a value is that value: an
      // inlined body's temporaries and its result (`(block (local.set $t …) (select … $t …))`).
      let pure = n.some(c => Array.isArray(c) && c[0] === 'result'), last = null
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (!Array.isArray(c) || c[0] === 'result') continue
        const v = c[0] === 'local.set' ? analyzeSet(c) : analyze(c)
        const isLast = i === n.length - 1
        if (isLast) last = c[0] === 'local.set' ? null : v
        else if (c[0] !== 'local.set' || v == null) pure = false
      }
      return pure && last != null ? record(n, last, false) : null
    }
    if (VN_CONTROL.has(op) || VN_TRANSPARENT.has(op)) { analyzeChildren(n); return null }
    if (op === 'global.get') return null
    if (op === 'global.set') { analyzeChildren(n); clock++; return null }
    if (op === 'call') {
      const vs = []
      for (let i = 2; i < n.length; i++) vs.push(analyze(n[i]))
      const kind = call(n[1]), kernel = kind === 'pure', user = kind === 'read'
      if (!kernel && !user) { clock++; return null }
      return vs.some(v => v == null) ? null : record(n, keyed(`call ${n[1]} ${vs.join(' ')}${user ? ` @${clock}` : ''}`))
    }
    if (typeof op === 'string' && isMemWrite(op)) { analyzeChildren(n); clock++; return null }
    if (typeof op !== 'string' || !valueOp(op)) {
      // Unknown to this pass: its operands are code, its effect is any.
      analyzeChildren(n); kill(assignedOf(n)); clock++
      return null
    }
    // A stack-style operator (no folded operands) reads what an earlier instruction left.
    if (!op.endsWith('.const') && !n.some(Array.isArray)) return null
    const parts = [op]
    let complete = true
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (!Array.isArray(c)) { parts.push(literalKey(c)); continue }
      const v = analyze(c)
      if (v == null) complete = false
      parts.push(`#${v}`)
    }
    if (!complete) return null
    if (isLoad(op)) parts.push(`@${clock}`)
    return record(n, keyed(parts.join(' ')))
  }
  const keyed = (key) => { let v = keys.get(key); if (v == null) keys.set(key, v = fresh()); return v }
  for (let i = bodyStart; i < fn.length; i++) analyze(fn[i])

  // Rewrite: a computation whose number a local still holds becomes a read
  // of it; the first site of a number read again later becomes its holder.
  // A replaced node's own assignments vanish with it, so a local it assigns
  // may be read inside it only.
  const reads = new Map()
  visit(fn, (c) => { if (c[0] === 'local.get') reads.set(c[1], (reads.get(c[1]) || 0) + 1) })
  const readOutside = (n) => {
    const names = vnAssigned(n)
    if (!names.size) return false
    const inside = new Map()
    visit(n, (c) => { if (c[0] === 'local.get' && names.has(c[1])) inside.set(c[1], (inside.get(c[1]) || 0) + 1) })
    for (const name of names) if ((reads.get(name) || 0) > (inside.get(name) || 0)) return true
    return false
  }
  const holders = new Map()
  const held = new Map(), hlog = []
  const hset = (name, v) => { hlog.push(name, held.get(name)); held.set(name, v) }
  const hundo = (mark) => { while (hlog.length > mark) { const prev = hlog.pop(), name = hlog.pop(); if (prev === undefined) held.delete(name); else held.set(name, prev) } }
  let minted = vnNextId(fn)
  const captures = new Map(), mintedNames = []
  /** Forget a region's assignments: the tree's own, and the holders minted inside it. */
  const forgetRegion = (names, mark) => { forget(names); for (let i = mark; i < mintedNames.length; i++) hset(mintedNames[i], token()) }
  // The statement being rewritten: its sequence and position, the conditional
  // depth it starts at, and the holder statements to insert before it.
  let stmt = null, depth = 0
  const localReads = (n) => { const out = new Set(); visit(n, (c) => { if (c[0] === 'local.get') out.add(c[1]) }); return out }
  const mayTrap = (n) => { let hit = false; visit(n, c => { if (hit) return false; if (mayTrapOp(c[0]) || (c[0] === 'call' && call(c[1]) !== 'pure')) hit = true }); return hit }
  /** Whether `n` can precede its statement without conflicting local reads/writes or a trap.
   *  A branch condition keeps
   *  its computation in place (a tee): a statement before a loop's exit test would stop that
   *  test from rotating to the loop's bottom. */
  const hoistable = (n) => {
    if (!stmt || stmt.depth !== depth || stmt.seq[stmt.at][0] === 'br_if') return false
    if (mayTrap(n)) return false
    const own = vnAssigned(n), outside = new Set(), outsideReads = new Set()
    visit(stmt.seq[stmt.at], (c) => {
      if (c === n) return false
      if ((c[0] === 'local.set' || c[0] === 'local.tee') && typeof c[1] === 'string') outside.add(c[1])
      else if (c[0] === 'local.get') outsideReads.add(c[1])
    })
    for (const name of localReads(n)) if (outside.has(name)) return false
    for (const name of own) if (outside.has(name) || outsideReads.has(name)) return false
    return true
  }
  const rewriteSeq = (seq, from) => {
    const outer = stmt
    for (let i = from; i < seq.length; i++) {
      stmt = { seq, at: i, depth, hoisted: [] }
      rewrite(seq[i], seq, i)
      if (stmt.hoisted.length) { seq.splice(i, 0, ...stmt.hoisted); i += stmt.hoisted.length }
    }
    stmt = outer
  }
  const rewriteArm = (seq, from) => { depth++; rewriteSeq(seq, from); depth-- }
  const token = () => -(next++)
  const hold = (v, name) => { if (v == null) return; let list = holders.get(v); if (!list) holders.set(v, list = []); list.push(name); hset(name, v) }
  const holderOf = (v) => { const list = holders.get(v); if (list) for (let i = list.length - 1; i >= 0; i--) if (held.get(list[i]) === v) return list[i]; return null }
  const forget = (names) => { for (const name of names) hset(name, token()) }
  const rewriteChildren = (n, from = 1) => { for (let i = from; i < n.length; i++) rewrite(n[i], n, i) }
  const rewrite = (n, parent, idx) => {
    if (!Array.isArray(n)) return
    const op = n[0]
    if (op === 'local.set' || op === 'local.tee') {
      const v = vnOf.get(n[2]) ?? null
      rewrite(n[2], n, 2)
      hset(n[1], v ?? token())
      hold(v, n[1])
      return
    }
    const v = op === 'local.get' ? null : vnOf.get(n)
    const shared = v != null && (sites.get(v) || 0) >= 2 && vnWorth(n)
    if (shared) {
      const h = holderOf(v)
      if (h != null && !readOutside(n)) {
        const capture = captures.get(h)
        if (capture) capture.used = true
        parent[idx] = ['local.get', h]
        return
      }
    }
    const mark = mintedNames.length
    if (op === 'loop') { forget(assignedOf(n)); rewriteArm(n, seqStart(n)); forgetRegion(assignedOf(n), mark) }
    else if (op === 'if') {
      const { cond, then, els } = ifParts(n)
      if (cond != null) rewrite(n[cond], n, cond)
      const hmark = hlog.length
      if (then) rewriteArm(then, 1)
      hundo(hmark)
      if (els) rewriteArm(els, 1)
      forgetRegion(armsAssigned(then, els), mark)
    }
    else if (op === 'block') { if (targetedOf(n)) { rewriteArm(n, seqStart(n)); forgetRegion(assignedOf(n), mark) } else rewriteSeq(n, seqStart(n)) }
    else if (op === 'local.get' || VN_CONTROL.has(op) || VN_TRANSPARENT.has(op) || (typeof op === 'string' && isMemWrite(op))) rewriteChildren(n)
    else if (typeof op === 'string' && !valueOp(op) && op !== 'call') { rewriteChildren(n); forgetRegion(assignedOf(n), mark) }
    else rewriteChildren(n, op === 'call' ? 2 : 1)
    if (!shared || parent[0] === 'local.set' || parent[0] === 'local.tee') return
    // The first site of a value read again later holds it for the rest.
    const type = selfType(n, types) ?? consumerType(parent, idx, types)
    if (!type) return
    const name = `$__vn${minted++}`
    types.set(name, type); mintedNames.push(name)
    let set = null
    if (hoistable(n)) { set = ['local.set', name, n]; stmt.hoisted.push(set); parent[idx] = ['local.get', name] }
    else parent[idx] = ['local.tee', name, n]
    captures.set(name, { replacement: parent[idx], value: n, set, used: false })
    hold(v, name)
  }
  rewriteSeq(fn, bodyStart)
  // The census counts occurrences, not dominating reuse. Restore captures
  // whose later occurrences were behind a branch or invalidation boundary.
  const decls = []
  for (const [name, capture] of captures) {
    if (capture.used) { decls.push(['local', name, types.get(name)]); continue }
    // Keep the original node and its marks. The shared block cleanup removes
    // this wrapper; Object.assign does not copy array elements in the kernel.
    capture.replacement.splice(0, capture.replacement.length,
      'block', ['result', types.get(name)], capture.value)
    if (capture.set) capture.set.splice(0, capture.set.length, 'nop')
  }
  if (decls.length) fn.splice(bodyStart, 0, ...decls)
}

/** The next free `$__vnN` suffix: past the highest one the function declares. */
function vnNextId(fn) {
  let id = 0
  for (const n of fn) if (Array.isArray(n) && n[0] === 'local' && typeof n[1] === 'string' && /^\$__vn\d+$/.test(n[1])) id = Math.max(id, +n[1].slice(5) + 1)
  return id
}

/** One computation per value through locals, in every function. */
const valueNumber = (ast, opts = {}) => {
  const call = callKinds(ast, opts.pure)
  for (const f of funcsOf(ast)) numberValues(f, call)
  return ast
}

// ==================== STATEMENT SCHEDULING ====================

/**
 * Statement scheduling for instruction-level parallelism.
 *
 * A straight-line run of statements keeps its data order and nothing else:
 * each statement goes as early as the longest chain of work still depending
 * on it warrants, so independent long computations (kernel calls,
 * divisions) start together and the processor overlaps them. Three color
 * channels each taking an inner and an outer pow, written channel by
 * channel, leave each outer pow waiting for its inner one while the next
 * channel's inner pow, independent of both, sits behind it in program order
 * beyond the processor's window. Scheduled, the three inner pows run first,
 * then the three outer ones.
 *
 * Dependencies: a local's write goes after its earlier reads and writes,
 * its reads after its write; a memory read after a write and a write after
 * a read or a write, globals likewise; statements with an effect (a store,
 * a call with effects, a global write, an operator that can trap) keep
 * their order among themselves. A control statement, or one that branches
 * out of itself or leaves a value, bounds a run. A run is rescheduled only
 * when it holds two computations worth overlapping.
 *
 * Runs after value numbering, whose holder statements are the
 * shared computations this moves. `call(name)` says what a call is, as there:
 * 'pure', 'read' or null. A function written in the flat form is left alone.
 */

const SCHED_CONTROL = new Set(['block', 'loop', 'if', 'try_table', 'br', 'br_if', 'br_table', 'return', 'return_call', 'return_call_indirect', 'return_call_ref', 'unreachable', 'throw', 'throw_ref', 'rethrow'])
const SCHED_BRANCH = new Set(['try_table', 'br', 'br_if', 'br_table', 'return', 'return_call', 'return_call_indirect', 'return_call_ref', 'unreachable', 'throw', 'throw_ref', 'rethrow'])
// Bare calls and memory.grow may leave stack results. Their uses inside
// void statements still participate; a memory write alone is not a void proof.
const SCHED_VOID = new Set(['local.set', 'global.set', 'drop', 'nop', 'memory.copy', 'memory.fill', 'memory.init'])
const SCHED_HEAVY = /\.(div|div_s|div_u|sqrt)$/
const intersects = (a, b) => { for (const x of a) if (b.has(x)) return true; return false }

/** A statement that can move: void, and no branch inside it. */
const schedMovable = (s) => {
  if (!Array.isArray(s) || typeof s[0] !== 'string') return false
  if (!(SCHED_VOID.has(s[0]) || s[0].includes('.store'))) return false
  let branch = false
  visit(s, (c) => { if (branch) return false; const op = c[0]; if (SCHED_BRANCH.has(op) || (typeof op === 'string' && (op.startsWith('table.') || op.includes('atomic') || op === 'memory.size'))) branch = true })
  return !branch
}

/** What a statement reads and writes, whether its order is fixed, and the work it holds. */
const schedFacts = (s, call) => {
  const defs = new Set(), uses = new Set()
  let memR = false, memW = false, globR = false, globW = false, ordered = false, lat = 0, heavy = 0
  visit(s, (c) => {
    const op = c[0]
    if (typeof op !== 'string') return
    if (op === 'local.get') uses.add(c[1])
    else if (op === 'local.set' || op === 'local.tee') defs.add(c[1])
    else if (op === 'global.get') globR = true
    else if (op === 'global.set') { globW = true; ordered = true }
    else if (op === 'call') {
      const kind = call(c[1])
      if (kind === 'pure') { lat += 40; heavy++ }
      else if (kind === 'read') { lat += 40; heavy++; memR = true; globR = true; ordered = true }
      else { ordered = true; memR = memW = globR = globW = true; lat += 40 }
    }
    else if (op === 'call_indirect' || op === 'call_ref') { ordered = true; memR = memW = globR = globW = true; lat += 40 }
    else if (isMemWrite(op)) { memW = true; ordered = true; lat += 1 }
    else if (isLoad(op)) { memR = true; ordered = true; lat += 4 }
    else if (mayTrapOp(op)) { ordered = true; lat += 12 }
    else if (SCHED_HEAVY.test(op)) { lat += 12; heavy++ }
    else if (!op.endsWith('.const')) lat += 1
  })
  return { defs, uses, memR, memW, globR, globW, ordered, lat, heavy }
}

/** Whether statement `j` must follow statement `i`. */
const schedAfter = (i, j) =>
  intersects(j.uses, i.defs) || intersects(j.defs, i.uses) || intersects(j.defs, i.defs) ||
  (i.memW && (j.memR || j.memW)) || (i.memR && j.memW) ||
  (i.globW && (j.globR || j.globW)) || (i.globR && j.globW) ||
  (i.ordered && j.ordered)

/** Reorder the run seq[start..end) by height; returns whether it changed. */
const scheduleRun = (seq, start, end, call) => {
  const n = end - start
  if (n < 2) return false
  const f = []
  for (let i = start; i < end; i++) f.push(schedFacts(seq[i], call))
  let heavy = 0
  for (const x of f) if (x.heavy) heavy++
  if (heavy < 2) return false
  const preds = f.map(() => []), succs = f.map(() => [])
  for (let j = 1; j < n; j++) for (let i = 0; i < j; i++) if (schedAfter(f[i], f[j])) { preds[j].push(i); succs[i].push(j) }
  const height = new Array(n)
  for (let i = n - 1; i >= 0; i--) { let h = 0; for (const j of succs[i]) if (height[j] > h) h = height[j]; height[i] = f[i].lat + h }
  const left = preds.map(p => p.length), order = []
  for (let k = 0; k < n; k++) {
    let pick = -1
    for (let i = 0; i < n; i++) if (left[i] === 0 && (pick < 0 || height[i] > height[pick])) pick = i
    order.push(pick); left[pick] = -1
    for (const j of succs[pick]) left[j]--
  }
  if (order.every((i, k) => i === k)) return false
  const items = order.map(i => seq[start + i])
  for (let k = 0; k < n; k++) seq[start + k] = items[k]
  return true
}

// Integer min/max updates commute. When one input carries this reduction's
// previous result, consume it last so independent comparisons can run first.
// The dependency check chooses an order only; the matcher proves commuting.
const minMaxUpdate = n => {
  if (n?.[0] !== 'if' || n.length !== 3) return null
  const c = n[1], b = n[2], s = b?.[1]
  if (!/^i(32|64)\.(lt|le|gt|ge)_[su]$/.test(c?.[0]) ||
      c[1]?.[0] !== 'local.get' || c[2]?.[0] !== 'local.get' ||
      b?.[0] !== 'then' || b.length !== 2 || s?.[0] !== 'local.set' || s[2]?.[0] !== 'local.get') return null
  const acc = s[1], input = s[2][1]
  if (acc === input) return null
  const left = c[1][1] === input && c[2][1] === acc
  if (!left && !(c[1][1] === acc && c[2][1] === input)) return null
  return { acc, input, kind: c[0].slice(-1) + ((c[0][4] === 'l') === left ? 'min' : 'max') }
}

const deferCarriedReduction = (seq, from, i) => {
  const a = minMaxUpdate(seq[i]), b = a && minMaxUpdate(seq[i + 1])
  if (!b || a.acc !== b.acc || a.kind !== b.kind) return
  // The result and its copies after the pair (`prev = m`) are what the next
  // iteration, or the next unrolled step, starts from.
  const carried = new Set([a.acc])
  for (let j = i + 2; j < seq.length; j++) {
    const s = seq[j]
    if (SCHED_CONTROL.has(s?.[0]) || s?.[0] === 'local.set' && s[1] === a.acc) break
    if (s?.[0] === 'local.set' && s[2]?.[0] === 'local.get' && s[2][1] === a.acc) carried.add(s[1])
  }
  // Forward over the statements before the pair, a write holds a carried value
  // where it reads one, through any chain of copies and steps (`w = prev; x = w + 1`).
  // A control statement leaves what it writes unknown and the rest as it was.
  for (let j = from; j < i; j++) {
    const s = seq[j], control = SCHED_CONTROL.has(s?.[0]), defs = []
    let reads = false
    visit(s, n => {
      if (n[0] === 'local.set' || n[0] === 'local.tee') defs.push(n[1])
      else if (n[0] === 'local.get' && carried.has(n[1])) reads = true
    })
    for (const d of defs) if (reads && !control) carried.add(d); else carried.delete(d)
  }
  if (carried.has(a.input) && !carried.has(b.input)) {
    const first = seq[i]; seq[i] = seq[i + 1]; seq[i + 1] = first
  }
}

/** Schedule every run of movable statements in the sequence seq[from..]. */
const scheduleSeq = (seq, from, call, inLoop) => {
  let start = from
  for (let i = from; i <= seq.length; i++) {
    if (inLoop) deferCarriedReduction(seq, from, i)
    if (i < seq.length && schedMovable(seq[i])) continue
    scheduleRun(seq, start, i, call)
    start = i + 1
  }
}

/** Schedule the sequences nested in `n`, knowing whether a loop encloses them. */
const scheduleNested = (n, call, inLoop) => {
  for (let i = 1; i < n.length; i++) {
    const c = n[i]
    if (!Array.isArray(c)) continue
    const loop = inLoop || c[0] === 'loop'
    if (c[0] === 'loop' || c[0] === 'block') scheduleSeq(c, seqStart(c), call, loop)
    else if (c[0] === 'then' || c[0] === 'else') scheduleSeq(c, 1, call, loop)
    scheduleNested(c, call, loop)
  }
}

/**
 * @param fn a `(func …)` node, rewritten in place
 * @param call what a call to a function is: 'pure', 'read' or null
 */
function scheduleRuns(fn, call) {
  if (!Array.isArray(fn) || fn[0] !== 'func' || hasFlatCode(fn)) return
  const bodyStart = findBodyStart(fn)
  if (bodyStart < 0) return
  scheduleSeq(fn, bodyStart, call, false)
  scheduleNested(fn, call, false)
}

/** Order straight-line statements by the work depending on them, in every function. */
const schedule = (ast, opts = {}) => {
  const call = callKinds(ast, opts.pure)
  for (const f of funcsOf(ast)) scheduleRuns(f, call)
  return ast
}

// Shared expression effects for propagation and elimination.

/** Effect summary for a call NODE — null when the callee can't be summarized. */
const callFx = (n) => {
  if (!CALLFX || !Array.isArray(n) || (n[0] !== 'call' && n[0] !== 'return_call') || typeof n[1] !== 'string') return null
  const e = CALLFX.get(n[1])
  return e && !e.unknown ? e : null
}

// Structured / control-flow forms: they do NOT evaluate all children eagerly
// (an `if` runs one arm; a `block`/`loop` scopes branches), so their side effects
// can't be flattened to the children's — they stay whole under a drop. (`br*`,
// `try_table` are already in IMPURE_OPS.)
const STRUCTURED_OPS = new Set(['if', 'then', 'else', 'block', 'loop', 'try'])

// `op` is an EAGER value operation: it evaluates every operand unconditionally
// and only computes a result (arithmetic, compare, convert, select, load) — so
// discarding its value leaves just the operands' side effects. Excludes impure
// ops and the structured forms above.
const isEagerValueOp = (op) => typeof op === 'string' && !impureOp(op) && !trappingOp(op) && !STRUCTURED_OPS.has(op)

// Statements that preserve `node`'s side effects when its VALUE is discarded.
// A fully-pure value contributes nothing; an eager value op contributes only its
// operands' effects (the op result is dead); a `local.tee` keeps the store as a
// `local.set`; anything else (call, store-expr, structured form) stays under a drop.
// This turns `drop(i32.sub(tee X V, 1))` — the post-increment's dropped old value
// — into the bare `local.set X V`, eliminating dead arithmetic the plain
// `drop(PURE)→nop` rule can't (the tee makes the whole subtree impure).
const dropEffects = (node) => {
  if (!Array.isArray(node) || isDiscardable(node)) return []
  if (isPure(node)) return [['drop', node]]   // pure but trapping: the trap stays
  const op = node[0]
  if (op === 'local.tee' && node.length === 3) return [['local.set', node[1], node[2]]]
  if (op === 'if') {
    const { condIdx, cond } = parseIf(node)
    // Only a folded, parameter-free if: removing a block signature could leave
    // its stack arguments behind. Non-discardable arms keep their conditionality.
    if (Array.isArray(cond) && node.every((c, i) => i === 0 || i === condIdx ||
      Array.isArray(c) && (c[0] === 'result' || c[0] === 'then' || c[0] === 'else') && isDiscardable(c)))
      return dropEffects(cond)
    return [['drop', node]]
  }
  if (isEagerValueOp(op)) {
    const eff = []
    for (let i = 1; i < node.length; i++) eff.push(...dropEffects(node[i]))
    return eff
  }
  return [['drop', node]]
}

/** Count all local.get/set/tee occurrences in one walk */
// One tally walker serves the from-scratch count AND the maintained-count
// deltas — a second implementation would drift.
// Specialized direct recursion (not util.walk): this is the optimizer's
// hottest traversal — a generic walker pays a megamorphic callback call per
// node INCLUDING every leaf, which profiling put at ~1/3 of walk's total
// self-time across a jz compile. The flat-form sibling check happens in the
// parent's child loop (same coverage as walk's (n, parent, idx) leaf visits:
// child position i ≥ 1 ⇔ idx > 0 — idx 0 is a folded node's own head).
const tallyLocals = (node, counts, d) => {
  const ensure = name => { let c = counts.get(name); if (!c) counts.set(name, c = { gets: 0, sets: 0, tees: 0 }); return c }
  const rec = (n) => {
    const op = n[0]
    if ((typeof n[1] === 'string' || typeof n[1] === 'number') && n.length >= 2) {
      if (op === 'local.get') ensure(n[1]).gets += d
      else if (op === 'local.set') ensure(n[1]).sets += d
      else if (op === 'local.tee') ensure(n[1]).tees += d
    }
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (Array.isArray(c)) rec(c)
      // bare flat form: `local.get` `$x` as sibling tokens. Uncounted refs
      // would let exact-occurrence passes treat a flat-referenced local as dead.
      else if (c === 'local.get' || c === 'local.set' || c === 'local.tee') {
        const tgt = n[i + 1]
        if (typeof tgt === 'string' || typeof tgt === 'number')
          ensure(tgt)[c === 'local.get' ? 'gets' : c === 'local.set' ? 'sets' : 'tees'] += d
      }
    }
  }
  if (Array.isArray(node)) rec(node)
  return counts
}
const countLocalUses = (node) => tallyLocals(node, new Map(), 1)

// Maintained whole-function use-counts for the propagate family: every mutation
// site reports the removed/inserted subtree instead of the driver re-counting
// the function each round. Null outside propagate — the helpers no-op. The
// recount ORACLE (`WATR_CNT_ORACLE=1`) re-derives from scratch after every
// sub-pass and throws on divergence. The process guard keeps the debug switch
// out of browser and self-host wasm builds.
let CNT = null, CNT_FN = null
const cntSub = (node) => { if (CNT) tallyLocals(node, CNT, -1) }
const cntAdd = (node) => { if (CNT) tallyLocals(node, CNT, 1) }
const cntOracle = (funcNode, site) => {
  if (!CNT || typeof process === 'undefined' || !process.env?.WATR_CNT_ORACLE) return
  const fresh = countLocalUses(funcNode)
  const names = new Set([...fresh.keys(), ...CNT.keys()])
  for (const k of names) {
    const a = fresh.get(k) || { gets: 0, sets: 0, tees: 0 }
    const b = CNT.get(k) || { gets: 0, sets: 0, tees: 0 }
    if (a.gets !== b.gets || a.sets !== b.sets || a.tees !== b.tees) {
      throw Error(`counts drift after ${site} in ${funcNode[1]}: ${k} fresh ${JSON.stringify(a)} maintained ${JSON.stringify(b)}`)
    }
  }
}

/** A constant whose inlined form (opcode + immediate) is no wider than the ~2 B
 *  `local.get` it would replace — so propagating it to every use is byte-neutral
 *  at worst, and still drops the `local.set` + the `local` decl. f32/f64 consts
 *  (5/9 B) lose on reuse, so only narrow i32/i64 literals qualify. */
const isTinyConst = (node) => {
  const c = getConst(node)
  if (!c) return false
  if (c.type === 'i32') { const v = c.value | 0; return v >= -64 && v <= 63 }
  if (c.type === 'i64') { const v = BigInt(c.value); return v <= 63n || v >= 0xffffffffffffffc0n }   // unsigned bits: [0,63] or two's-comp [−64,−1]
  return false
}

/** A pure local→local copy value `(local.get $src)`, with $src ≠ the local being set.
 *  Substituting it for a `(local.get $dst)` is byte-neutral (local.get for local.get),
 *  so — unlike a reused wide constant — it can never grow an instruction, and it turns
 *  the copy `$dst = $src` into a dead store the next pass drops. Self-copies are
 *  excluded: they're no-ops that would re-trigger `changed` every round. (Propagating a
 *  copy lengthens $src's live range, which can rarely cost coalesceLocals a slot — a
 *  few bytes — but net-shrinks across the corpus, e.g. −1.7 KB on the watr self-host.) */
const isLocalCopy = (val, dest) =>
  Array.isArray(val) && val[0] === 'local.get' && val.length === 2 &&
  typeof val[1] === 'string' && val[1] !== dest

/** Can this tracked value be substituted for a local.get?
 *  - single use of a pure value: always shrinks (drops the set, the lone get, the decl);
 *  - any use of a tiny constant: byte-neutral at worst, still drops the set + decl;
 *  - any use of a pure local copy: byte-neutral, frees the copy as a dead store.
 *  Anything else (a wide constant reused many times, an impure expr) could inflate
 *  or reorder side effects, so it's left alone. Copy validity (the source not being
 *  reassigned between copy and use) is enforced by the same purgeRefs/branch-clear
 *  machinery that guards every tracked value. */
const canSubst = (k) => (k.pure && k.singleUse) || isTinyConst(k.val) || k.copy

/** Drop tracked values that read `$name`: rewriting `$name` makes them stale. */
const purgeRefs = (known, name) => {
  for (const [key, tracked] of known) if (tracked.refs.has(name)) known.delete(key)
}

/** Drop tracked values that read global `$name`: a `global.set $name` makes them stale.
 *  The local-only {@link purgeRefs} misses this — so a value captured from a global
 *  (`let s = f`, where `f` is a reassignable module-level binding) would survive an
 *  intervening `f = …` and substitute the NEW global. That silently breaks the canonical
 *  pointer swap `let s = f; f = g; g = s` (g would read post-swap f, i.e. itself). */
/** A global write is an effect a trapping value must not move past, whichever global. */
const purgeGlobalRefs = (known, name) => {
  for (const [key, tracked] of known) if (tracked.grefs.has(name) || tracked.trap) known.delete(key)
}

/** One walk over a tracked value collecting every fact the invalidation paths ask
 *  later: which locals/globals it reads, whether it reads memory, and whether it
 *  reads any state a call could mutate (memory, globals, tables, nested calls),
 *  and its height (the levels of nodes it nests, FORWARD_DEPTH). */
const scanVal = (val) => {
  const refs = new Set(), grefs = new Set()
  let mem = false, ext = false
  const rec = (n) => {
    const o = n[0]
    if (o === 'local.get' || o === 'local.tee') { if (typeof n[1] === 'string' || typeof n[1] === 'number') refs.add(n[1]) }
    else if (o === 'global.get') { if (typeof n[1] === 'string' || typeof n[1] === 'number') grefs.add(n[1]); ext = true }
    else if (o === 'call' || o === 'call_indirect' || o === 'return_call' || o === 'return_call_indirect' ||
             o === 'table.get' || o === 'table.size') ext = true
    else if (typeof o === 'string' && (o.includes('.load') || o === 'memory.copy' || o === 'memory.size')) mem = ext = true
    let h = 0
    for (let i = 0; i < n.length; i++) if (Array.isArray(n[i])) { const c = rec(n[i]); if (c > h) h = c }
    return h + 1
  }
  const height = Array.isArray(val) ? rec(val) : 0
  // A value that can trap (div/rem/trunc) is stale past any store, global write or
  // call the same way a memory read is: moved after them, the trap would leave their
  // effects behind where the original left none.
  const trap = hasTrap(val)
  if (trap) mem = ext = true
  return { refs, grefs, mem, ext, trap, height }
}

/** Whether moving a state read past `node` can change its value. Callers
 *  separately prove that skipping/speculating the value has no effects or traps. */
const readsChangedBy = (value, node) => {
  const { refs, grefs } = scanVal(value)
  let changed = false
  walkN(node, (n, p, i) => {
    if (!Array.isArray(n)) { if (i !== 0 && typeof n === 'string' && OPCODE[n] !== undefined) changed = true; return }
    const op = n[0]
    if ((op === 'local.set' || op === 'local.tee') && refs.has(n[1])) changed = true
    else if (op === 'global.set' && grefs.has(n[1])) changed = true
    else if (op === 'call' || op === 'call_indirect' || op === 'return_call' || op === 'return_call_indirect') {
      const e = callFx(n)
      if (!e) { if (grefs.size) changed = true }
      else if ([...grefs].some(g => e.wGlob.has(g))) changed = true
    }
  })
  return changed
}

/** True if `node` recursively contains an op that may read linear memory.
 *  Tracked values whose RHS reads memory go stale after any intervening
 *  memory-mutating op (`*.store`, `memory.copy/fill/init`, atomic stores/rmw). */
const readsMemory = (node) => {
  if (!Array.isArray(node)) return false
  const op = node[0]
  if (typeof op === 'string') {
    if (op.includes('.load') || op === 'memory.copy' || op === 'memory.size') return true
  }
  for (let i = 1; i < node.length; i++) if (readsMemory(node[i])) return true
  return false
}

/** True if `node` references state a `call` could mutate.
 *  Calls cannot touch caller locals (those live in the function frame), so
 *  pure expressions over locals + constants survive any intervening call; only
 *  memory loads, global reads, and table reads (or further calls) can be stale
 *  after one. */
const readsCallableState = (node) => {
  if (!Array.isArray(node)) return false
  const op = node[0]
  if (typeof op === 'string') {
    if (op === 'global.get' || op === 'table.get' || op === 'table.size') return true
    if (op === 'call' || op === 'call_indirect' || op === 'return_call' || op === 'return_call_indirect') return true
    if (op.includes('.load') || op === 'memory.copy' || op === 'memory.size') return true
  }
  for (let i = 1; i < node.length; i++) if (readsCallableState(node[i])) return true
  return false
}

/** True if `node` recursively contains an op that may write linear memory. */
const writesMemory = (node) => {
  if (!Array.isArray(node)) return false
  const op = node[0]
  if (typeof op === 'string') {
    if (op.includes('.store') || op === 'memory.copy' || op === 'memory.fill' || op === 'memory.init' || op === 'memory.grow') return true
    // Atomic RMW / store / notify all mutate memory; `.atomic.load` doesn't.
    if (op.includes('.atomic.') && !op.endsWith('.load')) return true
  }
  for (let i = 1; i < node.length; i++) if (writesMemory(node[i])) return true
  return false
}

/** Try substitute local.get nodes with known values.
 *  When entering a nested scope (block/loop/if), drop tracking for any local
 *  that's re-assigned inside the subtree — the outer-tracked value is stale
 *  there. Without this, an outer `(local.set $x C)` would clobber an inner
 *  `(local.set $x V) (local.get $x)` (the inner get rewritten to `C` instead
 *  of `V`). Mostly latent until something — typically coalesceLocals — reuses
 *  one slot for the outer and inner roles, after which it surfaces as silent
 *  memory corruption. */
// Substitutions this substGets call tree performed on INTERIOR nodes (root
// replacements are visible to the caller by identity; interior swaps are not).
// Callers snapshot/compare the counter instead of deep clone+equal per
// statement — same detection, none of the copies.
let substHits = 0
// Write log for the current root substGets call: every ARRAY-form local write
// it traverses ('\0g'+name marks a global.set), plus a memory-write flag.
// Recording rides the recursion substGets already does, replacing the three
// extra full-subtree walks the old code paid per statement: the per-sibling
// staleness walk here, and forwardPropagate's `known`-map staleness walk +
// writesMemory scan after each root call. Substituted values never add writes
// (canSubst admits only pure values / tiny consts / copies, and IMPURE_OPS
// makes every write op impure), so logging the pre-substitution traversal is
// exact. Flat (bare-token) writes are NOT logged — matching the array-only
// walks this replaces; forwardPropagate's flat-token barrier handles those.
// `let`, not `const`: region-arena's regionExit rebinds this on relocation
// (see runRounds) — SW is a real jz-heap ARRAY once this file is itself
// compiled by jz's self-host kernel, and fa3fe0e's `SW.length = 0` drain
// only cleared its LOGICAL content, never its own backing pointer. A region
// exit is a moving-GC safepoint: SW's pointer is a module-scope global
// outside [ast, dirty, snapshots, opts.constF64], so a mid-round growth
// (arrGrow relocating SW to a fresh, round-local address) left that address
// unrooted — reclaimed at the SAME exit that drained SW's length, while the
// global pointer kept referencing it. The NEXT round's substGets push then
// read/wrote through the stale pointer into whatever the reclaim now put
// there (kernel-scale finding, self-hosted jz: .work/research.md §Region
// arena, "TEMPORAL BISECTION" + this follow-up — the corrupting write was
// $__arr_push1 called from substGets, every single occurrence, one call
// site, landing on a freshly-allocated Map's header). Fixed the same way
// dirty/snapshots/constF64 already are: SW rides the root bundle below and
// gets rebound to its relocated (or unchanged, if durable) pointer.
// The effect log of the statement substGets is walking, in evaluation order: SW the
// locals (and \0g-prefixed globals) written, SW_MEM the count of memory writes,
// SW_EXT the count of calls and throws. Counts, not flags: a sibling evaluated
// after an effect must see it whether or not an earlier one already happened. An
// instruction's own effect is logged after its operands, where wasm performs it.
let SW = []
let SW_MEM = 0
let SW_EXT = 0
const purgeMem = (m) => { for (const [key, t] of m) if (t.readsMem) m.delete(key) }
// A single-use trapping value is MOVED to its use: its defining set goes with it,
// here, because a dead store of a trapping value is never discarded later (the trap
// would run twice, or at the old place as well as the new).
const retireMovedDef = (k) => {
  if (!k.trap || !k.singleUse || !k.def) return
  cntSub(k.def); k.def.length = 1; k.def[0] = 'nop'; k.def = null
}
const purgeExt = (m) => { for (const [key, t] of m) if (t.ext) m.delete(key) }
const isExtEffect = (op) => op === 'call' || op === 'call_indirect' || op === 'call_ref' || op === 'return_call' || op === 'return_call_indirect' ||
  op === 'return_call_ref' || op === 'throw' || op === 'throw_ref'
// Evaluate pure constant expressions through dominating local definitions without
// expanding wide constants at every use. Keep the original encoding cost so a
// folded value replaces the expression only when it does not grow the body.
// Transitive definitions can share an expression many times; cap total visits as
// well as depth so a diamond of local definitions cannot expand exponentially.
const constantExpr = (node, known, depth = 0, budget = 256) => {
  if (!Array.isArray(node) || depth > 32 || budget < 1) return null
  if (getConst(node)) return [node, constInstrSize(node), 1]
  if (node[0] === 'local.get') {
    const value = known.get(node[1])?.val
    const folded = value && constantExpr(value, known, depth + 1, budget - 1)
    return folded ? [folded[0], 2, folded[2] + 1] : null
  }
  if (!FOLDABLE[node[0]] || (node.length !== 2 && node.length !== 3)) return null
  const expr = [node[0]]
  let bytes = ownBytes(node), visits = 1
  for (let i = 1; i < node.length; i++) {
    const child = constantExpr(node[i], known, depth + 1, budget - visits)
    if (!child) return null
    expr.push(child[0]); bytes += child[1]; visits += child[2]
  }
  const folded = foldNode(expr)
  return folded && getConst(folded) ? [folded, bytes, visits] : null
}

// `d`: the level of `node` in the statement substGets was called for; a value lands
// only where its height keeps the statement within FORWARD_DEPTH.
const substGets = (node, known, d = 0) => {
  if (!Array.isArray(node)) return node
  const op = node[0]
  if (known.size && FOLDABLE[op]) {
    const folded = constantExpr(node, known)
    if (folded && constInstrSize(folded[0]) <= folded[1]) return folded[0]
  }
  if (op === 'local.get' && node.length === 2) {
    const k = typeof node[1] === 'string' && known.get(node[1])
    if (k && canSubst(k) && d + k.height <= FORWARD_DEPTH) { retireMovedDef(k); return clone(k.val) }
    return node
  }
  let inner = known
  // A loop's back edge runs its body again after any write in it: the same entries enter it
  // here, inside an expression, as enter one at statement level (forwardPropagate's branch scope).
  if (op === 'loop' && known.size) {
    for (const [name, k] of known) {
      const uses = CNT?.get(name)
      if (!getConst(k.val) || constInstrSize(k.val) > 3 || !canSubst(k) || !uses || uses.sets + uses.tees !== 1) {
        if (inner === known) inner = new Map(known)
        inner.delete(name)
      }
    }
  }
  if (isBranchScope(op)) {
    let cloned = null
    // Direct recursion instead of walk(): fires on EVERY branch-scope node entered
    // (if/loop/block/then/else) — profiled as substGets's single hottest traversal,
    // dominant on deeply-nested control flow (each nesting level re-scans its own
    // subtree). Array-only: a local.set/tee is never a flat-form leaf when it IS
    // `n` (leaf/flat refs are bare op-mnemonic tokens, not `n[0]`), so walk's
    // leaf-visit branch never matched here — skip it outright instead of paying
    // the generic dispatch to discover that every time.
    const rec = (n) => {
      if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string' && inner.has(n[1])) {
        if (!cloned) cloned = new Map(inner)
        cloned.delete(n[1])
      }
      for (let i = 1; i < n.length; i++) if (Array.isArray(n[i])) rec(n[i])
    }
    rec(node)
    if (cloned) inner = cloned
  }
  for (let i = 1; i < node.length; i++) {
    const w0 = SW.length, m0 = SW_MEM, e0 = SW_EXT
    const r = substGets(node[i], inner, d + 1)
    if (r !== node[i]) { cntSub(node[i]); cntAdd(r); node[i] = r; substHits++ }
    // WASM evaluates operands left-to-right. A `local.set`/`local.tee` in this
    // child updates the local before the next sibling reads it — drop tracked
    // entries that are now stale, else a pre-tee constant leaks into the next
    // sibling's `local.get` (visible after `coalesceLocals` aliases the tee'd
    // local with a sibling-read local, e.g. `alloc($x<<3, $x)` collapsing to
    // `alloc(BIG, SMALL)`). The child's writes are exactly SW[w0..] — logged
    // during its own recursion, no re-walk. A store or a call in this child
    // likewise precedes the next sibling: a tracked load, global read, call or
    // trapping value substituted there would evaluate after an effect it was
    // defined before.
    if (i + 1 < node.length) {
      if (SW.length > w0) {
        if (inner === known) inner = new Map(known)
        for (let k = w0; k < SW.length; k++) {
          const w = SW[k]
          if (w.charCodeAt(0) === 0) purgeGlobalRefs(inner, w.slice(2))
          else { inner.delete(w); purgeRefs(inner, w) }
        }
      }
      if (SW_MEM > m0 || SW_EXT > e0) {
        if (inner === known) inner = new Map(known)
        if (SW_MEM > m0) purgeMem(inner)
        if (SW_EXT > e0) purgeExt(inner)
      }
    }
  }
  // this instruction's own effect, after its operands: a table write is external
  // state as well (a tracked table.get or call_indirect result is stale past it)
  if (typeof op === 'string') {
    if ((op === 'local.set' || op === 'local.tee') && typeof node[1] === 'string') SW.push(node[1])
    else if (op === 'global.set' && typeof node[1] === 'string') SW.push('\0g' + node[1])
    else if (isMemWrite(op)) { SW_MEM++; if (op.startsWith('table.')) SW_EXT++ }
    else if (isExtEffect(op)) SW_EXT++
  }
  return node
}

/** Collect tiny constants written unconditionally while an `if` condition is
 * evaluated. Every arm starts after the condition, so those values dominate
 * arm reads. Stop at nested structured control: a tee in one of its paths need
 * not execute. Later writes in the eager expression replace earlier facts in
 * WebAssembly's left-to-right evaluation order. */
const conditionConsts = (node) => {
  let known = null
  const rec = (n) => {
    if (!Array.isArray(n)) return
    const op = n[0]
    if (isBranchScope(op) || op === 'try' || op === 'try_table') return
    if ((op === 'local.set' || op === 'local.tee') && typeof n[1] === 'string') {
      if (n.length === 3) rec(n[2]) // the value evaluates before the write
      if (n.length === 3 && isTinyConst(n[2])) (known ||= new Map()).set(n[1], {
        val: n[2], pure: true, refs: new Set(), grefs: new Set(),
        readsMem: false, ext: false, singleUse: false, copy: false, depth: 0, height: 1
      })
      else known?.delete(n[1])
      return
    }
    for (let i = 1; i < n.length; i++) rec(n[i])
  }
  rec(node)
  return known
}

/** Propagate condition-written tiny constants into arms at any expression
 * depth. An `if` commonly appears as a local.set value, so the straight-line
 * scope driver cannot limit this to statement-root ifs. */
const propagateConditionConsts = (ifs) => {
  let changed = false
  for (const n of ifs) {
    const { cond, thenBranch, elseBranch } = parseIf(n)
    const known = conditionConsts(cond)
    if (!known?.size) continue
    for (const arm of [thenBranch, elseBranch]) {
      if (!arm) continue
      const h0 = substHits
      SW.length = 0; SW_MEM = 0; SW_EXT = 0
      substGets(arm, new Map(known))
      if (substHits !== h0) changed = true
    }
  }
  return changed
}

/**
 * Forward propagation pass: track local.set values and substitute local.gets.
 * Returns true if any substitution was made.
 * @param {Array} funcNode
 * @param {Set<string>} params
 * @param {Map<string,{gets:number,sets:number,tees:number}>} useCounts
 */
const forwardPropagate = (funcNode, params, useCounts) => {
  let changed = false
  const getUseCount = name => useCounts.get(name) || { gets: 0, sets: 0, tees: 0 }
  const known = new Map()
  // depth of flat (bare-token) control nesting; each binding records the depth it
  // was created at — see the bare-token barrier below for why that bounds validity
  let depth = 0

  for (let i = 1; i < funcNode.length; i++) {
    const instr = funcNode[i]
    // Flat-form instructions live as bare sibling TOKENS, invisible to the array
    // handlers below (wax: folded exprs inside a flat control skeleton). Only
    // tokens that can invalidate a binding are barriers; bare VALUE ops can't
    // touch locals, so tracking flows straight across them. Validity across flat
    // control rests on one structural fact: wasm forward-branches only to ends of
    // ENCLOSING blocks, so any path that skips a write also skips every later
    // point inside the write's block — a binding is path-valid anywhere within
    // the flat block that created it, and dies at that block's 'end'/'else'.
    // A 'loop' back-edge re-executes an unknown suffix, so only bindings whose
    // local has no other write and whose value reads no mutable state (locals,
    // globals, memory, calls) may cross a loop header.
    if (!Array.isArray(instr)) {
      if (typeof instr !== 'string') continue
      if (instr === 'block' || instr === 'if') depth++
      else if (instr === 'loop') {
        depth++
        for (const [key, t] of known) {
          const uses = getUseCount(key)
          if (!(uses.sets + uses.tees <= 1 && t.pure && !t.refs.size && !t.ext)) known.delete(key)
        }
      }
      else if (instr === 'else') { for (const [key, t] of known) if (t.depth >= depth) known.delete(key) }
      else if (instr === 'end') { depth = depth > 0 ? depth - 1 : 0; for (const [key, t] of known) if (t.depth > depth) known.delete(key) }
      else if (instr === 'try' || instr === 'try_table') { depth++; known.clear() }
      else if (instr === 'delegate') { depth = depth > 0 ? depth - 1 : 0; known.clear() }
      else if (instr === 'catch' || instr === 'catch_all') known.clear()
      else if (instr === 'local.set' || instr === 'local.tee') {
        const tgt = funcNode[i + 1]
        if (typeof tgt === 'string') { known.delete(tgt); purgeRefs(known, tgt) }
        else known.clear() // numeric index may alias a tracked name — give up
      }
      else if (instr === 'global.set') {
        const tgt = funcNode[i + 1]
        typeof tgt === 'string' ? purgeGlobalRefs(known, tgt) : known.clear()
      }
      else if (instr === 'call' || instr === 'call_indirect' || instr === 'return_call' || instr === 'return_call_indirect') {
        for (const [key, tracked] of known) if (tracked.ext) known.delete(key)
      }
      else if (instr.includes('.store') || instr === 'memory.copy' || instr === 'memory.fill' || instr === 'memory.init' ||
               (instr.includes('.atomic.') && !instr.endsWith('.load'))) {
        for (const [key, tracked] of known) if (tracked.readsMem) known.delete(key)
      }
      continue
    }
    const op = instr[0]

    if (op === 'param' || op === 'result' || op === 'local' || op === 'type' || op === 'export') continue

    // Track local.set / local.tee values (tee writes too — its result also leaves
    // the value on the stack but the local is updated identically to set).
    if ((op === 'local.set' || op === 'local.tee') && instr.length === 3 && typeof instr[1] === 'string') {
      // substGets returns its argument unchanged unless the whole subtree
      // resolves to a substitution (bare `(local.get $x)` root case) — assign
      // back so the bare-RHS pattern actually propagates.
      SW.length = 0; SW_MEM = 0; SW_EXT = 0
      const sr = substGets(instr[2], known, 1)
      if (sr !== instr[2]) { cntSub(instr[2]); cntAdd(sr); instr[2] = sr; changed = true }
      // Nested `local.set`/`local.tee` inside the RHS already ran when the next
      // statement begins — drop tracked values that read those locals, else a
      // later `local.get` substitutes a stale expression (e.g. `$ptr`'s
      // `(local.get $ai0)` after a nested `(local.tee $ai0 …)` overwrites it).
      // The RHS's writes are the SW log substGets just filled — no re-walk.
      for (const w of SW) {
        if (w.charCodeAt(0) === 0) purgeGlobalRefs(known, w.slice(2))
        else { known.delete(w); purgeRefs(known, w) }
      }
      const uses = getUseCount(instr[1])
      purgeRefs(known, instr[1]) // entries that read this local just went stale
      // Any tracked value whose RHS reads memory must be invalidated by the
      // RHS itself if it writes memory (rare — only via nested store/copy/etc.,
      // which would also pass through the post-statement purge below); one
      // whose RHS reads callable state, by a call nested in this RHS.
      if (SW_MEM) purgeMem(known)
      if (SW_EXT) purgeExt(known)
      const facts = scanVal(instr[2])
      known.set(instr[1], {
        val: instr[2], pure: isPure(instr[2]),
        refs: facts.refs, grefs: facts.grefs, readsMem: facts.mem, ext: facts.ext, trap: facts.trap,
        def: op === 'local.set' ? instr : null,
        singleUse: uses.gets <= 1 && uses.sets <= 1 && uses.tees === 0,
        copy: isLocalCopy(instr[2], instr[1]),
        depth, height: facts.height
      })
      continue
    }

    // An if's TEST evaluates before the branch is entered — substitute into it
    // with the pre-branch knowledge before invalidating. substGets mutates
    // INTERIOR nodes in place and returns the same root — a root compare misses
    // those, and an unreported substitution skips the driver's use-count refresh,
    // handing sinkSets stale counts (its single-use substitute then deletes a
    // store whose second, freshly-substituted read still exists: an orphaned get
    // reading zero — one wrong NaN-boxed byte in a self-hosted compile).
    if (op === 'if') {
      const { condIdx, cond } = parseIf(instr)
      if (Array.isArray(cond)) {
        const h0 = substHits
        SW.length = 0; SW_MEM = 0; SW_EXT = 0   // log unused: the branch-scope clear below covers cond writes
        const r = substGets(cond, known, 1)
        if (r !== cond) { cntSub(cond); cntAdd(r); instr[condIdx] = r; changed = true }
        else if (substHits !== h0) changed = true
      }
    }
    // Invalidate at control-flow boundaries
    if (isBranchScope(op)) {
      // A dominating, sole definition of a small constant remains valid inside
      // control flow. Reuse the function census; no loop-body proof scan needed.
      for (const [name, k] of known) {
        const uses = getUseCount(name)
        if (!getConst(k.val) || constInstrSize(k.val) > 3 || !canSubst(k) || uses.sets + uses.tees !== 1) known.delete(name)
      }
      if (known.size) {
        const h0 = substHits
        SW.length = 0; SW_MEM = 0; SW_EXT = 0
        substGets(instr, known)
        if (substHits !== h0) changed = true
      }
      known.clear()
    }
    // Calls invalidate tracked values that read state a callee can mutate
    // (memory, globals, tables, nested calls). Pure expressions over locals
    // and constants survive — callees can't reach caller locals.
    if (op === 'call' || op === 'call_indirect' || op === 'return_call' || op === 'return_call_indirect')
      for (const [key, tracked] of known) if (tracked.ext) known.delete(key)

    // Substitute: standalone local.get (walkPost can't replace root)
    if (op === 'local.get' && instr.length === 2 && typeof instr[1] === 'string') {
      const tracked = known.get(instr[1])
      if (tracked && canSubst(tracked) && tracked.height <= FORWARD_DEPTH) {
        retireMovedDef(tracked)
        const replacement = clone(tracked.val)
        cntSub(instr)
        instr.length = 0; instr.push(...(Array.isArray(replacement) ? replacement : [replacement]))
        cntAdd(instr)
        changed = true; continue
      }
    }

    // Substitute nested local.gets (skip control-flow nodes — locals may be reassigned inside)
    if (op !== 'block' && op !== 'loop' && op !== 'if') {
      const h0 = substHits
      SW.length = 0; SW_MEM = 0; SW_EXT = 0
      const replacement = substGets(instr, known)
      if (replacement !== instr) { cntSub(instr); cntAdd(replacement); funcNode[i] = replacement; changed = true }
      else if (substHits !== h0) changed = true
      // Invalidate tracking for any names written by a nested set/tee — those
      // writes happened mid-expression and the substGets above used the
      // pre-write tracked value (correct), but later reads must see the new
      // (untracked) value, not the stale constant. The statement's writes are
      // the SW log substGets just filled — no re-walk.
      for (const w of SW) {
        if (w.charCodeAt(0) === 0) purgeGlobalRefs(known, w.slice(2))
        else { known.delete(w); purgeRefs(known, w) }
      }
      // Memory write in this statement (any nested store / memory.copy / etc.)
      // invalidates every tracked value whose RHS reads memory: inlining one
      // later would substitute a now-stale load. Without this, a swap idiom
      //   (local.set $t (f64.load $p)) (f64.store $p (f64.load $q)) (f64.store $q (local.get $t))
      // collapses to two stores that round-trip the same value:
      //   (f64.store $p (f64.load $q)) (f64.store $q (f64.load $p))   ;; bug
      if (SW_MEM) purgeMem(known)
      // A call nested in this statement (`(drop (i32.add (call $f) …))`, a set whose
      // RHS calls) is the statement-level call above, one level down.
      if (SW_EXT) purgeExt(known)
    }
  }

  return changed
}

/**
 * A `(local.set $x V)` (pure V) immediately before a `loop` is dead when the write can
 * never be observed: (a) inside the loop, every path from the top reaches a write of $x
 * before any read — checked by an evaluation-order scan where if-arms fork (a read
 * counts against EITHER arm, a def only when BOTH arms guarantee it), nested loops and
 * try_table are opaque (reads fail, defs aren't credited), br/br_table/return end their
 * path, br_if falls through, and any br inside a block resets the def state after it —
 * and (b) $x is read NOWHERE outside that loop body, so the loop's exit-time value is
 * unobservable regardless of which exit path ran (the counterexample class: a zero-trip
 * inner loop leaking the previous outer iteration's value to a post-loop read).
 */
const deadThroughLoop = (funcNode, name, loop) => {
  let total = 0, inside = 0
  walkN(funcNode, n => { if (Array.isArray(n) && n[0] === 'local.get' && n[1] === name) total++ })
  walkN(loop, n => { if (Array.isArray(n) && n[0] === 'local.get' && n[1] === name) inside++ })
  if (total !== inside) return false // (b) — read outside the loop may observe it
  const readsAny = (n) => { let r = false; walkN(n, c => { if (Array.isArray(c) && c[0] === 'local.get' && c[1] === name) r = true }); return r }
  const hasBr = (n) => { let r = false; walk(n, c => { const o = Array.isArray(c) ? c[0] : c; if (o === 'br' || o === 'br_if' || o === 'br_table') r = true }); return r }
  const scanList = (list, from, def) => {
    for (let i = from; i < list.length; i++) {
      const r = scanExpr(list[i], def)
      if (!r.ok) return r
      def = r.def
      if (r.end) return { ok: true, def, end: true }
    }
    return { ok: true, def }
  }
  const scanExpr = (n, def) => {
    if (!Array.isArray(n)) {
      if (typeof n === 'string' && OPCODE[n] !== undefined) return { ok: false } // flat token — order unattributable
      return { ok: true, def }
    }
    const op = n[0]
    if (op === 'param' || op === 'result' || op === 'type' || op === 'local' || op === 'export') return { ok: true, def }
    if (op === 'local.get') return n[1] === name && !def ? { ok: false } : { ok: true, def }
    if (op === 'local.set' || op === 'local.tee') {
      const r = n.length > 2 ? scanExpr(n[2], def) : { ok: true, def }
      if (!r.ok || r.end) return r
      return { ok: true, def: r.def || n[1] === name }
    }
    if (op === 'if') {
      const { condIdx, thenBranch, elseBranch } = parseIf(n)
      let d = def
      for (let k = 1; k <= condIdx && k < n.length; k++) {
        if (n[k] === thenBranch || n[k] === elseBranch) continue
        const r = scanExpr(n[k], d)
        if (!r.ok || r.end) return r
        d = r.def
      }
      const t = thenBranch ? scanList(thenBranch, 1, d) : { ok: true, def: d }
      if (!t.ok) return t
      const e = elseBranch ? scanList(elseBranch, 1, d) : { ok: true, def: d }
      if (!e.ok) return e
      return { ok: true, def: (t.end ? d : t.def) && (e.end ? d : e.def) }
    }
    if (op === 'loop' || op === 'try_table') return readsAny(n) ? { ok: false } : { ok: true, def }
    if (op === 'block') {
      const r = scanList(n, 1, def)
      if (!r.ok) return r
      // brs inside a block reconverge after it: a def already made before the block
      // survives; one made inside only counts when nothing could jump around it
      return { ok: true, def: def || (r.def && !hasBr(n)) }
    }
    if (op === 'br' || op === 'br_table' || op === 'return' || op === 'unreachable' || op === 'throw' ||
        op === 'return_call' || op === 'return_call_indirect') {
      let d = def
      for (let k = 1; k < n.length; k++) { const r = scanExpr(n[k], d); if (!r.ok) return r; d = r.def }
      return { ok: true, def: d, end: true }
    }
    let d = def
    for (let k = 1; k < n.length; k++) {
      const r = scanExpr(n[k], d)
      if (!r.ok || r.end) return r
      d = r.def
    }
    return { ok: true, def: d }
  }
  return scanList(loop, 1, false).ok
}

/**
 * Sink (local.set $x V) into the next statement when that statement's FIRST-evaluated
 * instruction is (local.get $x): sole-use pairs substitute V outright, multi-use ones
 * fuse into (local.tee $x V). Subsumes the old adjacent-only set/get-pair and tee
 * passes — the get may sit arbitrarily deep (call argument, store address, br_if
 * condition) as long as it is on the first-evaluated path, which keeps V's
 * evaluation order identical.
 * @param {Array} funcNode - straight-line scope (body / block / then / else)
 * @param {Set<string>} params
 * @param {Map<string,{gets:number,sets:number,tees:number}>} useCounts
 */
/** True if any conditionally- or repeatedly-entered construct appears anywhere in `n`
 *  — a `local.tee` found inside one does not dominate its following siblings. */
const hasConditional = (n) => {
  let found = false
  walkN(n, x => { if (Array.isArray(x) && (x[0] === 'if' || x[0] === 'loop' || x[0] === 'block' ||
    x[0] === 'then' || x[0] === 'else' || x[0] === 'try_table')) found = true })
  return found
}

/**
 * Defer a costly pure local initializer to its exclusive value arms. A select
 * tree evaluates every arm, even when each value is consumed on only one path.
 * Copying the initializer into those paths and using `if` avoids that work.
 *
 * One static definition, all reads in one nearby expression, at most one read
 * per taken path and some path with no read. Crossed statements cannot change
 * inputs; expressions contain only named locals and trap-free scalar ops.
 * Bounded duplication is an explicit speed-profile trade, before local reuse.
 */
const lazySelect = (ast) => {
  const pure = n => {
    if (!Array.isArray(n)) return false
    const op = n[0]
    if (op === 'local.get') return n.length === 2
    if (op === 'select') return n.length === 4 && n.slice(1).every(pure)
    if (op === 'if') return n.length === 5 && n[1]?.[0] === 'result' && n[1].length === 2 &&
      n[3]?.[0] === 'then' && n[3].length === 2 && n[4]?.[0] === 'else' && n[4].length === 2 &&
      pure(n[2]) && pure(n[3][1]) && pure(n[4][1])
    if (typeof op !== 'string' || !(SELTREE_OK.test(op) || /^(f32|f64)\.div$/.test(op))) return false
    return op.endsWith('.const') ? n.length === 2 : n.slice(1).every(pure)
  }
  const cost = n => {
    let c = 0
    walkN(n, x => { if (x[0] !== 'local.get' && !x[0].endsWith('.const')) c++ })
    return c
  }
  for (const fn of funcsOf(ast)) {
    if (hasFlatCode(fn)) continue
    let counts = countLocalUses(fn)
    if ([...counts.keys()].some(n => typeof n !== 'string' || n[0] !== '$')) continue
    const types = new Map(fn.filter(n => Array.isArray(n) && (n[0] === 'param' || n[0] === 'local')).map(n => [n[1], n[2]]))
    const type = n => n[0] === 'local.get' ? types.get(n[1]) : n[0] === 'select' ? type(n[1]) : n[0] === 'if' ? n[1][1] : resultType(n[0])
    const scopes = []
    walkN(fn, n => { if (isScopeNode(n)) scopes.push(n) })
    for (const scope of scopes) for (let i = 1; i < scope.length - 1; i++) {
      const set = scope[i]
      if (!Array.isArray(set) || set[0] !== 'local.set' || set.length !== 3 || !pure(set[2])) continue
      const name = set[1], uses = counts.get(name), work = cost(set[2])
      if (!uses || uses.sets !== 1 || uses.tees || uses.gets < 1 || uses.gets > 4 || work < 8 || work > 32) continue
      const inputs = new Set()
      walkN(set[2], n => { if (n[0] === 'local.get') inputs.add(n[1]) })
      if (inputs.has(name)) continue
      for (let j = i + 1; j < scope.length && j <= i + 5; j++) {
        const stmt = scope[j]
        if (!Array.isArray(stmt)) break
        const reads = countLocalUses(stmt).get(name)?.gets || 0
        if (!reads) {
          if (stmt[0] !== 'local.set' || stmt.length !== 3 || !pure(stmt[2]) || inputs.has(stmt[1])) break
          continue
        }
        const val = stmt[0] === 'local.set' && stmt.length === 3 ? stmt[2] : stmt
        if (reads !== uses.gets || !pure(val)) break
        // [least reads on a path, most reads on a path, static reads]. Selects
        // are priced as lazy here; only the selected arm will remain eager.
        const ranges = new Map()
        const range = n => {
          let r = [0, 0, 0]
          if (n[0] === 'local.get') r = n[1] === name ? [1, 1, 1] : r
          else if (n[0] === 'select' || n[0] === 'if') {
            const sel = n[0] === 'select', c = range(n[sel ? 3 : 2])
            const a = range(sel ? n[1] : n[3][1]), b = range(sel ? n[2] : n[4][1])
            r = [c[0] + Math.min(a[0], b[0]), c[1] + Math.max(a[1], b[1]), c[2] + a[2] + b[2]]
          } else for (let k = 1; k < n.length; k++) if (Array.isArray(n[k])) {
            const x = range(n[k]); r = [r[0] + x[0], r[1] + x[1], r[2] + x[2]]
          }
          ranges.set(n, r)
          return r
        }
        const r = range(val)
        if (r[0] !== 0 || r[1] !== 1) break
        let root = null
        walkN(val, n => { if (!root && (n[0] === 'select' || n[0] === 'if') && ranges.get(n)?.[2] === reads) root = n })
        if (!root || !/^[if](32|64)$/.test(type(root))) break
        const rewrite = n => {
          if (n[0] === 'local.get' && n[1] === name) return clone(set[2])
          if (n[0] === 'select' && ranges.get(n)?.[2]) return ['if', ['result', type(n)], rewrite(n[3]), ['then', rewrite(n[1])], ['else', rewrite(n[2])]]
          return n.map((x, k) => k && Array.isArray(x) ? rewrite(x) : x)
        }
        const out = rewrite(root)
        root.splice(0, root.length, ...out)
        scope.splice(i--, 1)
        counts = countLocalUses(fn)
        break
      }
    }
  }
  return ast
}

/**
 * Sink a pure, trap-free `(local.set $X Expr)` into the sole `if`-arm that reads it,
 * when it sits immediately before that `if`. An eagerly-computed pre-branch value that
 * only one arm ever consumes gains nothing from running on the other path — moving it
 * to be the arm's first statement is execution-order-neutral (it was already the next
 * thing to run on that path) and lets a later `sinkSets` sweep fuse it with the arm's
 * first use into a `tee`. Requires: a PURE condition (Expr crosses its evaluation — a
 * cond that writes state Expr reads would change the sunk value); exactly one arm
 * (not both, not neither) references $X; and $X has no other occurrence anywhere in
 * the function (so nothing after the `if`, and no other arm, needs it).
 */
const sinkIntoBranch = (scope, params, counts) => {
  let changed = false
  for (let i = 1; i < scope.length - 1; i++) {
    const st = scope[i]
    if (!(Array.isArray(st) && st[0] === 'local.set' && st.length === 3 && typeof st[1] === 'string' &&
          Array.isArray(st[2]) && isPure(st[2]) && !hasTrap(st[2]))) continue
    const name = st[1]
    const nxt = scope[i + 1]
    if (!(Array.isArray(nxt) && nxt[0] === 'if')) continue
    const { cond, thenBranch, elseBranch } = parseIf(nxt)
    if (!Array.isArray(cond) || !isPure(cond)) continue
    let condTouches = false
    walkN(cond, n => { if (Array.isArray(n) && typeof n[1] === 'string' && n[1] === name &&
      (n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee')) condTouches = true })
    if (condTouches) continue
    const touchCount = (branch) => {
      if (!branch) return 0
      let c = 0
      walkN(branch, n => { if (Array.isArray(n) && typeof n[1] === 'string' && n[1] === name &&
        (n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee')) c++ })
      return c
    }
    const inThen = touchCount(thenBranch), inElse = touchCount(elseBranch)
    if ((inThen > 0) === (inElse > 0)) continue // must be exactly one arm
    const target = inThen ? thenBranch : elseBranch
    // total occurrences in the whole function must equal exactly this set + the
    // uses inside the target arm — nothing else anywhere reads/writes $X
    const total = counts.get(name)
    const totalOccur = total ? total.gets + total.sets + total.tees : 0
    if (totalOccur !== 1 + (inThen || inElse)) continue
    scope.splice(i, 1)
    target.splice(1, 0, st)
    changed = true
    i--
  }
  return changed
}

/**
 * Fuse a plain copy `(local.set $A (local.get $B))` into an earlier, dominating
 * `(local.tee $B V)` found by scanning backward through a short run of straight-line
 * (branch-free) sibling statements: rename that tee's target to $A and drop the copy.
 * Sound when — $B is a non-param written exactly once (that tee) and read exactly
 * once (this copy, so nothing survives $B's name afterward); the scan never crosses
 * a statement containing a conditional/loop (a tee inside one wouldn't dominate),
 * nor one control may leave (where it goes, $A holds what it held ahead of the copy);
 * and NOTHING between the tee and the copy touches $A — including the tee's own
 * statement (an $A operand evaluated after the tee would read the renamed write).
 */
const mergeCopyThroughTee = (scope, params, counts, inTry = false) => {
  let changed = false
  for (let i = 1; i < scope.length; i++) {
    const st = scope[i]
    if (!(Array.isArray(st) && st[0] === 'local.set' && st.length === 3 &&
          Array.isArray(st[2]) && st[2][0] === 'local.get' && st[2].length === 2)) continue
    const A = st[1], B = st[2][1]
    if (typeof A !== 'string' || typeof B !== 'string' || A === B) continue
    if (params.has(B)) continue
    const cb = counts.get(B)
    if (!cb || cb.sets !== 0 || cb.tees !== 1 || cb.gets !== 1) continue
    let teeNode = null
    for (let j = i - 1; j >= 1 && j >= i - 5; j--) {
      const prev = scope[j]
      if (!Array.isArray(prev) || hasConditional(prev) || mayLeave(prev, inTry)) break
      let touchesA = false, tee = null
      walkN(prev, n => {
        if (!Array.isArray(n)) return
        if (n[0] === 'local.tee' && n.length === 3 && n[1] === B) tee = n
        else if (typeof n[1] === 'string' && n[1] === A &&
          (n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee')) touchesA = true
      })
      if (tee) { if (!touchesA) teeNode = tee; break }
      if (touchesA) break
    }
    if (!teeNode) continue
    cntSub(teeNode); teeNode[1] = A; cntAdd(teeNode)
    cntSub(st)
    scope.splice(i, 1)
    changed = true
    i--
  }
  return changed
}

// Two adjacent sets whose reads sit under one commutative integer node in
// ANTI-order can never both sink — each value would have to cross the other's
// effects. Swapping the node's (pure, trap-free) operands reorders the reads to
// match statement order; the ordinary sink then fuses both, preserving the
// original side-effect order. Pure arms make the swap itself unobservable, and
// the anti-order trigger makes it idempotent.
const COMMUTATIVE = new Set(['i32.add', 'i32.mul', 'i32.and', 'i32.or', 'i32.xor',
  'i64.add', 'i64.mul', 'i64.and', 'i64.or', 'i64.xor'])
const commuteForSink = (scope) => {
  let changed = false
  for (let i = 1; i < scope.length - 2; i++) {
    const a = scope[i], b = scope[i + 1], stmt = scope[i + 2]
    if (!Array.isArray(a) || a[0] !== 'local.set' || a.length !== 3 || typeof a[1] !== 'string') continue
    if (!Array.isArray(b) || b[0] !== 'local.set' || b.length !== 3 || typeof b[1] !== 'string' || a[1] === b[1]) continue
    if (!Array.isArray(stmt)) continue
    const gets = (sub, name) => { let k = 0; walkN(sub, c => { if (Array.isArray(c) && c[0] === 'local.get' && c[1] === name) k++ }); return k }
    // a sinks into b first; swapping stmt would put a read before b's own sink.
    if (gets(b[2], a[1])) continue
    walkN(stmt, n => {
      if (!Array.isArray(n) || !COMMUTATIVE.has(n[0]) || n.length !== 3) return
      const l = n[1], r = n[2]
      if (!Array.isArray(l) || !Array.isArray(r)) return
      if (gets(l, b[1]) && gets(r, a[1]) && !gets(l, a[1]) && !gets(r, b[1]) &&
          isPure(l) && isPure(r) && !hasTrap(l) && !hasTrap(r)) {
        n[1] = r; n[2] = l
        changed = true
      }
    })
  }
  return changed
}

const sinkSets = (funcNode, params, useCounts, inTry = false) => {
  let changed = false

  // Per-statement interference summaries, memoized by statement IDENTITY (splice-
  // proof): each candidate's bounded lookahead re-examined the same statements —
  // one walk per statement now serves every candidate that crosses it.
  const SINFO = new Map()
  const sinfo = (stmt) => {
    let S = SINFO.get(stmt)
    if (S) return S
    S = { flat: false, touch: new Set(), wL: new Set(), gS: new Set(), gSAny: false, gG: new Set(),
          calls: false, branchy: false, wMem: false, loadish: false, storeish: false }
    walkN(stmt, (n, p2, i2) => {
      if (!Array.isArray(n)) { if (i2 !== 0 && typeof n === 'string' && OPCODE[n] !== undefined) S.flat = true; return }
      const o = n[0]
      if (typeof o !== 'string') return
      if (o === 'local.get' || o === 'local.set' || o === 'local.tee') {
        if (typeof n[1] === 'string') { S.touch.add(n[1]); if (o !== 'local.get') S.wL.add(n[1]) }
      }
      else if (o === 'global.set') { S.gSAny = true; if (typeof n[1] === 'string') S.gS.add(n[1]) }
      else if (o === 'global.get') { if (typeof n[1] === 'string') S.gG.add(n[1]) }
      else if (CALLS.has(o) || o === 'return_call' || o === 'return_call_indirect' || o === 'return_call_ref') S.calls = true
      else if (isBranchScope(o) || o === 'br' || o === 'br_if' || o === 'br_table' || o === 'return' || o === 'unreachable' || THROWS.has(o)) S.branchy = true
      else {
        if (o.includes('.store') || o === 'memory.copy' || o === 'memory.fill' || o === 'memory.init' || o === 'memory.grow' ||
            (o.includes('.atomic.') && !o.endsWith('.load'))) S.wMem = true
        if (o.includes('.load') || o === 'memory.size') S.loadish = true
        if (o.includes('.store') || o === 'memory.copy' || o === 'memory.fill' || o === 'memory.init' || o === 'memory.grow' ||
            o.includes('.atomic') || o.includes('table.')) S.storeish = true
      }
    })
    SINFO.set(stmt, S)
    return S
  }

  for (let i = 1; i < funcNode.length - 1; i++) {
    const setNode = funcNode[i]
    // node[2] must be the folded value EXPRESSION — a bare string there is a
    // trailing stack-style instruction riding the same node, not a value
    if (!Array.isArray(setNode) || setNode[0] !== 'local.set' || setNode.length !== 3 || !Array.isArray(setNode[2])) continue
    const name = setNode[1]
    if (typeof name !== 'string') continue // params sink like locals: past this set the argument value is dead
    const val = setNode[2]
    // The landing site is the statement that first touches $name — a PURE value may
    // cross up to a few non-interfering statements to reach it (bounded lookahead:
    // the win class is near-adjacent; unbounded scans cost quadratic time for
    // nothing). Crossed statements must not write the value's inputs, and when the
    // value reads memory they must not write memory or call out.
    // (vLocals: the locals the value reads, a tee among them; vWrites: those it sets or tees)
    const vLocals = new Set(), vWrites = new Set(), vGlobals = new Set()
    const vScan = (n) => {
      const op = n[0]
      if ((op === 'local.set' || op === 'local.tee') && typeof n[1] === 'string') vWrites.add(n[1])
      if ((op === 'local.get' || op === 'local.tee') && typeof n[1] === 'string') vLocals.add(n[1])
      else if (op === 'global.get' && typeof n[1] === 'string') vGlobals.add(n[1])
      let h = 0
      for (let k = 0; k < n.length; k++) if (Array.isArray(n[k])) { const c = vScan(n[k]); if (c > h) h = c }
      return h + 1
    }
    const vHeight = vScan(val)
    const vMem = readsMemory(val)
    const vPure = isPure(val)
    // A pure value that can trap (div/rem/trunc) must not cross a store, a global
    // write or a call: moved past them, its trap would leave their effects behind.
    const vTrap = hasTrap(val)
    // A value impure ONLY through calls with a known read-only-ish summary may
    // still cross local-only statements — collect the union of callee effects,
    // or null when anything unsummarizable makes the value opaque.
    let vFx = null
    if (!vPure) {
      const u = { wMem: false, rMem: false, wGlob: new Set(), rGlob: new Set() }
      let opaque = false
      walkN(val, (n, parent, idx) => {
        if (!Array.isArray(n)) { if (idx !== 0 && typeof n === 'string' && OPCODE[n] !== undefined) opaque = true; return }
        const o = n[0]
        if (typeof o !== 'string') { opaque = true; return }
        if (o === 'call' || o === 'return_call') {
          const e = callFx(n)
          if (!e) { opaque = true; return }
          u.wMem ||= e.wMem; u.rMem ||= e.rMem
          for (const g of e.wGlob) u.wGlob.add(g)
          for (const g of e.rGlob) u.rGlob.add(g)
        }
        else if (impureOp(o)) opaque = true
      })
      if (!opaque) vFx = u
    }
    let hit = null, skipped = null, hitJ = -1
    for (let j = i + 1; j < funcNode.length && j <= i + 5; j++) {
      const stmt = funcNode[j]
      if (!Array.isArray(stmt)) break // flat token — order unattributable
      const h0 = stmt[0]
      if (h0 === 'param' || h0 === 'result' || h0 === 'local' || h0 === 'type' || h0 === 'export') continue
      const S = sinfo(stmt)
      if (S.touch.has(name)) {
        skipped = new Set()
        hitJ = j
        const state = { reads: false, writes: new Set() }
        hit = stmt[0] === 'local.get' && stmt[1] === name && stmt.length === 2
          ? [funcNode, j, 0] : firstEvalGet(stmt, name, skipped, state)
        // the value, a tee around it where the local stays, lands within FORWARD_DEPTH
        if (hit && hit[2] + vHeight + 1 > FORWARD_DEPTH) hit = null
        // crossed pure subtrees may read globals/memory — an effectful value must
        // not move past them unless its summarized callees write neither
        if (hit && state.reads && !vPure && !(vFx && !vFx.wMem && !vFx.wGlob.size)) hit = null
        // The value now evaluates after the code it crosses, and the two commute only where
        // neither writes a local the other reads or writes: a crossed write clobbers the
        // value's input or the target before its read, and of a local the value writes too it
        // becomes the earlier write, which the value's then overwrites. (The crossed reads of
        // a local the value writes: `skipped`, below.)
        if (hit && state.writes.size && (state.writes.has(name) || [...vLocals, ...vWrites].some(x => state.writes.has(x)))) hit = null
        // An exit can expose caller locals without reading them in the value:
        // a bailout or handler observes writes that originally had not run yet.
        if (hit && state.writes.size && mayLeave(val, inTry)) hit = null
        break
      }
      // a PURE value crosses on interference rules alone; a summarized call-valued
      // one additionally requires the crossed statement to be free of OBSERVABLE
      // writes and calls (the call may trap — a skipped store would be visible
      // post-trap), with reads disjoint from the callee-side writes
      // in a try_table's body a call may throw to a handler that reads the local unset
      let bad = (!vPure && !vFx) || ((vMem || vTrap) && S.wMem) || S.flat || S.branchy ||
        (S.calls && (inTry || vMem || vTrap || vGlobals.size)) || (vTrap && S.gSAny)
      if (!bad) for (const x of vLocals) if (S.wL.has(x)) { bad = true; break }
      if (!bad && S.gS.size) for (const x of vGlobals) if (S.gS.has(x)) { bad = true; break }
      if (!bad && !vPure) {
        bad = S.calls || S.gSAny || S.storeish || (vFx.wMem && S.loadish)
        if (!bad && vFx.wGlob.size) for (const g of S.gG) if (vFx.wGlob.has(g)) { bad = true; break }
      }
      if (bad) break
    }
    if (!hit) continue
    // the sunk value now evaluates AFTER the skipped leaves — it must not write them
    if ([...vWrites].some(x => skipped.has(x))) continue
    const uses = useCounts.get(name) || { gets: 0, sets: 0, tees: 0 }
    // Sole set+get pair → substitute the value outright (decl dies next sweep);
    // otherwise fuse into a tee at the get site. Either way the value's evaluation
    // point is unchanged — the get was the first instruction executed after the set.
    let single = uses.sets === 1 && uses.gets === 1 && uses.tees === 0
    // defense in depth against stale counts: the landing statement itself may hold
    // a SECOND read of the local beyond the hit (the exact shape a missed count
    // refresh produces) — a substitute would orphan it, a tee stays correct
    if (single) {
      let extra = 0
      walkN(funcNode[hitJ], n => { if (Array.isArray(n) && n[0] === 'local.get' && n[1] === name) extra++ })
      if (extra > 1) single = false
    }
    cntSub(hit[0][hit[1]])
    hit[0][hit[1]] = single ? clone(setNode[2]) : ['local.tee', name, clone(setNode[2])]
    cntAdd(hit[0][hit[1]])
    SINFO.delete(funcNode[hitJ]) // the landing statement changed under its summary
    cntSub(setNode)
    funcNode.splice(i, 1)
    changed = true
    i--
  }

  return changed
}

/**
 * Locate the (local.get $name) that is provably the FIRST instruction executed in
 * `stmt`, descending the first-evaluated path: at each level the first non-immediate
 * (array) child of a left-to-right op is what runs first. Annotation heads are
 * skipped; bodies that are entered conditionally or repeatedly (then/else arms,
 * loops, try_table) are opaque — descent stops there. → [parent, idx, level of the
 * get in stmt] or null.
 */
const firstEvalGet = (stmt, name, skipped, state) => {
  // Full evaluation-order scan: operands are visited left-to-right; the target get
  // may sit at any nesting level. A completed subtree may be CROSSED (the sunk value
  // then evaluates after it) only when it is pure and trap-free — its local reads are
  // recorded in `skipped` (the caller verifies the value doesn't write them) and any
  // global/memory read sets `state.reads` (the caller then requires a pure value).
  // Conditionally or repeatedly (re-)entered bodies stay opaque.
  let hit = null
  const scan = (cur, lv) => {
    if (hit) return true
    if (!Array.isArray(cur)) return true
    const h = cur[0]
    if (h === 'loop' || h === 'then' || h === 'else' || h === 'try_table') return false
    for (let i = 1; i < cur.length; i++) {
      const c = cur[i]
      if (!Array.isArray(c)) continue // strings/numbers: immediates, labels, memargs
      const ch = c[0]
      if (ch === 'result' || ch === 'param' || ch === 'type' || ch === 'local' || ch === 'export') continue
      if (ch === 'local.get' && c.length === 2) {
        if (c[1] === name) { hit = [cur, i, lv + 1]; return true }
        skipped?.add(c[1])
        continue
      }
      let containsTarget = false
      walkN(c, x => { if (Array.isArray(x) && x[0] === 'local.get' && x[1] === name) containsTarget = true })
      if (containsTarget) return scan(c, lv + 1) // the target lives here — descend, same rules
      // crossable — a pure trap-free subtree, or one whose only effects are writes to
      // locals (a tee, a set) over such values: collect what it observes, and the locals
      // it writes (the caller refuses a value reading one of them, or the target itself)
      const writes = state?.writes
      if ((isPure(c) && !hasTrap(c)) || (writes && localWritesOnly(c))) {
        walkN(c, x => {
          if (!Array.isArray(x)) return
          if (x[0] === 'local.get' && typeof x[1] === 'string') skipped?.add(x[1])
          else if ((x[0] === 'local.set' || x[0] === 'local.tee') && typeof x[1] === 'string') writes?.add(x[1])
          else if (x[0] === 'global.get' || (typeof x[0] === 'string' && x[0].includes('.load'))) state && (state.reads = true)
        })
        continue
      }
      // first non-crossable child: the spine — descend; failure inside blocks the scan
      return scan(c, lv + 1)
    }
    return true
  }
  const ok = scan(stmt, 0)
  return ok && hit ? hit : null
}

/** A subtree whose only effects are `local.set`/`local.tee` of named locals over pure,
 *  trap-free operands: no call, store, global write, branch or trap anywhere in it. */
const localWritesOnly = (n) => {
  if (!Array.isArray(n)) return typeof n !== 'string' || (!impureOp(n) && !trappingOp(n))
  const op = n[0]
  if (typeof op !== 'string') return false
  if (op === 'local.set' || op === 'local.tee') { if (typeof n[1] !== 'string') return false }
  else if (impureOp(op) || trappingOp(op)) return false
  for (let i = 1; i < n.length; i++) {
    const c = n[i]
    if ((Array.isArray(c) || typeof c === 'string' && OPCODE[c] !== undefined) && !localWritesOnly(c)) return false
  }
  return true
}

/**
 * Remove dead stores and unused local declarations in a reverse pass.
 * Returns true if anything was removed.
 * @param {Array} funcNode
 * @param {Set<string>} params
 * @param {Map<string,{gets:number,sets:number,tees:number}>} useCounts
 */
const eliminateDeadStores = (funcNode, params, useCounts) => {
  let changed = false
  const getPostUseCount = name => useCounts.get(name) || { gets: 0, sets: 0, tees: 0 }

  // Wasm zero-initializes locals — an explicit `(local.set $x (T.const 0))` whose
  // local was never touched before restates the default. The default only holds at
  // FUNCTION entry (this runs per scope — a loop-body scope re-enters with carried
  // values). Candidates: top-level statements only, before any flat control token
  // (inside a loop a reset is load-bearing). Touches: EVERY get/set/tee anywhere
  // reached so far — including nested arms (`(if P (then (set $x 5))) (set $x 0)`
  // keeps the reset) and bare flat-form refs (target = next sibling token).
  if (funcNode[0] === 'func') {
    const touched = new Set()
    // flat control nesting at the current statement — a candidate is valid only at
    // depth 0 (outermost sequence, executed at most once per call; a zero-init
    // inside a flat loop is an each-iteration reset)
    let depth = 0
    const isZero = (v) => {
      const c = getConst(v)
      if (!c) return false
      return c.type === 'i32' ? c.value === 0 : c.type === 'i64' ? c.value === 0n :
        Object.is(c.value, 0) // floats: +0 only — -0 is not the default
    }
    const mark = (n, parent, idx) => {
      if (Array.isArray(n)) {
        if ((n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string') touched.add(n[1])
      } else if (idx > 0 && (n === 'local.get' || n === 'local.set' || n === 'local.tee')) {
        const tgt = parent[idx + 1]
        typeof tgt === 'string' ? touched.add(tgt) : touched.add('*') // numeric ref: give up
      }
    }
    // Direct recursion instead of walk(n, mark): called once per top-level array
    // statement, accumulating `touched` across the whole scope — profiled as this
    // pass's hottest walk site (every statement, every scope, every propagate
    // round). `mark` is unchanged and still serves the flat-token call below;
    // this only replaces the generic per-node dispatch for descent into `n`.
    const rec = (n) => {
      mark(n, null, -1)
      for (let i = 1; i < n.length; i++) { const c = n[i]; if (Array.isArray(c)) rec(c); else mark(c, n, i) }
    }
    for (let i = 1; i < funcNode.length && !touched.has('*'); i++) {
      const n = funcNode[i]
      if (!Array.isArray(n)) {
        if (typeof n !== 'string') continue
        if (n === 'block' || n === 'loop' || n === 'if' || n === 'try' || n === 'try_table') depth++
        else if (n === 'end' || n === 'delegate') depth = depth > 0 ? depth - 1 : 0
        else mark(n, funcNode, i)
        continue
      }
      const op = n[0]
      if (op === 'param' || op === 'result' || op === 'local' || op === 'type' || op === 'export') continue
      if (depth === 0 && op === 'local.set' && n.length === 3 && typeof n[1] === 'string' &&
          !params.has(n[1]) && !touched.has(n[1]) && isZero(n[2])) {
        cntSub(n)
        funcNode.splice(i, 1); i--; changed = true
        continue
      }
      rec(n)
    }
  }

  // Dead tee (statement-level or nested): written but never read back — the value on
  // the stack is all that matters, so unwrap it (the decl dies via the unused sweep).
  walkPostN(funcNode, n => {
    if (Array.isArray(n) && n[0] === 'local.tee' && n.length === 3 &&
        typeof n[1] === 'string' && getPostUseCount(n[1]).gets === 0) {
      changed = true
      if (CNT) { const c = CNT.get(n[1]); if (c) c.tees-- }
      return n[2]
    }
  })

  // Locally-dead tee: the local IS read somewhere, but every path from this tee
  // reaches an unconditional top-level rewrite (or the function's end) before any
  // read — the whole-function gate above can't see that. Conservative forward
  // proof over the FUNC body's top-level siblings only: the tee's own statement
  // may hold no other reference to the local (an operand evaluated after the tee
  // reads the teed value), no sibling may touch the local or branch (recursively,
  // bare flat tokens included) before the kill.
  if (funcNode[0] === 'func') {
    // One summary pass over the body (per-statement local-touch counts, branch/flat
    // flags, tee sites), then candidate scans are index lookups — the naive version
    // re-walked the whole tail of the function per candidate tee.
    const info = []
    let anyTee = false
    for (let i = 0; i < funcNode.length; i++) {
      const stmt = funcNode[i]
      if (!Array.isArray(stmt)) { info.push(null); continue }
      const touches = new Map()
      let branchy = false, flat = false, tees = null
      // Direct recursion instead of walk(): this per-statement summary already
      // turned an O(candidates·tail) rescan into O(n) (see comment above), but
      // still paid the generic walker's per-node callback dispatch on every node
      // of every statement, every propagate round — profiled as this pass's
      // largest single walk site.
      const rec = (n, parent, idx) => {
        const o = n[0]
        if ((o === 'local.get' || o === 'local.set' || o === 'local.tee') && typeof n[1] === 'string') {
          touches.set(n[1], (touches.get(n[1]) || 0) + 1)
          if (o === 'local.tee' && n.length === 3 && parent) (tees ??= []).push([n, parent, idx])
        }
        else if (o === 'br' || o === 'br_if' || o === 'br_table' || o === 'return' || o === 'unreachable' ||
                 o === 'throw' || o === 'return_call' || o === 'return_call_indirect' || o === 'try_table') branchy = true
        for (let i = 1; i < n.length; i++) {
          const c = n[i]
          if (Array.isArray(c)) rec(c, n, i)
          else if (typeof c === 'string' && OPCODE[c] !== undefined) flat = true
        }
      }
      rec(stmt, null, -1)
      if (tees) anyTee = true
      info.push({ touches, branchy, flat, tees,
        setTarget: stmt[0] === 'local.set' && stmt.length === 3 && typeof stmt[1] === 'string' ? stmt[1] : null })
    }
    if (anyTee) for (let i = 1; i < funcNode.length; i++) {
      const inf = info[i]
      if (!inf?.tees || inf.flat) continue
      for (const [n, parent, idx] of inf.tees) {
        if (parent[idx] !== n) continue // an earlier replacement rewrote this slot
        const x = n[1]
        if (inf.touches.get(x) !== 1) continue
        let kill = false, unsafe = false
        for (let j = i + 1; j < funcNode.length && !kill && !unsafe; j++) {
          const jn = info[j]
          if (!jn) {
            const t = funcNode[j]
            if (typeof t === 'string' && OPCODE[t] !== undefined) unsafe = true
            continue
          }
          if (jn.flat) { unsafe = true; continue }
          if (jn.setTarget === x) {
            // the rewrite's RHS must not read x (its own touch is the 1)
            jn.touches.get(x) > 1 ? unsafe = true : kill = true
            continue
          }
          if (jn.branchy || jn.touches.has(x)) unsafe = true
        }
        // reaching the function's end without a read is a kill too — the frame dies
        if (!unsafe) {
          if (CNT) { const c = CNT.get(x); if (c) c.tees-- }
          parent[idx] = n[2]; changed = true
        }
      }
    }
  }

  for (let i = funcNode.length - 1; i >= 1; i--) {
    const sub = funcNode[i]
    if (!Array.isArray(sub)) continue
    const name = typeof sub[1] === 'string' ? sub[1] : null
    if (!name) continue
    const uses = getPostUseCount(name)
    // Dead store: set but never read.
    if (sub[0] === 'local.set' && uses.gets === 0 && uses.tees === 0) {
      // `(local.set $D (CMP (local.tee $L X) CONST))` with $D never read: the
      // comparison is non-trapping and its other operand a literal — only the
      // tee's store matters. Collapse to `(local.set $L X)`.
      if (sub.length === 3 && Array.isArray(sub[2]) && sub[2].length === 3 &&
          /\.(eq|ne|[lg][te](_[su])?)$/.test(sub[2][0])) {
        const [, a, b] = sub[2]
        const tee = Array.isArray(a) && a[0] === 'local.tee' ? a : Array.isArray(b) && b[0] === 'local.tee' ? b : null
        const other = tee === a ? b : a
        if (tee && tee.length === 3 && tee[1] !== name && Array.isArray(other) && other[0]?.endsWith?.('.const')) {
          cntSub(funcNode[i])
          funcNode[i] = ['local.set', tee[1], tee[2]]
          cntAdd(funcNode[i])
          changed = true
          continue
        }
      }
      // `(local.set $x VALUE)` — drop the store with its value, but only when
      // VALUE is discardable; otherwise retain its effects, including traps.
      // A trapping tee still reduces to a set of its live local.
      if (sub.length === 3) {
        if (isDiscardable(sub[2])) { cntSub(sub); funcNode.splice(i, 1); changed = true }
        else {
          cntSub(sub)
          const eff = dropEffects(sub[2])
          for (const e of eff) cntAdd(e)
          funcNode.splice(i, 1, ...eff)
          changed = true
        }
      }
      // Bare `(local.set $x)` — the value is implicit on the stack (e.g. an
      // exception payload landing from a `try_table` catch). Demote to `drop`
      // so the dead store goes away without unbalancing the stack.
      else if (sub.length === 2) {
        cntSub(sub)
        funcNode[i] = ['drop']; changed = true
      }
    }
    // Unused local declaration
    else if (sub[0] === 'local' && name[0] === '$' && uses.gets === 0 && uses.sets === 0 && uses.tees === 0) {
      funcNode.splice(i, 1); changed = true
    }
  }

  return changed
}

/**
 * Drop `(local.set $x A)` when the very next statement re-sets $x without reading it
 * first (A pure). The two writes are adjacent, so A's value is overwritten before any
 * observation — it's dead. The whole-function {@link eliminateDeadStores} misses this:
 * it only fires when $x is read NOWHERE, whereas here $x is live later, just not
 * between these two writes. Pairs with copy-propagation, which rewrites
 * `$x=$y; $x=f($x)` to `$x=$y; $x=f($y)` — an adjacent dead store this removes,
 * collapsing the round-trip jz's value-model lowering leaves behind.
 * @param {Array} funcNode  a straight-line scope (body / block / loop / then / else)
 * @param {Set<string>} params
 */
const eliminateAdjacentDeadStores = (funcNode, params, inTry = false) => {
  let changed = false
  for (let i = 1; i < funcNode.length - 1; i++) {
    const a = funcNode[i], b = funcNode[i + 1]
    // `a` must be a plain set (a tee leaves its value on the stack — not removable);
    // `b` may be a set OR a tee (both overwrite the local before `a`'s value is read).
    if (!Array.isArray(a) || a[0] !== 'local.set' || a.length !== 3) continue
    if (!Array.isArray(b) || (b[0] !== 'local.set' && b[0] !== 'local.tee') || b.length !== 3 || b[1] !== a[1]) continue
    if (params.has(a[1]) || !isDiscardable(a[2])) continue
    // Dead only if b's value doesn't read $x before overwriting it.
    let reads = false
    walkN(b[2], n => { if (Array.isArray(n) && (n[0] === 'local.get' || n[0] === 'local.tee') && n[1] === a[1]) reads = true })
    if (reads) continue
    // a's value is read where a branch out of b's value goes, or a throw's handler
    if (mayLeave(b[2], inTry)) continue
    cntSub(a)
    funcNode.splice(i, 1); changed = true; i--
  }
  return changed
}

// Conservative LOW estimate of a subtree's encoded bytes (under-estimating keeps the
// CSE profit gate honest: never fire on a loss).
// Memory instructions encode alignment and offset even when WAT omits them.
// Explicit attributes are counted as leaves; account for the implicit bytes here.
const estHeadBytes = (n) => {
  let b = OPCODE[n[0]] > 0xffff ? 2 : 1
  if (IMM[n[0]]?.startsWith('memarg')) {
    let align = false, offset = false
    for (let i = 1; i < n.length; i++) if (typeof n[i] === 'string') {
      if (n[i].startsWith('align=')) align = true
      if (n[i].startsWith('offset=')) offset = true
    }
    b += (align ? 0 : 1) + (offset ? 0 : 1)
  }
  return b
}
const estBytes = (n) => {
  if (!Array.isArray(n)) return typeof n === 'number' ? 2 : 1
  let b = estHeadBytes(n)
  for (let i = 1; i < n.length; i++) b += estBytes(n[i])
  return b
}

/**
 * Local common-subexpression elimination: identical pure subtrees repeated within a
 * straight-line scope compute once into a fresh local (first site tees, later sites
 * get). Grouping stops at every invalidation: a statement that writes a local the
 * expression reads, writes memory (for memory-reading exprs), or calls out (memory/
 * global-reading exprs). Candidates come only from the unconditional part of each
 * statement — nested control bodies are separate scopes with their own table.
 * Fires only when the byte win is provable: (n−1)·bytes(expr) > tee+gets+decl cost.
 * @param {Array} ast
 * @returns {Array}
 */
// A call node CSE can treat as a value: the callee's transitive effects prove it
// writes nothing (reads of memory/globals are fine — the group invalidation
// clocks below fence them like any load). Single-result only: the shared local
// carries exactly one value.
const cseLocalRef = (value) => typeof value === 'string' || typeof value === 'number'

const cseCallOk = (n, sigT) =>
  n[0] === 'call' && typeof n[1] === 'string' && sigT.get(n[1]) != null &&
  (() => { const e = CALLFX?.get(n[1]); return !!e && !e.unknown && !e.wMem && e.wGlob.size === 0 })()

// isPure extended with effect-clean calls — the CSE candidate predicate.
// (`return_call` diverges and is never a value; only plain `call` qualifies.)
const csePureNode = (n, sigT) => {
  if (typeof n === 'string') return isPure(n)
  if (!Array.isArray(n)) return true
  const op = n[0]
  if (typeof op !== 'string') return false
  if (op === 'call') { if (!cseCallOk(n, sigT)) return false }
  else if (impureOp(op)) return false
  for (let i = 1; i < n.length; i++) if (Array.isArray(n[i]) && !csePureNode(n[i], sigT)) return false
  return true
}

// Per-node candidate facts for cse, computed ONCE bottom-up and memoized by
// node identity: purity (csePureNode), byte estimate (estBytes), and a
// composable 2×32-bit content hash replicating hashFunc's canonicalization
// (numeric local refs normalize to 'L<n>'; number/string leaves stringify the
// same way). Replaces the per-candidate hashFunc/estBytes/csePureNode subtree
// walks — O(n·depth) on jz's deep expression trees — with O(n) total. Group
// joins deep-`equal` against the seed expr, so a hash collision can only
// MISS a share, never mis-group (stricter than the old full-string keys).
const cseLeafH = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) } return h >>> 0 }
const cseMix = (f, h) => {
  f.h1 = (Math.imul(f.h1 ^ h, 2654435761) >>> 0)
  f.h2 = (Math.imul(f.h2 + h ^ 0x9e3779b9, 1597334677) >>> 0)
}
const cseFactsOf = (n, sigT, memo) => {
  let f = memo.get(n)
  if (f) return f
  const op = n[0]
  f = { pure: true, est: estHeadBytes(n), h1: 0x811c9dc5, h2: 0x1000193 }
  if (typeof op !== 'string') f.pure = false
  else if (op === 'call') { if (!cseCallOk(n, sigT)) f.pure = false }
  else if (impureOp(op)) f.pure = false
  cseMix(f, cseLeafH(String(op)))
  const localOp = op === 'local.get' || op === 'local.set' || op === 'local.tee'
  for (let i = 1; i < n.length; i++) {
    const c = n[i]
    if (Array.isArray(c)) {
      if (c[0] === 'export') continue          // hashFunc skips export names
      const cf = cseFactsOf(c, sigT, memo)
      if (!cf.pure) f.pure = false
      f.est += cf.est
      cseMix(f, cf.h1); cseMix(f, cf.h2)
    } else {
      f.est += typeof c === 'number' ? 2 : 1
      // csePureNode leaves non-array children unjudged — replicate exactly
      const s = typeof c === 'string' && localOp && i === 1 && c !== '' && !isNaN(c) ? 'L' + +c : literalKey(c) + (typeof c === 'bigint' ? 'n' : '')
      cseMix(f, cseLeafH(s))
    }
  }
  f.key = f.h1.toString(36) + '.' + f.h2.toString(36)
  memo.set(n, f)
  return f
}

const cse = (ast) => {
  let uid = 0
  // name → single result type (null for 0/multi-result) — the type of a call
  // candidate's shared local comes from the callee signature.
  const sigT = new Map()
  if (Array.isArray(ast)) for (const n of ast) {
    if (!Array.isArray(n)) continue
    let f = null
    if (n[0] === 'func') f = n
    else if (n[0] === 'import') f = n.find(c => Array.isArray(c) && c[0] === 'func')
    if (!f || typeof f[1] !== 'string') continue
    const results = f.filter(c => Array.isArray(c) && c[0] === 'result')
    sigT.set(f[1], results.length === 1 && results[0].length === 2 && typeof results[0][1] === 'string' ? results[0][1] : null)
  }
  walkN(ast, (fn) => {
    if (!Array.isArray(fn) || fn[0] !== 'func') return
    const all = []
    // node → {pure, est, key} memo for this function's collection phase — valid
    // because nothing mutates the tree until conversion below.
    const factsMemo = new Map()
    // Evaluation-order write clock. The statement-level invalidation below runs
    // AFTER a whole statement's candidates were collected, so it cannot see writes
    // BETWEEN two sites of one statement: `(f64.add (select … (tee $c EXPR)) (select
    // (… tee $t …) … EXPR))` — the second EXPR reads $t re-tee'd by its own sibling
    // arm, yet both sites grouped and the stale $c was reused (jz's Math.round pair
    // miscompiled to bump-misrouting). Candidates are pure (tee/set are IMPURE_OPS),
    // so writes only occur at non-candidate nodes — collect's descent visits each
    // exactly once in evaluation order: stamp every write with a monotone tick, and
    // a repeat site may only JOIN a group whose read/mem/global stamp is unchanged
    // since its first site; otherwise it RESEEDS the group at this site.
    let tick = 0, mTick = 0, gTick = 0
    const lastW = new Map()
    const stampOf = (g) => {
      let s = g.mem ? mTick : 0
      if (g.glob && gTick > s) s = gTick
      for (const r of g.reads) { const t = lastW.get(r); if (t > s) s = t }
      return s
    }
    // Scope tree with availability inheritance: an if's arms and a block's body
    // are entered with everything still live at that point — a group tee'd in the
    // parent DOMINATES its arm sites, so cross-block repeats share one local.
    // A loop body starts FRESH: a tee outside the loop goes stale on iteration 2
    // if anything the expression reads is rewritten later in the body (linear
    // invalidation can't see the back edge). try_table bodies likewise fresh.
    // What is live is one table a scope and the scopes it inherits into share: a
    // nested scope runs on its parent's table and takes back what it added and
    // removed (the log) when it ends, and an invalidation finds the groups a write
    // reaches by what they read. Copied into each arm, and scanned whole at each
    // statement, the table took the square of a run of ifs (a guard list of
    // 10,000 returns: 6.7 s here). A loop or try body starts a table of its own.
    const table = () => ({ map: new Map(), byRead: new Map(), mem: new Set(), glob: new Set(), log: [] })
    const index = (T, key, g, on) => {
      for (const r of g.reads) {
        let ks = T.byRead.get(r)
        if (on) { if (!ks) T.byRead.set(r, ks = new Set()); ks.add(key) } else ks?.delete(key)
      }
      if (g.mem) on ? T.mem.add(key) : T.mem.delete(key)
      if (g.glob) on ? T.glob.add(key) : T.glob.delete(key)
    }
    const tSet = (T, key, g) => {
      const prev = T.map.get(key)
      T.log.push(key, prev)
      if (prev) index(T, key, prev, false)
      T.map.set(key, g); index(T, key, g, true)
    }
    const tDel = (T, key) => {
      const prev = T.map.get(key)
      if (!prev) return
      T.log.push(key, prev)
      index(T, key, prev, false); T.map.delete(key)
    }
    const undo = (T, mark) => {
      while (T.log.length > mark) {
        const prev = T.log.pop(), key = T.log.pop(), cur = T.map.get(key)
        if (cur) index(T, key, cur, false)
        if (prev) { T.map.set(key, prev); index(T, key, prev, true) } else T.map.delete(key)
      }
    }
    // drop what a write of these locals, of memory, a global or a call leaves stale
    const invalidate = (T, wLocals, wGlob, wMem) => {
      if (wMem) for (const k of [...T.mem]) tDel(T, k)
      if (wGlob) for (const k of [...T.glob]) tDel(T, k)
      for (const l of wLocals) { const ks = T.byRead.get(l); if (ks) for (const k of [...ks]) tDel(T, k) }
    }
    const processScope = (scope, T) => {
      const mark = T.log.length
      let si = 1
      // leading label of a block/loop is structure, not a flat token — skip
      // without clearing what was inherited
      if (typeof scope[si] === 'string' && scope[si][0] === '$') si++
      for (; si < scope.length; si++) {
        const stmt = scope[si]
        if (!Array.isArray(stmt)) { for (const k of [...T.map.keys()]) tDel(T, k); continue } // flat token — unknown order
        const h = stmt[0]
        if (h === 'param' || h === 'result' || h === 'local' || h === 'type' || h === 'export') continue
        // this statement's write effects (one walk — memory writes included,
        // matching writesMemory's array-form predicate)
        const wLocals = new Set(), wGlobals = new Set()
        let wMem = false, call = false
        walkN(stmt, n => {
          if (!Array.isArray(n)) return
          const o = n[0]
          if ((o === 'local.set' || o === 'local.tee') && cseLocalRef(n[1])) wLocals.add(n[1])
          else if (o === 'global.set' && typeof n[1] === 'string') wGlobals.add(n[1])
          else if (o === 'call' && cseCallOk(n, sigT)) { /* effect-clean: not an invalidating call */ }
          else if (o === 'call' || o === 'call_indirect' || o === 'return_call' || o === 'return_call_indirect') call = true
          else if (typeof o === 'string' && (o.includes('.store') || o === 'memory.copy' || o === 'memory.fill' ||
                   o === 'memory.init' || o === 'memory.grow' || (o.includes('.atomic.') && !o.endsWith('.load')))) wMem = true
        })
        // candidates from the unconditional spine of the statement
        const collect = (n, parent, idx) => {
          if (!Array.isArray(n)) return
          const o = n[0]
          // an if's CONDITION evaluates unconditionally — candidates there are as
          // dominant as any statement's; the arms stay opaque here (recursed below
          // for top-level statements, fresh for expression-nested ifs)
          if (o === 'if') {
            const { condIdx, cond, thenBranch, elseBranch } = parseIf(n)
            if (Array.isArray(cond)) collect(cond, n, condIdx)
            if (n !== stmt) { // expression-nested arms: own fresh scopes (the
              // statement-level branch below owns top-level arms, with inheritance)
              if (thenBranch) processScope(thenBranch, table())
              if (elseBranch) processScope(elseBranch, table())
            }
            return
          }
          if (o === 'block' || o === 'loop' || o === 'try_table') {
            if (n !== stmt) processScope(n, table())
            return
          }
          if (o === 'then' || o === 'else') return
          const candType = typeof o === 'string' ? (o === 'call' ? (cseCallOk(n, sigT) ? sigT.get(n[1]) : null) : resultType(o)) : null
          if (candType) {
            const facts = cseFactsOf(n, sigT, factsMemo)
            if (facts.pure && facts.est >= 4) {
              const key = facts.key
              let g = T.map.get(key)
              // hash collision (different expr, same key): never mis-group —
              // deep-verify against the seed. A miss only forfeits a share.
              if (g && !equal(g.expr, n)) g = null
              // a write to anything this expression reads landed since the group's
              // first site (write clock above) — the values differ; reseed here
              if (g && stampOf(g) !== g.stamp) g = null
              if (!g) {
                g = { expr: n, sites: [], est: facts.est, type: candType, reads: new Set(), mem: readsMemory(n), glob: false }
                walkN(n, c => {
                  if (!Array.isArray(c)) return
                  if (c[0] === 'local.get' && cseLocalRef(c[1])) g.reads.add(c[1])
                  else if (c[0] === 'global.get') g.glob = true
                  // an admitted call's reads live in its BODY, not this subtree's
                  // text — surface them onto the group so the mem/glob clocks fence
                  else if (c[0] === 'call' && typeof c[1] === 'string') {
                    const e = CALLFX?.get(c[1])
                    if (e) { if (e.rMem) g.mem = true; if (e.rGlob.size) g.glob = true }
                  }
                })
                g.stamp = stampOf(g)
                tSet(T, key, g); all.push(g)
              }
              g.sites.push([parent, idx])
              // repeats never yield sub-candidates: a group seeded inside a repeat
              // would tee into a subtree the outer conversion detaches
              if (g.sites.length > 1) return
            }
          }
          for (let i = 1; i < n.length; i++) collect(n[i], n, i)
          // this node's OWN write effect ticks AFTER its children (operands
          // evaluate first) — pure candidates above never carry writes, so every
          // write is stamped exactly once, in evaluation order
          if (o === 'local.set' || o === 'local.tee') { if (cseLocalRef(n[1])) lastW.set(n[1], ++tick) }
          else if (o === 'global.set') gTick = ++tick
          else if (o === 'call' && cseCallOk(n, sigT)) { /* effect-clean: writes nothing, no tick */ }
          else if (o === 'call' || o === 'call_indirect' || o === 'return_call' || o === 'return_call_indirect') gTick = mTick = ++tick
          else if (typeof o === 'string' && (o.includes('.store') || o === 'memory.copy' || o === 'memory.fill' ||
                   o === 'memory.init' || o === 'memory.grow' || (o.includes('.atomic.') && !o.endsWith('.load')))) mTick = ++tick
        }
        collect(stmt, scope, si)
        // recurse structured bodies. An arm enters with what was live AFTER the
        // condition evaluated: the condition may tee a local or call out (jz
        // emits `(if (tee …) …)` pervasively), and an arm site reusing the
        // parent's pre-condition value would read stale state — fence the
        // inherited copy with the CONDITION's effects only (an arm's own writes
        // are handled by its linear scan; the sibling arm never ran first). A
        // block has no condition: its body inherits everything as-is.
        if (h === 'if') {
          const { cond, thenBranch, elseBranch } = parseIf(stmt)
          const cw = new Set(); let cGlob = false, cMemCall = false
          walkN(cond, n => {
            if (!Array.isArray(n)) return
            const o = n[0]
            if ((o === 'local.set' || o === 'local.tee') && cseLocalRef(n[1])) cw.add(n[1])
            else if (o === 'global.set') cGlob = true
            else if (o === 'call' && cseCallOk(n, sigT)) { /* effect-clean */ }
            else if (o === 'call' || o === 'call_indirect' || o === 'return_call' || o === 'return_call_indirect') { cGlob = true; cMemCall = true }
            else if (typeof o === 'string' && (o.includes('.store') || o === 'memory.copy' || o === 'memory.fill' ||
                     o === 'memory.init' || o === 'memory.grow' || (o.includes('.atomic.') && !o.endsWith('.load')))) cMemCall = true
          })
          const armMark = T.log.length
          invalidate(T, cw, cGlob, cMemCall)
          if (thenBranch) processScope(thenBranch, T)
          if (elseBranch) processScope(elseBranch, T)
          undo(T, armMark)
        } else if (h === 'block') {
          processScope(stmt, T)
        } else if (h === 'loop' || h === 'try_table') {
          processScope(stmt, table())
        }
        // invalidate against this statement's writes (arms included — a
        // conditional write still poisons everything after the statement)
        invalidate(T, wLocals, call || wGlobals.size > 0, wMem || call)
      }
      undo(T, mark)
    }
    processScope(fn, table())
    const decls = []
    // A fresh local appended to the locals vector costs 2 B (new count+type run) —
    // unless its type matches the run it lands after, where the count just
    // increments for free. Track the run tail (locals only — params aren't in the
    // binary locals vector) so the gate prices each candidate exactly.
    let tailType = null
    for (let i = 1; i < fn.length; i++) if (Array.isArray(fn[i]) && fn[i][0] === 'local') {
      const t = fn[i][fn[i].length - 1]
      tailType = typeof t === 'string' ? t : null
    }
    for (const g of all) {
      const n = g.sites.length
      const declCost = g.type === tailType ? 0 : 2
      if (n < 2 || (n - 1) * (g.est - 2) <= 2 + declCost) continue
      const name = '$cse' + uid++
      decls.push(['local', name, g.type])
      tailType = g.type
      const [p0, i0] = g.sites[0]
      p0[i0] = ['local.tee', name, g.expr]
      for (let k = 1; k < n; k++) { const [p, i] = g.sites[k]; p[i] = ['local.get', name] }
    }
    if (decls.length) {
      let at = typeof fn[1] === 'string' && fn[1][0] === '$' ? 2 : 1
      while (at < fn.length && Array.isArray(fn[at]) &&
        (fn[at][0] === 'export' || fn[at][0] === 'type' || fn[at][0] === 'param' || fn[at][0] === 'result' || fn[at][0] === 'local')) at++
      fn.splice(at, 0, ...decls)
    }
  })
  return ast
}

/**
 * Fold one node's own effect (not its children's) into `fx`: `r` reads state a write could
 * change, `w` writes state or leaves the expression, `t` may trap. A local is no state here:
 * a callee's expression cannot name its caller's locals.
 */
const opEffect = (n, fx, mutable) => {
  const o = n[0]
  if (typeof o !== 'string' || o === 'local.get' || o === 'local.set' || o === 'local.tee') return
  if (o === 'global.get') { if (mutable(n[1])) fx.r = true; return }
  if (o.startsWith('call') || o.startsWith('return_call')) { fx.r = fx.w = fx.t = true; return }
  if (impureOp(o)) fx.w = true
  if (isLoad(o) || o === 'memory.size' || o.startsWith('table.') || o.startsWith('struct.get') || o.startsWith('array.get') || o === 'array.len') fx.r = true
  if (mayTrapOp(o)) fx.t = true
}

/**
 * Macro inlining: a function whose whole body is ONE small expression using each
 * param exactly once, in declaration order, expands at every call site by
 * substituting the arguments positionally — no wrapper, no locals, argument
 * evaluation order preserved verbatim. The husk loses its callers and treeshake
 * collects it; the expansion feeds fold/offset/cse.
 *
 * An argument now runs after the body's work that precedes its parameter's read
 * (`k * 10 + a` reads $k before `a`), so a site expands only where that order is
 * unobservable: the work before a read writes nothing an argument reads or
 * writes, and reads or traps on nothing an argument writes.
 * @param {Array} ast
 * @returns {Array}
 */
const inlineMacro = (ast, { pin = EMPTY_SET } = {}) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast
  // expansion trades ~2B call for the body's own bytes per site — profitable only
  // below a small call count (the def's fixed ~9B amortizes). Empirical, not
  // byte-exact: two static models measured WORSE — body-size alone (20 B+ off on
  // wax modules) and per-site fold-SIMULATED expansion (still +40 B net: the
  // profit comes from folding around the expansion in caller context, which no
  // expression-local model sees). The outline pass re-extracts any expansion
  // that turns out not to pay, so over-expanding here is recoverable.
  const CAP = 3
  const callCount = new Map()
  walkN(ast, n => { if (Array.isArray(n) && n[0] === 'call' && typeof n[1] === 'string') callCount.set(n[1], (callCount.get(n[1]) || 0) + 1) })
  // globals no set can change read as constants
  const fixed = new Set()
  for (const g of ast) if (Array.isArray(g) && g[0] === 'global' && typeof g[1] === 'string' && !g.some(c => Array.isArray(c) && (c[0] === 'mut' || c[0] === 'import'))) fixed.add(g[1])
  const mutable = (name) => !fixed.has(name)
  const macros = new Map()
  for (const n of ast.slice(1)) {
    if (!Array.isArray(n) || n[0] !== 'func' || typeof n[1] !== 'string' || n[1][0] !== '$') continue
    if (n.some(c => Array.isArray(c) && c[0] === 'export')) continue
    if (pin.has(n[1]) || (callCount.get(n[1]) || 0) > CAP) continue
    const params = [], body = []
    let results = 0, ok = true
    for (let i = 2; i < n.length && ok; i++) {
      const c = n[i]
      if (c === 'return' && i === n.length - 1) continue // trailing bare return is a no-op
      if (!Array.isArray(c)) ok = false
      else if (c[0] === 'param') (typeof c[1] === 'string' && c[1][0] === '$' && c.length === 3) ? params.push(c[1]) : ok = false
      else if (c[0] === 'result') results += c.length - 1
      else if (c[0] === 'local') ok = false
      else if (c[0] === 'type') continue
      else body.push(c)
    }
    if (!ok || body.length !== 1 || results !== 1) continue
    const expr = body[0]
    if (estBytes(expr) > 12) continue
    // params each read once, in order; no writes, control, or self-recursion inside
    const seq = []
    let bad = false
    walk(expr, c => {
      // arrays only: walk also hands back each node's own head token as a leaf,
      // which would double-count every get ('local.get' matching again as a string)
      if (!Array.isArray(c)) { if (c === 'return' || (typeof c === 'string' && FLAT_CTRL.has(c))) bad = true; return }
      const o = c[0]
      if (o === 'local.get') seq.push(c[1])
      else if (o === 'local.set' || o === 'local.tee' || o === 'return' || o === 'br' || o === 'br_if' ||
               o === 'br_table' || o === 'block' || o === 'loop' || o === 'if' || o === 'try_table' ||
               ((o === 'call' || o === 'return_call') && c[1] === n[1])) bad = true
    })
    if (bad || seq.length !== params.length || seq.some((x, i) => x !== params[i])) continue
    // the body's effects that run before each parameter's read, in evaluation order
    const before = [], fx = { r: false, w: false, t: false }, own = new Set(params)
    const scan = (c) => {
      if (!Array.isArray(c)) return
      if (c[0] === 'local.get' && own.has(c[1])) { before.push({ ...fx }); return }
      for (let i = 1; i < c.length; i++) scan(c[i])
      opEffect(c, fx, mutable)
    }
    scan(expr)
    macros.set(n[1], { params, expr, before })
  }
  if (!macros.size) return ast
  const conflicts = (b, arg) => {
    if (!b.r && !b.w && !b.t) return false
    const a = { r: false, w: false, t: false }
    walkN(arg, (c, parent, idx) => {
      if (Array.isArray(c)) opEffect(c, a, mutable)
      else if (idx > 0 && typeof c === 'string' && OPCODE[c] !== undefined) a.w = true // a flat instruction: assume anything
    })
    return b.w ? a.r || a.w || a.t : a.w
  }
  walkPostN(ast, n => {
    if (!Array.isArray(n) || n[0] !== 'call' || !macros.has(n[1])) return
    const m = macros.get(n[1])
    if (n.length - 2 !== m.params.length) return
    if (m.before.some((b, i) => conflicts(b, n[2 + i]))) return
    inflations++
    const idx = new Map(m.params.map((p, i) => [p, i]))
    const out = clone(m.expr)
    const expanded = walkPostN(out, c => {
      if (Array.isArray(c) && c[0] === 'local.get' && idx.has(c[1])) return n[2 + idx.get(c[1])]
    })
    return expanded
  })
  return ast
}

/**
 * Specialize parameters that every call site passes the same constant: the param
 * becomes a local initialized to that constant, and the argument disappears from
 * every site. Named, unexported callees whose name appears ONLY as folded
 * (call $f …) sites qualify; int constants compare by canonical value, floats by
 * Object.is on non-NaN (per the signed-zero refutation — -0/NaN defer).
 * @param {Array} ast
 * @returns {Array}
 */
const specializeParams = (ast) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast
  const sameConst = (a, b) => {
    if (!Array.isArray(a) || !Array.isArray(b) || a[0] !== b[0] || !a[0].endsWith?.('.const')) return false
    const ca = getConst(a), cb = getConst(b)
    if (!ca || !cb) return false
    if (a[0] === 'i32.const' || a[0] === 'i64.const') return String(ca.value) === String(cb.value)
    const na = Number(ca.value), nb = Number(cb.value)
    return !Number.isNaN(na) && !Number.isNaN(nb) && Object.is(na, nb)
  }
  // one module walk: call sites and raw name occurrences for every func
  const allSites = new Map(), occ = new Map()
  walk(ast, n => {
    if (Array.isArray(n)) {
      if (n[0] === 'call' && typeof n[1] === 'string') {
        let a = allSites.get(n[1])
        if (!a) allSites.set(n[1], a = [])
        a.push(n)
      }
      return
    }
    if (typeof n === 'string' && n[0] === '$') occ.set(n, (occ.get(n) || 0) + 1)
  })
  for (const fn of ast.slice(1)) {
    if (!Array.isArray(fn) || fn[0] !== 'func' || typeof fn[1] !== 'string' || fn[1][0] !== '$') continue
    if (fn.some(c => Array.isArray(c) && (c[0] === 'export' || c[0] === 'type'))) continue
    const name = fn[1]
    const params = []
    for (const c of fn) if (Array.isArray(c) && c[0] === 'param') {
      if (typeof c[1] !== 'string' || c[1][0] !== '$' || c.length !== 3) { params.length = 0; break }
      params.push(c)
    }
    if (!params.length) continue
    // every textual occurrence of the name must be a folded call head or the def
    const sites = allSites.get(name) || []
    if (!sites.length || (occ.get(name) || 0) !== sites.length + 1) continue
    if (sites.some(c => c.length - 2 !== params.length)) continue
    for (let k = params.length - 1; k >= 0; k--) {
      const first = sites[0][2 + k]
      if (!sites.every(c => sameConst(c[2 + k], first))) continue
      const pd = params[k]
      // Never-written parameters can substitute at each read when the constant
      // is tiny, or at the sole read otherwise. No local/set/coalesce slot. Any
      // position the read occupied is equivalent (invariance guaranteed by
      // writes === 0, including across loop back-edges).
      let reads = 0, writes = 0, readSite = null
      walkN(fn, n => {
        if (!Array.isArray(n) || n[1] !== pd[1]) return
        if (n[0] === 'local.get') { reads++; readSite = n }
        else if (n[0] === 'local.set' || n[0] === 'local.tee') writes++
      })
      const direct = writes === 0 && (reads <= 1 || isTinyConst(first))
      const cost = direct ? (reads === 0 ? 0 : Math.max(0, constInstrSize(first) - 2))
        : 4 + constInstrSize(first) // local decl + set + const at callee
      const gain = sites.length * constInstrSize(first) + 1
      if (gain <= cost) continue
      const pi = fn.indexOf(pd)
      fn.splice(pi, 1)
      if (direct) {
        if (reads === 1) { readSite.length = 0; readSite.push(...clone(first)) }
        else if (reads > 1) walkN(fn, n => {
          if (n[0] === 'local.get' && n[1] === pd[1]) { n.length = 0; n.push(...clone(first)) }
        })
      } else {
        let at = 2
        while (at < fn.length && Array.isArray(fn[at]) &&
          (fn[at][0] === 'export' || fn[at][0] === 'param' || fn[at][0] === 'result' || fn[at][0] === 'local')) at++
        fn.splice(at, 0, ['local', pd[1], pd[2]], ['local.set', pd[1], clone(first)])
      }
      for (const c of sites) c.splice(2 + k, 1)
      params.splice(k, 1)
    }
  }
  return ast
}

/**
 * Elide a function-tail `return`: falling off the body returns the same values, so
 * the explicit return (folded, or wax's stacked VALUE-`return` pair) is framing.
 * Sound only when everything before the producer is provably stack-neutral —
 * `return` DISCARDS extra stack values, fall-through does not. The statement that
 * produces the result value is exempt from neutrality exactly when its arity is
 * known to match the function's single result (plain value ops; block/loop/if with
 * an explicit matching (result); calls to known-void functions never qualify).
 * Runs AFTER tailmerge — the return markers key its epilogue matching.
 * @param {Array} ast
 * @returns {Array}
 */
const rettail = (ast, voids) => {
  // one function with the module's void functions handed in (the rounds, a function at a time), or the module
  const one = Array.isArray(ast) && ast[0] === 'func' && voids instanceof Set
  if (!one && (!Array.isArray(ast) || ast[0] !== 'module')) return ast
  const voidFuncs = one ? voids : collectVoidFuncs(ast)
  const stackNeutral = (n) => {
    if (n === 'nop' || n === 'unreachable' || n === 'return') return true
    if (!Array.isArray(n)) return false
    const op = n[0]
    if (op === 'param' || op === 'result' || op === 'local' || op === 'type' || op === 'export') return true
    if (op === 'local.set' || op === 'global.set' || op === 'drop' || op === 'nop' || op === 'return' ||
        op === 'br' || op === 'unreachable' || op === 'memory.copy' || op === 'memory.fill' ||
        op?.includes?.('.store')) return true
    if (op === 'br_if') return n.length <= 3
    if (op === 'block' || op === 'loop' || op === 'if')
      return !n.some(c => Array.isArray(c) && c[0] === 'result')
    if (op === 'call') return voidFuncs.has(n[1])
    return false
  }
  // does this statement produce exactly ONE value (the single-result case)?
  const producesOne = (n) => {
    if (!Array.isArray(n)) return false
    const op = n[0]
    if (op === 'block' || op === 'loop' || op === 'if')
      return n.some(c => Array.isArray(c) && c[0] === 'result' && c.length === 2)
    if (op === 'call' || op === 'call_indirect' || op === 'return_call' || op === 'return_call_indirect')
      return false // result arity unknown here — only the void set is tracked
    if (op === 'local.set' || op === 'global.set' || op === 'drop' || op?.includes?.('.store')) return false
    return true // plain value op: exactly one value in this IR
  }
  // Convert a tail-position statement into the value form it feeds a (result T)
  // scope: an unwrapped `return V` becomes V; a diverging br/unreachable stays; an
  // untyped if recurses into both arms (each must convert). null = doesn't qualify.
  const convertTail = (nd, T) => {
    if (!Array.isArray(nd)) return null // bare/unfolded token forms: bail (soundness fence)
    const op = nd[0]
    if (op === 'br' || op === 'unreachable') return nd // diverging — still valid under (result T)
    if (op === 'return') {
      if (nd.length !== 2 || !producesOne(nd[1])) return null
      return nd[1]
    }
    if (op === 'if') {
      if (nd.some(c => Array.isArray(c) && c[0] === 'result')) return null // already typed — not our shape
      const { cond, thenBranch, elseBranch } = parseIf(nd)
      if (!thenBranch || !elseBranch || thenBranch.length < 2 || elseBranch.length < 2) return null
      const thenBody = thenBranch.slice(1), elseBody = elseBranch.slice(1)
      if (!thenBody.slice(0, -1).every(stackNeutral)) return null
      if (!elseBody.slice(0, -1).every(stackNeutral)) return null
      const thenConv = convertTail(thenBody[thenBody.length - 1], T)
      const elseConv = convertTail(elseBody[elseBody.length - 1], T)
      if (thenConv === null || elseConv === null) return null
      return ['if', ['result', T], cond,
        ['then', ...thenBody.slice(0, -1), thenConv],
        ['else', ...elseBody.slice(0, -1), elseConv]]
    }
    return null
  }
  // A void trailing loop whose only exits are `br` back to itself or `return V` at
  // (possibly if-nested) tail positions: type the loop (result T), unwrap the
  // returns, and drop the dead trailing filler that only satisfied the void shape.
  const tryLoopLift = (node, bodyStart, T) => {
    const n = node.length
    const loopIdx = Array.isArray(node[n - 1]) && node[n - 1][0] === 'loop' ? n - 1
      : n >= 2 && Array.isArray(node[n - 2]) && node[n - 2][0] === 'loop' ? n - 2 : -1
    if (loopIdx < 0) return
    const loop = node[loopIdx]
    if (loop.some(c => Array.isArray(c) && (c[0] === 'result' || c[0] === 'param'))) return
    // every statement before the loop must be stack-neutral — the lifted loop's
    // value becomes the function's fall-through result, alone on the stack
    if (!node.slice(bodyStart, loopIdx).every(stackNeutral)) return
    const label = typeof loop[1] === 'string' && loop[1][0] === '$' ? loop[1] : null
    if (!label) return // named label required — branch-target safety is checked by identity
    const body = loop.slice(2)
    if (!body.length) return
    // conservative fence: every branch anywhere in the loop must target only this
    // loop's own label (never escape outward, never a sibling scope)
    let branchesSafe = true
    walk(loop, (nd, parent, idx) => {
      // bare flat-form tokens (idx 0 is a folded node's own head, not a flat token)
      if (!Array.isArray(nd)) { if (idx !== 0 && typeof nd === 'string' && OPCODE[nd] !== undefined) branchesSafe = false; return }
      const o = nd[0]
      if (o === 'br' || o === 'br_if') { if (nd[1] !== label) branchesSafe = false }
      else if (o === 'br_table') { for (const t of nd.slice(1, -1)) if (t !== label) branchesSafe = false }
      else if (o === 'return_call' || o === 'return_call_indirect' || o === 'try_table' || o === 'throw') branchesSafe = false
      // nested scopes (their own labels, own exits) are conservatively out of scope
      else if (nd !== loop && (o === 'block' || o === 'loop')) branchesSafe = false
    })
    if (!branchesSafe) return
    if (!body.slice(0, -1).every(stackNeutral)) return
    const converted = convertTail(body[body.length - 1], T)
    if (converted === null) return
    // every convertible tail diverges or returns — the original loop never fell
    // through, so a trailing filler statement was unreachable: delete it
    loop.splice(2 + body.length - 1, 1, converted)
    loop.splice(2, 0, ['result', T])
    if (loopIdx === n - 2) node.pop()
  }
  for (const node of one ? [ast] : ast.slice(1)) {
    if (!Array.isArray(node) || node[0] !== 'func') continue
    const results = node.reduce((k, c) => Array.isArray(c) && c[0] === 'result' ? k + c.length - 1 : k, 0)
    if (results > 1) continue
    const bodyStart = typeof node[1] === 'string' && node[1][0] === '$' ? 2 : 1
    const last = node[node.length - 1]
    const isRet = last === 'return' ? 1 : Array.isArray(last) && last[0] === 'return' ? 2 : 0
    if (!isRet) {
      if (results === 1) {
        const rc = node.find(c => Array.isArray(c) && c[0] === 'result' && c.length === 2)
        if (rc) tryLoopLift(node, bodyStart, rc[1])
      }
      continue
    }
    if (isRet === 1) {
      // stacked form: the statement before `return` is the value producer — exempt
      // it only when its single-value arity matches the declared single result
      const end = results === 1 ? node.length - 2 : node.length - 1
      if (results === 1 && !producesOne(node[end])) continue
      if (!node.slice(bodyStart, end).every(stackNeutral)) continue
      node.pop()
    } else {
      if (!node.slice(bodyStart, -1).every(stackNeutral)) continue
      node.splice(node.length - 1, 1, ...last.slice(1))
    }
  }
  return ast
}

/**
 * Tail-merge duplicated early-exit epilogues: several `(if C (then STMTS… (return V)))`
 * sites whose arm bodies are byte-identical collapse to `(br_if $L C)` into one shared
 * copy placed after a block wrapping the body. Sound under the verifier's contract:
 * arm bodies are strictly branch-free straight-line code (calls / local & global
 * accesses / numeric ops) ending in a function-level `return` — the only relocated
 * instructions are position-independent, and each branch arrives with whatever state
 * its site had, exactly as the duplicated copy would. The function's own last
 * statement must already terminate, so the block can never fall through into the
 * shared copy.
 * @param {Array} ast
 * @returns {Array}
 */
// ==================== OUTLINING ====================

/**
 * Extract repeated pure expressions into a shared helper function — CSE across
 * function boundaries. A candidate is a pure value expression (trap ops allowed:
 * the call evaluates at the same point, so a div/load traps identically) whose
 * only variable leaves are typed named locals; those become the helper's params,
 * positionally canonicalized so sites in different functions with different
 * local names share one helper. Greedy: per round, collect all groups, apply the
 * single most profitable, re-collect (an applied group changes what overlapping
 * candidates still exist). Runs LAST in finish(): inlineOnce ignores multi-call
 * helpers, and inlineMacro never reruns after the rounds, so nothing re-expands
 * the extraction.
 */
// Encoding-aware expression size for outline decisions — estBytes prices every
// number at 2 (an f64.const is really 9), which flips boundary calls. Index
// widths use the small-index optimism (1 byte): that UNDER-counts a site's
// bytes, so gains are under- not over-estimated — refusals stay safe.
// per-node immediate width (children excluded) — the facts pass sums bottom-up
const ownBytes = (n) => {
  const op = n[0], code = OPCODE[op]
  let b = typeof code === 'number' ? (code > 0xffff ? ((code & 0xffff) > 127 ? 3 : 2) : 1) : 1
  if (op === 'i32.const' || op === 'i64.const') return b + slebSize(n[1])
  if (op === 'f32.const') return b + 4
  if (op === 'f64.const') return b + 8
  if (op === 'local.get' || op === 'local.set' || op === 'local.tee' || op === 'global.get') return b + 1
  let alignTok = false, offTok = false
  for (let i = 1; i < n.length; i++) {
    const c = n[i]
    if (Array.isArray(c)) continue
    if (typeof c === 'string' && c.startsWith('offset=')) { offTok = true; b += ulebBytes(+c.slice(7)) }
    else if (typeof c === 'string' && c.startsWith('align=')) { alignTok = true; b += 1 }
    else b += 1 // name/label/small immediate — optimistic
  }
  if (op.includes('.load') || op.includes('.store')) b += (alignTok ? 0 : 1) + (offTok ? 0 : 1)
  return b
}
const ulebBytes = (v) => { let k = 1; v = v >>> 7; while (v) k++, v >>>= 7; return k }

// whether two sites are one expression but for their locals' names: the same tree, each
// `local.get` naming the parameter of the same position in its own site's list, a leaf
// the same by its spelling (a constant is a number where an emitter built the node and a
// string where the parser read it: one token either way, as the key spells it)
const sameSite = (a, b, pa, pb) => {
  if (!Array.isArray(a) || !Array.isArray(b)) return !Array.isArray(a) && !Array.isArray(b) && literalKey(a) === literalKey(b)
  if (a.length !== b.length) return false
  if (a[0] === 'local.get' && b[0] === 'local.get' && a.length === 2) return pa.indexOf(a[1]) === pb.indexOf(b[1])
  for (let i = 0; i < a.length; i++) if (!sameSite(a[i], b[i], pa, pb)) return false
  return true
}

let outUid = 0
const outline = (ast) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast
  let rescan = null // functions containing applied sites — later rounds rescan only these
  for (let round = 0; round < 3; round++) {
    let funcCount = 0
    for (const n of ast) if (Array.isArray(n) && (n[0] === 'func' ||
      (n[0] === 'import' && n.some(c => Array.isArray(c) && c[0] === 'func')))) funcCount++
    const callB = funcCount > 127 ? 3 : 2
    // One bottom-up pass per function computes composable facts — purity, encoded
    // size (own width + children, no per-root re-recursion), name-blind hash —
    // for every subtree. Candidates group by the cheap hash; exact positional
    // canonicalization is DEFERRED to apply time (once per chosen group), and
    // param collection to groups that actually collided.
    const facts = new Map()
    const groups = new Map()
    for (const fn of ast) {
      if (!Array.isArray(fn) || fn[0] !== 'func') continue
      if (rescan && !rescan.has(fn)) continue
      const ltype = new Map()
      for (const c of fn) if (Array.isArray(c) && (c[0] === 'param' || c[0] === 'local') &&
        typeof c[1] === 'string' && typeof c[2] === 'string') ltype.set(c[1], c[2])
      walkPostN(fn, (n, parent, idx) => {
        if (!Array.isArray(n) || typeof n[0] !== 'string') return
        const op = n[0]
        let pure = !impureOp(op) &&
          op !== 'if' && op !== 'block' && op !== 'loop' && op !== 'then' && op !== 'else' && op !== 'try_table'
        let b = ownBytes(n)
        let h = op
        for (let i = 1; i < n.length; i++) {
          const c = n[i]
          if (Array.isArray(c)) {
            const f = facts.get(c)
            if (!f) { pure = false; continue }
            pure &&= f.pure
            b += f.b
            h += ',' + (c[0] === 'local.get' && c.length === 2 ? 'L' : f.h)
          } else h += ',' + literalKey(c)
        }
        const rec = { pure, b, h: h.length > 64 ? 'H' + hash32(h) : h }
        facts.set(n, rec)
        if (!parent || !pure || rec.b < 10 || !resultType(op)) return
        let g = groups.get(rec.h)
        if (!g) groups.set(rec.h, g = [])
        g.push({ node: n, parent, idx, fn, ltype, bytes: rec.b })
      })
    }
    // grouping within collisions: params + types collected per site, and the position
    // each `local.get` takes among them (`a*b + b` and `a*b + a` hash alike, name-blind,
    // and are two expressions); canonical body built once per chosen group at apply time
    const exact = new Map()
    for (const cands of groups.values()) {
      if (cands.length < 2) continue
      for (const cand of cands) {
        const params = [], at = []
        let ok = true
        walkN(cand.node, (c) => {
          if (!ok || !Array.isArray(c)) return
          if (c[0] === 'local.get') {
            if (typeof c[1] !== 'string') { ok = false; return }
            let i = 0
            while (i < params.length && params[i].name !== c[1]) i++
            if (i === params.length) {
              const t = cand.ltype.get(c[1])
              if (!t) { ok = false; return }
              params.push({ name: c[1], type: t })
            }
            at.push(i)
          }
          else if (c[0] === 'local.tee' || c[0] === 'local.set') ok = false
        })
        if (!ok || params.length > 4) continue
        const rt = resultType(cand.node[0])
        const key = facts.get(cand.node).h + '|' + params.map(p => p.type).join(',') + '|' + at.join('') + '|' + rt
        let g = exact.get(key)
        if (!g) exact.set(key, g = { first: cand, ptypes: params.map(p => p.type), rt, bytes: cand.bytes, arity: params.length, sites: [] })
        g.sites.push({ node: cand.node, parent: cand.parent, idx: cand.idx, fn: cand.fn, args: params.map(p => p.name) })
      }
    }
    // apply every profitable group, best first, skipping consumed overlaps
    const chosen = [...exact.values()]
      .map(g => ({ g, net: g.sites.length * (g.bytes - callB - 2 * g.arity) - (g.bytes + 5 + 3) }))
      .filter(x => x.g.sites.length >= 2 && x.net >= 4)
      .sort((a, b) => b.net - a.net)
    let applied = 0
    const consumed = new Set()
    const touched = new Set()
    for (const { g } of chosen) {
      let live = g.sites.filter(st => {
        if (st.parent[st.idx] !== st.node) return false // ancestor already replaced this slot
        if (consumed.has(st.node)) return false // inside an applied site's detached subtree
        let hit = false
        walk(st.node, c => { if (consumed.has(c)) hit = true })
        return !hit
      })
      // the group's key is a hash past 64 characters: a site takes the first's body only
      // where the two are compared equal, node for node
      const head = live[0]
      live = live.filter(st => st === head || sameSite(head.node, st.node, head.args, st.args))
      const net = live.length * (g.bytes - callB - 2 * g.arity) - (g.bytes + 5 + 3)
      if (live.length < 2 || net < 4) continue
      // canonicalize the FIRST live site once: positional params, shared body
      const params = []
      const canon = walkPostN(clone(live[0].node), (c) => {
        if (!Array.isArray(c)) return
        if (c[0] === 'local.get') {
          let i = params.indexOf(c[1])
          if (i < 0) { params.push(c[1]); i = params.length - 1 }
          return ['local.get', '$' + i]
        }
      })
      const name = '$__out' + outUid++
      ast.push(['func', name,
        ...g.ptypes.map((t, i) => ['param', '$' + i, t]),
        ['result', g.rt], canon])
      for (const st of live) {
        // mark the WHOLE subtree: a smaller candidate nested inside this site
        // still passes the parent-slot identity check on the detached tree
        walk(st.node, c => { if (Array.isArray(c)) consumed.add(c) })
        st.parent[st.idx] = ['call', name, ...st.args.map(a => ['local.get', a])]
        touched.add(st.fn)
      }
      applied++
    }
    if (!applied) break
    rescan = touched
  }
  return ast
}

// tiny string hash for composable weak keys (values only ever compared, never decoded)
const hash32 = (s) => {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
  return (h >>> 0).toString(36)
}

const tailmerge = (ast) => {
  walkN(ast, (fn) => {
    if (!Array.isArray(fn) || fn[0] !== 'func') return
    const isTerm = (n) => n === 'unreachable' || n === 'return' ||
      (Array.isArray(n) && (n[0] === 'return' || n[0] === 'unreachable' || n[0] === 'br'))
    const last = fn[fn.length - 1]
    if (!isTerm(last)) return
    // linear, position-independent snippet: no branch/control may relocate
    const movable = (body) => {
      let ok = true
      walk(body, x => {
        const o = Array.isArray(x) ? x[0] : (typeof x === 'string' && OPCODE[x] !== undefined ? x : null)
        if (o === 'br' || o === 'br_if' || o === 'br_table' || o === 'return_call' || o === 'return_call_indirect' ||
            o === 'loop' || o === 'block' || o === 'if' || o === 'try_table' || o === 'unreachable') ok = false
      })
      return ok
    }
    const EMPTY_MAP = new Map()
    const groups = new Map()
    // sites may sit at any depth: `return` exits the function from anywhere, and the
    // replacement br_if targets the wrapper block by NAME
    walkN(fn, (st, parent, idx) => {
      if (!Array.isArray(st) || st[0] !== 'if' || st.length !== 3 || !parent) return
      const { cond, thenBranch, elseBranch } = parseIf(st)
      if (!Array.isArray(cond) || !thenBranch || elseBranch) return
      const body = thenBranch.slice(1)
      if (!body.length) return
      // folded (return V) or wax's stacked `VALUE return` pair
      const ret = body[body.length - 1]
      if (!(Array.isArray(ret) && ret[0] === 'return') && ret !== 'return') return
      if (!movable(body) || estBytes(['b', ...body]) < 5) return
      const key = hashFunc(['b', ...body], EMPTY_MAP)
      let g = groups.get(key)
      if (!g) groups.set(key, g = { body, sites: [] })
      g.sites.push(st)
    })
    // every qualifying group wraps its own labeled block (inner groups nest inside
    // the earlier wrappers; br_if targets by name, so depth is irrelevant).
    // Sites are replaced by NODE IDENTITY: each wrap below splices the whole body
    // into a fresh block, so positions recorded during collection go stale — a
    // stale [parent, idx] would rewrite whatever statement NOW sits there into a
    // br_if with this group's label (silent misdirection, or a crash on a hole).
    const chosen = [...groups.values()].filter(g => g.sites.length >= 2)
    let next = chosen.length ? freshIn(fn, '$__tm') : 0
    for (const g of chosen) {
      const label = '$__tm' + next++
      const siteSet = new Set(g.sites)
      walk(fn, (n, parent, idx) => {
        if (parent && siteSet.has(n)) {
          const { cond } = parseIf(n)
          parent[idx] = ['br_if', label, cond]
        }
      })
      let at = typeof fn[1] === 'string' && fn[1][0] === '$' ? 2 : 1
      while (at < fn.length && Array.isArray(fn[at]) &&
        (fn[at][0] === 'export' || fn[at][0] === 'type' || fn[at][0] === 'param' || fn[at][0] === 'result' || fn[at][0] === 'local')) at++
      const stmts = fn.splice(at, fn.length - at)
      fn.push(['block', label, ...stmts], ...g.body)
    }
  })
  return ast
}

/**
 * Merge alias locals: `(local.set $A (local.tee $B V))` writes the same value into
 * two slots. When that is the ONLY write either local ever gets, their write
 * histories are identical — every read of $A (even one sequenced before the def,
 * which sees the zero default on both) equals the same read of $B. So $A's reads
 * rename to $B and the alias write drops. Params are excluded ($B would carry a
 * call-argument value where $A held zero).
 * @param {Array} ast
 * @returns {Array}
 */
// ==================== DEAD CONSTANT STORE ELIMINATION ====================
/** Drop `local.set $x (T.const k)` whose stored value can never be READ:
 *  every path from the store reaches another WRITE of $x, a return/
 *  unreachable, or function end before any `local.get $x`. The motivating
 *  shape: an inliner zero-initializes its temps at loop-body top while every
 *  read sits inside the one dispatch arm that overwrites them first — dozens
 *  of dead stores per iteration on schema-dispatch kernels. Locals are
 *  function-private, so calls are transparent to the analysis.
 *
 *  First-x-op scan in evaluation order over structured control, with DATA
 *  continuations (x-free; evaluated per query): statement lists thread
 *  {list, i, k, env}; `br` follows its label's continuation — a loop label
 *  re-enters the body top (cycle-guarded: revisiting a spinning loop reports
 *  'get' = keep); `if`/`br_if`/`br_table` combine paths (any 'get' wins,
 *  all-'set' clears); return/unreachable/function-end are 'set' (the local
 *  is dead there). Unknown labels report 'get'. Dropping is confluent: a
 *  killer store that is itself dropped was proven dead by a LATER write on
 *  the same paths, so the earlier candidate's kill transfers transitively.
 *  Runs before coalesce — slot sharing would alias liveness across names. */
const deadset = (ast) => {
  const DONE = { done: true }
  const SETK = { set: true }
  const isConstNode = (c) => Array.isArray(c) && typeof c[0] === 'string' && c[0].endsWith('.const')
  walkN(ast, (fn) => {
    if (!Array.isArray(fn) || fn[0] !== 'func') return
    let steps = 0
    const combine = (a, b) => (a === 'get' || b === 'get') ? 'get' : 'set'
    // ITERATIVE evaluator: the sequential scan (thousands of straight-line
    // nodes) is a while-loop over an explicit work state — only genuine FORKS
    // (if-arms, br_if's two paths, br_table fan-out, loop re-entry) recurse,
    // so stack depth is bounded by control NESTING, not code length (the CPS
    // draft blew the stack on the watr-compiler corpus function). A scan that
    // ends in a continuation hands it back to evalK's loop rather than calling
    // evalK, and evalK scans a list position in its loop rather than calling S:
    // as two calls a frame each, a run of 2,500 ifs (each a fork whose
    // fall-through continues the scan) overflowed the stack.
    const evalK = (x, k, spin, depth) => {
      while (true) {
        if (++steps > 200000 || depth > 512) return 'get'
        if (k.done || k.set) return 'set'
        if (k.jump) return k.t ? followLabel(x, k.t, spin, depth + 1) : 'get'
        if (k.brif) {
          // taken path recurses (bounded by the depth cap); the not-taken
          // fall-through CONTINUES this loop — keeps br_if chains linear.
          if ((k.t ? followLabel(x, k.t, spin, depth + 1) : 'get') === 'get') return 'get'
          k = k.k; continue
        }
        if (k.table) {
          let st = 'set'
          for (const l of k.labels) {
            const t = k.env[l]
            st = combine(st, t ? followLabel(x, t, spin, depth + 1) : 'get')
            if (st === 'get') break
          }
          return st
        }
        if (k.arms) {
          // an arm hitting neither get nor set falls through to the join and
          // continues into k.k inside the recursion (depth-capped).
          if ((k.thn ? S(x, { list: k.thn, i: 1, k: k.k, env: k.env }, spin, depth + 1) : evalK(x, k.k, spin, depth + 1)) === 'get') return 'get'
          if (!k.els) { k = k.k; continue }
          depth++
          const r = scan(x, { list: k.els, i: 1, k: k.k, env: k.env }, spin, depth)
          if (typeof r === 'string') return r
          k = r; continue
        }
        if (k.i >= k.list.length) { k = k.k; continue }
        const r = scan(x, k, spin, depth)
        if (typeof r === 'string') return r
        k = r
      }
    }
    const S = (x, pos, spin, depth) => {
      const r = scan(x, pos, spin, depth)
      return typeof r === 'string' ? r : evalK(x, r, spin, depth)
    }
    // scan consumes a list-position continuation {list, i, k, env}: scan forward
    // node by node, descending into node children by PUSHING list positions. It
    // answers 'get' or 'set', or the fork continuation to evaluate next.
    const scan = (x, pos, spin, depth) => {
      let { list, i, k, env } = pos
      // the current "rest" continuation as data (rebuilt lazily on descend)
      const restK = () => ({ list, i: i + 1, k, env })
      while (true) {
        if (++steps > 200000 || depth > 512) return 'get'
        if (i >= list.length) {
          // unwind plain list-position continuations IN-LOOP — recursing per
          // hop stacked one frame per scanned non-leaf node (kernel-size
          // functions overflowed); only terminal/fork kinds leave the loop.
          let u = k
          while (!u.done && !u.set && !u.jump && !u.brif && !u.table && !u.arms && u.i >= u.list.length) u = u.k
          if (u.done || u.set) return 'set'
          if (u.jump || u.brif || u.table || u.arms) return u
          list = u.list; i = u.i; env = u.env; k = u.k
          continue
        }
        const n = list[i]
        if (!Array.isArray(n)) { i++; continue }
        const op = n[0]
        if (op === 'local.get') {
          if (n[1] === x) return 'get'
          i++; continue
        }
        if (op === 'local.set' || op === 'local.tee') {
          const k2 = n[1] === x ? SETK : restK()
          if (n.length > 2 && Array.isArray(n[2])) { list = n; i = 2; k = k2; continue }
          if (n[1] === x) return 'set'
          i++; continue
        }
        if (op === 'return' || op === 'unreachable' || op === 'throw' || op === 'throw_ref' || op === 'rethrow') {
          // throw is terminal here: every ENCLOSING in-function catch edge was
          // verified 'set' when the scan entered its try_table (below), and an
          // uncaught throw unwinds out of the function, where locals die
          if (n.length > 1 && Array.isArray(n[1])) { list = n; i = 1; k = SETK; continue }
          return 'set'
        }
        if (op === 'try_table') {
          // EXCEPTION EDGES: any instruction inside the body can transfer to a
          // catch label with the candidate's value LIVE. Verify every catch
          // continuation is 'set' at entry; only then is the body scannable as
          // straight-line (a mid-body throw lands somewhere the value is dead).
          let j = 1, label = null
          if (typeof n[1] === 'string' && n[1][0] === '$') { label = n[1]; j = 2 }
          let env2 = env
          if (label) { env2 = { ...env }; env2[label] = { exit: true, k: restK() } }
          while (j < n.length && Array.isArray(n[j]) && (n[j][0] === 'result' || n[j][0] === 'type')) j++
          for (; j < n.length && Array.isArray(n[j]) && (n[j][0] === 'catch' || n[j][0] === 'catch_ref'
              || n[j][0] === 'catch_all' || n[j][0] === 'catch_all_ref'); j++) {
            const t = env2[n[j][n[j].length - 1]]
            if (!t || followLabel(x, t, spin, depth + 1) === 'get') return 'get'
          }
          k = restK(); list = n; i = j; env = env2; continue
        }
        // a branch's operands (a carried value, then br_if's condition) are
        // evaluated before it jumps: scan them all, then follow the label
        if (op === 'br') {
          const t = env[n[1]]
          const ops = n.filter((c, j) => j > 1 && Array.isArray(c))
          const cont = { jump: true, t }
          if (ops.length) { list = [null, ...ops]; i = 1; k = cont; continue }
          return cont
        }
        if (op === 'br_if') {
          const t = env[n[1]]
          const cont = { brif: true, t, k: restK(), env }
          const ops = n.filter((c, j) => j > 1 && Array.isArray(c))
          if (ops.length) { list = [null, ...ops]; i = 1; k = cont; continue }
          return cont
        }
        if (op === 'br_table') {
          const labels = [], ops = []
          for (let j = 1; j < n.length; j++) {
            if (typeof n[j] === 'string') labels.push(n[j])
            else if (Array.isArray(n[j])) ops.push(n[j])
          }
          const cont = { table: true, labels, env }
          if (ops.length) { list = [null, ...ops]; i = 1; k = cont; continue }
          return cont
        }
        if (op === 'if') {
          let j = 1, label = null
          if (typeof n[1] === 'string' && n[1][0] === '$') { label = n[1]; j = 2 }
          let cond = null, thn = null, els = null
          for (; j < n.length; j++) {
            const c = n[j]
            if (!Array.isArray(c)) continue
            if (c[0] === 'then') thn = c
            else if (c[0] === 'else') els = c
            else if (c[0] !== 'result') cond = c
          }
          const env2 = label ? { ...env, [label]: { exit: true, k: restK() } } : env
          const cont = { arms: true, thn, els, k: restK(), env: env2 }
          if (cond) { list = [null, cond]; i = 1; k = cont; env = env2; continue }
          return cont
        }
        if (op === 'block' || op === 'loop') {
          let j = 1, label = null
          if (typeof n[1] === 'string' && n[1][0] === '$') { label = n[1]; j = 2 }
          while (j < n.length && Array.isArray(n[j]) && n[j][0] === 'result') j++
          let env2 = env
          if (label) {
            env2 = { ...env }
            env2[label] = op === 'block' ? { exit: true, k: restK() } : { loop: n, i: j, k: restK(), env: env2 }
          }
          k = restK(); list = n; i = j; env = env2; continue
        }
        // generic node: descend into children, rest of this list follows
        k = restK(); list = n; i = 1; continue
      }
    }
    const followLabel = (x, t, spin, depth) => {
      if (t.exit) return evalK(x, t.k, spin, depth)
      if (spin.has(t.loop)) return 'get'
      spin.add(t.loop)
      const r = S(x, { list: t.loop, i: t.i, k: t.k, env: t.env }, spin, depth)
      spin.delete(t.loop)
      return r
    }

    // Whether a path from after each const store of `x` reads x before a write, by
    // one walk of the function backward, on the scan's own model of the code: the
    // same nodes branch, end and read, every other node runs its children in order
    // and goes on (a branch the scan does not follow is no branch here either), a
    // label it cannot resolve reads. Where this says no path reads, the scan still
    // decides (its caps and its loop re-entry answer 'get' where this answers
    // dead); where a path reads, the scan answers 'get' too, and is skipped. Taken
    // for a local once a scan of one of its stores passed LONG steps: scanned from
    // each, the stores in the n arms of a run of ifs took the square of n
    // (a switch of 10,000 breaks lowered, each arm's store scanning the arms after).
    const LONG = 2000
    const liveAfter = new Map()   // local → Map(store → a path reads the local after it)
    // The walk recurses a level of the tree a frame or two; past LIVE_DEPTH levels it
    // gives up, and the local's stores are scanned as before: walked whole, 300
    // nested trys (609 levels) ran out of stack where the scans had held.
    const LIVE_DEPTH = 200
    const backward = (x) => {
      const after = new Map(), labels = []
      let catchLive = 0, level = 0, deep = false
      const target = (name) => { for (let i = labels.length - 1; i >= 0; i--) if (labels[i][0] === name) return labels[i][1]; return true }
      const list = (ns, from, out) => { for (let i = ns.length - 1; i >= from; i--) out = node(ns[i], out); return out }
      const labelOf = (n) => typeof n[1] === 'string' && n[1][0] === '$' ? n[1] : null
      const node = (n, out) => {
        if (deep || !Array.isArray(n)) return out
        if (level >= LIVE_DEPTH) { deep = true; return out }
        level++
        const r = step(n, out)
        level--
        return r
      }
      const step = (n, out) => {
        const op = n[0]
        if (op === 'local.get') return n[1] === x ? true : out
        if (op === 'local.set' || op === 'local.tee') {
          if (op === 'local.set' && n[1] === x && n.length === 3 && isConstNode(n[2])) after.set(n, out || catchLive > 0)
          const o = n[1] === x ? false : out
          return n.length > 2 && Array.isArray(n[2]) ? list(n, 2, o) : o
        }
        if (op === 'return' || op === 'unreachable' || op === 'throw' || op === 'throw_ref' || op === 'rethrow')
          return n.length > 1 && Array.isArray(n[1]) ? list(n, 1, false) : false
        if (op === 'try_table') {
          let j = 1
          const label = labelOf(n)
          if (label) { labels.push([label, out]); j = 2 }
          while (j < n.length && Array.isArray(n[j]) && (n[j][0] === 'result' || n[j][0] === 'type')) j++
          let live = false
          for (; j < n.length && Array.isArray(n[j]) && (n[j][0] === 'catch' || n[j][0] === 'catch_ref'
              || n[j][0] === 'catch_all' || n[j][0] === 'catch_all_ref'); j++) live ||= target(n[j][n[j].length - 1])
          if (live) catchLive++
          const body = list(n, j, out)
          if (live) catchLive--
          const r = live || body
          if (label) labels.pop()
          return r
        }
        const ops = (from) => n.filter((c, j) => j >= from && Array.isArray(c))
        if (op === 'br') return list([null, ...ops(2)], 1, target(n[1]))
        if (op === 'br_if') return list([null, ...ops(2)], 1, target(n[1]) || out)
        if (op === 'br_table') {
          let live = false
          for (let j = 1; j < n.length; j++) if (typeof n[j] === 'string') live ||= target(n[j])
          return list([null, ...ops(1)], 1, live)
        }
        if (op === 'if') {
          let j = 1
          const label = labelOf(n)
          if (label) j = 2
          let cond = null, thn = null, els = null
          for (; j < n.length; j++) {
            const c = n[j]
            if (!Array.isArray(c)) continue
            if (c[0] === 'then') thn = c
            else if (c[0] === 'else') els = c
            else if (c[0] !== 'result') cond = c
          }
          if (label) labels.push([label, out])
          const yes = thn ? list(thn, 1, out) : out, no = els ? list(els, 1, out) : out
          const arms = yes || no
          if (label) labels.pop()
          return cond ? node(cond, arms) : arms
        }
        if (op === 'block' || op === 'loop') {
          let j = 1
          const label = labelOf(n)
          if (label) j = 2
          while (j < n.length && Array.isArray(n[j]) && n[j][0] === 'result') j++
          if (op === 'block' || !label) {
            if (label) labels.push([label, out])
            const r = list(n, j, out)
            if (label) labels.pop()
            return r
          }
          // the head is live where the body is: a false start, then the body again
          let head = false
          for (;;) {
            labels.push([label, head])
            const r = list(n, j, out)
            labels.pop()
            if (r === head) return r
            head = r
          }
        }
        return list(n, 1, out)
      }
      list(fn, bodyStart, false)
      return deep ? new Map() : after
    }

    // Driver: mirror S's environment construction structurally; at each
    // const-store candidate evaluate its continuation. Collect first, drop
    // after (queries must all see the original tree). `catches` carries the
    // continuations of every ENCLOSING try_table's catch labels — an exception
    // between the candidate and its killer write lands there with the value
    // live, so each must also prove 'set'.
    const drops = []
    const driveList = (list, i, k, env, catches) => {
      for (; i < list.length; i++) driveNode(list[i], { list, i: i + 1, k, env }, env, catches)
    }
    const driveNode = (n, k, env, catches) => {
      if (!Array.isArray(n)) return
      const op = n[0]
      if (op === 'local.set' && n.length === 3 && isConstNode(n[2])) {
        if (liveAfter.get(n[1])?.get(n)) return
        steps = 0
        let st = evalK(n[1], k, new Set(), 0)
        for (const t of catches) {
          if (st === 'get') break
          st = t == null ? 'get' : combine(st, followLabel(n[1], t, new Set(), 0))
        }
        if (st === 'set') drops.push(n)
        if (steps > LONG && !liveAfter.has(n[1])) liveAfter.set(n[1], backward(n[1]))
        return
      }
      if (op === 'if') {
        let i = 1, label = null
        if (typeof n[1] === 'string' && n[1][0] === '$') { label = n[1]; i = 2 }
        const env2 = label ? { ...env, [label]: { exit: true, k } } : env
        let thn = null, els = null
        for (let j = i; j < n.length; j++) {
          const c = n[j]
          if (Array.isArray(c) && c[0] === 'then') thn = c
          else if (Array.isArray(c) && c[0] === 'else') els = c
        }
        for (; i < n.length; i++) {
          const c = n[i]
          if (!Array.isArray(c)) continue
          if (c[0] === 'then' || c[0] === 'else') driveList(c, 1, k, env2, catches)
          else if (c[0] !== 'result') driveNode(c, { arms: true, thn, els, k, env: env2 }, env2, catches)
        }
        return
      }
      if (op === 'block' || op === 'loop') {
        let i = 1, label = null
        if (typeof n[1] === 'string' && n[1][0] === '$') { label = n[1]; i = 2 }
        while (i < n.length && Array.isArray(n[i]) && n[i][0] === 'result') i++
        let env2 = env
        if (label) {
          env2 = { ...env }
          env2[label] = op === 'block' ? { exit: true, k } : { loop: n, i, k, env: env2 }
        }
        driveList(n, i, k, env2, catches)
        return
      }
      if (op === 'try_table') {
        let i = 1, label = null
        if (typeof n[1] === 'string' && n[1][0] === '$') { label = n[1]; i = 2 }
        let env2 = env
        if (label) { env2 = { ...env }; env2[label] = { exit: true, k } }
        while (i < n.length && Array.isArray(n[i]) && (n[i][0] === 'result' || n[i][0] === 'type')) i++
        const inner = [...catches]
        for (; i < n.length && Array.isArray(n[i]) && (n[i][0] === 'catch' || n[i][0] === 'catch_ref'
            || n[i][0] === 'catch_all' || n[i][0] === 'catch_all_ref'); i++) {
          // null marks an unresolvable catch label — candidates under it always keep
          inner.push(env2[n[i][n[i].length - 1]] ?? null)
        }
        driveList(n, i, k, env2, inner)
        return
      }
      // a branch's operands (a carried value, a test, an index) run before it jumps: a store
      // among them goes on into the branch, as the scan's own `br`/`br_if`/`br_table` do, not
      // past it (a store in the value a taken br_if carries reaches what follows its label)
      if (op === 'br' || op === 'br_if' || op === 'br_table') {
        const kb = op === 'br' ? { jump: true, t: env[n[1]] } : op === 'br_if' ? { brif: true, t: env[n[1]], k, env }
          : { table: true, labels: n.filter((c, j) => j > 0 && typeof c === 'string'), env }
        driveList([null, ...n.filter((c, j) => j > 0 && Array.isArray(c))], 1, kb, env, catches)
        return
      }
      driveList(n, 1, k, env, catches)
    }
    let bodyStart = typeof fn[1] === 'string' && fn[1][0] === '$' ? 2 : 1
    while (bodyStart < fn.length && Array.isArray(fn[bodyStart]) &&
      (fn[bodyStart][0] === 'param' || fn[bodyStart][0] === 'result' || fn[bodyStart][0] === 'local' || fn[bodyStart][0] === 'export' || fn[bodyStart][0] === 'type')) bodyStart++
    driveList(fn, bodyStart, DONE, {}, [])
    for (const n of drops) { n.length = 1; n[0] = 'nop' }
  })
  return ast
}

const mergeLocals = (ast) => {
  walkN(ast, (fn) => {
    if (!Array.isArray(fn) || fn[0] !== 'func') return
    const params = new Set()
    for (const c of fn) if (Array.isArray(c) && c[0] === 'param' && typeof c[1] === 'string') params.add(c[1])
    const counts = countLocalUses(fn)
    const renames = new Map()
    walkPostN(fn, (n) => {
      if (!Array.isArray(n) || n[0] !== 'local.set' || n.length !== 3 ||
          !Array.isArray(n[2]) || n[2][0] !== 'local.tee' || n[2].length !== 3) return
      const A = n[1], B = n[2][1]
      if (typeof A !== 'string' || typeof B !== 'string' || A === B) return
      if (params.has(A) || params.has(B) || renames.has(A) || renames.has(B)) return
      const ca = counts.get(A), cb = counts.get(B)
      if (!ca || !cb || ca.sets !== 1 || ca.tees !== 0 || cb.sets !== 0 || cb.tees !== 1) return
      renames.set(A, B)
      return ['local.set', B, n[2][2]]
    })
    if (renames.size) walkPostN(fn, (n) => {
      if (Array.isArray(n) && n[0] === 'local.get' && renames.has(n[1])) return ['local.get', renames.get(n[1])]
    })
  })
  return ast
}

/**
 * Propagate values through locals and eliminate single-use/dead locals.
 * Constants propagate to all uses; pure single-use exprs inline into get site.
 * Multi-pass with batch counting for convergence.
 */
/** Block-like nodes whose body is a straight-line instruction list (after any header). */
const isScopeNode = (n) => Array.isArray(n) &&
  (n[0] === 'func' || n[0] === 'block' || n[0] === 'loop' || n[0] === 'then' || n[0] === 'else')

const THROWS = new Set(['throw', 'throw_ref', 'rethrow'])
const CALLS = new Set(['call', 'call_indirect', 'call_ref'])
/** Whether evaluating `n` may throw: a throw, or a call (the callee may). */
const mayThrow = (n) => {
  let r = false
  walkN(n, c => { if (Array.isArray(c) && (THROWS.has(c[0]) || CALLS.has(c[0]))) r = true })
  return r
}
/** Whether control may leave `n` for a place in this function that reads its locals: by a
 *  branch to a label outside it (a numeric one, or a flat token's, counts as one), or by a
 *  throw where a handler stands around it (`inTry`). */
const mayLeave = (n, inTry = false) => {
  const walk = (n, own) => {
    if (!Array.isArray(n)) return typeof n === 'string' && (IMM[n] === 'labelidx' || n === 'br_table' || n.startsWith('br_on_'))
    const op = n[0], at = op === 'catch' || op === 'catch_ref' ? 2 : 1
    if (op === 'br' || op === 'br_if' || op === 'br_table' || CATCHES.has(op) || typeof op === 'string' && op.startsWith('br_on_'))
      for (let i = at; i < n.length && !Array.isArray(n[i]) && (i === at || op === 'br_table'); i++) if (!own.includes(n[i])) return true
    const inner = (isBranchScope(op) || op === 'try_table' || op === 'try') && typeof n[1] === 'string' && n[1][0] === '$' ? [...own, n[1]] : own
    // (a handler's label stands outside its own try_table)
    return n.some((c, i) => i > 0 && walk(c, Array.isArray(c) && CATCHES.has(c[0]) ? own : inner))
  }
  return inTry && mayThrow(n) || walk(n, [])
}
/** The scopes of `funcNode` inside a try_table with a handler (or a legacy try):
 *  a throw there lands in this function with every local live. */
const tryScopes = (funcNode) => {
  const out = new Set()
  const mark = (n, inTry) => {
    if (!Array.isArray(n)) return
    if (inTry && isScopeNode(n)) out.add(n)
    const t = inTry || n[0] === 'try' || (n[0] === 'try_table' && n.some(c => Array.isArray(c) && CATCHES.has(c[0])))
    for (let i = 1; i < n.length; i++) mark(n[i], t)
  }
  mark(funcNode, false)
  return out
}

/** Branch-target scopes: ops that carry an optional label/result header and can be jumped to via br/br_if. */
const isBranchScope = (op) => op === 'block' || op === 'loop' || op === 'if'

// A wasm local starts at zero. If every write maps that value back to the
// same bits, induction proves the local constant across all control flow.
// Reuse the constant evaluator; calls, traps and reads of other locals fail
// the proof. Keep only substitutions that pay for their literal encodings.
const foldZeroLocals = (fn) => {
  const candidates = new Map(), typeCounts = new Map()
  for (const n of fn) if (Array.isArray(n) && n[0] === 'local')
    for (let i = typeof n[1] === 'string' && n[1][0] === '$' ? 2 : 1; i < n.length; i++)
      typeCounts.set(n[i], (typeCounts.get(n[i]) || 0) + 1)
  for (const n of fn) if (Array.isArray(n) && n[0] === 'local' && n.length === 3 &&
      typeof n[1] === 'string' && n[1][0] === '$' && /^(i32|i64|f32|f64)$/.test(n[2])) {
    const val = [n[2] + '.const', 0]
    candidates.set(n[1], { val, gain: typeCounts.get(n[2]) === 1 ? 2 : 0 })
  }
  if (!candidates.size) return
  let flat = false
  const known = new Map()
  const scan = (n) => {
    if (!Array.isArray(n)) {
      if (n === 'local.get' || n === 'local.set' || n === 'local.tee') flat = true
      return
    }
    const op = n[0]
    if (op === 'local.get' || op === 'local.set' || op === 'local.tee') {
      if (typeof n[1] !== 'string' || n[1][0] !== '$') { flat = true; return }
      const c = candidates.get(n[1])
      if (c) {
        if (op === 'local.get') { c.gain += 2 - constInstrSize(c.val); return }
        known.clear(); known.set(n[1], c)
        const folded = n.length === 3 && constantExpr(n[2], known)
        const k = folded && getConst(folded[0]), zero = getConst(c.val)
        if (k && k.type === zero.type && Object.is(k.value, zero.value)) {
          // The whole RHS disappears; its reads must not be charged again.
          c.gain += 2 + folded[1] - (op === 'local.set' ? 1 : constInstrSize(c.val))
          return
        }
        candidates.delete(n[1])
      }
    }
    for (let i = 1; i < n.length; i++) scan(n[i])
  }
  scan(fn)
  if (flat) return
  for (const [name, c] of candidates) if (c.gain < 0) candidates.delete(name)
  if (!candidates.size) return
  walkPostN(fn, n => {
    const c = candidates.get(n[1])
    if (!c) return
    if (n[0] === 'local.get' || n[0] === 'local.tee') return clone(c.val)
    if (n[0] === 'local.set') return ['nop']
  })
  for (let i = fn.length - 1; i > 0; i--) if (Array.isArray(fn[i]) && fn[i][0] === 'local' && candidates.has(fn[i][1])) fn.splice(i, 1)
}

const propagate = (ast) => {
  walkN(ast, (funcNode) => {
    if (!Array.isArray(funcNode) || funcNode[0] !== 'func') return

    const params = new Set()
    for (const sub of funcNode)
      if (Array.isArray(sub) && sub[0] === 'param' && typeof sub[1] === 'string') params.add(sub[1])

    // Propagation runs per straight-line scope: the function body and every nested
    // `block`/`loop`/`then`/`else` (including ones embedded in an expression, e.g. the
    // `(block (result i32) …)` an inlined call leaves behind). Collect scopes deepest-
    // first so inner simplifications shrink the use-counts the outer scopes see.
    // Use-counts are always whole-function — a set/get pair or dead store is only
    // touched when it's globally the sole occurrence, so per-scope work stays sound.

    // One use-count per propagation sweep: for the cautious sub-passes a stale count
    // only over-counts (skip a not-yet-provably-dead store) — never wrongly. The
    // exception is sinkSets' sole-use substitution: copy-propagation REPLICATES gets
    // of a copy's source local, so an under-count there would orphan a surviving get —
    // recount once after the propagation sweep before sinking. (Recounting per
    // sub-pass per scope is O(scopes·funcSize) and crippling on big modules.)
    // Maintained counts: one from-scratch tally per FUNCTION, then every mutation
    // in the family reports its delta — the old per-round double recount (and its
    // missed-refresh bug class) goes away. The oracle flag re-derives and compares
    // after every sub-pass; the test battery runs with it on.
    foldZeroLocals(funcNode)
    CNT = countLocalUses(funcNode)
    // Numeric and named references may alias the same slot. Occurrence-based
    // rewrites need one spelling per local; mixed functions remain unchanged.
    const refs = [...CNT.keys()]
    if (refs.some(n => n[0] !== '$') && refs.some(n => n[0] === '$')) return
    CNT_FN = funcNode
    for (let round = 0; round < MAX_PROP_ROUNDS; round++) {
      // Scopes RE-COLLECT each round: a spliced statement detaches any scope
      // nested in its value — the once-collected list kept mutating dead trees
      // (wasted work always; corrupted counts once they were maintained) and
      // never saw scopes newly created by substitution clones.
      const scopes = [], ifs = []
      let hasTry = false
      walkPostN(funcNode, n => {
        if (isScopeNode(n)) scopes.push(n)
        if (n[0] === 'if') ifs.push(n)
        if (n[0] === 'try_table' || n[0] === 'try') hasTry = true
      })
      const inTry = hasTry ? tryScopes(funcNode) : null
      const useCounts = CNT
      let progressed = propagateConditionConsts(ifs)
      for (const scope of scopes) if (forwardPropagate(scope, params, useCounts)) progressed = true
      cntOracle(funcNode, 'forwardPropagate')
      const counts = CNT
      for (const scope of scopes) {
        // pure set feeding a loop (possibly through a run of other pure sets that
        // don't read it) which provably clobbers it on every path before any read,
        // with no reads outside the loop: dead. The run after a set is found once
        // for all the sets in it: scanned from each, a run of n pure sets that no
        // loop ends took the square of n (10,000 forwarded sets in a row).
        const pureSet = (nx) => Array.isArray(nx) && nx[0] === 'local.set' && nx.length === 3 && Array.isArray(nx[2]) && isPure(nx[2])
        let runTo = -1
        for (let i = 1; i < scope.length - 1; i++) {
          const st = scope[i]
          if (!(Array.isArray(st) && st[0] === 'local.set' && st.length === 3 && typeof st[1] === 'string' &&
                Array.isArray(st[2]) && isPure(st[2]) && !hasTrap(st[2]))) continue
          if (i + 1 > runTo) { runTo = i + 1; while (runTo < scope.length && pureSet(scope[runTo])) runTo++ }
          if (!(Array.isArray(scope[runTo]) && scope[runTo][0] === 'loop')) continue
          let j = i + 1, blocked = false
          while (j < scope.length) {
            const nx = scope[j]
            if (Array.isArray(nx) && nx[0] === 'loop') break
            // an intervening statement may only be another pure set that neither
            // reads nor writes this local
            if (!(Array.isArray(nx) && nx[0] === 'local.set' && nx.length === 3 && nx[1] !== st[1] &&
                  Array.isArray(nx[2]) && isPure(nx[2]))) { blocked = true; break }
            let touches = false
            walkN(nx[2], c => { if (Array.isArray(c) && (c[0] === 'local.get' || c[0] === 'local.tee') && c[1] === st[1]) touches = true })
            if (touches) { blocked = true; break }
            j++
          }
          if (blocked || j >= scope.length || !Array.isArray(scope[j]) || scope[j][0] !== 'loop') continue
          if (deadThroughLoop(funcNode, st[1], scope[j])) { cntSub(st); scope.splice(i, 1); i--; runTo--; progressed = true }
        }
        cntOracle(funcNode, 'deadThroughLoop')
        if (commuteForSink(scope)) { progressed = true; cntOracle(funcNode, 'commuteForSink') }
        if (sinkIntoBranch(scope, params, counts)) { progressed = true; cntOracle(funcNode, 'sinkIntoBranch') }
        if (mergeCopyThroughTee(scope, params, counts, inTry?.has(scope))) { progressed = true; cntOracle(funcNode, 'mergeCopyThroughTee') }
        if (sinkSets(scope, params, counts, inTry?.has(scope))) { progressed = true; cntOracle(funcNode, 'sinkSets') }
        if (eliminateDeadStores(scope, params, counts)) { progressed = true; cntOracle(funcNode, 'eliminateDeadStores') }
        if (eliminateAdjacentDeadStores(scope, params, inTry?.has(scope))) { progressed = true; cntOracle(funcNode, 'adjacentDSE') }
      }
      if (!progressed) break
    }
    CNT = null
    CNT_FN = null
  })

  return ast
}

// ==================== FUNCTION INLINING ====================

// Shared inliner primitives, used by BOTH passes below: `inline` (duplicates tiny
// multi-caller bodies — size-for-speed) and `inlineOnce` (splices single-caller
// bodies, never duplicates). The lift technique is identical — rename the callee's
// params/locals/labels to fresh `$__inlN_*` names, evaluate args once into the
// renamed param locals, turn `return X` into `br $__inlN X`, wrap the body in a
// `(block $__inlN (result T)? …)`. Only the SELECTION policy differs (one caller vs
// every caller of a small body), so the lift lives here once.

const EMPTY_MAP = new Map()
// Bumped by every splice that can GROW the binary (inline / inlineOnce /
// inlineMacro expansion). The driver's exit size-guard exists solely for these —
// when none fired during rounds, every executed pass was size-monotone and both
// guard encodes are skipped.
let inflations = 0
const INL_HEAD = new Set(['export', 'type', 'param', 'result', 'local'])
const inlBodyStart = (fn) => {
  let i = typeof fn[1] === 'string' && fn[1][0] === '$' ? 2 : 1
  while (i < fn.length && Array.isArray(fn[i]) && INL_HEAD.has(fn[i][0])) i++
  return i
}
const inlIsBranch = op => op === 'br' || op === 'br_if' || op === 'br_table'
// A subtree we can't lift into a (block …): depth-relative branch labels (which would
// shift under the added nesting) or tail calls (which would escape the wrapping block).
// Flat (unfolded) control tokens can't be relabeled under the inline wrapper's added
// nesting — bodies carrying them don't lift. Bare 'return' is exempt: buildInline
// rewrites it to a br. Bare value ops ('drop', 'i32.add', …) are position-independent.
const FLAT_CTRL = new Set(['block', 'loop', 'if', 'else', 'end', 'br', 'br_if', 'br_table',
  'try_table', 'catch', 'catch_all', 'delegate', 'rethrow', 'return_call', 'return_call_indirect'])
const inlUnsafe = (n) => {
  if (typeof n === 'string') return FLAT_CTRL.has(n) || n === 'local.get' || n === 'local.set' || n === 'local.tee'
  if (!Array.isArray(n)) return false
  const op = n[0]
  // The splice renames local references; numeric/flat references lack that map.
  if ((op === 'local.get' || op === 'local.set' || op === 'local.tee') &&
      (typeof n[1] !== 'string' || n[1][0] !== '$')) return true
  if (op === 'return_call' || op === 'return_call_indirect' || op === 'return_call_ref') return true
  if (op === 'try' || op === 'try_table' || op === 'delegate' || op === 'rethrow') return true  // exception labels — not handled by the relabeler below
  // NUMERIC branch labels are safe to splice: internal depths are preserved verbatim,
  // and a function-frame branch (depth past every callee block) lands exactly on the
  // single wrapper block buildInline adds — the same return-to-exit semantics.
  for (let i = 1; i < n.length; i++) if (inlUnsafe(n[i])) return true
  return false
}
const inlCallsSelf = (n, name) => {
  if (!Array.isArray(n)) return false
  if ((n[0] === 'call' || n[0] === 'return_call') && n[1] === name) return true
  for (let i = 1; i < n.length; i++) if (inlCallsSelf(n[i], name)) return true
  return false
}
// Per-call zero-init constant for a callee local re-entered from a caller loop.
// null ⇒ a type we can't safely zero here (skip inlining such a callee).
const inlZeroFor = (t) => {
  if (t === 'i32') return ['i32.const', 0]
  if (t === 'i64') return ['i64.const', 0]
  if (t === 'f32') return ['f32.const', 0]
  if (t === 'f64') return ['f64.const', 0]
  if (t === 'v128') return ['v128.const', 'i64x2', '0', '0']  // STRING lanes — watr's v128 encoder calls .replaceAll
  return null
}
// A callee local needs a per-entry reset only if some executable path reads it
// before a write on that SAME path. The old "first set nested in an if" test was
// over-conservative: `(then (local.set $t …) (local.get $t))` is self-contained,
// yet every inlined call paid a reset for $t. Track definite assignment through
// structured control instead. Joins intersect branch facts; loops/branching
// blocks retain only their incoming fact (zero trips / early branch may bypass a
// set). Reads inside an arm still see writes earlier in that arm.
const inlNeedsReset = (body, name) => {
  let needs = false
  const hasBranch = (n) => {
    if (!Array.isArray(n)) return false
    if (n[0] === 'br' || n[0] === 'br_if' || n[0] === 'br_table') return true
    for (let i = 1; i < n.length; i++) if (hasBranch(n[i])) return true
    return false
  }
  const seq = (xs, assigned) => {
    for (const x of xs) assigned = visit(x, assigned)
    return assigned
  }
  const visit = (n, assigned) => {
    if (needs || !Array.isArray(n)) return assigned
    const op = n[0]
    if (op === 'local.get' && n[1] === name) {
      if (!assigned) needs = true
      return assigned
    }
    if ((op === 'local.set' || op === 'local.tee') && n[1] === name) {
      assigned = seq(n.slice(2), assigned) // RHS runs before the write
      return true
    }
    if (op === 'if') {
      let thenNode = null, elseNode = null
      const plain = []
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (Array.isArray(c) && c[0] === 'then') thenNode = c
        else if (Array.isArray(c) && c[0] === 'else') elseNode = c
        else plain.push(c)
      }
      const atArm = seq(plain, assigned)
      const a = thenNode ? seq(thenNode.slice(1), atArm) : atArm
      const b = elseNode ? seq(elseNode.slice(1), atArm) : atArm
      return a && b
    }
    if (op === 'loop') {
      seq(n.slice(typeof n[1] === 'string' ? 2 : 1), assigned)
      return assigned // zero trips from the continuation's perspective
    }
    if (op === 'block') {
      const start = typeof n[1] === 'string' ? 2 : 1
      const out = seq(n.slice(start), assigned)
      return hasBranch(n) ? assigned : out
    }
    return seq(n.slice(1), assigned)
  }
  seq(body, false)
  return needs
}
// Module-level references that pin a function (can't be inlined-away/removed).
const inlCollectPinned = (n, pinned) => {
  if (!Array.isArray(n)) return
  const op = n[0]
  if (op === 'export' && Array.isArray(n[2]) && n[2][0] === 'func' && typeof n[2][1] === 'string') pinned.add(n[2][1])
  else if (op === 'start' && typeof n[1] === 'string') pinned.add(n[1])
  else if (op === 'ref.func' && typeof n[1] === 'string') pinned.add(n[1])
  else if (op === 'elem') for (const c of n) if (typeof c === 'string' && c[0] === '$') pinned.add(c)
  for (const c of n) inlCollectPinned(c, pinned)
}

/** Pinned function names (export/start/ref.func/elem targets) across the module's
 *  non-func nodes — a Set the inliner must never dissolve.
 *
 *  KEEP THIS EXTRACTED — do not inline back into inlineOnce. The self-host kernel
 *  (jz compiling jz) mis-compiles this `new Set()` + scan when it lives inside the
 *  oversized inlineOnce scope: the `pinned` value's pointer is zeroed, so the first
 *  `pinned.add` traps in `__set_add` ("memory access out of bounds") on every L2
 *  compile of a program with an inlinable helper. Building it in this small scope
 *  keeps the local count under the threshold that triggers the miscompile. Pinned by
 *  test/selfhost.js "level-2 inliner is sound". (Underlying large-function self-host
 *  codegen bug is tracked separately; this is the surgical dodge.) */
const inlBuildPinned = (ast) => {
  const pinned = new Set()
  for (const n of ast) if (!Array.isArray(n) || n[0] !== 'func') inlCollectPinned(n, pinned)
  return pinned
}

// Parse a func node into { params, locals, inlResult } once, enforcing the
// liftability contract (named params/locals, zero-init-able local types, ≤1
// result, no inline export). Returns null if the func can't be lifted.
const inlParse = (fn) => {
  const params = [], locals = []
  let inlResult = null, ok = true, nResult = 0
  for (let i = 2; i < fn.length; i++) {
    const c = fn[i]
    if (typeof c === 'string') continue
    if (!Array.isArray(c)) { ok = false; break }
    if (c[0] === 'param') { if (typeof c[1] !== 'string' || c[1][0] !== '$') { ok = false; break } params.push({ name: c[1], type: c[2] }) }
    else if (c[0] === 'local') { if (typeof c[1] !== 'string' || c[1][0] !== '$' || !inlZeroFor(c[2])) { ok = false; break } locals.push({ name: c[1], type: c[2] }) }
    else if (c[0] === 'result') { nResult += c.length - 1; if (c.length > 1) inlResult = c[1] }
    else if (c[0] === 'export') { ok = false; break }
    else if (c[0] === 'type') continue
    else break
  }
  if (nResult > 1) ok = false
  return ok ? { params, locals, inlResult } : null
}

// IR-node count of a callee body — the cheap size proxy gating multi-caller inline.
const inlBodySize = (fn) => {
  let n = 0
  const count = (x) => { if (!Array.isArray(x)) return; n++; for (let i = 1; i < x.length; i++) count(x[i]) }
  for (let i = inlBodyStart(fn); i < fn.length; i++) count(fn[i])
  return n
}

// Shared with dedupe: would inlineOnce actually dissolve this function into its lone
// caller? Composes the same lift-safety primitives inlineOnce/inline already use
// (never duplicated here) so dedupe's single-caller guard below can't drift from what
// inlineOnce actually accepts — an over-eager guard would leave a genuinely
// un-inlinable duplicate unmerged, a pure size loss with no offsetting speed win.
// Deliberately NO size cap here (unlike `inline`'s INLINE_MAX_NODES): inlineOnce
// itself never caps a genuine single-caller splice — one copy into one lone caller
// is size-neutral-ish by construction, capped-or-not — and the round-level pristine/
// tolerance guard (the one general safety net for every inlineOnce/inline-shaped
// growth) already reverts this exact pass if the deferred group's combined splices
// ever net-inflate the module. A local cap here would just be a second, redundant,
// arbitrarily-tuned gate on top of that one.
const inlSoleCallerCandidate = (fn, name, pinned, otherRef, pin) => {
  if (pinned.has(name) || otherRef.has(name) || pin.has(name)) return false
  if (inlCallsSelf(fn, name)) return false
  if (!inlParse(fn)) return false
  for (let i = inlBodyStart(fn); i < fn.length; i++) if (inlUnsafe(fn[i])) return false
  return true
}

/**
 * Lift one callee into ONE `(call …)` node. Returns `{ block, decls }` — `block`
 * replaces the call; `decls` are the renamed param+local declarations to splice into
 * the caller's local list. A fresh uid per invocation keeps every inlined copy's
 * locals/labels unique, so the same body can be lifted into many sites.
 *
 *   (call $f a0 a1 …) → (block $__inlN (result T)?
 *     (local.set $__inlN_p0 a0) …            ;; args evaluated once, in order
 *     (local.set $__inlN_l reset) …          ;; only locals that rely on zero-init
 *     …body, renamed, `return X` → `br $__inlN X`…)
 */
const buildInline = (params, locals, inlResult, cBody, args, uid) => {
  inflations++
  const exit = `$__inl${uid}`
  const rename = new Map()
  for (const p of params) rename.set(p.name, `$__inl${uid}_${p.name.slice(1)}`)
  for (const l of locals) rename.set(l.name, `$__inl${uid}_${l.name.slice(1)}`)
  // The callee's own block/loop/if labels would shadow same-named caller labels (and
  // break depth resolution) under the added nesting — give them fresh names too.
  const labelRename = new Map(), writes = new Set()
  const collectBindings = (n, written, labels) => {
    if (!Array.isArray(n)) return
    if (n[0] === 'local.set' || n[0] === 'local.tee')
      written.add(typeof n[1] === 'string' && n[1][0] === '$' ? n[1] : null)
    if (labels && isBranchScope(n[0]) && typeof n[1] === 'string' && n[1][0] === '$' && !labelRename.has(n[1]))
      labelRename.set(n[1], `$__inl${uid}L_${n[1].slice(1)}`)
    for (let i = 1; i < n.length; i++) {
      if (n[i] === 'local.set' || n[i] === 'local.tee')
        written.add(typeof n[i + 1] === 'string' && n[i + 1][0] === '$' ? n[i + 1] : null)
      collectBindings(n[i], written, labels)
    }
  }
  for (const n of cBody) collectBindings(n, writes, true)
  // Read-only parameters can use the caller's local directly. Keep snapshots
  // if ANY argument writes that local: operands are evaluated left-to-right.
  // Callee locals are renamed, and calls cannot modify their caller's locals.
  const argWrites = new Set(), aliases = new Set()
  for (const arg of args) collectBindings(arg, argWrites, false)
  for (let k = 0; k < params.length; k++) {
    const p = params[k], arg = args[k]
    if (!Array.isArray(arg) || arg[0] !== 'local.get' || typeof arg[1] !== 'string' || writes.has(p.name)) continue
    if (argWrites.has(null) || argWrites.has(arg[1])) continue
    rename.set(p.name, arg[1]); aliases.add(p.name)
  }
  const sub = (n) => {
    if (n === 'return') return ['br', exit] // bare stack-style return — value already on stack
    if (!Array.isArray(n)) return n
    const op = n[0]
    if ((op === 'local.get' || op === 'local.set' || op === 'local.tee') && typeof n[1] === 'string' && rename.has(n[1]))
      return [op, rename.get(n[1]), ...n.slice(2).map(sub)]
    if (op === 'return') return ['br', exit, ...n.slice(1).map(sub)]
    if (isBranchScope(op) && typeof n[1] === 'string' && labelRename.has(n[1]))
      return [op, labelRename.get(n[1]), ...n.slice(2).map(sub)]
    if (inlIsBranch(op)) return [op, ...n.slice(1).map(c => (typeof c === 'string' && labelRename.has(c)) ? labelRename.get(c) : sub(c))]
    return n.map((c, i) => i === 0 ? c : sub(c))
  }
  const setup = params.flatMap((p, k) => aliases.has(p.name) ? [] : [['local.set', rename.get(p.name), args[k]]])
  const resets = locals.filter(l => inlNeedsReset(cBody, l.name)).map(l => ['local.set', rename.get(l.name), inlZeroFor(l.type)])
  const inner = cBody.map(sub)
  const block = inlResult
    ? ['block', exit, ['result', inlResult], ...setup, ...resets, ...inner]
    : ['block', exit, ...setup, ...resets, ...inner]
  const decls = [...params.filter(p => !aliases.has(p.name)), ...locals].map(p => ['local', rename.get(p.name), p.type])
  return { block, decls }
}

/**
 * Inline SMALL functions into every caller, then delete them — the multi-caller
 * complement to {@link inlineOnce}. inlineOnce only fires for a lone caller (so it
 * never duplicates); this duplicates a tiny body across ALL its sites, trading a
 * bounded amount of size to remove call overhead from hot inner loops (e.g. a
 * raymarcher's per-step SDF, evaluated 4-wide but still paying a wasm call each
 * march step). Size-for-speed — opt-in, on at the 'speed' level only.
 *
 * A callee qualifies when it is small (≤ INLINE_MAX_NODES IR nodes), named with
 * named params/locals, single-result-or-void, non-recursive, not pinned
 * (export/start/elem/ref.func), not in the caller's `pin` set, and free of
 * depth-relative branches / tail calls (the inlParse + inlUnsafe liftability
 * contract). Runs to a fixpoint so small-helper chains (sdf → sdRep) collapse.
 *
 * `simdOnly` (the speed-level default) restricts inlining to pure SIMD helpers —
 * every param and the result are `v128`. That targets the case this exists for —
 * a hand-vectorized hot loop's per-step helper (a raymarcher's SDF), where the call
 * overhead is paid every iteration and V8's wasm JIT won't inline it — while leaving
 * SCALAR helpers untouched: those are where jz's codegen-shape/size tuning and the
 * auto-vectorizer's call-lifting (plasma's fbm → sin2) live, and duplicating them
 * both bloats and perturbs that machinery for no gain (V8's JIT inlines scalar
 * helpers itself). The unrestricted form stays available as `watr: { inline: true }`.
 *
 * @param {Array} ast
 * @param {{simdOnly?: boolean}} [opts]
 * @returns {Array}
 */
const INLINE_MAX_NODES = 90
const isV128SimdHelper = (params, inlResult) =>
  inlResult === 'v128' && params.length > 0 && params.every(p => p.type === 'v128')
const inline = (ast, { simdOnly = false, pin = EMPTY_SET, touched = null } = {}) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast

  // simdOnly prefilter: a candidate must have an all-v128 signature, a pure
  // header property no amount of inlining can create. When no such func exists
  // (every non-SIMD module), skip the rounds entirely — each one pays a
  // full-module countRefs walk just to re-confirm there is nothing to do.
  if (simdOnly) {
    let any = false
    for (const n of ast) {
      if (!Array.isArray(n) || n[0] !== 'func') continue
      const p = inlParse(n)   // header-only scan — stops at the first body statement
      if (p && isV128SimdHelper(p.params, p.inlResult)) { any = true; break }
    }
    if (!any) return ast
  }

  // The module's references, counted once and kept per function: a splice
  // rewrites only the callers of one callee, so only they are counted again,
  // and only they are walked (a function with no call of the callee changes
  // nothing, in a round that takes the callers in module order as before).
  const callRefs = new Map(), otherRef = new Map()   // name → calls; name → functions with a return_call of it
  const refsOf = new Map()                           // func node → [name → calls, return_call names]
  const callersOf = new Map()                        // name → funcs that call it (a superset: a caller keeps its place)
  const bump = (m, k, d) => { const v = (m.get(k) || 0) + d; if (v) m.set(k, v); else m.delete(k) }
  const tally = (fn, sign) => {
    const r = refsOf.get(fn)
    if (!r) return
    for (const [k, c] of r[0]) bump(callRefs, k, sign * c)
    for (const k of r[1]) bump(otherRef, k, sign)
  }
  const refVisit = (n, calls, tails) => {
    if (!Array.isArray(n)) return
    const op = n[0]
    if (op === 'call' && typeof n[1] === 'string') calls.set(n[1], (calls.get(n[1]) || 0) + 1)
    else if (op === 'return_call' && typeof n[1] === 'string') tails.add(n[1])
    for (let i = 1; i < n.length; i++) refVisit(n[i], calls, tails)
  }
  const recount = (fn) => {
    tally(fn, -1)
    const calls = new Map(), tails = new Set()
    refVisit(fn, calls, tails)
    refsOf.set(fn, [calls, tails])
    tally(fn, 1)
    for (const k of calls.keys()) { let c = callersOf.get(k); if (!c) callersOf.set(k, c = new Set()); c.add(fn) }
  }
  for (const n of ast) {
    if (Array.isArray(n) && n[0] === 'func') { recount(n); continue }
    // what lies outside the functions holds its references for good
    const calls = new Map(), tails = new Set()
    refVisit(n, calls, tails)
    for (const [k, c] of calls) bump(callRefs, k, c)
    for (const k of tails) bump(otherRef, k, 1)
  }
  const pinned = inlBuildPinned(ast)

  const skip = new Set()  // callees with a non-inlinable site (arity mismatch) — don't re-pick
  for (let round = 0; round < MAX_INLINE_ROUNDS; round++) {
    const funcs = ast.filter(n => Array.isArray(n) && n[0] === 'func')
    const funcByName = new Map()
    for (const n of funcs) if (typeof n[1] === 'string') funcByName.set(n[1], n)

    // Pick a small, liftable, non-recursive callee with ≥1 plain-call site.
    let calleeName = null, parsed = null
    for (const [name, fn] of funcByName) {
      if (skip.has(name) || pinned.has(name) || otherRef.has(name) || pin.has(name)) continue
      if (!(callRefs.get(name) >= 1)) continue
      if (inlBodySize(fn) > INLINE_MAX_NODES) continue
      if (inlCallsSelf(fn, name)) continue
      const p = inlParse(fn)
      if (!p) continue
      if (simdOnly && !isV128SimdHelper(p.params, p.inlResult)) continue
      let bad = false
      for (let i = inlBodyStart(fn); i < fn.length; i++) if (inlUnsafe(fn[i])) { bad = true; break }
      if (bad) continue
      calleeName = name; parsed = p; break
    }
    if (!calleeName) break

    const callee = funcByName.get(calleeName)
    const { params, locals, inlResult } = parsed
    const cBody = callee.slice(inlBodyStart(callee))
    const expected = callRefs.get(calleeName) || 0  // callee is non-recursive ⇒ all sites are in other funcs
    const callers = callersOf.get(calleeName)
    let replaced = 0

    // Splice into EVERY caller. A body that itself still calls an as-yet-uninlined
    // helper is fine — later rounds collapse it (or it stays a call).
    for (const fn of funcs) {
      if (fn === callee || !callers?.has(fn)) continue
      const addDecls = []
      const before = replaced
      let uid = -1
      for (let i = inlBodyStart(fn); i < fn.length; i++) {
        fn[i] = walkPostN(fn[i], (n) => {
          if (!Array.isArray(n) || n[0] !== 'call' || n[1] !== calleeName) return
          const args = n.slice(2)
          if (args.length !== params.length) return  // arity mismatch — leave the call
          if (uid < 0) uid = freshIn(fn, '$__inl', 1)
          const { block, decls } = buildInline(params, locals, inlResult, cBody, args, uid++)
          addDecls.push(...decls)
          replaced++
          return block
        })
      }
      if (addDecls.length) fn.splice(inlBodyStart(fn), 0, ...addDecls)
      // Record every caller this round actually rewrote — lets the driver (runInline)
      // re-propagate ONLY the functions inline touched instead of a whole-module sweep.
      // propagate() is per-function-local (no cross-function state), so a function inline
      // never spliced into is byte-identical to its post-round-loop fixpoint state — a
      // module-wide re-scan of it is pure repeated work on a module this large (measured:
      // ~6400 funcs, propagate's own per-func cost dwarfs every sibling pass — see
      // watopt-mem session profiling). touched accumulates across MAX_INLINE_ROUNDS rounds.
      if (replaced > before) { recount(fn); if (touched) touched.add(fn) }
    }

    // Drop the callee only if every site inlined; else keep it and stop re-picking it.
    if (replaced === expected) {
      const idx = ast.indexOf(callee)
      if (idx >= 0) ast.splice(idx, 1)
      tally(callee, -1)
      refsOf.delete(callee)
    }
    else skip.add(calleeName)
  }

  return ast
}

// ==================== WRAPPER ELISION ====================

/**
 * Inline a callee into WRAPPER functions — callers whose whole body is one
 * statement wrapping exactly one spine call (a plain forward, or a forward
 * under value conversions: `(f64.convert_i32_s (call $f …))`). Such wrappers
 * are adapter frames — closure-ABI trampolines for functions used as values,
 * thin dispatch heads over a fat worker (`__dyn_get_expr` → `__dyn_get_expr_t`)
 * — and the frame is pure per-call overhead on hot dispatch paths (a Pratt
 * parser pays one per token). Unlike `inline`, the callee may be LARGE and may
 * have other callers: each wrapper duplicates its target once (bounded by
 * WRAPPER_INLINE_MAX), the standalone target survives for its other callers,
 * and treeshake collects whichever ends up unreferenced.
 *
 * The spine descent goes through single-expression wrappers only; a node with
 * two array children (e.g. a `__mkptr` rebox with const args plus the call)
 * ends the descent and disqualifies — v1 keeps the shape conservative. The
 * callee must pass the same liftability gates as `inline` (inlParse — which
 * also enforces zeroable local types — no inlUnsafe body, no self/mutual
 * recursion into the wrapper, exact arity at the site).
 *
 * Size-for-speed and opt-in (`inlineWrappers: true`), OUTSIDE the size guard
 * like `inline`/`devirt` — every splice bumps `inflations` so guarded callers
 * still measure the growth.
 */
const WRAPPER_INLINE_MAX = 360
const inlineWrappers = (ast, { pin = EMPTY_SET, touched = null } = {}) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast
  const funcs = ast.filter(n => Array.isArray(n) && n[0] === 'func')
  const exported = new Set(ast.filter(n => Array.isArray(n) && n[0] === 'export' && n[2]?.[0] === 'func').map(n => n[2][1]))
  const byName = new Map()
  for (const f of funcs) if (typeof f[1] === 'string') byName.set(f[1], f)

  for (const w of funcs) {
    const start = inlBodyStart(w)
    if (start !== w.length - 1) continue                    // exactly one body statement
    const stmt = w[start]
    if (!Array.isArray(stmt)) continue
    // spine descent: conversions have exactly one array child; stop at a call
    let call = null, cur = stmt
    for (let d = 0; d < 5 && Array.isArray(cur); d++) {
      if (cur[0] === 'call') { call = cur; break }
      if (cur[0] === 'return') { cur = cur[1]; continue }
      const kids = cur.slice(1).filter(Array.isArray)
      if (kids.length !== 1) break
      cur = kids[0]
    }
    if (!call || typeof call[1] !== 'string') continue
    const calleeName = call[1]
    if (calleeName === w[1] || pin.has(calleeName)) continue
    const callee = byName.get(calleeName)
    if (!callee) continue                                    // import / intrinsic
    // Public adapters keep a shared large worker outlined. The ordinary
    // small-function budget still removes cheap frames; internal dispatch
    // trampolines retain their larger speed budget. inlineOnce owns unique uses.
    const publicEntry = exported.has(w[1]) || w.some(n => Array.isArray(n) && n[0] === 'export')
    if (inlBodySize(callee) > (publicEntry ? INLINE_MAX_NODES : WRAPPER_INLINE_MAX)) continue
    if (inlCallsSelf(callee, calleeName)) continue           // recursive worker
    if (typeof w[1] === 'string' && inlCallsSelf(callee, w[1])) continue  // would re-enter the wrapper
    const p = inlParse(callee)
    if (!p) continue
    let bad = false
    for (let i = inlBodyStart(callee); i < callee.length; i++) if (inlUnsafe(callee[i])) { bad = true; break }
    if (bad) continue
    const args = call.slice(2)
    if (args.length !== p.params.length) continue            // arity mismatch — leave it
    const { block, decls } = buildInline(p.params, p.locals, p.inlResult, callee.slice(inlBodyStart(callee)), args, freshIn(w, '$__inl', 1))
    // graft: replace the call node in place (the wrapper keeps its conversions)
    const graft = (n) => {
      if (!Array.isArray(n)) return false
      for (let i = 1; i < n.length; i++) {
        if (n[i] === call) { n[i] = block; return true }
        if (graft(n[i])) return true
      }
      return false
    }
    if (stmt === call) w[start] = block
    else if (!graft(stmt)) continue
    if (decls.length) w.splice(inlBodyStart(w), 0, ...decls)
    // Only `w` (the wrapper) changed content — the callee is copied FROM, never mutated.
    // See `inline`'s matching comment: lets runInline re-propagate just the rewritten
    // wrapper instead of a whole-module sweep.
    if (touched) touched.add(w)
  }
  return ast
}

// ==================== INLINE-ONCE ====================

/**
 * Devirtualize `call_indirect` through NaN-boxed closure values with a statically
 * known candidate set. `let f = c ? a : b; … f(x)` emits a select of two i64
 * closure constants into an f64 local; every call site then derives the table
 * slot from that local's bits:
 *   (i32.wrap_i64 (i64.and (i64.shr_u (i64.reinterpret_f64 (local.get $f))
 *                                     (i64.const 32)) (i64.const 32767)))
 * When EVERY write to $f in the function is such a constant set (≤2 candidates),
 * each call site becomes a guarded direct call —
 *   (if (result …) (i64.eq (i64.reinterpret_f64 (local.get $f)) (i64.const C1))
 *     (then (call $tramp1 …args)) (else <next guard | original call_indirect>))
 * — with the ORIGINAL call_indirect kept as the final arm, so unknown flows
 * (zero-init paths the analysis can't see) behave exactly as before: the rewrite
 * is a pure branch-predicted fast path, ~25% on callback loops, and the direct
 * calls participate in inlining. A trivially-constant slot ((i32.const N) after
 * fold) becomes a bare direct call with no guard.
 *
 * Soundness: the guard compares the SAME bits the slot extraction reads, so
 * whichever constant flows to the call dispatches identically in both forms;
 * candidates that don't resolve to an elem entry (or whose target's signature
 * differs from the call's type — would-be runtime trap) disable the site. Any
 * table mutation op in the module disables the pass entirely. The function
 * table is exported for host-side closure invocation (reads); host mutation of
 * it is outside the ABI contract, same as the closure-constant model itself.
 */
const devirt = (ast) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast
  // Module facts: elem slot → func name (constant offsets only), type defs,
  // named funcs. Bail on dynamic elem offsets or table mutation anywhere.
  const slots = new Map(), typeDefs = new Map(), funcsByName = new Map(), allFuncs = []
  let tableMutated = false
  walkN(ast, n => {
    if (Array.isArray(n) && typeof n[0] === 'string' &&
        (n[0] === 'table.set' || n[0] === 'table.grow' || n[0] === 'table.init' ||
         n[0] === 'table.copy' || n[0] === 'table.fill')) tableMutated = true
  })
  if (tableMutated) return ast
  for (const node of ast.slice(1)) {
    if (!Array.isArray(node)) continue
    if (node[0] === 'elem') {
      const off = node[1]
      if (!Array.isArray(off) || off[0] !== 'i32.const') return ast
      let base = Number(off[1])
      for (let i = 2; i < node.length; i++)
        if (typeof node[i] === 'string' && node[i][0] === '$') slots.set(base++, node[i])
    }
    else if (node[0] === 'type' && typeof node[1] === 'string') typeDefs.set(node[1], node[2])
    else if (node[0] === 'func') { allFuncs.push(node); if (typeof node[1] === 'string') funcsByName.set(node[1], node) }
  }
  if (!slots.size) return ast

  // Closure-valued GLOBALS: multiProp function-property slots dissolve into
  // f64 module globals (plan/scope.js flattenFuncNamespaces) — the subscript
  // hook pattern (`parse.space = fn`, overridden per feature at module init).
  // Every observed `global.set $G <closure-const>` contributes a candidate;
  // a non-const store poisons the global. The guard ladder stays SOUND even
  // with an incomplete set — unknown values take the original call_indirect
  // fallback arm — so candidates only need to cover the hot value.
  const globalCands = new Map()

  // All i64 const handling is canonical-hex STRING math (see the i64 VALUE
  // CONTRACT above): a helper RETURNING a BigInt is kind-erased in-kernel and
  // every op on it misdispatches — devirt silently no-ops.
  const isC64 = (n, hex) => Array.isArray(n) && n[0] === 'i64.const' && _i64Canon(n[1]) === hex
  const MASK15 = '0x0000000000007fff', SHIFT32 = '0x0000000000000020'
  // Collect the i64 constants reachable through reinterpret/select arms.
  const boxConsts = (v, out) => {
    if (!Array.isArray(v)) return false
    if (v[0] === 'i64.const') { out.push(v); return true }
    // f64-carrier closure const (`f64.const nan:0xHEX`) — the form module-init
    // global.set stores for hook slots; normalize to its i64 bits.
    if (v[0] === 'f64.const' && typeof v[1] === 'string' && v[1].startsWith('nan:')) {
      out.push(['i64.const', _i64Canon(v[1].slice(4))])
      return true
    }
    if (v[0] === 'f64.reinterpret_i64' && v.length === 2) return boxConsts(v[1], out)
    if (v[0] === 'select' && v.length === 4) return boxConsts(v[1], out) && boxConsts(v[2], out)
    return false
  }
  // Per-global write VALUES collected first; candidates resolved by fixpoint so
  // the hook-alias pattern works: `baseSpace = parse.space ?? default` stores a
  // select/if whose arms are a GLOBAL READ of another const slot plus a const —
  // candidates = union through the alias edge. Soundness is unchanged (the
  // guard ladder keeps the original indirect fallback for unknown values); the
  // fixpoint only widens the candidate set. `if (result f64)` arms and
  // `__is_nullish`-style guard CONDITIONS are skipped — only VALUE positions
  // contribute. A write that contains anything else poisons the global.
  const globalWrites = new Map()
  walkN(ast, n => {
    if (!Array.isArray(n) || n[0] !== 'global.set' || typeof n[1] !== 'string') return
    if (!globalWrites.has(n[1])) globalWrites.set(n[1], [])
    globalWrites.get(n[1]).push(n[2])
  })
  // Value-position scan: consts and global.get leaves, through reinterprets,
  // select arms and if/result arms. Returns false (poison) on anything else.
  const candLeaves = (v, consts, reads) => {
    if (!Array.isArray(v)) return false
    if (v[0] === 'i64.const') { consts.push(v); return true }
    if (v[0] === 'f64.const' && typeof v[1] === 'string' && v[1].startsWith('nan:')) {
      consts.push(['i64.const', _i64Canon(v[1].slice(4))]); return true
    }
    if ((v[0] === 'f64.reinterpret_i64' || v[0] === 'i64.reinterpret_f64') && v.length === 2)
      return candLeaves(v[1], consts, reads)
    if (v[0] === 'global.get' && typeof v[1] === 'string') { reads.push(v[1]); return true }
    if (v[0] === 'local.get' || v[0] === 'local.tee') {
      // a tee'd copy of one of the above — the tee VALUE was already scanned
      // where it was written; the bare read alone proves nothing → poison
      return v[0] === 'local.tee' && v.length === 3 ? candLeaves(v[2], consts, reads) : false
    }
    if (v[0] === 'select' && v.length === 4)
      return candLeaves(v[1], consts, reads) && candLeaves(v[2], consts, reads)
    if (v[0] === 'if') {
      // (if (result T) COND (then A) (else B)) — arms are value positions
      let ok = true, seenArm = false
      for (let i = 1; i < v.length; i++) {
        const p = v[i]
        if (!Array.isArray(p)) continue
        if (p[0] === 'then' || p[0] === 'else') {
          seenArm = true
          if (p.length !== 2 || !candLeaves(p[1], consts, reads)) ok = false
        }
      }
      return ok && seenArm
    }
    return false
  }
  const writeFacts = new Map()   // global → { consts: [...], reads: [...] } | null
  for (const [g, ws] of globalWrites) {
    let consts = [], reads = [], ok = true
    for (const w of ws) if (!candLeaves(w, consts, reads)) { ok = false; break }
    writeFacts.set(g, ok ? { consts, reads } : null)
  }
  // Fixpoint: a global's candidates = its const writes ∪ candidates of every
  // global it reads in value position. A poisoned alias poisons the reader.
  let changed = true
  const resolved = new Map()
  while (changed) {
    changed = false
    for (const [g, f] of writeFacts) {
      if (resolved.get(g) === null) continue
      if (f === null) { if (resolved.get(g) !== null) { resolved.set(g, null); changed = true } continue }
      const m = resolved.get(g) || new Map()
      const before = m.size
      let poisoned = false
      for (const c of f.consts) m.set(_i64Canon(c[1]), c)
      for (const r of f.reads) {
        if (writeFacts.get(r) === null || resolved.get(r) === null) { poisoned = true; break }
        const rm = resolved.get(r)
        if (rm) for (const [hex, c] of rm) m.set(hex, c)
      }
      if (poisoned) { resolved.set(g, null); changed = true; continue }
      if (!resolved.has(g) || m.size !== before) { resolved.set(g, m); changed = true }
    }
  }
  for (const [g, m] of resolved) globalCands.set(g, m)

  // The slot-extraction idiom — returns the source local name or null.
  const matchSlotOfLocal = (e) => {
    if (!Array.isArray(e) || e[0] !== 'i32.wrap_i64') return null
    const a = e[1]
    if (!Array.isArray(a) || a[0] !== 'i64.and') return null
    let sh = a[1], mk = a[2]
    if (!isC64(mk, MASK15)) { sh = a[2]; mk = a[1] }
    if (!isC64(mk, MASK15) || !Array.isArray(sh) || sh[0] !== 'i64.shr_u' || !isC64(sh[2], SHIFT32)) return null
    const ri = sh[1]
    if (!Array.isArray(ri) || ri[0] !== 'i64.reinterpret_f64') return null
    const leaf = ri[1]
    if (Array.isArray(leaf) && leaf[0] === 'local.get' && typeof leaf[1] === 'string') return { local: leaf[1] }
    if (Array.isArray(leaf) && leaf[0] === 'global.get' && typeof leaf[1] === 'string') return { global: leaf[1] }
    return null
  }
  // Canonical "params -> results" token string for signature comparison.
  const tokSig = (parts) => {
    const ps = [], rs = []
    for (const p of parts) {
      if (!Array.isArray(p)) continue
      if (p[0] === 'param') { for (const t of p.slice(1)) if (typeof t === 'string' && t[0] !== '$') ps.push(t) }
      else if (p[0] === 'result') rs.push(...p.slice(1))
    }
    return ps.join(',') + '->' + rs.join(',')
  }

  for (const fn of allFuncs) {   // rewrite call_indirect in EVERY func, named or not
    // Candidate sets: local → Map<bits, constNode>, or null once poisoned.
    // Params START EMPTY rather than poisoned: the rewrite is a guard LADDER with
    // the original call_indirect as the fallback arm, so an unknown incoming
    // value (param call boundary, zero-init) simply takes the fallback — only
    // the WRITES seen in the body need collecting. (Producer register reuse can
    // coalesce a closure select onto a param — jz does — and hard-poisoning lost
    // those candidates for no soundness gain.)
    const cands = new Map()
    // Locals that hold a HOISTED slot extraction (LICM'd by the producer:
    // `$idx := i32.wrap_i64(...(local.get $f)...)` once, loop reads `$idx`).
    // Single-assignment only; the call-site rewrite guards on the INDEX value
    // itself, so soundness never depends on the source local staying stable.
    const setsCount = new Map(), hoistSrc = new Map()
    walkN(fn, n => {
      if (!Array.isArray(n) || (n[0] !== 'local.set' && n[0] !== 'local.tee') || typeof n[1] !== 'string') return
      setsCount.set(n[1], (setsCount.get(n[1]) || 0) + 1)
      const src = matchSlotOfLocal(n[2])
      if (src) hoistSrc.set(n[1], src)
    })
    walkN(fn, n => {
      if (!Array.isArray(n) || (n[0] !== 'local.set' && n[0] !== 'local.tee') || typeof n[1] !== 'string') return
      if (cands.get(n[1]) === null) return
      const out = []
      if (boxConsts(n[2], out)) {
        const m = cands.get(n[1]) || new Map()
        for (const c of out) m.set(_i64Canon(c[1]), c)
        cands.set(n[1], m)
      } else if (Array.isArray(n[2]) && n[2][0] === 'global.get' && typeof n[2][1] === 'string'
          && globalCands.get(n[2][1])) {
        // promoteGlobals snapshot (`$_pg = global.get $G`) — inherit G's set
        const g = globalCands.get(n[2][1])
        const m = cands.get(n[1]) || new Map()
        for (const [hex, c] of g) m.set(hex, c)
        cands.set(n[1], m)
      } else cands.set(n[1], null)
    })

    // Argument locals the rewritten call sites declare, appended after the walk.
    const argLocals = []
    let names = null
    const freshArg = (t) => {
      if (!names) { names = new Set(); walk(fn, x => { if (typeof x === 'string' && x[0] === '$') names.add(x) }) }
      let s, k = argLocals.length
      do { s = `$__dv${k++}` } while (names.has(s))
      names.add(s)
      argLocals.push(['local', s, t])
      return s
    }
    walkPostN(fn, (n, parent) => {
      if (!Array.isArray(n) || n[0] !== 'call_indirect') return
      // A call_indirect sitting directly under an `else` is (or looks exactly
      // like) the fallback arm of an existing guard — never re-wrap it, so the
      // pass is idempotent across repeated optimize() runs.
      if (parent && parent[0] === 'else') return
      const typeUse = Array.isArray(n[1]) && n[1][0] === 'type' ? n[1] : null
      if (!typeUse) return
      const sig = typeDefs.get(typeUse[1])
      const callSig = Array.isArray(sig) ? tokSig(sig.slice(1)) : null
      if (callSig == null) return
      const results = []
      for (const s of sig.slice(1)) if (Array.isArray(s) && s[0] === 'result') results.push(...s.slice(1))
      const args = n.slice(2, -1)
      const idx = n[n.length - 1]
      const sigOk = (name) => {
        const target = funcsByName.get(name)
        if (!target) return false
        const tu = target.find(p => Array.isArray(p) && p[0] === 'type')
        if (tu) return tu[1] === typeUse[1] ||
          (typeDefs.get(tu[1]) && tokSig(typeDefs.get(tu[1]).slice(1)) === callSig)
        return tokSig(target.slice(2)) === callSig
      }
      // Constant slot → bare direct call.
      if (Array.isArray(idx) && idx[0] === 'i32.const') {
        const name = slots.get(Number(idx[1]))
        return name && sigOk(name) ? ['call', name, ...args] : undefined
      }
      let f = matchSlotOfLocal(idx)
      let idxLocal = null
      if (!f && Array.isArray(idx) && idx[0] === 'local.get' && typeof idx[1] === 'string'
          && setsCount.get(idx[1]) === 1 && hoistSrc.get(idx[1])) {
        // Hoisted extraction: the index was computed once into a local (producer
        // LICM). Candidates come from the SOURCE closure local/global; the guard
        // compares the INDEX LOCAL against each candidate's slot — the exact
        // value the original call_indirect dispatches on, so the rewrite is
        // behavior-identical for every value, known or not.
        f = hoistSrc.get(idx[1])
        idxLocal = idx[1]
      }
      if (!f) return
      const m = f.local != null ? cands.get(f.local) : globalCands.get(f.global)
      if (!m || m.size === 0 || m.size > 4) return
      const arms = []
      const seenSlot = new Set()
      for (const cNode of m.values()) {
        const slot = _i64HiU(_i64Canon(cNode[1])) & 32767
        const name = slots.get(slot)
        if (!name || !sigOk(name)) return
        if (idxLocal != null && seenSlot.has(slot)) continue  // index-guard dedupes by slot
        seenSlot.add(slot)
        arms.push([cNode, name, slot])
      }
      const readBack = f.local != null ? ['local.get', f.local] : ['global.get', f.global]
      // An argument heavier than one operation would be cloned into every arm:
      // it evaluates once into a local before the ladder instead. The arms
      // evaluate the others after every bound argument, so one stays in the arms
      // only where that is unobservable: a constant, or a light value that is
      // pure, trap-free, reads no memory and reads no local or global a later
      // bound argument writes (numeric local indices may alias names: all bind).
      // The guard reads the closure after the bound arguments, where the index
      // read it (no primer).
      const types = []
      for (const s of sig.slice(1)) if (Array.isArray(s) && s[0] === 'param')
        for (const t of s.slice(1)) if (typeof t === 'string' && t[0] !== '$') types.push(t)
      const bind = types.length === args.length && args.some(a => count(a) > 8) &&
        types.every(t => /^([if](32|64)|v128|funcref|externref)$/.test(t))
      const bound = args.map(a => bind && !getConst(a))
      if (bind) {
        let numeric = false
        walkN(args, n => { if (Array.isArray(n) && /^(local|global)\.(get|set|tee)$/.test(n[0]) && !(typeof n[1] === 'string' && n[1][0] === '$')) numeric = true })
        const wLocals = new Set(), wGlobals = new Set()
        let wCalls = false
        for (let i = args.length - 1; i >= 0 && !numeric; i--) {
          const a = args[i]
          if (!bound[i]) continue
          if (count(a) <= 8 && isPure(a) && !hasTrap(a) && !readsMemory(a)) {
            let stale = false
            walkN(a, n => {
              if (Array.isArray(n) && ((n[0] === 'local.get' && wLocals.has(n[1])) || (n[0] === 'global.get' && (wCalls || wGlobals.has(n[1]))))) stale = true
            })
            if (!stale) { bound[i] = false; continue }
          }
          walkN(a, n => {
            if (!Array.isArray(n) || typeof n[0] !== 'string') return
            if (n[0] === 'local.set' || n[0] === 'local.tee') wLocals.add(n[1])
            else if (n[0] === 'global.set') wGlobals.add(n[1])
            else if (n[0].includes('call')) wCalls = true
          })
        }
      }
      const sets = []
      const passed = args.map((a, i) => {
        if (!bound[i]) return a
        const s = freshArg(types[i])
        sets.push(['local.set', s, a])
        return ['local.get', s]
      })
      // idxLocal==null means the guard reads f.local BACK via a bare local.get — sound
      // only if f.local already holds its final value at guard time. The common producer
      // shape (jz's closure select) writes it via a `local.tee` living INSIDE this very
      // call_indirect's own arg list — perfectly ordered before rewriting (WASM evaluates
      // args, then idx, left-to-right within one instruction), but the guard ladder hoists
      // the read OUT in front of whichever arm still carries that tee, so it fires before
      // the tee refreshes the local: a call site whose target is invariant reads the same
      // stale value every time (harmless), but one that varies per call (e.g. alternating
      // across loop iterations) reads the PREVIOUS call's value — wrong every other hit.
      // Find that embedded tee (idxLocal's own single-assignment invariant makes its path
      // immune already) and re-run its producer once, right before the guard, so the read
      // is always fresh; the arms' own untouched copies of the tee then just re-confirm
      // the same value (cands is non-poisoned here, so every write devirt has seen for
      // this local is a pure const/select tree — safe to evaluate twice).
      let primer = null
      if (!bind && idxLocal == null && f.local != null) {
        const findTeeProducer = (node) => {
          if (!Array.isArray(node)) return null
          if (node[0] === 'local.tee' && node[1] === f.local) return node[2]
          for (const c of node) { const p = findTeeProducer(c); if (p) return p }
          return null
        }
        for (const a of args) { primer = findTeeProducer(a); if (primer) break }
        if (primer) sets.push(['local.set', f.local, clone(primer)])
      }
      let out = bind ? ['call_indirect', typeUse, ...passed.map(clone), idx] : n
      for (let i = arms.length - 1; i >= 0; i--) {
        const [cNode, name, slot] = arms[i]
        out = ['if', ...(results.length ? [['result', ...results]] : []),
          idxLocal != null
            ? ['i32.eq', ['local.get', idxLocal], ['i32.const', String(slot)]]
            : ['i64.eq', ['i64.reinterpret_f64', clone(readBack)], clone(cNode)],
          ['then', ['call', name, ...passed.map(clone)]],
          ['else', out]]
      }
      if (sets.length) out = ['block', ...(results.length ? [['result', ...results]] : []), ...sets, out]
      return out
    })
    if (argLocals.length) {
      let declEnd = 1
      for (let i = 1; i < fn.length; i++) {
        const c = fn[i]
        if (!Array.isArray(c)) { if (typeof c === 'string' && c[0] === '$') declEnd = i + 1; continue }
        if (c[0] === 'param' || c[0] === 'local' || c[0] === 'result' || c[0] === 'export' || c[0] === 'type') declEnd = i + 1
      }
      fn.splice(declEnd, 0, ...argLocals)
    }
  }
  return ast
}

/**
 * Inline functions that are called from exactly one place into their lone caller,
 * then delete them. Unlike {@link inline} (which duplicates tiny stateless bodies),
 * this never duplicates code and never inflates: each inlined function drops a
 * function-section entry, a type-section entry (if now unused), and a `call`
 * instruction, paying back only a `block`/`local.set` wrapper. This is what
 * `wasm-opt -Oz` does — collapsing helper chains down to a couple of functions —
 * and it's the bulk of the gap between hand-tuned WASM and naive codegen.
 *
 * A function `$f` qualifies when it is, all of:
 *  • named, with named params and locals (numeric indices can't be safely renamed);
 *  • referenced exactly once across the whole module, by a plain `call` (no
 *    `return_call`, `ref.func`, `elem`, `export`, or `start` reference, and not
 *    recursive);
 *  • single-result or void (a multi-value result can't be modeled as `(block (result …))`);
 *  • free of numeric (depth-relative) branch labels — those would shift under the
 *    extra block nesting — and of `return_call*` in its body.
 *
 * `(call $f a0 a1 …)` becomes
 *   (block $__inlN (result T)?
 *     (local.set $__inlN_p0 a0) (local.set $__inlN_p1 a1) …   ;; args evaluated once, in order
 *     …body, params/locals renamed to $__inlN_*, `return X` → `br $__inlN X`…)
 * and the renamed params+locals are appended to the caller's `local` decls; the
 * body's own block/loop/if labels are renamed too so they can't shadow the caller's.
 * Runs to a fixpoint so helper chains fully collapse.
 *
 * @param {Array} ast
 * @returns {Array}
 */
const inlineOnce = (ast, { pin = EMPTY_SET } = {}) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast

  // Lift primitives are shared with `inline` (defined once above buildInline). inlineOnce
  // splices into a SINGLE caller (never duplicating); `inline` duplicates into every caller.
  const bodyStart = inlBodyStart, callsSelf = inlCallsSelf, unsafe = inlUnsafe

  // Count plain-call references across the WHOLE module ONCE (anonymous exported
  // funcs call helpers too); flag any non-call reference (return_call etc.).
  // Splicing one callee into its lone caller MOVES the callee's own calls — the
  // module-wide counts are unchanged except the dissolved call itself, so the
  // maps are maintained incrementally instead of re-walked per round.
  const funcs = ast.filter(n => Array.isArray(n) && n[0] === 'func')
  const funcByName = new Map()
  for (const n of funcs) if (typeof n[1] === 'string') funcByName.set(n[1], n)
  const callRefs = new Map(), otherRef = new Set()
  const countRefs = (n) => {
    if (!Array.isArray(n)) return
    const op = n[0]
    if (op === 'call' && typeof n[1] === 'string') callRefs.set(n[1], (callRefs.get(n[1]) || 0) + 1)
    else if (op === 'return_call' && typeof n[1] === 'string') otherRef.add(n[1])
    for (let i = 1; i < n.length; i++) countRefs(n[i])
  }
  countRefs(ast)
  const pinned = inlBuildPinned(ast)
  // a func may carry its own (export "name") — the signature scan below rejects those too

  for (let round = 0; round < MAX_INLINE_ROUNDS; round++) {

    // Pick a callee.
    let calleeName = null, parsed = null
    for (const [name, fn] of funcByName) {
      if (pinned.has(name) || otherRef.has(name)) continue
      if (callRefs.get(name) !== 1) continue
      // Caller-pinned functions stay intact: inlining a single-caller helper would dissolve the
      // call node, and a consumer may rely on it surviving (e.g. jz pins the scalar transcendentals
      // its auto-vectorizer later rewrites to f64x2 mirrors). The policy lives with the caller.
      if (pin.has(name)) continue
      if (callsSelf(fn, name)) continue
      const p = inlParse(fn)
      if (!p) continue
      let bad = false
      for (let i = bodyStart(fn); i < fn.length; i++) if (unsafe(fn[i])) { bad = true; break }
      if (bad) continue
      calleeName = name; parsed = p; break
    }
    if (!calleeName) break

    const callee = funcByName.get(calleeName)
    const { params, locals, inlResult } = parsed
    const cBody = callee.slice(bodyStart(callee))

    // Splice into the (unique) caller (which may be an anonymous exported func).
    let done = false, decls = []
    for (const fn of funcs) {
      if (fn === callee || done) continue
      const start = bodyStart(fn)
      for (let i = start; i < fn.length; i++) {
        const replaced = walkPostN(fn[i], (n) => {
          if (done || !Array.isArray(n) || n[0] !== 'call' || n[1] !== calleeName) return
          const args = n.slice(2)
          if (args.length !== params.length) return  // arity mismatch — leave it
          const lifted = buildInline(params, locals, inlResult, cBody, args, freshIn(fn, '$__inl', 1))
          decls = lifted.decls
          done = true
          return lifted.block
        })
        if (replaced !== fn[i]) fn[i] = replaced
        if (done) {
          if (decls.length) fn.splice(bodyStart(fn), 0, ...decls)
          break
        }
      }
      if (done) break
    }
    if (!done) break  // call site not found inside a func body — give up

    const idx = ast.indexOf(callee)
    if (idx >= 0) ast.splice(idx, 1)
    funcByName.delete(calleeName)
    callRefs.delete(calleeName)
    const fi = funcs.indexOf(callee)
    if (fi >= 0) funcs.splice(fi, 1)
  }

  return ast
}

// ==================== MERGE BLOCKS ====================

/**
 * Does `body` depend on this block frame? Named branches respect shadowing;
 * numeric/flat branches retain the frame because removing it changes depths.
 */
const targetsLabel = (body, label) => {
  let found = false
  const targets = (ref, shadowed) => typeof ref === 'number' ||
    typeof ref === 'string' && (ref[0] !== '$' || !shadowed && ref === label)
  const search = (n, shadowed) => {
    if (found) return
    if (!Array.isArray(n)) {
      if (typeof n === 'string' && (IMM[n] === 'labelidx' || n === 'br_table' ||
          n.startsWith('br_on_') || n.startsWith('catch'))) found = true
      return
    }
    const op = n[0]
    let inner = shadowed
    if ((isBranchScope(op) || op === 'try_table' || op === 'try') && n[1] === label) inner = true
    if (op === 'br' || op === 'br_if' || typeof op === 'string' && op.startsWith('br_on_') || op === 'rethrow' || op === 'delegate') {
      if (targets(n[1], shadowed)) { found = true; return }
    } else if (op === 'br_table') {
      for (let j = 1; j < n.length && !Array.isArray(n[j]); j++)
        if (targets(n[j], shadowed)) { found = true; return }
    } else if (op === 'catch' || op === 'catch_ref') {
      // `try_table` catch clause `(catch $tag $label)` / `(catch_ref $tag $label)`
      // branches to an enclosing block label just like `br` does.
      if (targets(n[2], shadowed)) { found = true; return }
    } else if (op === 'catch_all' || op === 'catch_all_ref') {
      // `(catch_all $label)` / `(catch_all_ref $label)`
      if (targets(n[1], shadowed)) { found = true; return }
    }
    for (let i = 1; i < n.length; i++) search(n[i], inner)
  }
  for (const node of body) search(node, false)
  return found
}

/**
 * Unwrap redundant blocks whose label is never targeted. The block's stack
 * effect is determined entirely by its body, so removing the `block`/`end`
 * framing is sound as long as no `br` reaches into the block from inside.
 *
 * Three complementary patterns:
 *
 * 1. **Block at scope level** (sibling in `func`/`block`/`loop`/`then`/`else`):
 *    splice body into the parent scope. Works for untyped, `(result T)`-typed,
 *    or even `(param …)`-typed blocks — in all cases the body produces the
 *    same net stack effect as the framed block did, at the same position.
 * 2. **Result-typed block in expression position** (`(block (result T) expr)`
 *    as the value of some operand): collapse to `expr` if the body is a
 *    single value expression. Catches the wrappers jz codegen leaves around
 *    arena allocations once `propagate` has folded the intermediate
 *    set/get pairs to a single call.
 * 3. **Result-typed block in a first operand's evaluation chain**: lift its
 *    statement prefix into the enclosing scope and keep its final expression
 *    in place. No earlier operand is crossed, so reads, calls and traps keep
 *    their order. Loop/branch regions, multi-result interfaces and depth-relative
 *    exits stay intact. This includes the former sole-operand set/drop case.
 *
 * Pattern 2 runs first (post-order) so patterns 1+3 see cleaned-up parents.
 * @param {Array} ast
 * @returns {Array}
 */
const mergeBlocks = (ast) => {
  // Lift a first operand's statement prefix without crossing any evaluation.
  const liftPrelude = (node, prefix) => {
    if (!Array.isArray(node)) return node
    if (node[0] === 'block') {
      let i = 1, label = null
      if (typeof node[i] === 'string' && node[i][0] === '$') label = node[i++]
      if (node[i]?.[0] !== 'result' || node[i].length !== 2) return node
      const body = node.slice(i + 1)
      if (body.length < 2 || !body.every(Array.isArray) || targetsLabel(body, label)) return node
      let depthBranch = false
      walkN(node, n => {
        if (typeof n[0] === 'string' && (n[0].startsWith('br') || n[0].startsWith('catch')))
          for (let j = 1; j < n.length && !Array.isArray(n[j]); j++)
            if (typeof n[j] === 'number' || typeof n[j] === 'string' && !n[j].startsWith('$')) depthBranch = true
        for (let j = 1; j < n.length; j++)
          if (typeof n[j] === 'string' && typeof OPCODE[n[j]] === 'number') depthBranch = true
      })
      if (depthBranch) return node
      prefix.push(...body.slice(0, -1))
      return liftPrelude(body[body.length - 1], prefix)
    }
    if (typeof OPCODE[node[0]] !== 'number' || isBranchScope(node[0]) || node[0].startsWith('try')) return node
    for (let i = 1; i < node.length; i++) {
      if (!Array.isArray(node[i]) || typeof OPCODE[node[i][0]] !== 'number') continue
      node[i] = liftPrelude(node[i], prefix)
      break
    }
    return node
  }

  walkPostN(ast, (node) => {
    if (!Array.isArray(node) || node[0] !== 'block') return
    let bi = 1, label = null
    if (typeof node[1] === 'string' && node[1][0] === '$') { label = node[1]; bi = 2 }
    let hasResult = false
    while (bi < node.length) {
      const c = node[bi]
      if (Array.isArray(c) && (c[0] === 'param' || c[0] === 'type')) { bi++; continue }
      if (Array.isArray(c) && c[0] === 'result') { hasResult = true; bi++; continue }
      break
    }
    const body = node.slice(bi)
    if (!hasResult || body.length !== 1) return
    const only = body[0]
    if (!Array.isArray(only)) return
    if (targetsLabel(body, label)) return
    node.length = 0
    for (const tok of only) node.push(tok)
  })

  const prefix = []
  walkN(ast, (node) => {
    if (!isScopeNode(node)) return
    let i = 1
    while (i < node.length) {
      const child = node[i]
      if (!Array.isArray(child)) { i++; continue }

      if (child[0] !== 'block') {
        prefix.length = 0
        liftPrelude(child, prefix)
        if (prefix.length) {
          node.splice(i, 0, ...prefix)
          continue
        }
      }

      if (child[0] !== 'block') { i++; continue }
      let bi = 1, label = null
      if (typeof child[1] === 'string' && child[1][0] === '$') { label = child[1]; bi = 2 }
      // Skip leading typing annotations; they describe the block's stack effect,
      // which the body already produces verbatim, so they're discarded on splice.
      while (bi < child.length) {
        const c = child[bi]
        if (Array.isArray(c) && (c[0] === 'param' || c[0] === 'result' || c[0] === 'type')) { bi++; continue }
        break
      }
      const body = child.slice(bi)
      if (targetsLabel(body, label)) { i++; continue }
      node.splice(i, 1, ...body)
      i += body.length
    }
  })
  return ast
}

// ==================== COALESCE LOCALS ====================

/**
 * Share local slots between same-type locals with non-overlapping live ranges.
 * Live range = [first pos, last pos] of any local.get/set/tee, extended over
 * any loop containing a reference (so a value read across loop iterations stays
 * intact). Greedy slot assignment by start position. Params and unnamed/numeric
 * references are left alone; `localReuse` later removes the renamed-away decls.
 *
 * Soundness: WASM zero-initializes locals at function entry, so a local whose
 * first reference (in walk order) is a `local.get` *relies* on that implicit
 * zero — coalescing it into a slot whose previous user left a non-zero residue
 * would silently change behavior (e.g. a `for (let i=0; …)` loop counter
 * inheriting `N*4` from a sibling temp). Such "read-first" locals can still
 * serve as a slot's *primary* (the slot then keeps the function's zero start),
 * but can never be a donor merged into an existing slot.
 * @param {Array} ast
 * @returns {Array}
 */
const coalesceLocals = (ast) => {
  walkN(ast, (funcNode) => {
    if (!Array.isArray(funcNode) || funcNode[0] !== 'func') return

    const decls = new Map(), params = new Map()
    for (const sub of funcNode) {
      if (!Array.isArray(sub) || typeof sub[1] !== 'string' || sub[1][0] !== '$' || typeof sub[2] !== 'string') continue
      if (sub[0] === 'local') decls.set(sub[1], sub[2])
      else if (sub[0] === 'param') params.set(sub[1], sub[2])
    }
    if (!decls.size || decls.size + params.size < 2) return

    const uses = new Map()
    const loopStack = [], condStack = [], labels = []
    let pos = 0, abort = false
    // Propagate a branch to its enclosing label; each crossed suffix is conditional.
    const targetDepth = (label, depth = labels.length) => {
      if (typeof label === 'string' && label[0] === '$') {
        for (let i = depth - 1; i >= 0; i--) if (labels[i] === label) return i + 1
      } else if (Number.isInteger(+label) && +label >= 0 && +label < depth) return depth - +label
      abort = true
      return Infinity
    }
    // effective innermost arm for a local: frames where BOTH sibling arms write it
    // at statement level are transparent (the write happens on every path)
    const effArm = (name) => {
      let k = condStack.length - 1
      while (k >= 0 && condStack[k].bothW && condStack[k].bothW.has(name)) k--
      return k >= 0 ? condStack[k] : null
    }
    // statement-level writes of a branch-free arm; null when the arm can exit early
    const armSets = (arm) => {
      let ok = true
      walk(arm, x => {
        const o = Array.isArray(x) ? x[0] : x
        if (o === 'br' || o === 'br_if' || o === 'br_table' || o === 'return' || o === 'unreachable' ||
            o === 'throw' || o === 'return_call' || o === 'return_call_indirect') ok = false
      })
      if (!ok) return null
      // A write counts only where the arm read nothing of the local before it:
      // `(local.set $r (f64.add (local.get $r) …))`, or a read in an earlier
      // statement, takes the value the arm was entered with.
      const set = new Set(), read = new Set()
      const reads = (x) => walk(x, y => { if (Array.isArray(y) && y[0] === 'local.get' && typeof y[1] === 'string') read.add(y[1]) })
      for (let k = 1; k < arm.length; k++) {
        const st = arm[k]
        const sets = Array.isArray(st) && (st[0] === 'local.set' || st[0] === 'local.tee') && typeof st[1] === 'string'
        if (sets) for (let j = 2; j < st.length; j++) reads(st[j]); else reads(st)
        if (sets && !read.has(st[1])) set.add(st[1])
      }
      return set
    }

    const visit = (n) => {
      if (abort) return Infinity
      // Flat local accesses and control tokens hide lifetimes from this walk.
      // Other stack instructions use captured values, not the locals' storage.
      if (typeof n === 'string' && (IMM[n] === 'localidx' || IMM[n] === 'labelidx' ||
          IMM[n] === 'block' || IMM[n] === 'try_table' || IMM[n] === 'end' ||
          n === 'else' || n === 'br_table' || n.startsWith('br_on_'))) { abort = true; return Infinity }
      if (!Array.isArray(n)) return Infinity
      const op = n[0]
      // Reference branches also carry stack values outside this interval proof.
      if (op.startsWith('br_on_')) { abort = true; return Infinity }
      const isIf = op === 'if'
      const scope = op === 'func' || (!isIf && isBranchScope(op)) || op === 'try_table'
      if (scope) labels.push(typeof n[1] === 'string' && n[1][0] === '$' ? n[1] : null)
      let escape = Infinity
      if (op === 'br' || op === 'br_if') escape = targetDepth(n[1])
      else if (op === 'br_table') {
        for (let i = 1; i < n.length && !Array.isArray(n[i]); i++) escape = Math.min(escape, targetDepth(n[i]))
      } else if (op === 'catch' || op === 'catch_ref' || op === 'catch_all' || op === 'catch_all_ref') {
        // Catch labels are outside their try_table; their body can skip writes.
        escape = targetDepth(n[n.length - 1], labels.length - 1)
      }
      const isLoop = op === 'loop'
      if (isLoop) loopStack.push({ start: pos, end: pos })
      const isSet = op === 'local.set' || op === 'local.tee'

      if (isSet || op === 'local.get') {
        const name = n[1]
        if (typeof name !== 'string' || name[0] !== '$') { abort = true; return Infinity }
        // Execution order: evaluate set/tee value BEFORE recording the write,
        // so a `(local.set $x (… (local.get $x) …))` is correctly seen as a
        // read-then-write of $x (firstOp = local.get).
        if (isSet) for (let i = 2; i < n.length; i++) {
          const exited = visit(n[i])
          if (exited <= labels.length && n.length !== 3) { abort = true; return Infinity }
          escape = Math.min(escape, exited)
        }
        // An exit from the value can skip this write while a later read still
        // runs. Preserve its implicit zero without blocking unrelated slots.
        const skippedWrite = isSet && escape <= labels.length
        const here = pos++
        if (decls.has(name) || params.has(name)) {
          let u = uses.get(name)
          // A first WRITE only licenses slot-joining when it executes on EVERY path that
          // reaches a later read — else the read must see the local's implicit ZERO, and a
          // joined slot would leak the previous occupant's residue. An if/else arm,
          // a loop body, a suffix after an exit, or a try body can skip the write
          // while a later read still runs. Such reads need the implicit zero.
          if (!u) {
            u = { start: here, end: here, firstOp: skippedWrite ? 'local.get' : op,
                  firstArm: effArm(name), armEscapes: false,
                  firstLoop: loopStack[loopStack.length - 1] ?? null, escapes: false, loops: new Set() }
            uses.set(name, u)
          } else {
            // a use outside the first write's innermost loop makes zero-trip skips
            // observable; a use outside its EFFECTIVE arm can execute on a path that
            // never wrote — either way the slot must not be joined. (A local written
            // at statement level in BOTH branch-free arms of an if is written on
            // every path through it, so those arm frames are transparent for it.)
            if ((loopStack[loopStack.length - 1] ?? null) !== u.firstLoop) u.escapes = true
            // Nested reads remain dominated by the write in their enclosing arm.
            if (u.firstArm !== null && !condStack.includes(u.firstArm)) u.armEscapes = true
          }
          if (here > u.end) u.end = here
          for (const ls of loopStack) u.loops.add(ls)
        }
      } else {
        pos++
        let bothW = null
        if (isIf) {
          const { thenBranch, elseBranch } = parseIf(n)
          if (thenBranch && elseBranch) {
            const a = armSets(thenBranch), b = armSets(elseBranch)
            if (a && b) { bothW = new Set(); for (const x of a) if (b.has(x)) bothW.add(x); if (!bothW.size) bothW = null }
          }
        }
        let branched = null   // one shared region for the suffix after each exit
        for (let i = 1; i < n.length; i++) {
          const c = n[i]
          const isArm = isIf && Array.isArray(c) && (c[0] === 'then' || c[0] === 'else')
          if (branched) condStack.push(branched)
          // A folded if's condition runs before its label enters scope.
          if (isArm) {
            labels.push(typeof n[1] === 'string' && n[1][0] === '$' ? n[1] : null)
            condStack.push({ bothW })
          }
          let childExit = visit(c)
          if (isArm) {
            if (childExit >= labels.length) childExit = Infinity
            labels.pop(); condStack.pop()
          }
          if (branched) condStack.pop()
          if (childExit < Infinity) branched = { bothW: null }
          escape = Math.min(escape, childExit)
        }
      }

      if (isLoop) { const ls = loopStack.pop(); ls.end = pos }
      if (scope) { if (escape >= labels.length) escape = Infinity; labels.pop() }
      return escape
    }
    visit(funcNode)
    if (abort) return

    // A use inside a loop must stay live for the whole loop — the next iteration
    // could read what this iteration wrote. EXCEPT a write-first, unconditional,
    // non-escaping local: every trip rewrites it before any read, so its lifetime
    // is per-iteration and its raw [write, lastUse] range is the true one.
    for (const u of uses.values()) {
      if (u.firstOp !== 'local.get' && !u.escapes && (u.firstArm === null || !u.armEscapes) && u.firstLoop !== null) continue
      for (const ls of u.loops) {
        if (ls.start < u.start) u.start = ls.start
        if (ls.end > u.end) u.end = ls.end
      }
    }

    const ordered = [...uses.entries()].filter(([n]) => decls.has(n)).sort((a, b) => a[1].start - b[1].start)
    const rename = new Map()
    // Params seed pre-colored slots: the argument value is live from entry to its last
    // use — after that the slot is free scratch for a same-typed local. Zero-reading
    // locals still never join (a param holds the caller's residue, not zero).
    const slots = [...params].map(([name, type]) => ({ primary: name, type, end: uses.get(name)?.end ?? -1 }))
    for (const [name, range] of ordered) {
      // Read-first locals depend on the implicit zero — they may *start* a fresh
      // slot (the function's zero init) but never *join* one. A first WRITE joins
      // when it dominates every read: uses confined to the write's own if-arm run
      // only on the path that wrote (arm-contained), and uses confined to the
      // write's loop are rewritten every trip (loop-carried read-before-write
      // shows up as a firstOp get). A use escaping either region could observe a
      // skipped write — the previous occupant's residue — so it blocks joining.
      const readsZero = range.firstOp === 'local.get' ||
        (range.firstArm !== null && range.armEscapes) ||
        (range.firstLoop !== null && range.escapes)
      const type = decls.get(name)
      const slot = readsZero ? null : slots.find(s => s.type === type && s.end < range.start)
      if (slot) { rename.set(name, slot.primary); if (range.end > slot.end) slot.end = range.end }
      else slots.push({ primary: name, type, end: range.end })
    }
    if (rename.size === 0) return

    walkN(funcNode, (n) => {
      if (Array.isArray(n) &&
          (n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee') &&
          rename.has(n[1])) {
        n[1] = rename.get(n[1])
      }
    })
  })
  return ast
}

// ==================== LOCAL ORDER ====================

const TYPE_RANK = { i32: 0, i64: 1, f32: 2, f64: 3, v128: 4 }

/**
 * Order a function's local declarations for the encoding: a `local.get/set/tee`
 * index is a ULEB128 (one byte below 128, two above) and the locals vector costs
 * one entry per run of a type. With at most 128 declarations, params included,
 * every index is one byte and only the vector matters, so the locals group by
 * type (stable within a type). Above that the most-used locals take the one-byte
 * indices, counted over the body as it stands, and each side of the boundary
 * groups by type again, the tail opening with the head's closing type so the
 * two runs at the boundary are one. Runs ONCE after the rounds: `coalesce`
 * renumbers and no later pass declares a local. Params never move (their
 * slots are the call ABI); a function with an unnamed declaration or a
 * numeric local ref keeps its layout (an index is meaningful only in place).
 * @param {Array} ast
 * @returns {Array}
 */
const sortLocals = (ast) => {
  const funcs = ast[0] === 'func' ? [ast] : ast.filter(n => Array.isArray(n) && n[0] === 'func')
  for (const fn of funcs) {
    const decls = [], at = []
    let params = 0, fixed = false
    for (let i = 1; i < fn.length; i++) {
      const c = fn[i]
      if (!Array.isArray(c)) continue
      if (c[0] === 'param') params += typeof c[1] === 'string' && c[1][0] === '$' ? 1 : c.length - 1
      else if (c[0] === 'local') {
        if (c.length !== 3 || typeof c[1] !== 'string' || c[1][0] !== '$') { fixed = true; break }
        decls.push(c); at.push(i)
      }
    }
    if (fixed || decls.length < 2) continue
    const uses = new Map()
    walkN(fn, (n) => {
      if (!Array.isArray(n) || (n[0] !== 'local.get' && n[0] !== 'local.set' && n[0] !== 'local.tee')) return
      const ref = n[1]
      if (typeof ref !== 'string' || ref[0] !== '$') fixed = true
      else uses.set(ref, (uses.get(ref) || 0) + 1)
    })
    if (fixed) continue
    const order = decls.map((d, k) => ({ d, t: TYPE_RANK[d[2]] ?? 9, k, n: uses.get(d[1]) || 0 }))
    const byType = (a, b) => (a.t - b.t) || (a.k - b.k)
    if (params + decls.length <= 128) order.sort(byType)
    else {
      order.sort((a, b) => (b.n - a.n) || byType(a, b))
      const head = order.slice(0, Math.max(0, 128 - params)).sort(byType)
      const last = head.length ? head[head.length - 1].t : -1   // the tail opens with the head's closing type
      const rank = (x) => x.t === last ? -1 : x.t
      const tail = order.slice(head.length).sort((a, b) => (rank(a) - rank(b)) || (a.k - b.k))
      order.splice(0, order.length, ...head, ...tail)
    }
    at.forEach((i, k) => { fn[i] = order[k].d })
  }
  return ast
}

// ==================== VACUUM ====================

/**
 * Remove no-op code: nops, drop of pure expressions, empty branches,
 * and select with identical arms.
 * @param {Array} ast
 * @returns {Array}
 */
const vacuum = (ast) => {
  return walkPostN(ast, (node) => {
    if (!Array.isArray(node)) return
    const op = node[0]

    // Remove nop entirely (return array marker; parent or post-pass cleans it)
    if (op === 'nop') return ['nop']

    // (drop V) → just V's side effects. Pure V vanishes (→ nop); a pure op over
    // a `local.tee` collapses to the bare store (kills the post-increment's dead
    // old-value arithmetic); impure V is kept under a drop.
    if (op === 'drop' && node.length === 2) {
      const eff = dropEffects(node[1])
      if (eff.length === 0) return ['nop']
      if (eff.length === 1) return eff[0]
      return ['block', ...eff]
    }

    // (select x x cond) → x — only when the arm AND cond are PURE. select evaluates BOTH
    // arms, so collapsing two identical IMPURE arms to one would drop a side effect (run it
    // once, not twice); and an impure cond may set a local a later op reads (an address
    // `local.tee` the matching store reuses) — dropping it leaves that local stale. Keep
    // the select unless everything discarded is pure.
    if (op === 'select' && node.length >= 4 && equal(node[1], node[2]) && isDiscardable(node[1]) && isDiscardable(node[3])) return node[1]

    if (op === 'if') {
      const { cond, thenBranch, elseBranch } = parseIf(node)
      const thenEmpty = !thenBranch || thenBranch.length <= 1
      const elseEmpty = !elseBranch || elseBranch.length <= 1

      // (if cond () ()) → nop or (drop cond)
      if (thenEmpty && elseEmpty) return isDiscardable(cond) ? ['nop'] : ['drop', cond]

      // (if cond (then X) (else)) → drop the empty else
      if (elseBranch && elseEmpty && !thenEmpty) {
        return node.filter(c => c !== elseBranch)
      }

      // (if cond (then) (else X)) → (if (i32.eqz cond) (then X)) — void ifs only
      // (a result-typed if needs both arms); the eqz byte costs less than the
      // else marker + arm framing it removes.
      if (thenEmpty && thenBranch && elseBranch && !elseEmpty && Array.isArray(cond) &&
          !node.some(c => Array.isArray(c) && c[0] === 'result')) {
        return node.filter(c => c !== thenBranch && c !== elseBranch && c !== cond)
          .concat([['i32.eqz', cond], ['then', ...elseBranch.slice(1)]])
      }
    }

    // Clean out nops, drop-of-pure sequences, and empty annotations from blocks
    if (isScopeNode(node)) {
      const cleaned = [op]
      for (let i = 1; i < node.length; i++) {
        const child = node[i]
        if (child === 'nop' || (Array.isArray(child) && child[0] === 'nop')) continue
        // Stack-form `EXPR drop`: a pure EXPR drops out entirely; a bare
        // `tee X V drop` keeps just the store (`set X V`) — the dropped value
        // was the only reason it was a tee. An EXPR that pops its operand makes no
        // value of its own: of the drops a multi-value call leaves, each one stays.
        const next = node[i + 1]
        const isDrop = next === 'drop' || (Array.isArray(next) && next[0] === 'drop' && next.length === 1)
        if (Array.isArray(child) && isDrop && isDiscardable(child) && !takesStack(child)) {
          i++ // skip the drop too
          continue
        }
        if (Array.isArray(child) && isDrop && child[0] === 'local.tee' && child.length === 3) {
          cleaned.push(['local.set', child[1], child[2]])
          i++ // skip the drop
          continue
        }
        cleaned.push(child)
      }
      if (cleaned.length !== node.length) return cleaned
    }
  })
}

// ==================== PEEPHOLE ====================

/** Peephole optimizations: simple algebraic identities.
 *  Every rule that DROPS an operand guards on isDiscardable: an impure operand must
 *  still be evaluated for its side effects, a trapping one for its trap. The load-bearing case is a typed-array element
 *  store, whose address is a `local.tee` inside the value expression (the element's
 *  own read); dropping that operand (e.g. `(a[i] op a[i]) & 0`) would strand the
 *  store with a stale address — a silent miscompile. When impure, keep the op (it
 *  still yields the same value AND runs the operand). */
const selfFold = (val) => (a, b) => equal(a, b) && isDiscardable(a) ? val : null
const PEEPHOLE = {
  // (local.tee $x (local.get $x)) re-stores the exact value already held — for any
  // bit pattern — so it is the bare get.
  'local.tee': (a, b) => Array.isArray(b) && b[0] === 'local.get' && b[1] === a ? b : null,
  // Self-cancelling / tautological binary ops — drop both (equal) operands.
  'i32.sub': selfFold(['i32.const', 0]),
  'i64.sub': selfFold(['i64.const', 0]),
  'i32.xor': selfFold(['i32.const', 0]),
  'i64.xor': selfFold(['i64.const', 0]),
  'i32.eq':  selfFold(['i32.const', 1]),
  'i64.eq':  selfFold(['i32.const', 1]),
  'i32.ne':  selfFold(['i32.const', 0]),
  'i64.ne':  selfFold(['i32.const', 0]),
  'i32.lt_s': selfFold(['i32.const', 0]),
  'i32.lt_u': selfFold(['i32.const', 0]),
  'i32.gt_s': selfFold(['i32.const', 0]),
  'i32.gt_u': selfFold(['i32.const', 0]),
  'i32.le_s': selfFold(['i32.const', 1]),
  'i32.le_u': selfFold(['i32.const', 1]),
  'i32.ge_s': selfFold(['i32.const', 1]),
  'i32.ge_u': selfFold(['i32.const', 1]),
  'i64.lt_s': selfFold(['i32.const', 0]),
  'i64.lt_u': selfFold(['i32.const', 0]),
  'i64.gt_s': selfFold(['i32.const', 0]),
  'i64.gt_u': selfFold(['i32.const', 0]),
  'i64.le_s': selfFold(['i32.const', 1]),
  'i64.le_u': selfFold(['i32.const', 1]),
  'i64.ge_s': selfFold(['i32.const', 1]),
  'i64.ge_u': selfFold(['i32.const', 1]),

  // Zero/all-bits absorption — drops the NON-const operand, so guard its purity.
  'i32.mul': (a, b) => {
    if (getConst(b)?.value === 0 && isDiscardable(a)) return ['i32.const', 0]
    if (getConst(a)?.value === 0 && isDiscardable(b)) return ['i32.const', 0]
    return null
  },
  'i64.mul': (a, b) => {
    if (getConst(b)?.value === ZERO64 && isDiscardable(a)) return ['i64.const', 0]
    if (getConst(a)?.value === ZERO64 && isDiscardable(b)) return ['i64.const', 0]
    return null
  },
  'i32.and': (a, b) => {
    if (equal(a, b) && isDiscardable(b)) return a
    if (getConst(b)?.value === 0 && isDiscardable(a)) return ['i32.const', 0]
    if (getConst(a)?.value === 0 && isDiscardable(b)) return ['i32.const', 0]
    return null
  },
  'i64.and': (a, b) => {
    if (equal(a, b) && isDiscardable(b)) return a
    if (getConst(b)?.value === ZERO64 && isDiscardable(a)) return ['i64.const', 0]
    if (getConst(a)?.value === ZERO64 && isDiscardable(b)) return ['i64.const', 0]
    return null
  },
  'i32.or': (a, b) => {
    if (equal(a, b) && isDiscardable(b)) return a
    if (getConst(b)?.value === -1 && isDiscardable(a)) return ['i32.const', -1]
    if (getConst(a)?.value === -1 && isDiscardable(b)) return ['i32.const', -1]
    return null
  },
  'i64.or': (a, b) => {
    if (equal(a, b) && isDiscardable(b)) return a
    if (getConst(b)?.value === NEG164 && isDiscardable(a)) return ['i64.const', -1]
    if (getConst(a)?.value === NEG164 && isDiscardable(b)) return ['i64.const', -1]
    return null
  },

  // (local.set $x (local.get $x)) → nop
  'local.set': (a, b) => Array.isArray(b) && b[0] === 'local.get' && b[1] === a ? ['nop'] : null,
}

/**
 * Apply peephole optimizations.
 * @param {Array} ast
 * @returns {Array}
 */
const peepholeNode = (node) => {
    if (!Array.isArray(node) || node.length !== 3) return
    const fn = PEEPHOLE[node[0]]
    if (!fn) return
    const result = fn(node[1], node[2])
    if (result !== null) return result
}
/** Peephole rules as a standalone pass. */
const peephole = (ast) => walkPost(ast, peepholeNode)

// A condition observes zero/nonzero, not the canonical 0/1 value.
const boolValue = (n) => {
  while (Array.isArray(n)) {
    if (n[0] === 'i32.ne' && n.length === 3) {
      if (getConst(n[2])?.value === 0) { n = n[1]; continue }
      if (getConst(n[1])?.value === 0) { n = n[2]; continue }
    }
    if (n[0] === 'i32.eqz' && n.length === 2 && n[1]?.[0] === 'i32.eqz' && n[1].length === 2) {
      n = n[1][1]; continue
    }
    break
  }
  return n
}
const boolNode = (n) => {
  if (!Array.isArray(n)) return
  let i = -1
  if (n[0] === 'if') i = parseIf(n).condIdx
  else if (n[0] === 'i32.eqz' && n.length === 2) i = 1
  else if ((n[0] === 'br_if' || n[0] === 'select') && Array.isArray(n[n.length - 1])) i = n.length - 1
  if (i < 0) return
  const c = boolValue(n[i])
  if (c !== n[i]) { n[i] = c; return n }
}
const bool = (ast) => walkPostN(ast, boolNode)

// An i32 diamond read for its truth: `a && b` or `a || b`. The tee forms are
// the value short-circuit (the arm that skips b rereads a's temporary); a
// constant arm is the boolean one: 0 in the else arm makes `a && b`, a nonzero
// then arm `a || b`, and the other two test `!a`.
const diamond = (n) => {
  if (!Array.isArray(n) || n[0] !== 'if' || n.length !== 5 ||
      n[1]?.[0] !== 'result' || n[1].length !== 2 || n[1][1] !== 'i32' || !Array.isArray(n[2]) ||
      n[3]?.[0] !== 'then' || n[3].length !== 2 || n[4]?.[0] !== 'else' || n[4].length !== 2) return null
  const a = n[2], t = n[3][1], e = n[4][1]
  if (a[0] === 'local.tee' && a.length === 3) {
    if (e?.[0] === 'local.get' && e[1] === a[1]) return { and: true, a, tee: true, b: t }
    if (t?.[0] === 'local.get' && t[1] === a[1]) return { and: false, a, tee: true, b: e }
  }
  const tc = getConst(t), ec = getConst(e)
  if (ec) return ec.value === 0 ? { and: true, a, b: t } : { and: false, a: ['i32.eqz', a], b: t }
  if (tc) return tc.value === 0 ? { and: true, a: ['i32.eqz', a], b: e } : { and: false, a, b: e }
  return null
}

// Short-circuit diamonds used only as conditions become branch chains.
// Run once before local propagation dissolves their tee/get shape. Ordinary
// local liveness removes unused declarations without a second index remapper.
const conditions = (ast) => {
  walkN(ast, (f) => {
    if (!Array.isArray(f) || f[0] !== 'func') return
    const names = new Set()
    let unsafe = false, candidate = false, numericLocals = false, uid = 0
    walk(f, (n) => {
      if (typeof n === 'string' && n[0] === '$') names.add(n)
      if (!Array.isArray(n)) return
      if (diamond(n)) candidate = true
      if ((n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee') &&
          !(typeof n[1] === 'string' && n[1][0] === '$')) numericLocals = true
      // New blocks change relative depths. Leave these functions unchanged;
      // named branches need no remapping. Flat control and EH stay unchanged too.
      if (n[0] === 'try' || n[0] === 'try_table') unsafe = true
      if (typeof n[0] === 'string' && n[0].startsWith('br'))
        for (let i = 1; i < n.length; i++) if (!Array.isArray(n[i]) && !(typeof n[i] === 'string' && n[i][0] === '$')) unsafe = true
      for (let i = 1; i < n.length; i++) if (typeof n[i] === 'string' && OPCODE[n[i]] !== undefined) unsafe = true
    })
    if (unsafe || !candidate) return
    const counts = countLocalUses(f)
    const fresh = () => {
      let s
      do { s = `$__cc${uid++}` } while (names.has(s))
      names.add(s)
      return s
    }
    const left = (d) => {
      if (!d.tee) return d.a
      const uses = counts.get(d.a[1])
      return !numericLocals && uses?.gets === 1 && uses.sets + uses.tees === 1 ? d.a[2] : d.a
    }
    const hasDiamond = (c) => {
      c = boolValue(c)
      return !!diamond(c) || (c?.[0] === 'i32.eqz' && c.length === 2 && hasDiamond(c[1]))
    }
    // Branch on the requested truth value; the other path falls through.
    const jump = (c, label, truth) => {
      c = boolValue(c)
      const d = diamond(c)
      if (d) {
        if (d.and !== truth) return [...jump(left(d), label, truth), ...jump(d.b, label, truth)]
        const skip = fresh()
        return [['block', skip, ...jump(left(d), skip, !truth), ...jump(d.b, label, truth)]]
      }
      if (c?.[0] === 'i32.eqz' && c.length === 2) return jump(c[1], label, !truth)
      return [['br_if', label, truth ? c : ['i32.eqz', c]]]
    }
    const visit = (n) => {
      if (!Array.isArray(n)) return n
      let out = n
      if (n[0] === 'br_if' && n.length === 3 && hasDiamond(n[2])) out = ['block', ...jump(n[2], n[1], true)]
      else if (n[0] === 'if') {
        const i = n[1]?.[0] === 'result' ? 2 : 1
        const t = n[i + 1], e = n[i + 2]
        if ((n.length === i + 2 || n.length === i + 3) && t?.[0] === 'then' &&
            (!e || e[0] === 'else') && (i === 1 || e) && hasDiamond(n[i])) {
          const skip = fresh(), inner = ['block', skip, ...jump(n[i], skip, false)]
          if (e) {
            const end = fresh(), result = i === 2 ? [n[1]] : []
            const yes = i === 2 ? [['block', n[1], ...t.slice(1)]] : []
            inner.push(...(i === 1 ? t.slice(1) : []), ['br', end, ...yes])
            out = ['block', end, ...result, inner, ...e.slice(1)]
          } else { inner.push(...t.slice(1)); out = inner }
        }
      }
      for (let i = 1; i < out.length; i++) if (Array.isArray(out[i])) out[i] = visit(out[i])
      return out
    }
    for (let i = 1; i < f.length; i++) if (Array.isArray(f[i])) f[i] = visit(f[i])
  })
  return ast
}

/**
 * Fused algebraic sweep — fold → identity → strength → peephole applied per node in
 * ONE bottom-up traversal instead of four, re-running the family on a node until it
 * stabilizes (children are final when the parent is visited, so cross-rule cascades
 * converge in-walk instead of across driver rounds). The rule set follows the same
 * option keys as the standalone passes.
 */
const SIMPLIFY = [['fold', foldNode], ['identity', identityNode], ['strength', strengthNode], ['peephole', peepholeNode], ['bool', boolNode]]
const SIMPLIFY_KEYS = new Set(SIMPLIFY.map(([k]) => k))
const simplify = (ast, opts) => {
  const rules = SIMPLIFY.filter(([k]) => opts[k]).map(([, f]) => f)
  if (!rules.length) return ast
  return walkPost(ast, (node) => {
    let out
    for (let i = 0, spins = 0; i < rules.length; i++) {
      const r = rules[i](out === undefined ? node : out)
      if (r !== undefined && spins++ < 10) { out = r, i = -1 } // a hit re-runs the family
    }
    return out
  })
}

// ==================== GLOBAL CONSTANT PROPAGATION ====================

/** Bytes a signed-LEB128 integer encodes to. */
const slebSize = (v) => {
  // BigInt() rejects signed hex ('-0x1', '+0x2') — strip the sign and reapply.
  let x = typeof v === 'bigint' ? v
    : typeof v === 'string' ? (v = v.replaceAll('_', ''), v[0] === '-' ? -BigInt(v.slice(1)) : BigInt(v[0] === '+' ? v.slice(1) : v))
    : BigInt(Math.trunc(Number(v) || 0))
  // Signed view of raw bits — exact natively; in-kernel the arm is dead
  // (BigInt('0x…') already arrives as the signed i64 carrier there).
  if (x > 0x7fffffffffffffffn) x = x - 0x8000000000000000n - 0x8000000000000000n
  let n = 1
  while (true) {
    const b = x & 0x7fn
    x >>= 7n
    if ((x === 0n && (b & 0x40n) === 0n) || (x === -1n && (b & 0x40n) !== 0n)) return n
    n++
  }
}
/** Encoded byte size of a constant init instruction (opcode + immediate). */
const constInstrSize = (node) => {
  if (!Array.isArray(node)) return 4
  switch (node[0]) {
    case 'i32.const': return 1 + slebSize(getConst(node).value)
    case 'i64.const': return 1 + slebSize(node[1])
    case 'f32.const': return 5
    case 'f64.const': return 9
    case 'v128.const': return 18
    default: return 4 // ref.null/ref.func/global.get — conservative
  }
}
const GLOBAL_GET_SIZE = 2 // 0x23 opcode + 1-byte globalidx (typical)

/**
 * Replace `global.get` of an immutable, const-initialised global with the
 * constant — but only when it doesn't grow the module. A `global.get` costs
 * ~2 B; an `i32.const 12345` costs 4 B; an `f64.const` costs 9 B. Naively
 * inlining a big constant read from many sites trades a few cheap reads + one
 * global decl for many fat immediates — pure bloat (and the node-count size
 * guard can't see it: same number of AST nodes). So we only propagate a global
 * when `refs·constSize ≤ refs·2 + declSize`; when every read is replaced and
 * the global isn't exported, its now-dead decl is dropped here too.
 * @param {Array} ast
 * @returns {Array}
 */
const globals = (ast) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast

  // Immutable globals with a constant init: name → init node.
  const constGlobals = new Map()
  const exported = new Set() // globals pinned by an export — keep the decl

  for (const node of ast.slice(1)) {
    if (!Array.isArray(node)) continue
    if (node[0] === 'export' && Array.isArray(node[2]) && node[2][0] === 'global' && typeof node[2][1] === 'string') { exported.add(node[2][1]); continue }
    if (node[0] !== 'global') continue
    const name = typeof node[1] === 'string' && node[1][0] === '$' ? node[1] : null
    if (!name) continue
    // (global $g (export "x") …) inline export → pinned
    if (node.some(c => Array.isArray(c) && c[0] === 'export')) exported.add(name)
    const typeSlot = node[2]
    if (Array.isArray(typeSlot) && typeSlot[0] === 'mut') continue       // mutable
    if (Array.isArray(typeSlot) && typeSlot[0] === 'import') continue    // imported
    const init = node[3]
    if (getConst(init)) constGlobals.set(name, init)
  }
  if (constGlobals.size === 0) return ast

  // Drop any global that is ever written (defensive — an immutable global can't
  // be, but a malformed module might) and tally read counts.
  const reads = new Map()
  walkN(ast, (n) => {
    if (!Array.isArray(n)) return
    const ref = n[1]
    if (typeof ref !== 'string' || ref[0] !== '$') return
    if (n[0] === 'global.set') constGlobals.delete(ref)
    else if (n[0] === 'global.get') reads.set(ref, (reads.get(ref) || 0) + 1)
  })

  // Local encoded-size estimate for a small cloned expression subtree — consts and
  // global.get price at their real encoded size; every other op is 1 opcode byte +
  // its operands. Approximate (ignores multi-byte prefixed opcodes and memarg
  // immediates) but only ever used to COMPARE before/after shapes of the same
  // subtree, so the approximation errors cancel.
  const estSize = (node) => {
    if (!Array.isArray(node)) return 0
    if (node[0] === 'i32.const' || node[0] === 'i64.const' || node[0] === 'f32.const' || node[0] === 'f64.const') return constInstrSize(node)
    if (node[0] === 'global.get') return GLOBAL_GET_SIZE
    let n = 1
    for (let i = 1; i < node.length; i++) n += estSize(node[i])
    return n
  }
  // Ancestor-aware read pricing: a global.get nested under const-chain ops may fold
  // away almost entirely once literalized (chain reassociation collapses the ops).
  // Pricing every read at a flat const size misses this — clone each read's small
  // enclosing subtree, splice in the literal, fold it locally, and measure the
  // REAL shape instead of guessing. One walk collects every global's sites.
  // BOUNDED: a widely-read global (a kernel NaN-box constant with thousands of
  // reads) or a huge anchor prices flat — unbounded per-read clones of a multi-MB
  // module held at once ran a self-host build out of memory.
  const ANCESTOR_DEPTH = 2, MAX_PRICED_READS = 64, MAX_ANCHOR_NODES = 256
  const gsites = new Map()
  {
    const stack = []
    const visit = (node) => {
      if (!Array.isArray(node)) return
      if (node[0] === 'global.get' && typeof node[1] === 'string' && constGlobals.has(node[1])) {
        if ((reads.get(node[1]) || 0) <= MAX_PRICED_READS) {
          const anchor = stack.length >= ANCESTOR_DEPTH ? stack[stack.length - ANCESTOR_DEPTH] : stack[0]
          const site = anchor ?? node
          let a = gsites.get(node[1])
          if (!a) gsites.set(node[1], a = [])
          a.push(count(site) <= MAX_ANCHOR_NODES ? clone(site) : ['global.get', node[1]])
        }
        return
      }
      stack.push(node)
      for (let i = 0; i < node.length; i++) visit(node[i])
      stack.pop()
    }
    visit(ast)
  }
  // Keep only globals where propagation is size-neutral or better.
  const propagate = new Set()
  for (const [name, init] of constGlobals) {
    const r = reads.get(name) || 0
    if (r === 0) continue // dead anyway — leave to treeshake
    const cs = constInstrSize(init)
    const declSize = cs + 2 // valtype + mutability byte + init expr + `end`
    const sites = gsites.get(name)
    let before, after
    if (sites && sites.length === r) {
      before = declSize; after = exported.has(name) ? declSize : 0
      for (const site of sites) {
        before += estSize(site)
        const spliced = walkPostN(clone(site), (n) => {
          if (Array.isArray(n) && n[0] === 'global.get' && n[1] === name) return clone(init)
        })
        after += estSize(fold(spliced))
      }
    } else { // beyond the pricing bounds — flat model
      before = r * GLOBAL_GET_SIZE + declSize
      after = r * cs + (exported.has(name) ? declSize : 0)
    }
    if (after <= before) propagate.add(name)
  }
  if (propagate.size === 0) return ast

  walkPostN(ast, (node) => {
    if (!Array.isArray(node) || node[0] !== 'global.get' || node.length !== 2) return
    if (propagate.has(node[1])) return clone(constGlobals.get(node[1]))
  })
  // Their reads are all gone now — remove the decls we're free to remove.
  for (let i = ast.length - 1; i >= 1; i--) {
    const n = ast[i]
    if (Array.isArray(n) && n[0] === 'global' && typeof n[1] === 'string' && propagate.has(n[1]) && !exported.has(n[1])) ast.splice(i, 1)
  }
  return ast
}

// ==================== LOAD/STORE OFFSET FOLDING ====================

/** Match (type.load/store (i32.add ptr (type.const N))) and fold offset */
const offset = (ast) => {
  // Unsigned value bounds prove that moving an addend into the memarg cannot
  // remove i32 wraparound. Unknown bases retain their explicit arithmetic.
  function upper(n) {
    const c = getConst(n)
    if (c?.type === 'i32') return c.value >>> 0
    if (!Array.isArray(n)) return 0xFFFFFFFF
    if (n[0] === 'i32.and') return Math.min(upper(n[1]), upper(n[2]))
    if (n[0] === 'i32.shr_u') {
      const shift = getConst(n[2])
      if (shift?.type === 'i32') return upper(n[1]) >>> (shift.value & 31)
    }
    return 0xFFFFFFFF
  }
  return walkPostN(ast, (node) => {
    if (!Array.isArray(node)) return
    const op = node[0]
    if (typeof op !== 'string' || (!op.endsWith('load') && !op.endsWith('store'))) return

    // Memory ops have memarg as first immediate after optional memoryidx, then operands
    // In AST form from parse: (i32.load offset=4 align=8 ptr) or (i32.load ptr)
    // Store: (i32.store offset=4 ptr val) — ptr is second-to-last, val is last
    // Load:  (i32.load offset=4 ptr)      — ptr is last
    const isStore = op.endsWith('store')

    // Find current offset from memparams
    let currentOffset = 0
    let memIdx = null
    let argStart = 1

    // Check for memory index
    if (typeof node[1] === 'string' && (node[1][0] === '$' || !isNaN(node[1]))) {
      memIdx = node[1]
      argStart = 2
    }

    // Check for memparams (offset=, align=)
    while (argStart < node.length && typeof node[argStart] === 'string' &&
           (node[argStart].startsWith('offset=') || node[argStart].startsWith('align='))) {
      if (node[argStart].startsWith('offset=')) {
        currentOffset = +node[argStart].slice(7)
      }
      argStart++
    }

    // Determine pointer index
    const ptrIdx = isStore ? node.length - 2 : node.length - 1
    const valIdx = isStore ? node.length - 1 : -1
    if (ptrIdx < argStart) return

    const ptr = node[ptrIdx]
    if (!Array.isArray(ptr) || ptr[0] !== 'i32.add' || ptr.length !== 3) return

    const a = ptr[1], b = ptr[2]
    const ca = getConst(a), cb = getConst(b)

    let base = null, addend = null
    if (ca && ca.type === 'i32') { addend = ca.value; base = b }
    else if (cb && cb.type === 'i32') { addend = cb.value; base = a }
    if (base === null || addend === null) return

    // Memargs are unsigned and do not wrap like i32 arithmetic. A negative
    // adjustment must stay in the address even when an existing offset hides it.
    const newOffset = currentOffset + addend
    if (addend < 0 || newOffset < 0 || newOffset > 0xFFFFFFFF || upper(base) > 0xFFFFFFFF - addend) return
    const newNode = [op]
    if (memIdx !== null) newNode.push(memIdx)
    newNode.push(`offset=${newOffset}`)
    // Preserve align if present
    let alignParam = null
    for (let i = memIdx === null ? 1 : 2; i < ptrIdx; i++) {
      if (typeof node[i] === 'string' && node[i].startsWith('align=')) {
        alignParam = node[i]
      }
    }
    if (alignParam) newNode.push(alignParam)
    newNode.push(base)
    if (isStore) newNode.push(node[valIdx])
    return newNode
  })
}

// ==================== REDUNDANT BR REMOVAL ====================

/**
 * Remove br to a block's own label when it is the last instruction.
 * @param {Array} ast
 * @returns {Array}
 */
// Func names whose signature has no result — their calls are stack-neutral
// statements. Named only: declaration order diverges from binary index under
// inline imports, so numeric call refs are never trusted.
const collectVoidFuncs = (ast) => {
  const voidFuncs = new Set()
  if (Array.isArray(ast) && ast[0] === 'module') {
    for (const n of ast.slice(1)) {
      if (!Array.isArray(n)) continue
      const fn = n[0] === 'func' ? n : n[0] === 'import' ? n.find(s => Array.isArray(s) && s[0] === 'func') : null
      if (!fn) continue
      if (typeof fn[1] === 'string' && fn[1][0] === '$' &&
          !fn.some(c => Array.isArray(c) && (c[0] === 'result' || c[0] === 'type'))) voidFuncs.add(fn[1])
    }
  }
  return voidFuncs
}

const unbranch = (ast) => {
  walkN(ast, (node) => {
    if (!Array.isArray(node)) return
    const op = node[0]
    // Loops: `br $loop_label` jumps BACK to loop top (continue), not out.
    // Only `block` allows trailing-br elision because `br $block_label` exits the block.
    if (op !== 'block') return

    // Get the block's label
    let labelIdx = 1
    let label = null
    if (typeof node[1] === 'string' && node[1][0] === '$') {
      label = node[1]
      labelIdx = 2
    }
    if (!label) return

    // Find the last executable instruction (skip result/type annotations)
    let lastIdx = -1
    for (let i = node.length - 1; i >= labelIdx; i--) {
      const child = node[i]
      if (!Array.isArray(child)) {
        if (child !== 'nop' && child !== 'end') lastIdx = i
        continue
      }
      const cop = child[0]
      if (cop === 'param' || cop === 'result' || cop === 'local' || cop === 'type' || cop === 'export') continue
      lastIdx = i
      break
    }
    if (lastIdx < 0) return

    const last = node[lastIdx]
    if (Array.isArray(last) && last[0] === 'br' && last[1] === label) {
      // `(br $L v…)` as a block's last instruction just leaves v… as the block's
      // result — splice the value operand(s) in its place (none → plain removal).
      node.splice(lastIdx, 1, ...last.slice(2))
    }
  })

  return ast
}

// ==================== WHILE-LOOP CANONICALIZATION ====================

/**
 * Collapse the `while`-emit idiom into a single loop.
 *
 *   (block $A
 *     (loop $B
 *       (br_if $A (i32.eqz cond))   ;; exit when cond is false
 *       …body…
 *       (br $B)                      ;; continue
 *     ))
 *
 * becomes
 *
 *   (loop $B
 *     (if cond (then …body… (br $B))))
 *
 * Saves ~3 B per while-loop (drop the outer block framing + the `i32.eqz`,
 * trade `br_if`→`if`). Safe only when:
 *  - the block contains nothing but the loop (plus optional `type` slot),
 *  - block / loop are void (no result),
 *  - $A is never targeted from within body or cond (only the head `br_if` uses it).
 *
 * @param {Array} ast
 * @returns {Array}
 */
const loopify = (ast) => {
  walkN(ast, (node) => {
    if (!Array.isArray(node) || node[0] !== 'block') return
    let bi = 1, label = null
    if (typeof node[1] === 'string' && node[1][0] === '$') { label = node[1]; bi = 2 }
    if (!label) return
    while (bi < node.length) {
      const c = node[bi]
      if (Array.isArray(c) && c[0] === 'type') { bi++; continue }
      if (Array.isArray(c) && (c[0] === 'param' || c[0] === 'result')) return // typed → skip
      break
    }
    if (node.length - bi !== 1) return
    const loop = node[bi]
    if (!Array.isArray(loop) || loop[0] !== 'loop') return
    let li = 1, loopLabel = null
    if (typeof loop[1] === 'string' && loop[1][0] === '$') { loopLabel = loop[1]; li = 2 }
    const loopHeader = []
    while (li < loop.length) {
      const c = loop[li]
      if (Array.isArray(c) && c[0] === 'type') { loopHeader.push(c); li++; continue }
      if (Array.isArray(c) && (c[0] === 'param' || c[0] === 'result')) return // typed → skip
      break
    }
    const body = loop.slice(li)
    if (body.length < 2) return
    const head = body[0]
    const tail = body[body.length - 1]
    if (!Array.isArray(head) || head[0] !== 'br_if' || head[1] !== label || head.length !== 3) return
    if (!Array.isArray(tail) || tail[0] !== 'br' || tail[1] !== loopLabel || tail.length !== 2) return
    const inner = body.slice(1, -1)
    if (targetsLabel([head[2], ...inner], label)) return

    // br_if exits when `cond` is non-zero — `if`'s then-arm runs when its
    // condition is non-zero. So the if-condition is the negation. Strip a
    // wrapping `i32.eqz` if present; otherwise wrap.
    let cond = head[2]
    if (Array.isArray(cond) && cond[0] === 'i32.eqz' && cond.length === 2) cond = cond[1]
    else cond = ['i32.eqz', cond]

    const newLoop = ['loop']
    if (loopLabel) newLoop.push(loopLabel)
    for (const h of loopHeader) newLoop.push(h)
    newLoop.push(['if', cond, ['then', ...inner, tail]])

    node.length = 0
    for (const tok of newLoop) node.push(tok)
  })
  return ast
}

// ==================== STRIP MUT FROM GLOBALS ====================

/**
 * Strip mutability from globals that are never written, by the module or,
 * through an export, by the host. Enables globals constant-propagation for more globals.
 * @param {Array} ast
 * @returns {Array}
 */
const stripmut = (ast) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast

  // A global.set writes, and so may the host through an export: the global
  // keeps its mutability, which is also part of the export's type.
  const written = new Set()
  walkN(ast, (n) => {
    if (!Array.isArray(n)) return
    if (n[0] === 'global.set' && typeof n[1] === 'string') written.add(n[1])
    else if (n[0] === 'export' && Array.isArray(n[2]) && n[2][0] === 'global' && typeof n[2][1] === 'string') written.add(n[2][1])
  })

  return walkPostN(ast, (node) => {
    if (!Array.isArray(node) || node[0] !== 'global') return
    const name = typeof node[1] === 'string' && node[1][0] === '$' ? node[1] : null
    if (!name || written.has(name)) return

    const hasName = typeof node[1] === 'string' && node[1][0] === '$'
    const typeSlot = hasName ? node[2] : node[1]
    if (Array.isArray(typeSlot) && typeSlot[0] === 'mut') {
      const newNode = [...node]
      newNode[hasName ? 2 : 1] = typeSlot[1] // replace (mut T) with T
      return newNode
    }
  })
}

// ==================== IF-THEN-BR → BR_IF ====================

/**
 * Simplify (if cond (then (br $label))) → (br_if $label cond)
 * and (if cond (then) (else (br $label))) → (br_if $label (i32.eqz cond))
 * Only when the br is the sole instruction in the arm.
 * @param {Array} ast
 * @returns {Array}
 */
// Dissolving an `if` removes one level of branch-target nesting (the if's own
// implicit label). A $name label re-resolves relative to its new depth, but a raw
// numeric (depth-relative) label goes stale and must drop by 1. Label 0 targets the
// if's own end — no equivalent exists one level up, so that shape is not rewritten.
const unnest = (l) => typeof l === 'string' && l[0] === '$' ? l : +l > 0 ? +l - 1 : null

/** Value-pure ops can still trap: integer division, truncation, memory/table
 *  reads and checked references. One rule serves motion and dead-value removal. */
const trappingOp = (op) => typeof op === 'string' && (TRAP_OPS.has(op) ||
  /\.(div|rem)_[su]$|\.trunc_f|^(i32|i64|f32|f64|v128)\.load/.test(op))
const hasTrap = (n) => {
  let t = false
  walk(n, c => { if (trappingOp(Array.isArray(c) ? c[0] : c)) t = true })
  return t
}
/** A subtree whose evaluation can be dropped: no effect and no trap. `isPure` alone
 *  admits a trapping value (it is movable, ordered against effects by scanVal and
 *  sinkSets); discarding one would discard its trap. */
const isDiscardable = (n) => isPure(n) && !hasTrap(n)

// In TEST position (if/br_if/select condition) only non-zero-ness matters, so a
// double eqz is a no-op there: (i32.eqz (i32.eqz X)) → X. (In value contexts it
// normalizes to 0/1 and must stay.)
const untest = (c) => Array.isArray(c) && c[0] === 'i32.eqz' && Array.isArray(c[1]) && c[1][0] === 'i32.eqz' ? untest(c[1][1]) : c

const brif = (ast) => {
  return walkPost(ast, (node) => {
    // (br_if $L A) (br_if $L B) → (br_if $L (i32.or A B)) — one branch instruction
    // instead of two. B now evaluates even when A already branches, so it must be
    // pure and trap-free INCLUDING loads: isPure admits loads (value-pure between
    // stores) and hasTrap only covers div/rem/trunc, but a load traps OOB and the
    // FIRST br_if is often its bounds guard (a dict-scan `br_if exit (i ≥ cap)`
    // guarding `br_if skip (load slot(i))` merged into an unconditional probe —
    // the jz for-in miscompile). Speculation sites pair hasTrap with readsMemory
    // (see cse/licm above); evaluation order A-then-B is preserved.
    if (Array.isArray(node) && (isScopeNode(node) || node[0] === 'if')) {
      for (let i = 1; i < node.length - 1; i++) {
        const a = node[i], b = node[i + 1]
        if (Array.isArray(a) && a[0] === 'br_if' && a.length === 3 && Array.isArray(a[2]) &&
            Array.isArray(b) && b[0] === 'br_if' && b.length === 3 && b[1] === a[1] &&
            Array.isArray(b[2]) && isPure(b[2]) && !hasTrap(b[2]) && !readsMemory(b[2])) {
          node.splice(i, 2, ['br_if', a[1], ['i32.or', a[2], b[2]]])
          i--
        }
      }
    }
    // double-eqz vanishes in test position
    if (Array.isArray(node)) {
      if (node[0] === 'br_if' && node.length === 3) { const c = untest(node[2]); if (c !== node[2]) node[2] = c }
      else if (node[0] === 'if') { const { condIdx, cond } = parseIf(node); const c = untest(cond); if (c !== cond) node[condIdx] = c }
      else if (node[0] === 'select' && node.length === 4) { const c = untest(node[3]); if (c !== node[3]) node[3] = c }
    }
    if (!Array.isArray(node) || node[0] !== 'if') return
    const { cond, thenBranch, elseBranch } = parseIf(node)
    const thenEmpty = !thenBranch || thenBranch.length <= 1
    const elseEmpty = !elseBranch || elseBranch.length <= 1

    // (if cond (then (br $l))) → (br_if $l cond)
    if (!thenEmpty && elseEmpty && thenBranch.length === 2) {
      const t = thenBranch[1], l = Array.isArray(t) && t[0] === 'br' && t.length === 2 && unnest(t[1])
      if (l != null && l !== false) return ['br_if', l, cond]
    }

    // (if cond (then) (else (br $l))) → (br_if $l (i32.eqz cond))
    if (thenEmpty && !elseEmpty && elseBranch.length === 2) {
      const e = elseBranch[1], l = Array.isArray(e) && e[0] === 'br' && e.length === 2 && unnest(e[1])
      if (l != null && l !== false) return ['br_if', l, ['i32.eqz', cond]]
    }
  })
}

// ==================== MERGE IDENTICAL IF ARMS ====================

/**
 * Fold identical trailing code out of if/else arms.
 * (if cond (then A X) (else B X)) → (if cond (then A) (else B)) X
 * @param {Array} ast
 * @returns {Array}
 */
const foldarms = (ast) => {
  return walkPostN(ast, (node) => {
    if (!Array.isArray(node) || node[0] !== 'if') return
    const { thenBranch, elseBranch } = parseIf(node)
    if (!thenBranch || !elseBranch) return
    if (thenBranch.length <= 1 || elseBranch.length <= 1) return

    // Only fold when the if has an explicit result type.
    // Without a result annotation the branches are void; hoisting a suffix
    // like `drop` can expose a value and leave the if branches ill-typed.
    const hasResult = node.some(c => Array.isArray(c) && c[0] === 'result')
    if (!hasResult) return

    let common = 0
    const minLen = Math.min(thenBranch.length, elseBranch.length)
    for (let i = 1; i < minLen; i++) {
      if (!equal(thenBranch[thenBranch.length - i], elseBranch[elseBranch.length - i])) break
      common++
    }
    if (common === 0) return

    const hoisted = thenBranch.slice(thenBranch.length - common)
    const newThen = thenBranch.slice(0, thenBranch.length - common)
    const newElse = elseBranch.slice(0, elseBranch.length - common)

    const block = ['block']
    for (let i = 1; i < node.length; i++) {
      const c = node[i]
      if (Array.isArray(c) && (c[0] === 'then' || c[0] === 'else')) break
      if (Array.isArray(c) && (c[0] === 'result' || c[0] === 'type')) block.push(c)
    }

    // Inner if becomes void: the result/type annotation now lives on the outer block,
    // since the value-producing trailing instructions have moved there. Without
    // stripping, the inner (if (result f64)) claims to produce f64 from branches
    // whose trailing value-producing instructions just got hoisted out — invalid.
    const newIf = ['if']
    for (let i = 1; i < node.length; i++) {
      const c = node[i]
      if (Array.isArray(c) && (c[0] === 'then' || c[0] === 'else')) break
      if (Array.isArray(c) && (c[0] === 'result' || c[0] === 'type')) continue
      newIf.push(c)
    }
    newIf.push(newThen.length > 1 ? newThen : ['then'])
    newIf.push(newElse.length > 1 ? newElse : ['else'])

    block.push(newIf, ...hoisted)
    return block
  })
}

// ==================== DUPLICATE FUNCTION ELIMINATION ====================

// The ops a name right after which is the module's own (a global, a function, a type…), whatever
// a local or a label of the function is called: each kind has an index space of its own.
const MODULE_REF = new Set(['global.get', 'global.set', 'call', 'return_call', 'ref.func', 'type', 'call_indirect', 'return_call_indirect', 'throw',
  'table.get', 'table.set', 'table.size', 'table.grow', 'table.fill', 'table.copy', 'table.init', 'elem.drop', 'data.drop', 'memory.init'])

/**
 * Fast structural hash for a function node, normalizing local names.
 * Uses a stack-based walk to avoid expensive JSON.stringify.
 */
const hashFunc = (node, localNames) => {
  const parts = []
  const stack = [node]
  while (stack.length) {
    const v = stack.pop()
    if (Array.isArray(v)) {
      if (v[0] === 'export') continue // export names are identity, not body
      stack.push('|')
      for (let i = v.length - 1; i >= 0; i--) stack.push(v[i])
      stack.push('[')
    } else if (typeof v === 'string') {
      const prev = parts[parts.length - 1]
      let t = localNames.get ? localNames.get(v) : localNames.has(v) ? '$__L' : undefined
      // a module's name that a local or a label also takes keeps its own spelling
      if (t !== undefined && t !== 'F' && t !== '$__L' && MODULE_REF.has(prev)) t = undefined
      // a bare-numeric ref right after a local op is the same slot as its named twin
      parts.push(t ?? ((prev === 'local.get' || prev === 'local.set' || prev === 'local.tee') && v !== '' && !isNaN(v) ? 'L' + +v : v))
    } else if (typeof v === 'bigint') {
      parts.push(v.toString() + 'n')
    } else if (typeof v === 'number') {
      parts.push(literalKey(v))
    } else if (v === null) {
      parts.push('null')
    } else if (v === true) {
      parts.push('t')
    } else if (v === false) {
      parts.push('f')
    } else {
      parts.push(String(v))
    }
  }
  return parts.join(',')
}

/**
 * Eliminate duplicate functions by hashing bodies.
 * Keeps the first occurrence and redirects all references to it.
 * @param {Array} ast
 * @returns {Array}
 */
const dedupe = (ast, { pin = EMPTY_SET } = {}) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast

  // Hash function bodies (normalize local/param names to avoid false negatives).
  // Group by hash (not just first-occurrence) — the single-caller guard below needs
  // every member sharing a hash before it can decide whether the group should merge.
  const groups = new Map()     // hash → every $name sharing it, first-seen order
  const funcByName = new Map()
  const redirects = new Map()  // duplicate $name → canonical $name

  for (const node of ast.slice(1)) {
    if (!Array.isArray(node) || node[0] !== 'func') continue
    const name = typeof node[1] === 'string' && node[1][0] === '$' ? node[1] : null
    if (!name) continue
    funcByName.set(name, node)

    // Canonical positional identity: params/locals map to their INDEX ('L0', 'L1'…
    // — bare-numeric refs land on the same tokens), labels to first-occurrence
    // order ('B0'…), the func's own name to 'F'. Positional tokens make the hash a
    // faithful canonical form: same string ⇔ structurally equivalent modulo naming
    // (the old single-token collapse hashed (sub $a $b) equal to (sub $b $a)).
    // Declarations leave the body hash and return as a positional type vector, so
    // a named-decl clone matches its unnamed twin.
    const canon = new Map([[name, 'F']])
    const types = []
    let li = 0, bi = 0
    const body = ['func']
    for (let i = 2; i < node.length; i++) {
      const c = node[i]
      if (Array.isArray(c) && (c[0] === 'param' || c[0] === 'local')) {
        if (typeof c[1] === 'string' && c[1][0] === '$') { canon.set(c[1], 'L' + li++); types.push(c[0] === 'param' ? 'p' + c[2] : c[2]) }
        else for (let k = 1; k < c.length; k++) { types.push(c[0] === 'param' ? 'p' + c[k] : c[k]); li++ }
      }
      else body.push(c)
    }
    walkN(node, (n) => {
      if (Array.isArray(n) && isBranchScope(n[0]) && typeof n[1] === 'string' && n[1][0] === '$' && !canon.has(n[1])) canon.set(n[1], 'B' + bi++)
    })
    const hash = types.join(' ') + '#' + hashFunc(body, canon)

    const g = groups.get(hash)
    if (g) g.push(name); else groups.set(hash, [name])
  }

  // A duplicate GROUP where every member is some OTHER function's sole caller is
  // better left to inlineOnce (the very next pass in the module round) than merged
  // here: specializeParams (spec, just before this pass) routinely makes two
  // otherwise-distinct single-caller helpers byte-identical by baking in the one
  // constant each call site happens to share — merging them here would turn two
  // zero-overhead inlined call sites into one shared function with TWO surviving
  // `call`s. Only defer whole groups: a group with any multi-caller/exported/pinned/
  // unsafe member still merges as before (that member was never inlineOnce material
  // anyway, so sharing its body is the smaller move).
  let callRefs = null, otherRef = null, pinned = null
  const ensureRefs = () => {
    if (callRefs) return
    callRefs = new Map(); otherRef = new Set(); pinned = inlBuildPinned(ast)
    const count = (n) => {
      if (!Array.isArray(n)) return
      if (n[0] === 'call' && typeof n[1] === 'string') callRefs.set(n[1], (callRefs.get(n[1]) || 0) + 1)
      else if (n[0] === 'return_call' && typeof n[1] === 'string') otherRef.add(n[1])
      for (let i = 1; i < n.length; i++) count(n[i])
    }
    count(ast)
  }
  const soleCaller = (name) => {
    ensureRefs()
    if (callRefs.get(name) !== 1) return false
    const fn = funcByName.get(name)
    return !!fn && inlSoleCallerCandidate(fn, name, pinned, otherRef, pin)
  }

  for (const names of groups.values()) {
    if (names.length < 2 || names.every(soleCaller)) continue // singleton, or deferred to inlineOnce
    const canonical = names[0]
    for (let i = 1; i < names.length; i++) redirects.set(names[i], canonical)
  }

  if (redirects.size === 0) return ast

  // A duplicate's inline exports move to standalone exports of the canonical —
  // the husk loses its pin and treeshake collects it next sweep.
  for (const node of ast.slice(1)) {
    if (!Array.isArray(node) || node[0] !== 'func') continue
    const name = typeof node[1] === 'string' && node[1][0] === '$' ? node[1] : null
    if (!name || !redirects.has(name)) continue
    for (let i = node.length - 1; i >= 2; i--) {
      if (Array.isArray(node[i]) && node[i][0] === 'export') {
        ast.push(['export', node[i][1], ['func', redirects.get(name)]])
        node.splice(i, 1)
      }
    }
  }

  // Rewrite all references: calls, ref.func, elem segments, call_indirect type
  walkPostN(ast, (node) => {
    if (!Array.isArray(node)) return
    const op = node[0]
    if ((op === 'call' || op === 'return_call') && redirects.has(node[1])) {
      return [op, redirects.get(node[1]), ...node.slice(2)]
    }
    if (op === 'ref.func' && redirects.has(node[1])) {
      return ['ref.func', redirects.get(node[1])]
    }
    if (op === 'elem') {
      return node.map(p => typeof p === 'string' && redirects.has(p) ? redirects.get(p) : p)
    }
    if (op === 'start' && redirects.has(node[1])) return ['start', redirects.get(node[1])]
    if (op === 'export' && Array.isArray(node[2]) && node[2][0] === 'func' && redirects.has(node[2][1])) {
      return ['export', node[1], ['func', redirects.get(node[2][1])]]
    }
    if (op === 'call_indirect' && node.length >= 3) {
      const typeRef = node[1]
      if (typeof typeRef === 'string' && redirects.has(typeRef)) {
        return ['call_indirect', redirects.get(typeRef), ...node.slice(2)]
      }
    }
  })

  return ast
}

// ==================== TYPE DEDUPLICATION ====================

/**
 * Merge structurally identical (type ...) definitions.
 * Keeps the first occurrence and redirects all references.
 * @param {Array} ast
 * @returns {Array}
 */
const dedupTypes = (ast) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast

  const signatures = new Map() // hash → canonical $name
  const redirects = new Map()  // duplicate $name → canonical $name

  for (const node of ast.slice(1)) {
    if (!Array.isArray(node) || node[0] !== 'type') continue
    const name = typeof node[1] === 'string' && node[1][0] === '$' ? node[1] : null
    if (!name) continue

    // Hash the type body, normalizing only the type's own name
    const hash = hashFunc(node, new Set([name]))

    if (signatures.has(hash)) {
      redirects.set(name, signatures.get(hash))
    } else {
      signatures.set(hash, name)
    }
  }

  if (redirects.size === 0) return ast

  // Remove duplicate type nodes
  for (let i = ast.length - 1; i >= 0; i--) {
    const node = ast[i]
    if (Array.isArray(node) && node[0] === 'type') {
      const name = typeof node[1] === 'string' && node[1][0] === '$' ? node[1] : null
      if (name && redirects.has(name)) ast.splice(i, 1)
    }
  }

  walkPostN(ast, (node) => {
    if (!Array.isArray(node)) return
    const op = node[0]

    // (func $f (type $t) ...)
    if (op === 'func') {
      for (let i = 1; i < node.length; i++) {
        const sub = node[i]
        if (Array.isArray(sub) && sub[0] === 'type' && typeof sub[1] === 'string' && redirects.has(sub[1])) {
          node[i] = ['type', redirects.get(sub[1])]
        }
      }
    }

    // (import "m" "n" (func (type $t)))
    if (op === 'import') {
      for (let i = 1; i < node.length; i++) {
        const sub = node[i]
        if (Array.isArray(sub)) {
          for (let j = 1; j < sub.length; j++) {
            const inner = sub[j]
            if (Array.isArray(inner) && inner[0] === 'type' && typeof inner[1] === 'string' && redirects.has(inner[1])) {
              sub[j] = ['type', redirects.get(inner[1])]
            }
          }
        }
      }
    }

    // call_indirect $t  or  (call_indirect (type $t) ...)
    if (op === 'call_indirect' || op === 'return_call_indirect') {
      if (typeof node[1] === 'string' && redirects.has(node[1])) {
        return [op, redirects.get(node[1]), ...node.slice(2)]
      }
      if (Array.isArray(node[1]) && node[1][0] === 'type' && typeof node[1][1] === 'string' && redirects.has(node[1][1])) {
        return [op, ['type', redirects.get(node[1][1])], ...node.slice(2)]
      }
    }
  })

  return ast
}

// ==================== DATA SEGMENT PACKING ====================

// Share the encoder's byte codec: literal UTF-8 and Unicode escapes must occupy
// exactly the same bytes when computing offsets, trimming and merging data.
const parseDataString = value => typeof value === 'string' && value[0] === '"' ? parseString(value) : []

/** Encode a plain byte array as a WAT data string literal; `end` bounds the bytes.
 *  (`b` comes from a plain-array element read, i.e. an untyped receiver — the
 *  `.toString(16)` here is exactly the dispatch the tryRuntimeNumberMethod /
 *  runtime-string-fork number arm exists for; it used to yield `undefined`
 *  in-kernel and zeroed every escaped byte of the emitted data segment.) */
const encodeDataString = (bytes, end) => {
  const parts = ['"']
  for (let i = 0; i < end; i++) {
    const b = bytes[i]
    if (b >= 32 && b < 127 && b !== 34 && b !== 92) parts.push(String.fromCharCode(b))
    else parts.push('\\' + b.toString(16).padStart(2, '0'))
  }
  parts.push('"')
  return parts.join('')
}

/** Trim trailing zeros from data content items. Per-byte pushes (never
 *  push(...spread) — a segment can be hundreds of KB and spreading overflows
 *  V8's argument stack). */
const trimTrailingZeros = (items) => {
  const bytes = []
  for (const item of items) {
    if (typeof item === 'string') {
      if (item[0] !== '"') continue // comment token — contributes no bytes
      const chunk = parseDataString(item)
      for (let i = 0; i < chunk.length; i++) bytes.push(chunk[i])
    } else {
      const chunk = numdata(item) // i8/i16/i32/i64/f32/f64 lanes — compile's own encoder
      if (!chunk) return items // non-trimmable item
      for (let i = 0; i < chunk.length; i++) bytes.push(chunk[i])
    }
  }
  let end = bytes.length
  while (end > 0 && bytes[end - 1] === 0) end--
  if (end === bytes.length) return items
  if (end === 0) return []
  return [encodeDataString(bytes, end)]
}

/** Extract { memidx, offset } from an active data segment with constant offset */
const getDataOffset = (node) => {
  let idx = 1
  if (typeof node[idx] === 'string' && node[idx][0] === '$') idx++
  if (Array.isArray(node[idx]) && node[idx][0] === 'memory') {
    const mem = node[idx][1]
    idx++
    const off = node[idx]
    if (Array.isArray(off) && (off[0] === 'i32.const' || off[0] === 'i64.const')) {
      return { memidx: mem, offset: Number(off[1]) }
    }
    return null
  }
  const off = node[idx]
  if (Array.isArray(off) && (off[0] === 'i32.const' || off[0] === 'i64.const')) {
    return { memidx: 0, offset: Number(off[1]) }
  }
  return null
}

/** Get byte length of data segment content */
const getDataLength = (node) => {
  let idx = 1
  if (typeof node[idx] === 'string' && node[idx][0] === '$') idx++
  if (Array.isArray(node[idx]) && node[idx][0] === 'memory') idx++
  if (Array.isArray(node[idx]) && typeof node[idx][0] === 'string' && !node[idx][0].startsWith('"')) idx++
  let len = 0
  for (let i = idx; i < node.length; i++) {
    const item = node[i]
    if (typeof item === 'string') { if (item[0] === '"') len += parseDataString(item).length }
    else { const chunk = numdata(item); if (!chunk) return null; len += chunk.length }
  }
  return len
}

// Zero-assumption fences shared by the trailing-zero trim and the zero-run split:
// both rewrite segments on the premise that unwritten memory IS zero. That premise
// needs (each refuted by a live counterexample when absent): a single plain
// module-DEFINED memory (imported/shared memory is not guaranteed zero), every
// segment active with const offset and known length, and per segment — fully
// inside the INITIAL memory (a shrunk segment must not un-trap an out-of-bounds
// write) and disjoint from every other segment (a later zero run may deliberately
// overwrite an earlier segment's bytes). Returns null when the module as a whole
// fails the shared preconditions.
const zeroFence = (ast) => {
  let mem = null
  for (const node of ast) {
    if (!Array.isArray(node)) continue
    if (node[0] === 'memory') {
      if (mem) return null
      const rest = node.filter((c, i) => i > 0 && !(typeof c === 'string' && c[0] === '$') && !(Array.isArray(c) && c[0] === 'export'))
      const plain = rest.length >= 1 && rest.length <= 2 && rest.every(v => !Array.isArray(v) && !isNaN(Number(v))) &&
        !node.some(c => Array.isArray(c) && c[0] === 'import')
      if (!plain) return null
      mem = { min: Number(rest[0]) }
    } else if (node[0] === 'import' && node.some(c => Array.isArray(c) && c[0] === 'memory')) return null
  }
  if (!mem) return null
  const segs = []
  for (const node of ast) {
    if (!Array.isArray(node) || node[0] !== 'data') continue
    const info = getDataOffset(node), len = getDataLength(node)
    if (!info || len === null) return null
    segs.push({ node, offset: info.offset, len })
  }
  return { min: mem.min, segs }
}
const segSafe = (fence, node) => {
  const seg = fence.segs.find(o => o.node === node)
  return seg && seg.offset + seg.len <= fence.min * 65536 &&
    !fence.segs.some(o => o.node !== node && o.offset < seg.offset + seg.len && seg.offset < o.offset + o.len)
}

/** Merge segment b into a (consecutive offsets, same memory) */
const mergeDataSegments = (a, b) => {
  let aIdx = 1
  if (typeof a[aIdx] === 'string' && a[aIdx][0] === '$') aIdx++
  if (Array.isArray(a[aIdx]) && a[aIdx][0] === 'memory') aIdx++
  if (Array.isArray(a[aIdx]) && typeof a[aIdx][0] === 'string' && !a[aIdx][0].startsWith('"')) aIdx++

  let bIdx = 1
  if (typeof b[bIdx] === 'string' && b[bIdx][0] === '$') bIdx++
  if (Array.isArray(b[bIdx]) && b[bIdx][0] === 'memory') bIdx++
  if (Array.isArray(b[bIdx]) && typeof b[bIdx][0] === 'string' && !b[bIdx][0].startsWith('"')) bIdx++

  const aContent = a.slice(aIdx)
  const bContent = b.slice(bIdx)

  if (aContent.length === 1 && bContent.length === 1 &&
      typeof aContent[0] === 'string' && typeof bContent[0] === 'string') {
    const aBytes = parseDataString(aContent[0])
    const bBytes = parseDataString(bContent[0])
    for (let i = 0; i < bBytes.length; i++) aBytes.push(bBytes[i])
    a.length = aIdx
    a.push(encodeDataString(aBytes, aBytes.length))
    return true
  }

  a.length = aIdx
  a.push(...aContent, ...bContent)
  return true
}

/**
 * Pack data segments: trim trailing zeros and merge adjacent constant-offset segments.
 * @param {Array} ast
 * @returns {Array}
 */
const packData = (ast) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast

  // Trim trailing zeros. Wasm zero-fills a module-DEFINED memory, so a segment's
  // trailing zero run restates the default — but ONLY under fences (each refuted
  // by a live counterexample when absent): the segment must be ACTIVE with a
  // constant offset (a passive segment's length is memory.init semantics); the
  // module's sole memory must be plain and module-defined (an imported/shared
  // memory is not guaranteed zero where the segment lands); the full segment must
  // fit the memory's INITIAL size (a shrunk segment must not un-trap an
  // out-of-bounds write); and no other active segment may touch this one's range
  // (a later zero run may deliberately overwrite an earlier segment's bytes).
  {
    const fence = zeroFence(ast)
    for (const seg of fence ? fence.segs : []) {
      if (!segSafe(fence, seg.node)) continue
      const node = seg.node
      let contentStart = 1
      if (typeof node[1] === 'string' && node[1][0] === '$') contentStart = 2
      if (contentStart < node.length && Array.isArray(node[contentStart]) &&
          typeof node[contentStart][0] === 'string' && !node[contentStart][0].startsWith('"')) {
        contentStart++
      }
      const content = node.slice(contentStart)
      if (content.length === 0) continue
      const trimmed = trimTrailingZeros(content)
      if (trimmed.length !== content.length || (trimmed.length > 0 && trimmed[0] !== content[0])) {
        node.length = contentStart
        node.push(...trimmed)
      }
    }
  }

  // Merge adjacent active segments with same memory and consecutive offsets
  const dataNodes = []
  for (let i = 0; i < ast.length; i++) {
    const node = ast[i]
    if (Array.isArray(node) && node[0] === 'data') {
      const info = getDataOffset(node)
      if (info) {
        const len = getDataLength(node)
        if (len !== null) dataNodes.push({ ...info, node, index: i, len })
      }
    }
  }

  dataNodes.sort((a, b) => {
    const ma = String(a.memidx), mb = String(b.memidx)
    // Codepoint order, NOT localeCompare: locale collation varies by host
    // locale/ICU build, so a locale-sensitive sort here makes the emitted
    // module (data ordering → offsets → downstream size/inline decisions)
    // differ across machines — nondeterministic output for identical input.
    if (ma !== mb) return ma < mb ? -1 : 1
    return a.offset - b.offset
  })

  const toRemove = new Set()
  for (let i = 0; i < dataNodes.length - 1; i++) {
    const a = dataNodes[i]
    const b = dataNodes[i + 1]
    if (toRemove.has(a.index) || String(a.memidx) !== String(b.memidx)) continue
    if (a.offset + a.len !== b.offset) continue
    if (mergeDataSegments(a.node, b.node)) {
      toRemove.add(b.index)
      a.len = getDataLength(a.node)
    }
  }

  if (toRemove.size > 0) {
    ast = ast.filter((_, i) => !toRemove.has(i))
  }

  // Split active segments at long interior zero runs and shift leading zeros into
  // the offset — unwritten memory is zero-initialized anyway. Sound only when no
  // instruction references data indices (splitting renumbers segments) and no
  // memory is imported (an import's pre-existing bytes must be overwritten, not
  // skipped). Named segments are left whole (a name implies index identity).
  let refsData = false, importedMem = false
  walk(ast, n => {
    const op = Array.isArray(n) ? n[0] : n
    if (op === 'memory.init' || op === 'data.drop' || op === 'array.new_data' || op === 'array.init_data') refsData = true
    if (!Array.isArray(n)) return
    if ((op === 'import' || op === 'memory') && n.some(s => Array.isArray(s) && (s[0] === 'memory' || s[0] === 'import'))) importedMem = true
  })
  if (refsData || importedMem) return ast

  // splitting drops zero runs — same zero-assumption fences as the trim above
  const fence = zeroFence(ast)
  const out = []
  for (const node of ast) {
    if (!Array.isArray(node) || node[0] !== 'data' || (typeof node[1] === 'string' && node[1][0] === '$')) { out.push(node); continue }
    if (!fence || !segSafe(fence, node)) { out.push(node); continue }
    let idx = 1
    const mem = Array.isArray(node[idx]) && node[idx][0] === 'memory' ? node[idx++] : null
    const off = node[idx]
    if (!Array.isArray(off) || (off[0] !== 'i32.const' && off[0] !== 'i64.const')) { out.push(node); continue }
    const items = node.slice(idx + 1)
    if (!items.length || !items.every(s => typeof s === 'string')) { out.push(node); continue }
    const bytes = items.flatMap(parseDataString)
    const base = Number(off[1])
    // collect [start, end) pieces separated by zero runs longer than the cost of a
    // fresh segment header (mode + offset expr + end + length prefix)
    const pieces = []
    let s = -1
    for (let i = 0; i <= bytes.length; i++) {
      if (i < bytes.length && bytes[i] !== 0) { s < 0 && (s = i); continue }
      if (s < 0) continue
      // extend over short zero runs: find next nonzero
      let j = i
      while (j < bytes.length && bytes[j] === 0) j++
      const segCost = 4 + slebSize(base + j) + 1
      if (j - i > segCost || j >= bytes.length) pieces.push([s, i]), s = -1
      i = j - 1
    }
    if (!pieces.length) continue // all zeros — segment is a no-op, drop it
    if (pieces.length === 1 && pieces[0][0] === 0 && pieces[0][1] === bytes.length) { out.push(node); continue }
    for (const [ps, pe] of pieces) {
      const head = mem ? ['data', mem] : ['data']
      out.push([...head, [off[0], String(base + ps)], encodeDataString(bytes.slice(ps), pe - ps)])
    }
  }
  return out
}

// ==================== IMPORT FIELD MINIFICATION ====================

/** Create a shortener that maps names to a, b, ..., z, aa, ab, ... */
const makeShortener = () => {
  const map = new Map()
  let n = 0
  return (name) => {
    if (!map.has(name)) {
      let id = '', x = n++
      do {
        id = String.fromCharCode(97 + (x % 26)) + id
        x = Math.floor(x / 26) - 1
      } while (x >= 0)
      map.set(name, id || 'a')
    }
    return map.get(name)
  }
}

/**
 * Minify import module and field names for smaller binaries.
 * Only safe when you control the host environment.
 * @param {Array} ast
 * @returns {Array}
 */
const minifyImports = (ast) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast
  const shortMod = makeShortener()
  const shortField = makeShortener()

  for (const node of ast) {
    if (!Array.isArray(node) || node[0] !== 'import') continue
    if (typeof node[1] === 'string' && node[1][0] === '"') {
      node[1] = '"' + shortMod(node[1].slice(1, -1)) + '"'
    }
    if (typeof node[2] === 'string' && node[2][0] === '"') {
      node[2] = '"' + shortField(node[2].slice(1, -1)) + '"'
    }
  }

  return ast
}

// ==================== REORDER FUNCTIONS ====================

/**
 * Count direct calls and sort functions so hot ones come first.
 * Smaller LEB128 indices for frequent calls reduce binary size.
 * Imports must stay before defined functions to preserve the index space.
 * @param {Array} ast
 * @returns {Array}
 */
/** True iff every defined func has a $name and every func reference is by $name */
const reorderSafe = (ast) => {
  let safe = true
  walkN(ast, (n) => {
    if (!safe || !Array.isArray(n)) return
    const op = n[0]
    if (op === 'func' && (typeof n[1] !== 'string' || n[1][0] !== '$')) safe = false
    else if ((op === 'call' || op === 'return_call' || op === 'ref.func') &&
             (typeof n[1] !== 'string' || n[1][0] !== '$')) safe = false
    else if (op === 'start' && (typeof n[1] !== 'string' || n[1][0] !== '$')) safe = false
    else if (op === 'elem') {
      // Numeric func indices in elem segments would break too
      for (const sub of n) {
        if (typeof sub === 'string' && sub[0] !== '$' && /^\d/.test(sub)) { safe = false; break }
        if (Array.isArray(sub) && sub[0] === 'ref.func' &&
            (typeof sub[1] !== 'string' || sub[1][0] !== '$')) { safe = false; break }
      }
    }
  })
  return safe
}

const reorder = (ast) => {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast
  // Sorting changes the function index space. Skip if any reference is numeric,
  // since we'd silently retarget unnamed callers/start/elem entries.
  if (!reorderSafe(ast)) return ast

  const callCounts = new Map()
  walkN(ast, (n) => {
    if (!Array.isArray(n)) return
    if (n[0] === 'call' || n[0] === 'return_call') {
      callCounts.set(n[1], (callCounts.get(n[1]) || 0) + 1)
    }
  })

  // Imports must precede defined funcs (compile.js assigns indices in AST order).
  const imports = [], funcs = [], others = []
  for (const node of ast.slice(1)) {
    if (!Array.isArray(node)) { others.push(node); continue }
    if (node[0] === 'import') imports.push(node)
    else if (node[0] === 'func') funcs.push(node)
    else others.push(node)
  }

  funcs.sort((a, b) => (callCounts.get(b[1]) || 0) - (callCounts.get(a[1]) || 0))
  return ['module', ...imports, ...funcs, ...others]
}

/** Pool repeated scalar constants after folding and inlining have finished. */
export function poolConstants(ast) {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast
  const scalarOps = ['f64.const', 'f32.const', 'i32.const', 'i64.const']
  const counts = new Map(), literals = new Map(), sites = [], protectedConsts = new Set()
  const names = new Set(), scratch = new Float64Array(1), words = new Uint32Array(scratch.buffer)
  let globals = 0, at = 1, localGlobals = false
  for (let i = 1; i < ast.length; i++) {
    const n = ast[i]
    if (!Array.isArray(n)) continue
    if (n[0] === 'import') at = i + 1
    const g = n[0] === 'import' ? n[n.length - 1] : n
    if (Array.isArray(g) && g[0] === 'global') {
      globals++
      if (typeof g[1] === 'string' && g[1][0] === '$') names.add(g[1])
      if (n[0] === 'global') { at = i + 1; localGlobals = true }
    }
    if (n[0] !== 'func') walkN(n, v => { if (Array.isArray(v) && scalarOps.includes(v[0])) protectedConsts.add(v) })
  }
  for (const n of ast) {
    if (!Array.isArray(n) || n[0] !== 'func') continue
    walkN(n, (v, parent, index) => {
      if (!Array.isArray(v) || !scalarOps.includes(v[0]) || v.length !== 2 || protectedConsts.has(v)) return
      // A global.get costs at least two bytes; these literals can never save.
      if (constInstrSize(v) <= 2) return
      // Pool integer bits, independent of decimal/hex/signed source spelling.
      const value = v[0] === 'i64.const' || v[0] === 'i32.const' ? getConst(v)?.value : v[1]
      let key
      if (typeof value === 'number') { scratch[0] = value; key = words[0] + ':' + words[1] }
      else if (typeof value === 'string' || typeof value === 'bigint') key = 's:' + value
      else return
      key = v[0] + ':' + key
      counts.set(key, (counts.get(key) || 0) + 1)
      if (!literals.has(key)) literals.set(key, v)
      sites.push(parent, index, key)
    })
  }
  const candidates = [...counts].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1])
  const chosen = new Map(), decls = []
  let serial = 0, savings = localGlobals ? 0 : -3
  for (const [key, n] of candidates) {
    let width = 1, index = globals + decls.length
    while (index >= 128) { width++; index = Math.floor(index / 128) }
    const literal = literals.get(key), bytes = constInstrSize(literal)
    const saved = n * (bytes - 1 - width) - (bytes + 3)
    if (saved <= 0) continue
    let name
    do { name = '$__fc' + serial++ } while (names.has(name))
    chosen.set(key, name)
    decls.push(['global', name, literal[0].slice(0, 3), literal.slice()])
    savings += saved
  }
  // Reserve two bytes for growth of section/count length encodings.
  if (!decls.length || savings <= 2) return ast
  ast.splice(at, 0, ...decls)
  for (let i = 0; i < sites.length; i += 3) {
    const name = chosen.get(sites[i + 2])
    if (name !== undefined) sites[i][sites[i + 1]] = ['global.get', name]
  }
  return ast
}

// ==================== LOOP-INVARIANT CODE MOTION ====================

// A structural key must distinguish every Wasm literal, including signed zero,
// infinities and BigInt. JSON alone silently conflates several of these.
export function structuralKey(v) {
  if (Array.isArray(v)) { let s = '['; for (let i = 0; i < v.length; i++) s += (i ? ',' : '') + structuralKey(v[i]); return s + ']' }
  if (typeof v === 'bigint') return `${v}n`
  if (typeof v === 'number' && (Number.isNaN(v) || v === Infinity || v === -Infinity || Object.is(v, -0)))
    return Number.isNaN(v) ? '#NaN' : v === Infinity ? '#Inf' : v === -Infinity ? '#-Inf' : '#-0'
  if (typeof v === 'string') return JSON.stringify(v)
  return String(v)
}

/**
 * Hoist maximal invariant expressions, innermost loops first, in one function.
 * `analyze(loop, nested)` returns a predicate `(node, privateLocals) => boolean`:
 * acceptance guarantees an invariant result, no observable effects, and safe
 * speculative execution (including a zero-trip loop). The engine independently
 * checks that every local written by a candidate is private to that candidate.
 * Proofs belong to this invocation; they are rebuilt after inner-loop rewrites.
 * `callType(name)` supplies a proven single-result call signature when needed.
 * No proofs are stored on instruction arrays or survive a transformation.
 * @param {any[]} fn
 * @param {{analyze: Function, callType?: Function, prefix?: string}} opts
 */
export function hoistInvariants(fn, { analyze, callType, prefix = '$__licm' }) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return
  const types = new Map()
  let start = 1
  for (; start < fn.length; start++) {
    const n = fn[start]
    if (!Array.isArray(n)) continue
    if (n[0] === 'local' || n[0] === 'param') { if (typeof n[1] === 'string') types.set(n[1], n[2]); continue }
    if (n[0] !== 'result' && n[0] !== 'export' && n[0] !== 'type') break
  }
  const refs = new Map()
  let hasLoop = false
  const countRefs = n => {
    if (!Array.isArray(n)) return
    const count = (refs.get(n) || 0) + 1
    refs.set(n, count)
    if (count > 1) return
    if (n[0] === 'loop') hasLoop = true
    for (let i = 1; i < n.length; i++) countRefs(n[i])
  }
  countRefs(fn)
  if (!hasLoop) return
  // One function-wide census. Hoisting moves references unchanged; merging
  // duplicate expressions removes their extra copies. Keep those deltas below
  // instead of rebuilding every subtree's counts for each loop.
  const localCounts = new Map()
  const countLocals = n => {
    if (!Array.isArray(n)) return
    if (n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee')
      localCounts.set(n[1], (localCounts.get(n[1]) || 0) + 1)
    for (let i = 1; i < n.length; i++) countLocals(n[i])
  }
  countLocals(fn)
  const typeOf = n => {
    const op = n[0]
    if (op === 'local.get' || op === 'local.tee') return types.get(n[1])
    if (op === 'select') return typeOf(n[1])
    if (op === 'block' || op === 'if') { const r = n.find(c => Array.isArray(c) && c[0] === 'result'); return r?.length === 2 ? r[1] : null }
    if (op === 'call') return callType?.(n[1])
    if (op.includes('.extract_lane')) { const p = op.slice(0, op.indexOf('.')); return p === 'f64x2' ? 'f64' : p === 'f32x4' ? 'f32' : p === 'i64x2' ? 'i64' : 'i32' }
    if (/^(v128|[if](8x16|16x8|32x4|64x2))\./.test(op)) return op.endsWith('any_true') || op.endsWith('all_true') || op.endsWith('bitmask') ? 'i32' : 'v128'
    return resultType(op)
  }
  let minted = 0
  const decls = []
  const processLoop = (loop, nested) => {
    visit(loop, true)
    const accept = analyze(loop, nested)
    const counts = new Map(), writes = new Map(), emptyCounts = new Map(), emptyWrites = new Set()
    const countsOf = n => {
      if (!Array.isArray(n)) return emptyCounts
      let m = counts.get(n)
      if (m) return m
      m = new Map()
      if (n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee') m.set(n[1], 1)
      for (let i = 1; i < n.length; i++) for (const [k, v] of countsOf(n[i])) m.set(k, (m.get(k) || 0) + v)
      counts.set(n, m)
      return m
    }
    const writesOf = n => {
      if (!Array.isArray(n)) return emptyWrites
      let s = writes.get(n)
      if (s) return s
      s = new Set()
      if (n[0] === 'local.set' || n[0] === 'local.tee') s.add(n[1])
      for (let i = 1; i < n.length; i++) for (const k of writesOf(n[i])) s.add(k)
      writes.set(n, s)
      return s
    }
    const sites = new Map()
    const collect = (n, parent, idx) => {
      if (!Array.isArray(n) || n[0] === 'loop' || refs.get(n) > 1) return
      const op = n[0]
      if (op === 'local.get' || op === 'global.get' || op.endsWith('.const')) return
      const bound = writesOf(n)
      let privateWrites = true
      for (const k of bound) if (localCounts.get(k) !== countsOf(n).get(k)) { privateWrites = false; break }
      if (privateWrites && accept(n, bound) && (refs.get(n) || 0) <= 1 && (refs.get(parent) || 0) <= 1 && typeOf(n)) {
        const key = structuralKey(n)
        let found = sites.get(key)
        if (!found) sites.set(key, found = [])
        found.push({ parent, idx, node: n })
        return
      }
      for (let i = 1; i < n.length; i++) collect(n[i], n, i)
    }
    for (let i = 1; i < loop.length; i++) collect(loop[i], loop, i)
    const hoisted = []
    for (const [, found] of sites) {
      let name
      do { name = prefix + minted++ } while (types.has(name))
      const node = found[0].node, type = typeOf(node)
      types.set(name, type)
      decls.push(['local', name, type])
      hoisted.push(['local.set', name, node])
      if (found.length > 1) for (const [k, v] of countsOf(node))
        localCounts.set(k, localCounts.get(k) - v * (found.length - 1))
      localCounts.set(name, found.length + 1)
      for (const site of found) site.parent[site.idx] = ['local.get', name]
    }
    return hoisted
  }
  const visit = (parent, nested) => {
    for (let i = 1; i < parent.length; i++) {
      const n = parent[i]
      if (!Array.isArray(n) || refs.get(n) > 1) continue
      if (n[0] !== 'loop') { visit(n, nested); continue }
      // A preheader must be a statement list, never another instruction's operands.
      const op = parent[0]
      if (op !== 'func' && op !== 'block' && op !== 'loop' && op !== 'then' && op !== 'else') continue
      const hoisted = processLoop(n, nested)
      if (hoisted.length) { parent.splice(i, 0, ...hoisted); i += hoisted.length }
    }
  }
  visit(fn, false)
  if (decls.length) fn.splice(start, 0, ...decls)
}

/**
 * licm — hoist loop-invariant PURE, NON-TRAPPING value expressions out of loops into
 * fresh locals computed once before the loop. The mechanical half of LICM: no alias
 * analysis, so memory loads and calls are never hoisted; only arithmetic/compare/
 * select/conversion/SIMD subtrees whose leaves are constants, loop-unwritten locals,
 * or immutable globals. Hoisting is speculation-safe (an `if`-arm expression now runs
 * every entry, a zero-trip loop runs it once) because every whitelisted op is pure and
 * cannot trap — trapping ops (int div/rem, non-saturating float→int trunc) and effects
 * (loads/stores/calls/tees) are excluded, so the only cost is wasted work, never a
 * changed result. Identical hoists within one loop share one local (loop-level CSE —
 * repeated `f64x2.splat (f64.const C)` broadcasts collapse to a single set).
 *
 * Runs ONCE after the rounds (like `inline`): the invariants worth hoisting only exist
 * after inlineOnce/inline splice callee bodies into the loop, and a later `propagate`
 * round would forward a single-use hoist straight back into the loop, undoing it.
 * Opt-in (speed-for-size: new locals + sets grow the binary slightly).
 *
 * Loops are processed innermost-first; a hoisted inner set whose RHS is invariant to
 * the outer loop hoists again on the outer pass (the RHS is a value position of the
 * set), cascading multi-level invariants outward one level per enclosing loop.
 */
// Pure & non-trapping op test. v128/SIMD ops are all non-trapping except memory ops;
// scalar arithmetic is safe except int div/rem (trap on 0/overflow) and the trapping
// float→int truncations (`iNN.trunc_fMM_x`; the `trunc_sat` forms saturate instead).
const licmPure = (op) => {
  if (typeof op !== 'string') return false
  if (op === 'select') return true
  if (/^(v128|[if](8x16|16x8|32x4|64x2))\./.test(op)) return !/\.(load|store)/.test(op)
  if (!/^[if](32|64)\./.test(op) && !/^f(32|64)\./.test(op)) return false
  if (/\.(load|store)/.test(op) || isMemWrite(op)) return false
  if (/\.(div_[su]|rem_[su])$/.test(op)) return false
  if (/^i(32|64)\.trunc_f/.test(op) && !op.includes('trunc_sat')) return false
  return true
}

const licm = (ast) => {
  const immutGlobals = new Set()
  for (const g of ast) {
    if (!Array.isArray(g)) continue
    if (g[0] === 'global' && typeof g[1] === 'string' && !g.some(c => Array.isArray(c) && c[0] === 'mut')) immutGlobals.add(g[1])
    if (g[0] === 'import') { const d = g[g.length - 1]; if (Array.isArray(d) && d[0] === 'global' && typeof d[1] === 'string' && !d.some(c => Array.isArray(c) && c[0] === 'mut')) immutGlobals.add(d[1]) }
  }
  for (const func of ast) {
    if (!Array.isArray(func) || func[0] !== 'func') continue
    hoistInvariants(func, { analyze: loop => {
      const writes = new Set()
      let hasCall = false, hasGlobalSet = false
      walkN(loop, (n) => {
        if (!Array.isArray(n)) return
        const op = n[0]
        if ((op === 'local.set' || op === 'local.tee') && typeof n[1] === 'string') writes.add(n[1])
        else if (op === 'global.set') hasGlobalSet = true
        else if (op === 'call' || op === 'call_indirect' || op === 'call_ref' || op === 'return_call' || op === 'return_call_indirect') hasCall = true
      })

      // Invariant: every node in the subtree is a const, an unwritten local, a stable
      // global read, or a whitelisted pure op. Non-array children of whitelisted ops
      // are immediates (lane indices, shuffle masks, v128.const payload) — allowed.
      const inv = (n) => {
        if (!Array.isArray(n)) return false
        const op = n[0]
        if (typeof op !== 'string') return false
        if (op.endsWith('.const')) return true
        if (op === 'local.get') return typeof n[1] === 'string' && !writes.has(n[1])
        if (op === 'global.get') return typeof n[1] === 'string' && (immutGlobals.has(n[1]) || (!hasGlobalSet && !hasCall))
        if (!licmPure(op)) return false
        for (let i = 1; i < n.length; i++) if (Array.isArray(n[i]) && !inv(n[i])) return false
        return true
      }
      // Cost gate: ≥2 real ops (consts/gets free) — hoisting a lone add trades a local
      // for one op and mostly just grows the binary; a guard pair or splat-chain pays.
      const opCount = (n) => {
        if (!Array.isArray(n)) return 0
        const op = n[0]
        let c = (typeof op === 'string' && !op.endsWith('.const') && op !== 'local.get') ? 1 : 0
        for (let i = 1; i < n.length; i++) c += opCount(n[i])
        return c
      }
      return n => inv(n) && (opCount(n) >= 2 || n[0].endsWith('.splat'))
    } })
  }
  return ast
}

// ==================== LOOP STRENGTH REDUCTION ====================

/**
 * lsr: loop strength reduction of memory addresses.
 *
 * An i32 local `i` is an induction variable of a loop when every write of it
 * in the loop is `i = i ± s`, `s` a constant or a value the loop never writes,
 * and none sits in a nested loop. An address that is an affine combination of
 * induction variables and loop-invariant terms (`base + (i << 3)`,
 * `base + i*20 + 8`, `re + ((i + j + half) << 3)`, read through the locals and
 * tees that carry it) becomes a pointer local `p`, set to the address before
 * the loop and advanced by `c*s` beside every write `i = i ± s`: `p` equals
 * the address at every point of the loop. i32 arithmetic wraps, so the
 * relation holds modulo 2^32 and the rewrite is exact. Addresses differing by
 * a constant share one pointer (`p + d`).
 *
 * A loop keeps the pointers that lower its cost: the instructions an iteration
 * executes on a target whose one instruction forms base + index·{1,2,4,8} +
 * displacement (x64 lea, arm64 add with a shifted operand), plus two for each
 * integer value the loop needs past ten registers (a spilled value is reloaded
 * at each use and stored at each write; ten is what V8 leaves a wasm loop on
 * x64). A lone `base + (i << 3)` is one instruction, so its own pointer saves
 * nothing; `base + i*20`, a scale of 16, or an index summed from several
 * locals saves the arithmetic. Groups whose addresses share a temporary are
 * chosen together (one without the other leaves the temporary alive), every
 * subset while there are few, and a pointer the loop does not pay more without
 * is dropped. V8 neither strength-reduces addresses nor folds a scaled 32-bit
 * index into an x64 memory operand, so the engine does not do this itself.
 *
 * Runs once after the rounds, innermost loops first. A pointer's preheader
 * value is an address to the enclosing loop, and a step or start that the
 * enclosing loop never changes is computed once before it. Opt-in: new locals
 * and preheader sets grow the binary.
 */
const LSR_MAX_PTRS = 8
const LSR_LIST = new Set(['block', 'loop', 'then', 'else'])
const LSR_CALL = new Set(['call', 'call_indirect', 'call_ref', 'return_call', 'return_call_indirect', 'return_call_ref'])
const LSR_EXIT = new Set(['return', 'unreachable', 'throw', 'throw_ref', 'rethrow', 'return_call', 'return_call_indirect', 'return_call_ref'])
// A handler resumes the loop mid-iteration, between a variable's write and its pointers' advance.
const LSR_BAIL = new Set(['try', 'try_table', 'catch', 'catch_all', 'catch_ref', 'catch_all_ref', 'delegate'])
const LSR_FREE = new Set(['local.get', 'local.set', 'local.tee', 'block', 'loop', 'then', 'else', 'nop', 'drop', 'result', 'param', 'type'])
const I32_MIN = -2147483648
const lsrMemOp = (op) => typeof op === 'string' && (op.includes('.load') || op.includes('.store')) &&
  !op.includes('.atomic') && !op.startsWith('memory.')
const lsrLabel = (n) => typeof n[1] === 'string' && n[1][0] === '$' ? n[1] : null

// Affine forms {c, t}: constant c plus Σ k·term, int32 coefficients (arithmetic mod 2^32).
// Term keys: 'v:$i' an induction variable, 'l:$x' an invariant local, 'e:…' an invariant expression.
const affC = (c) => ({ c: c | 0, t: new Map() })
const affT = (key, n) => { const t = new Map(); t.set(key, { k: 1, n }); return { c: 0, t } }
const affAdd = (a, b, s = 1) => {
  const t = new Map(a.t)
  for (const [key, e] of b.t) {
    const k = ((t.get(key)?.k || 0) + Math.imul(s, e.k)) | 0
    if (k) t.set(key, { k, n: e.n }); else t.delete(key)
  }
  return { c: (a.c + Math.imul(s, b.c)) | 0, t }
}
const affScale = (a, s) => {
  const t = new Map()
  for (const [key, e] of a.t) { const k = Math.imul(e.k, s); if (k) t.set(key, { k, n: e.n }) }
  return { c: Math.imul(a.c, s), t }
}
const affEq = (a, b) => {
  if (!a || !b || a.c !== b.c || a.t.size !== b.t.size) return false
  for (const [key, e] of a.t) if (b.t.get(key)?.k !== e.k) return false
  return true
}
const affVars = (a) => { for (const key of a.t.keys()) if (key[0] === 'v') return true; return false }
const affKey = (a) => [...a.t].map(([key, e]) => key + '*' + e.k).sort().join('|')
const lsrScaled = (n, k) => k === 1 ? n
  : (k & (k - 1)) === 0 ? ['i32.shl', n, makeConst('i32', 31 - Math.clz32(k))]
  : ['i32.mul', n, makeConst('i32', k)]
/** The expression computing an affine form; its terms read what they read in the loop. */
const lsrBuild = (a) => {
  let acc = null
  for (const e of a.t.values()) if (e.k > 0 || e.k === I32_MIN) {
    const term = lsrScaled(clone(e.n), e.k)
    acc = acc ? ['i32.add', acc, term] : term
  }
  for (const e of a.t.values()) if (e.k < 0 && e.k !== I32_MIN)
    acc = ['i32.sub', acc || makeConst('i32', 0), lsrScaled(clone(e.n), -e.k)]
  if (!acc) return makeConst('i32', a.c)
  return a.c ? ['i32.add', acc, makeConst('i32', a.c)] : acc
}
/** `local = local ± s`: the step, or null. */
const lsrStep = (w, x, inv) => {
  const v = w[2]
  if (w.length !== 3 || !Array.isArray(v) || v.length !== 3 || (v[0] !== 'i32.add' && v[0] !== 'i32.sub')) return null
  const isX = (n) => Array.isArray(n) && n[0] === 'local.get' && n[1] === x
  if (isX(v[1]) && inv(v[2])) return { sign: v[0] === 'i32.add' ? 1 : -1, S: v[2] }
  if (v[0] === 'i32.add' && isX(v[2]) && inv(v[1])) return { sign: 1, S: v[1] }
  return null
}
const LSR_ARITH = new Set(['i32.add', 'i32.sub', 'i32.shl', 'i32.mul'])
/** Instructions a statement list executes where one instruction forms base + index·{1,2,4,8} +
 *  displacement (x64 lea, an arm64 add with a shifted operand): an i32 sum of terms costs a
 *  combining step per term past the first, and a step per scaled term past the first. A pure
 *  index tree recomputed over the same values in one straight-line region counts once: the
 *  common-subexpression pass that follows shares it. */
const lsrWork = (list) => {
  const ver = new Map()
  let seen = new Set()
  // whether a subtree is index arithmetic over locals and literals, once per node: nested trees
  // ask again for their parts, which a walk per question made quadratic in the nesting
  const pure = new Map()
  const pureOf = (c) => {
    if (!Array.isArray(c) || c[0] === 'local.get') return true
    let p = pure.get(c)
    if (p !== undefined) return p
    p = c[0] === 'i32.const' || LSR_ARITH.has(c[0])
    for (let i = 1; i < c.length && p; i++) p = pureOf(c[i])
    pure.set(c, p)
    return p
  }
  const keyOf = (n) => {
    if (!pureOf(n)) return null
    let k = ''
    const vis = (c) => {
      if (!Array.isArray(c)) { k += c + ' '; return }
      if (c[0] === 'local.get') { k += `(get ${c[1]}@${ver.get(c[1]) || 0})`; return }
      k += '('
      for (const x of c) vis(x)
      k += ')'
    }
    vis(n)
    return k
  }
  const sum = (n, s, terms) => {
    const op = n[0]
    if (op === 'i32.const') return
    if (op === 'i32.add' || op === 'i32.sub') { sum(n[1], s, terms); sum(n[2], op === 'i32.add' ? s : -s, terms); return }
    const c = getConst(n[2])?.value, c1 = getConst(n[1])?.value
    if (op === 'i32.shl' && c != null) { sum(n[1], Math.imul(s, 1 << (c & 31)), terms); return }
    if (op === 'i32.mul' && (c != null || c1 != null)) { sum(c != null ? n[1] : n[2], Math.imul(s, c != null ? c : c1), terms); return }
    terms.push([n, s])
  }
  const tree = (n) => {
    const terms = []
    sum(n, 1, terms)
    let w = Math.max(1, terms.length - 1), lea = false
    const plus = terms.some(([, s]) => s > 0)
    for (const [leaf, s] of terms) {
      // a shift or product by a variable is a term of its own: one instruction over its operands
      if (LSR_ARITH.has(leaf[0])) { w++; for (let i = 1; i < leaf.length; i++) w += go(leaf[i]) }
      else w += go(leaf)
      if (s === 1 || (s === -1 && plus)) continue
      if ((s === 2 || s === 4 || s === 8) && !lea) { lea = true; continue }
      w++
    }
    return w
  }
  const go = (n) => {
    if (!Array.isArray(n)) return 0
    const op = n[0]
    if (op === 'local.set' || op === 'local.tee') {
      let w = 0
      for (let i = 2; i < n.length; i++) w += go(n[i])
      ver.set(n[1], (ver.get(n[1]) || 0) + 1)
      return w
    }
    if (LSR_ARITH.has(op)) {
      const k = keyOf(n)
      if (k != null) { if (seen.has(k)) return 0; seen.add(k) }
      return tree(n)
    }
    // an arm, a block or an inner loop body computes values no later statement may share
    const region = op === 'then' || op === 'else' || op === 'block' || op === 'loop'
    const outer = seen
    if (region) seen = new Set(outer)
    let w = LSR_FREE.has(op) || op === 'i32.const' ? 0 : 1
    for (let i = 1; i < n.length; i++) w += go(n[i])
    if (region) seen = outer
    return w
  }
  let w = 0
  for (const n of list) w += go(n)
  return w
}
const LSR_GPR = 10   // x64: general registers V8 leaves a wasm loop beside its memory base and instance
const LSR_TRIPS = 4  // iterations a loop is assumed to run per entry, over which its preheader's work spreads
/** Integer values an iteration needs on entry: read before any write in the loop body. Past
 *  the register file each costs a reload. */
const lsrPressure = (loop, types) => {
  const seen = new Set()
  let live = 0
  const go = (n) => {
    if (!Array.isArray(n)) return
    const op = n[0]
    if (op === 'local.get') {
      if (!seen.has(n[1])) { seen.add(n[1]); const t = types.get(n[1]); if (t === 'i32' || t === 'i64') live++ }
      return
    }
    if (op === 'local.set' || op === 'local.tee') { for (let i = 2; i < n.length; i++) go(n[i]); seen.add(n[1]); return }
    for (let i = 1; i < n.length; i++) go(n[i])
  }
  go(loop)
  return live
}
/** Locals of `names` read at the loop's exit before a write: the statements after it at every
 *  level, and an enclosing loop's whole body (its back edge). A write kills only later
 *  reads of its own statement list, so one an early exit skips never hides a read. */
const lsrLiveOut = (chain, names) => {
  const live = new Set()
  const scan = (n, kills) => {
    if (!Array.isArray(n)) return
    const op = n[0]
    if (op === 'local.get') { if (names.has(n[1]) && !kills.has(n[1])) live.add(n[1]); return }
    if (op === 'local.set' || op === 'local.tee') { for (let i = 2; i < n.length; i++) scan(n[i], kills); kills.add(n[1]); return }
    if (op === 'if') {
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (Array.isArray(c) && (c[0] === 'then' || c[0] === 'else')) scan(c, new Set(kills)); else scan(c, kills)
      }
      return
    }
    if (op === 'block' || op === 'loop' || op === 'then' || op === 'else') { const k = new Set(kills); for (let i = 1; i < n.length; i++) scan(n[i], k); return }
    for (let i = 1; i < n.length; i++) scan(n[i], kills)
  }
  // (once every name reads live, the rest of the function cannot add one)
  for (let d = chain.length - 1; d >= 0 && live.size < names.size; d--) {
    const [parent, idx] = chain[d]
    const kills = new Set()
    for (let i = idx + 1; i < parent.length && live.size < names.size; i++) scan(parent[i], kills)
    if (parent[0] === 'loop') for (let i = 1; i < parent.length && live.size < names.size; i++) scan(parent[i], new Set())
  }
  return live
}

const lsr = (ast) => {
  const immut = new Set()
  for (const g of ast) {
    if (!Array.isArray(g)) continue
    if (g[0] === 'global' && typeof g[1] === 'string' && !g.some(c => Array.isArray(c) && c[0] === 'mut')) immut.add(g[1])
    if (g[0] === 'import') { const d = g[g.length - 1]; if (Array.isArray(d) && d[0] === 'global' && typeof d[1] === 'string' && !d.some(c => Array.isArray(c) && c[0] === 'mut')) immut.add(d[1]) }
  }
  for (const fn of funcsOf(ast)) lsrFunc(fn, immut)
  return ast
}

function lsrFunc(fn, immut) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return
  const start = findBodyStart(fn)
  const types = new Map()
  for (let i = 1; i < start; i++) {
    const d = fn[i]
    if (!Array.isArray(d) || (d[0] !== 'param' && d[0] !== 'local')) continue
    // positional declarations: references are indices a new local could shift
    if (typeof d[1] !== 'string' || d[1][0] !== '$') return
    types.set(d[1], d[2])
  }
  const refs = new Map()
  let hasLoop = false
  const census = (n) => {
    if (!Array.isArray(n)) return
    const c = (refs.get(n) || 0) + 1
    refs.set(n, c)
    if (c > 1) return
    if (n[0] === 'loop') hasLoop = true
    for (let i = 1; i < n.length; i++) census(n[i])
  }
  census(fn)
  if (!hasLoop || hasFlatCode(fn)) return
  const fresh = (prefix) => {
    let k = 0
    while (types.has(`$__${prefix}${k}`)) k++
    const name = `$__${prefix}${k}`
    types.set(name, 'i32')
    return name
  }
  const declared = new Set(), touched = new Set()
  // what this pass placed before a loop, for the loops around it: pointer starts (addresses to
  // an enclosing loop) and steps or offsets (computed once where an enclosing loop never changes them)
  const inits = new Set(), offsets = new Set()
  const chain = []
  const visitLists = (n) => {
    const list = n === fn || LSR_LIST.has(n[0])
    const from = n === fn ? start : list ? seqStart(n) : 1
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (!Array.isArray(c) || refs.get(c) > 1) continue
      chain.push([n, i])
      visitLists(c)
      if (c[0] === 'loop' && list && i >= from) {
        const pre = lsrLoop(c, chain, { types, refs, immut, fresh, declared, touched, inits, offsets })
        if (pre.length) { n.splice(i, 0, ...pre); i += pre.length; chain[chain.length - 1][1] = i }
      }
      chain.pop()
    }
  }
  visitLists(fn)
  if (!declared.size) return
  fn.splice(start, 0, ...[...declared].map(name => ['local', name, 'i32']))
  lsrSweep(fn, touched)
}

/** Remove the writes of `cand` locals nothing reads: a read inside the value of a discardable
 *  set of the same local is that set's own (an induction variable's step). */
function lsrSweep(fn, cand) {
  for (let round = 0; round < 8 && cand.size; round++) {
    const reads = new Map(), own = []
    const count = (n) => {
      if (!Array.isArray(n)) return
      const op = n[0]
      if (op === 'local.get') { if (!own.includes(n[1])) reads.set(n[1], (reads.get(n[1]) || 0) + 1); return }
      // (only a candidate's own reads matter: no other local's set is tested)
      const self = op === 'local.set' && n.length === 3 && cand.has(n[1]) && isDiscardable(n[2])
      if (self) own.push(n[1])
      for (let i = 1; i < n.length; i++) count(n[i])
      if (self) own.pop()
    }
    count(fn)
    const dead = new Set([...cand].filter(x => !reads.get(x)))
    if (!dead.size) return
    cand = new Set()
    const strip = (n) => {
      for (let i = 1; i < n.length; i++) {
        let c = n[i]
        if (!Array.isArray(c)) continue
        strip(c)
        if ((c[0] === 'local.set' || c[0] === 'local.tee') && dead.has(c[1]) && c.length === 3) {
          const v = c[2]
          walk(v, m => { if (Array.isArray(m) && m[0] === 'local.get') cand.add(m[1]) })
          if (c[0] === 'local.tee') n[i] = v
          else if (isDiscardable(v)) { n.splice(i, 1); i-- }
          else n[i] = ['drop', v]
        }
      }
    }
    strip(fn)
  }
}

function lsrLoop(L, chain, state) {
  const { types, refs, immut, fresh, declared, touched, inits, offsets } = state
  if (L.some(c => Array.isArray(c) && (c[0] === 'result' || c[0] === 'param' || c[0] === 'type'))) return []
  // ---- census: what the loop writes, and whether it can be reasoned about
  const writes = new Map(), nestedW = new Set(), globalSets = new Set()
  let calls = false, bad = false, addressed = false, placed = false
  const scan = (n, nested) => {
    if (bad || !Array.isArray(n)) return
    if (n !== L && refs.get(n) > 1) { bad = true; return }
    const op = n[0]
    if (LSR_BAIL.has(op)) { bad = true; return }
    if (!nested && lsrMemOp(op)) addressed = true
    if (inits.has(n) || offsets.has(n)) placed = true
    if (op === 'local.set' || op === 'local.tee' || op === 'local.get') {
      if (!types.has(n[1])) { bad = true; return }
      if (op !== 'local.get') {
        if (!writes.has(n[1])) writes.set(n[1], [])
        writes.get(n[1]).push(n)
        if (nested) nestedW.add(n[1])
      }
    } else if (op === 'global.set') globalSets.add(n[1])
    else if (LSR_CALL.has(op)) calls = true
    const inner = nested || (op === 'loop' && n !== L)
    for (let i = 1; i < n.length; i++) scan(n[i], inner)
  }
  scan(L, false)
  if (bad) return []
  const inv = (n) => {
    if (!Array.isArray(n)) return false
    const op = n[0]
    if (typeof op !== 'string') return false
    if (op.endsWith('.const')) return true
    if (op === 'local.get') return !writes.has(n[1])
    if (op === 'global.get') return immut.has(n[1]) || (!globalSets.has(n[1]) && !calls)
    if (!licmPure(op)) return false
    for (let i = 1; i < n.length; i++) if (Array.isArray(n[i]) && !inv(n[i])) return false
    return true
  }

  // ---- induction variables
  const ivs = new Map()   // name → Map(write node → {sign, at, aff})
  for (const [x, ws] of writes) {
    if (types.get(x) !== 'i32' || nestedW.has(x)) continue
    const steps = new Map()
    for (const w of ws) { const s = lsrStep(w, x, inv); if (!s) break; steps.set(w, s) }
    if (steps.size === ws.length) ivs.set(x, steps)
  }
  // nothing to reduce (an address needs a variable) and nothing an inner loop placed to lift
  if (!placed && (!addressed || !ivs.size)) return []

  // ---- the walk: every value a local holds, as an affine form of the variables' current values
  const ivAff = (x) => affT('v:' + x, ['local.get', x])
  const envNew = () => ({ m: new Map(), d: new Set(), dead: false })
  const envCopy = (e) => ({ m: new Map(e.m), d: new Set(e.d), dead: e.dead })
  const envJoin = (list) => {
    const live = list.filter(e => !e.dead)
    if (!live.length) return { m: new Map(), d: new Set(), dead: true }
    const m = new Map(live[0].m), d = new Set(live[0].d)
    for (let i = 1; i < live.length; i++) {
      for (const [x, a] of m) if (!affEq(live[i].m.get(x), a)) m.delete(x)
      for (const x of d) if (!live[i].d.has(x)) d.delete(x)
    }
    return { m, d, dead: false }
  }
  const envSet = (e, f) => { e.m = f.m; e.d = f.d; e.dead = f.dead }
  const writtenIn = (n, out = new Set()) => {
    walk(n, c => { if (Array.isArray(c) && (c[0] === 'local.set' || c[0] === 'local.tee')) out.add(c[1]) })
    return out
  }

  const sites = [], ivWrites = [], carried = new Set(), own = [], lifts = []
  const frames = [{ label: lsrLabel(L) }]
  let seq = 0, depth = 0, stmt = null
  const target = (label) => {
    if (typeof label === 'string' && label[0] === '$') {
      for (let i = frames.length - 1; i >= 0; i--) if (frames[i].label === label) return frames[i]
      return null
    }
    const d = +label
    return Number.isInteger(d) && d >= 0 && d < frames.length ? frames[frames.length - 1 - d] : null
  }
  const runList = (list, from, env) => {
    const outer = stmt
    for (let i = from; i < list.length && !env.dead; i++) { stmt = { list, index: i }; ev(list[i], env) }
    stmt = outer
  }
  // copies set on the straight path into the loop (`x = y`, neither written since nor in the
  // loop) hold one value: one invariant term. The path runs back through enclosing blocks and
  // arms, never past an enclosing loop's header.
  const alias = new Map()
  {
    const killed = new Set()
    for (let d = chain.length - 1; d >= 0; d--) {
      const [parent, idx] = chain[d]
      for (let i = idx - 1; i >= 1; i--) {
        const st = parent[i]
        if (!Array.isArray(st)) continue
        if (st[0] === 'local.set' && st.length === 3 && Array.isArray(st[2]) && st[2][0] === 'local.get' && types.get(st[1]) === 'i32') {
          const y = st[2][1]
          // (a copy of a local into itself names no other value: it would alias the local to itself)
          if (y !== st[1] && !killed.has(st[1]) && !killed.has(y) && !writes.has(st[1]) && !writes.has(y) && !alias.has(st[1])) alias.set(st[1], y)
        }
        walk(st, c => { if (Array.isArray(c) && (c[0] === 'local.set' || c[0] === 'local.tee')) killed.add(c[1]) })
      }
      if (parent[0] !== 'block' && parent[0] !== 'then' && parent[0] !== 'else' && parent[0] !== 'if') break
    }
  }
  const ev = (n, env) => {
    if (!Array.isArray(n) || env.dead) return null
    seq++
    const op = n[0]
    if (op === 'i32.const') return affC(getConst(n).value)
    if (op === 'local.get') {
      let x = n[1]
      while (alias.has(x)) x = alias.get(x)
      if (ivs.has(x)) return ivAff(x)
      if (!writes.has(x)) return types.get(x) === 'i32' ? affT('l:' + x, ['local.get', x]) : null
      if (!env.d.has(x) && !own.includes(x)) carried.add(x)
      return env.m.get(x) || null
    }
    if (op === 'local.set' || op === 'local.tee') {
      const x = n[1], self = op === 'local.set' && isDiscardable(n[2])
      if (self) own.push(x)
      const s0 = seq, v = ev(n[2], env)
      if (self) own.pop()
      if (env.dead) return null
      const step = ivs.get(x)?.get(n)
      if (step) {
        ivWrites.push({ x, node: n, step, stmt, seq: seq++ })
        // every known value stays in terms of the variable's new value: old = new ∓ s
        for (const [y, a] of env.m) {
          const k = a.t.get('v:' + x)?.k
          if (k) env.m.set(y, affAdd(a, step.aff, -Math.imul(step.sign, k)))
        }
        return op === 'local.tee' ? ivAff(x) : null
      }
      env.d.add(x)
      if (v && types.get(x) === 'i32') env.m.set(x, v); else env.m.delete(x)
      if (op === 'local.set' && depth === 0 && inits.has(n) && v) {
        if (affVars(v)) sites.push({ at: n, ai: 2, aff: v, stmt, s0, s1: seq })
        else lifts.push({ n, aff: v })
      }
      if (op === 'local.set' && depth === 0 && offsets.has(n) && inv(n[2])) lifts.push({ n, list: stmt.list })
      return op === 'local.tee' ? v : null
    }
    if (lsrMemOp(op)) {
      let first = true
      for (let i = 1; i < n.length; i++) {
        if (!Array.isArray(n[i])) continue
        const s0 = seq, v = ev(n[i], env)
        if (env.dead) return null
        if (first && depth === 0 && v && affVars(v)) {
          // a tee of the address keeps its local: the pointer replaces the value it stores
          let at = n, ai = i
          while (Array.isArray(at[ai]) && at[ai][0] === 'local.tee' && at[ai].length === 3) { at = at[ai]; ai = 2 }
          sites.push({ at, ai, aff: v, stmt, s0, s1: seq })
        }
        first = false
      }
      return null
    }
    if (op === 'block') {
      const f = { label: lsrLabel(n), snaps: [] }
      frames.push(f); runList(n, seqStart(n), env); frames.pop()
      envSet(env, envJoin([env, ...f.snaps]))
      return null
    }
    if (op === 'loop') {
      // an inner loop's header joins all of its iterations: nothing it writes is known there
      for (const x of writtenIn(n)) { env.m.delete(x); env.d.delete(x) }
      frames.push({ label: lsrLabel(n) }); depth++
      runList(n, seqStart(n), env)
      depth--; frames.pop()
      return null
    }
    if (op === 'if') {
      let then = null, els = null
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (!Array.isArray(c)) continue
        if (c[0] === 'then') then = c
        else if (c[0] === 'else') els = c
        else if (c[0] !== 'result' && c[0] !== 'param' && c[0] !== 'type') ev(c, env)
      }
      if (env.dead) return null
      const f = { label: lsrLabel(n), snaps: [] }
      frames.push(f)
      const arms = [then, els].map(arm => { const e = envCopy(env); if (arm) runList(arm, 1, e); return e })
      frames.pop()
      envSet(env, envJoin([...arms, ...f.snaps]))
      return null
    }
    if (op === 'br' || op === 'br_if' || op === 'br_table') {
      const labels = []
      for (let i = 1; i < n.length; i++) {
        if (Array.isArray(n[i])) { ev(n[i], env); if (env.dead) return null }
        else labels.push(n[i])
      }
      for (const l of labels) { const f = target(l); if (f?.snaps) f.snaps.push(envCopy(env)) }
      if (op !== 'br_if') env.dead = true
      return null
    }
    const vals = []
    for (let i = 1; i < n.length; i++) if (Array.isArray(n[i])) { vals.push(ev(n[i], env)); if (env.dead) return null }
    if (LSR_EXIT.has(op)) { env.dead = true; return null }
    if (vals.length === 2 && vals[0] && vals[1]) {
      const [a, b] = vals
      if (op === 'i32.add') return affAdd(a, b)
      if (op === 'i32.sub') return affAdd(a, b, -1)
      if (op === 'i32.mul' && !b.t.size) return affScale(a, b.c)
      if (op === 'i32.mul' && !a.t.size) return affScale(b, a.c)
      if (op === 'i32.shl' && !b.t.size) return affScale(a, 1 << (b.c & 31))
    }
    return typeof op === 'string' && op.startsWith('i32.') && inv(n) ? affT('e:' + structuralKey(n), n) : null
  }
  for (const [x, steps] of ivs) for (const s of steps.values()) {
    s.aff = ev(s.S, envNew())
    if (!s.aff) ivs.delete(x)
  }
  runList(L, seqStart(L), envNew())
  // what inner loops set before themselves and this loop never changes: computed once, before it
  const lift = () => {
    const out = []
    for (const { n, aff, list } of lifts) {
      if (list) { const i = list.indexOf(n); if (i >= 0) { list.splice(i, 1); out.push(n) } continue }
      const value = lsrBuild(aff)
      if (value[0] === 'local.get' || value[0] === 'i32.const') { n[2] = value; continue }
      const t = fresh('lsrs')
      declared.add(t); touched.add(t)
      const set = ['local.set', t, value]
      offsets.add(set)
      out.push(set)
      n[2] = ['local.get', t]
    }
    return out
  }
  if (!sites.length) return lift()

  // ---- valid sites: no variable write inside, none read before a write its statement advances
  const isIVWrite = (n) => Array.isArray(n) && (n[0] === 'local.set' || n[0] === 'local.tee') && ivs.has(n[1])
  const before = ivWrites.filter(w => !(w.node[0] === 'local.set' && w.stmt.list[w.stmt.index] === w.node))
  const valid = sites.filter(s => {
    let hit = false
    walk(s.at[s.ai], c => { if (isIVWrite(c)) hit = true })
    if (hit) return false
    return !before.some(w => w.stmt.list === s.stmt.list && w.stmt.index === s.stmt.index && s.s1 <= w.seq)
  })
  // the reads and the inner tees each replaced value takes with it
  for (const s of valid) {
    s.reads = new Map(); s.inner = new Set()
    walk(s.at[s.ai], c => {
      if (!Array.isArray(c)) return
      if (c[0] === 'local.get') s.reads.set(c[1], (s.reads.get(c[1]) || 0) + 1)
      else if (c[0] === 'local.tee' || c[0] === 'local.set') s.inner.add(c[1])
    })
  }
  const groups = new Map()
  for (const s of valid) {
    const key = affKey(s.aff)
    if (!groups.has(key)) groups.set(key, { sites: [], est: 0 })
    const g = groups.get(key)
    g.sites.push(s)
    walk(s.at[s.ai], c => { if (Array.isArray(c) && !LSR_FREE.has(c[0])) g.est++ })
  }
  if (!groups.size) return lift()

  // ---- liveness facts the rewrite relies on: a temporary is private to one iteration
  const readsInL = new Map()
  walk(L, c => { if (Array.isArray(c) && c[0] === 'local.get') readsInL.set(c[1], (readsInL.get(c[1]) || 0) + 1) })
  const liveOut = lsrLiveOut(chain, new Set(writes.keys()))
  const privateTemp = (x) => !carried.has(x) && !liveOut.has(x) && !ivs.has(x)
  // a local whose writes go once nothing reads it: no value of it outlives an iteration
  const mayDie = (x) => writes.has(x) && !liveOut.has(x) && !carried.has(x)

  // ---- the objective: instructions an iteration executes, the reloads of integer values the
  // loop needs past the register file (a spilled value is reloaded at each use and stored at
  // each write: two per register; V8 keeps no general register across a call, so a loop that
  // calls has none to spare), and the preheader's work spread over LSR_TRIPS iterations
  const budget = calls ? 0 : LSR_GPR
  const objective = (pre = []) => lsrWork(L.slice(1)) + 2 * Math.max(0, lsrPressure(L, types) - budget) + lsrWork(pre) / LSR_TRIPS

  // ---- trial rewrites, undone unless kept
  const log = []
  const put = (o, i, v) => { const old = o[i]; o[i] = v; log.push(() => { o[i] = old }) }
  const undo = () => { while (log.length) log.pop()() }
  const names = new Map()   // group key → pointer name, value key → temporary name
  const nameOf = (key) => {
    if (!names.has(key)) names.set(key, fresh(key[0] === 'g' ? 'lsr' : 'lsrs'))
    return names.get(key)
  }
  const apply = (chosen) => {
    // sites whose inner tees no read outlives
    let live = chosen.map(g => ({ g, sites: g.sites }))
    for (;;) {
      const gone = new Map()
      for (const { sites } of live) for (const s of sites) for (const [x, c] of s.reads) gone.set(x, (gone.get(x) || 0) + c)
      let changed = false
      for (const l of live) {
        const keep = l.sites.filter(s => [...s.inner].every(x => privateTemp(x) && readsInL.get(x) === (gone.get(x) || 0)))
        if (keep.length !== l.sites.length) { l.sites = keep; changed = true }
      }
      live = live.filter(l => l.sites.length)
      if (!changed) break
    }
    const pre = [], used = new Set(), temps = new Map(), made = []
    // an invariant step: a literal, a local the loop never writes, or a temporary set before the loop
    const valueOf = (a) => {
      if (!a.t.size) return makeConst('i32', a.c)
      if (a.c === 0 && a.t.size === 1) for (const [key, e] of a.t) if (e.k === 1 && key[0] === 'l') return clone(e.n)
      const k = 's' + affKey(a) + '#' + a.c
      if (!temps.has(k)) {
        const t = nameOf(k), set = ['local.set', t, lsrBuild(a)]
        temps.set(k, t); used.add(t); offsets.add(set); pre.unshift(set)
      }
      return ['local.get', temps.get(k)]
    }
    // simpler starts first: a later one may be an earlier pointer plus an invariant difference
    live.sort((x, y) => x.sites[0].aff.t.size - y.sites[0].aff.t.size)
    for (const { g, sites } of live) {
      // the pointer holds the most frequent constant: the other sites add their difference
      const freq = new Map()
      for (const s of sites) freq.set(s.aff.c, (freq.get(s.aff.c) || 0) + 1)
      let c0 = sites[0].aff.c
      for (const [c, k] of freq) if (k > freq.get(c0) || (k === freq.get(c0) && Math.abs(c) < Math.abs(c0))) c0 = c
      const p = nameOf('g' + g.key), base = { c: c0, t: sites[0].aff.t }
      used.add(p)
      let start = lsrBuild(base), work = lsrWork([start])
      for (const q of made) {
        const diff = affAdd(base, q.base, -1)
        if (affVars(diff)) continue
        const via = diff.t.size || diff.c ? ['i32.add', ['local.get', q.p], lsrBuild(diff)] : ['local.get', q.p]
        const w = lsrWork([via])
        if (w < work) { start = via; work = w }
      }
      const init = ['local.set', p, start]
      inits.add(init)
      pre.push(init)
      for (const s of sites) {
        const d = (s.aff.c - c0) | 0
        put(s.at, s.ai, d ? ['i32.add', ['local.get', p], makeConst('i32', d)] : ['local.get', p])
      }
      made.push({ p, base })
    }
    // an advance beside every write of a variable; a step that costs work is computed once
    const at = new Map()   // list → Map(index → statements)
    const place = (list, index, items) => {
      if (!at.has(list)) at.set(list, new Map())
      const m = at.get(list)
      m.set(index, [...(m.get(index) || []), ...items])
    }
    const advanced = [], dropped = new Set()
    for (const w of ivWrites) {
      const bumps = []
      for (const { p, base } of made) {
        const k = base.t.get('v:' + w.x)?.k
        if (!k) continue
        const by = affScale(w.step.aff, k)
        const neg = w.step.sign < 0 && by.t.size
        const step = valueOf(neg || w.step.sign > 0 ? by : affScale(by, -1))
        bumps.push(['local.set', p, [neg ? 'i32.sub' : 'i32.add', ['local.get', p], step]])
      }
      if (!bumps.length) continue
      advanced.push(w)
      const after = w.node[0] === 'local.set' && w.stmt.list[w.stmt.index] === w.node
      place(w.stmt.list, w.stmt.index + (after ? 1 : 0), bumps)
    }
    for (const [list, m] of at) for (const index of [...m.keys()].sort((a, b) => b - a)) {
      const items = m.get(index)
      list.splice(index, 0, ...items)
      log.push(() => list.splice(index, items.length))
    }
    // the temporaries the replaced values carried, and a variable only its own step reads
    for (let round = 0; round < 8; round++) {
      const reads = new Map(), ownR = []
      const count = (n) => {
        if (!Array.isArray(n)) return
        const op = n[0]
        if (op === 'local.get') { if (!ownR.includes(n[1])) reads.set(n[1], (reads.get(n[1]) || 0) + 1); return }
        const self = op === 'local.set' && n.length === 3 && mayDie(n[1]) && isDiscardable(n[2])
        if (self) ownR.push(n[1])
        for (let i = 1; i < n.length; i++) count(n[i])
        if (self) ownR.pop()
      }
      count(L)
      const dead = new Set()
      for (const x of writes.keys()) if (!reads.get(x) && mayDie(x)) dead.add(x)
      let changed = false
      const strip = (n) => {
        for (let i = 1; i < n.length; i++) {
          const c = n[i]
          if (!Array.isArray(c)) continue
          strip(c)
          if ((c[0] === 'local.set' || c[0] === 'local.tee') && c.length === 3 && dead.has(c[1])) {
            const v = c[2]
            changed = true
            dropped.add(c)
            if (c[0] === 'local.tee') put(n, i, v)
            else if (isDiscardable(v)) { n.splice(i, 1); const j = i; log.push(() => n.splice(j, 0, c)); i-- }
            else put(n, i, ['drop', v])
          }
        }
      }
      strip(L)
      if (!changed) break
    }
    // a surviving variable's step that costs work is computed once, before the loop
    for (const w of advanced) {
      const S = w.step.S
      if (!dropped.has(w.node) && Array.isArray(S) && S[0] !== 'i32.const' && S[0] !== 'local.get')
        put(w.node[2], w.node[2][1] === S ? 1 : 2, valueOf(w.step.aff))
    }
    return { pre, used, cost: objective(pre), made }
  }
  const trial = (chosen) => { const r = apply(chosen); undo(); return r.made.length ? r.cost : Infinity }

  // ---- selection. Groups sharing a temporary stand or fall together (one replaced without the
  // other leaves the temporary alive): choose among such clusters, exhaustively while few,
  // then drop each pointer the loop does not pay more without.
  for (const [key, g] of groups) g.key = key
  const list = [...groups.values()].sort((a, b) => b.est - a.est).slice(0, LSR_MAX_PTRS)
  const root = new Map(list.map(g => [g, g]))
  const find = (g) => root.get(g) === g ? g : find(root.get(g))
  const touches = (g) => { const s = new Set(); for (const t of g.sites) { for (const x of t.inner) s.add(x); for (const x of t.reads.keys()) s.add(x) } return s }
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const a = touches(list[i])
    if (list[j].sites.some(t => [...t.inner].some(x => a.has(x)) || [...t.reads.keys()].some(x => list[i].sites.some(u => u.inner.has(x)))))
      root.set(find(list[j]), find(list[i]))
  }
  const clusters = [...new Set(list.map(find))].map(r => list.filter(g => find(g) === r))
  const base = objective()
  let best = { chosen: [], cost: base }
  if (clusters.length <= 6) {
    for (let mask = 1; mask < 1 << clusters.length; mask++) {
      const chosen = clusters.filter((_, i) => mask & (1 << i)).flat(), cost = trial(chosen)
      if (cost < best.cost) best = { chosen, cost }
    }
  } else {
    // many clusters: add each that lowers the cost, the largest first
    for (const c of clusters) {
      const chosen = [...best.chosen, ...c], cost = trial(chosen)
      if (cost < best.cost) best = { chosen, cost }
    }
  }
  if (!best.chosen.length) return lift()
  for (let i = best.chosen.length - 1; i >= 0 && best.chosen.length > 1; i--) {
    const chosen = best.chosen.filter((_, j) => j !== i), cost = trial(chosen)
    if (cost <= best.cost) best = { chosen, cost }
  }
  const r = apply(best.chosen)
  log.length = 0
  for (const name of r.used) { declared.add(name); touched.add(name) }
  for (const x of ivs.keys()) touched.add(x)
  for (const g of best.chosen) for (const s of g.sites) { for (const x of s.reads.keys()) touched.add(x); for (const x of s.inner) touched.add(x) }
  return [...lift(), ...r.pre]
}

// ==================== MAIN ====================

/**
 * Optimization passes, in the order they run within each round. Each entry is
 * `[optionKey, fn, defaultOn, doc]` — the single source of truth that the
 * dispatch loop, the `OPTS` catalogue, and `normalize` all derive from.
 * Passes that are off by default can bloat output or are expensive — opt-in.
 */
const PASSES = [
  ['stripmut',      stripmut,       true,  'strip mut from never-written globals'],
  ['globals',       globals,        true,  'propagate immutable global constants'],
  ['fold',          fold,           true,  'constant folding'],
  ['identity',      identity,       true,  'remove identity ops (x + 0 → x)'],
  ['peephole',      peephole,       true,  'x-x→0, x&0→0, etc.'],
  ['strength',      strength,       true,  'strength reduction (x * 2 → x << 1)'],
  // ORDER IS LOAD-BEARING through this stretch, so a devirt'd dispatch resolves
  // fully in ONE round (coalesce at round end shares temp slots across arms —
  // any counted locality gate below can never pass on round-2 shapes):
  //   narrow AFTER identity (its label-less block-hoist surfaces the convert
  //   defs narrow gates on) → guardRefine (its string-probe if-fold needs the
  //   narrowed reads) → intguard (needs distinct pre-`merge` guard temps) →
  //   … → seltree (needs collapsed arms, pre-coalesce temps).
  ['narrow',        narrowLocals,   true,  'retype f64 locals written only by exact i32 converts — reads re-box, ToInt32 chains then fold'],
  ['guardRefine',   guardRefine,    false, 'fold NaN-box tag reads under dominating tag guards (jz NaN-box-specific; opt-in)'],
  // unclamp BEFORE intguard: it rewrites select-form checked reads into the
  // if-form rule 5 collapses, and the collapse must land in the SAME round —
  // by round 2, coalesce has shared the guard temps' slots and the counted
  // gates rightly refuse (the round-2-shapes trap).
  ['unclamp',       unclamp,        false, 'select-clamped checked reads → predicted-branch if-form (surviving = unvectorized; speed profile)'],
  ['intguard',      intguard,       true,  'ToInt32 guard select over an exact i32 convert → the raw value'],
  ['bool',          bool,           true,  'simplify zero/nonzero condition operands'],
  ['conditions',    conditions,     false, 'short-circuit condition diamonds → branch chains (once before rounds)'],
  ['branch',        branch,         true,  'simplify constant branches'],
  ['zeroinit',      zeroinit,       true,  'drop local.set of zero when the local provably still holds its spec zero'],
  ['ifset',         ifset,          false, 'one-armed conditional update \u2192 branchless select \u2014 unconditional-update trade (speed profile)'],
  ['propagate',     propagate,      true,  'forward-propagate single-use locals & tiny consts (never inflates)'],
  ['merge',         mergeLocals,    true,  'merge alias locals written once by the same set(tee) value'],
  ['deadset',       deadset,        true,  'drop const local.set overwritten on every path before any read (ONCE pre-rounds: coalesced slots would alias liveness)'],
  ['valueNumber',   valueNumber,    false, 'one computation per value through locals, across chains named apart (ONCE pre-rounds; `pure` vouches for callees)'],
  ['lazySelect',    lazySelect,     false, 'defer costly pure local initializers to exclusive value arms (speed-for-size; once before rounds)'],
  ['schedule',      schedule,       false, 'order straight-line statements by the work depending on them, so long independent work overlaps (ONCE pre-rounds)'],
  // default OFF: on a PREDICTABLE index stream the br_table hits (~1 cycle) and
  // the tree still pays every arm — a regression; on unpredictable streams the
  // tree wins the mispredict back. A static compiler can't know the stream —
  // profiles opt in where dispatch-heavy code is the target.
  // default OFF like seltree, its dual; ON in the speed profile. Measured on
  // the vm interpreter bench (M4, patterned op stream): with FAT arms (each
  // paying the f64 checked-read detour) the chain predicted nearly free and
  // the table ran 2.3% slower — but once the block-form cluster collapse
  // leaned the arms to raw i32 (5.7.2), the chain's compare ladder became the
  // cost and the table won it back +6.3%. Arm weight decides; the speed
  // profile assumes collapsed arms.
  ['chainTable',    chainTable,     false, 'dense same-scrutinee if/else-if chain → br_table (the C switch lowering)'],
  ['seltree',       seltree,        false, 'small dense br_table of cheap pure arms → branchless select tree'],
  ['unroll2',       unroll2,        false, 'large branch-heavy scalar loop → exact ×2 partial unroll (speed profile)'],
  ['macro',         inlineMacro,    true,  'expand single-expression functions at call sites (positional, zero wrapper)'],
  ['spec',          specializeParams, true, 'drop parameters every call site passes the same constant'],
  ['devirt',        devirt,         false, 'call_indirect with a constant or known closure-const index → direct/guarded calls — grows bytes for speed'],
  ['dedupe',        dedupe,         true,  'eliminate duplicate functions (before inlineOnce dissolves identical single-caller helpers)'],
  ['inlineOnce',    inlineOnce,     true,  'inline single-call functions into their lone caller (never duplicates)'],
  ['inline',        inline,         false, 'inline tiny functions — can duplicate bodies'],
  ['inlineWrappers', inlineWrappers, false, 'inline a callee into single-call wrapper functions (trampolines, thin dispatch heads) — grows bytes for speed'],
  ['licm',          licm,           false, 'hoist loop-invariant pure arithmetic out of loops — adds locals (speed-for-size); runs once after rounds'],
  ['lsr',           lsr,            false, 'loop strength reduction: an address affine in a counter becomes a pointer advanced with it; adds locals (speed-for-size), runs once after rounds'],
  ['offset',        offset,         true,  'fold add+const into load/store offset'],
  ['cse',           cse,            true,  'reuse repeated pure subexpressions via a tee\'d local — runs once after rounds (byte-profit gated)'],
  ['unbranch',      unbranch,       true,  'remove redundant br at end of own block'],
  ['loopify',       loopify,        true,  'collapse block+loop+brif while-idiom into loop+if'],
  ['brif',          brif,           true,  'if-then-br → br_if'],
  ['tailmerge',     tailmerge,      true,  'share byte-identical early-exit epilogues via block + br_if'],
  ['rettail',       rettail,        true,  'elide a function-tail return once epilogues are merged'],
  ['foldarms',      foldarms,       false, 'merge identical trailing if arms — can add block wrapper'],
  ['deadcode',      deadcode,       true,  'eliminate dead code after unreachable/br/return'],
  ['vacuum',        vacuum,         true,  'remove nops, drop-of-pure, empty branches'],
  ['mergeBlocks',   mergeBlocks,    true,  'unwrap `(block $L …)` whose label is never targeted'],
  ['coalesce',      coalesceLocals, true,  'share local slots between same-type non-overlapping locals'],
  ['locals',        localReuse,     true,  'remove unused locals'],
  ['poolConstants', poolConstants, false, 'pool repeated scalar constants after folding (once after rounds)'],
  ['sortLocals',    sortLocals,     true,  'order local declarations for the encoding: hot indices one byte, one locals-vector entry per type — runs once after rounds'],
  ['outline',       outline,        true,  'extract repeated pure expressions into shared helper functions'],
  ['dedupTypes',    dedupTypes,     true,  'merge identical type definitions'],
  ['packData',      packData,       true,  'trim trailing zeros, merge adjacent data segments'],
  ['reorder',       reorder,        false, 'put hot functions first — no AST reduction'],
  ['treeshake',     treeshake,      true,  'remove unused funcs/globals/types/tables'],
  ['minifyImports', minifyImports,  false, 'shorten import names — enable only when you control the host'],
]

/** Option name → default-on map — the public catalogue of passes. */
const OPTS = Object.fromEntries(PASSES.map(p => [p[0], p[2]]))

/**
 * Named presets bundling pass overrides for a goal beyond "default size",
 * layered under the caller's own opts (an explicit key always wins over the
 * profile — same override rule as `pin`). Never consulted by `optimize(ast)`/
 * `optimize(ast, true)`: profiles are opt-in, so default behavior is unchanged.
 *
 * `speed` — keep repeated pure expressions inline instead of sharing them
 * behind an extra dispatch: `outline` (default ON) extracts a repeated pure
 * expression across function boundaries into a shared helper — a size win
 * that costs a `call` at every occurrence; `tailmerge`/`rettail` (default ON)
 * similarly share byte-identical early-exit epilogues behind a `block`+`br_if`.
 * Turning the three off keeps every occurrence inline: more bytes, no shared-
 * code dispatch on the hot path. Measured on a helper-call-dispatch-heavy
 * self-hosted-compiler wasm module (22-case corpus, jz compiling itself):
 * geomean compile-time ratio 1.43x → 1.32x (≈8% faster) for ≈19% more bytes —
 * `outline:false` alone captures ~99% of that; `tailmerge`/`rettail:false`
 * add negligible bytes but let one more corpus case compile without OOMing
 * (fewer surviving shared-epilogue jump targets keeping otherwise-dead code
 * reachable). `licm`/`devirt` were measured too and did NOT make the cut:
 * `licm` regressed this workload (its hoisted-invariant locals cost more at
 * this loop trip count than they save); `devirt` found zero candidates on
 * this codebase's call_indirect shape (a no-op, not a loss). Not a claim
 * about every workload — a profile the caller opts into, not a default.
 */
const PROFILES = {
  speed: Object.freeze({ outline: false, tailmerge: false, rettail: false, ifset: true, seltree: true, unclamp: true, chainTable: true, unroll2: true, lazySelect: true }),
}

/**
 * Normalize options to a { passName: bool } map. An explicit object is kept
 * as-is (preserving `log`/`verbose`), with any unmentioned pass filled to its
 * default; `true` selects the defaults; a string selects only the named
 * passes (or all of them via `'all'`) — or, alone, a named profile (`'speed'`).
 * `{ profile: 'speed' }` selects the same preset in object form, overridable
 * per-pass like any other opts key.
 *
 * @param {boolean|string|Object} opts
 * @returns {Object}
 */
const normalize = (opts) => {
  if (opts === false) return {}
  // A lone recognized profile name ('speed') is not a pass-selector string —
  // no pass is ever named after a profile, so this can never shadow one.
  if (typeof opts === 'string' && PROFILES[opts.trim()]) opts = { profile: opts.trim() }
  if (opts !== true && typeof opts !== 'string') {
    const m = { ...(opts.profile != null ? PROFILES[opts.profile] : null), ...opts }
    for (const p of PASSES) if (m[p[0]] === undefined) m[p[0]] = p[2]
    return m
  }
  const set = typeof opts === 'string' ? new Set(opts.split(/\s+/).filter(Boolean)) : null
  const m = {}
  for (const p of PASSES) m[p[0]] = set ? (set.has('all') || set.has(p[0])) : p[2]
  return m
}

/**
 * Optimize AST.
 *
 * @param {Array|string} ast - AST or WAT source
 * @param {boolean|string|Object} [opts=true] - Optimization options
 * @returns {Array} Optimized AST
 *
 * @example
 * optimize(ast)                      // all optimizations
 * optimize(ast, 'treeshake')         // only treeshake
 * optimize(ast, { fold: true })      // explicit
 */
/**
 * Could the round loop grow the binary on this module? Its only
 * size-*increasing* passes are `inlineOnce`/`inline`: splicing a callee body plus its `block`/param-setup
 * wrapper can exceed the `call` it removes. Every other pass strictly shrinks or
 * holds. So if no function is even a candidate (called exactly once, not pinned
 * by export/start/elem/ref.func, not its own exporter), nothing can inflate and
 * the size guard is dead weight. Cheap over-approximation of inlineOnce's own
 * gating — a false positive only costs the guarded path (correct, just slower).
 */
const mayInline = (ast) => {
  if (!Array.isArray(ast)) return false
  const callRefs = new Map(), pinned = new Set(), other = new Set()
  const scan = (n) => {
    if (!Array.isArray(n)) return
    const op = n[0]
    if (op === 'call' && typeof n[1] === 'string') callRefs.set(n[1], (callRefs.get(n[1]) || 0) + 1)
    else if (op === 'return_call' && typeof n[1] === 'string') other.add(n[1])
    else if (op === 'ref.func' && typeof n[1] === 'string') pinned.add(n[1])
    else if (op === 'export' && Array.isArray(n[2]) && n[2][0] === 'func' && typeof n[2][1] === 'string') pinned.add(n[2][1])
    else if (op === 'start' && typeof n[1] === 'string') pinned.add(n[1])
    else if (op === 'elem') for (const c of n) if (typeof c === 'string' && c[0] === '$') pinned.add(c)
    for (let i = 1; i < n.length; i++) scan(n[i])
  }
  scan(ast)
  for (const n of ast) {
    if (!Array.isArray(n) || n[0] !== 'func' || typeof n[1] !== 'string') continue
    const name = n[1]
    if (callRefs.get(name) !== 1 || pinned.has(name) || other.has(name)) continue
    if (n.some(c => Array.isArray(c) && c[0] === 'export')) continue // self-exporting func
    return true
  }
  return false
}

// A `__start` whose body DCE emptied down to nothing — plus its `(start)`
// directive — is pure noise: the directive invokes a no-op. jz's buildStartFn
// only emits `__start` when it has content, so an empty one is always a post-DCE
// artifact (e.g. a top-level `1 + 2;` whose dropped value the dead-code pass
// removed). Drop both. Header nodes (param/result/local/export/type) don't count
// as a body — a function carrying only locals still does nothing.
// Rolling 2×32-bit structural hash for the round-convergence check — compares
// a function to ITSELF across rounds, so no name canonicalization is needed
// (that's hashFunc's job, for dedupe's cross-function grouping). No serialized
// string is built: hashFunc's parts.push/join on every func every round was
// the convergence loop's whole cost (and GC churn) on large modules. A
// collision only marks a changed function clean — it skips further rounds,
// never alters what already-applied passes did (same tolerance the string
// hash documented).
const hashNode = (node) => {
  let h1 = 0x811c9dc5, h2 = 0x1000193
  const mixN = (x) => { h1 = Math.imul(h1 ^ x, 2654435761) >>> 0; h2 = (Math.imul(h2 + x, 1597334677) ^ (h2 >>> 13)) >>> 0 }
  const mixS = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) } mixN(h >>> 0) }
  // Token stream replicates hashFunc(node, EMPTY_MAP) exactly — export nodes
  // skipped, numbers/strings stringified identically, bare-numeric refs after
  // a local op canonicalized to 'L<n>' — so the swap changes only hashing
  // cost, never WHICH funcs a round considers dirty (output stays identical).
  const visit = (v, prevLocalOp) => {
    if (Array.isArray(v)) {
      if (v[0] === 'export') return
      mixN(0x5b)
      for (let i = 0; i < v.length; i++)
        visit(v[i], i === 1 && (v[0] === 'local.get' || v[0] === 'local.set' || v[0] === 'local.tee'))
      mixN(0x7c)
      return
    }
    if (typeof v === 'string') mixS(prevLocalOp && v !== '' && !isNaN(v) ? 'L' + +v : v)
    else if (typeof v === 'bigint') mixS(v.toString() + 'n')
    else if (typeof v === 'number') mixS(prevLocalOp ? 'L' + v : literalKey(v))
    else if (v === null) mixS('null')
    else if (v === true) mixS('t')
    else if (v === false) mixS('f')
    else mixS(String(v))
  }
  visit(node, false)
  return h1 * 2097152 + (h2 >>> 11)   // 32+21 = 53 bits, exact in a float64
}

// ==================== KEPT FUNCTION WORK ====================

/**
 * A function's way through a run of per-function passes, kept from one optimize() to the next.
 *
 * A caller that optimizes many modules sharing functions (a compiler's runtime, linked into
 * every program) passes `kept`, a Map it holds from call to call, and may name with `keep`
 * the functions worth keeping. What a run of passes makes of a function is a matter of the
 * function's text and of what the run reads of the module: the effects of the functions it
 * calls (CALLFX) and whether the caller vouched for them (`pure`), the constant f64 globals
 * it reads (opts.constF64) and, where the run has `rettail`, which of its callees leave
 * nothing. A function that comes with a text and answers kept before takes a copy of the
 * tree kept for them; any other is run, and kept. The text is compared whole, so a kept tree
 * is what the run would have made: `keptCheck` makes it again on every take and throws where
 * the two differ, which is how a pass that came to read the module some other way would show.
 *
 * `kept` is ignored with the region hooks: a kept tree outlives the region that made it.
 *
 * The store is bounded: past KEPT_LIMIT entries, and half as many made since the last sweep, the
 * ones no function took since that sweep are dropped (a program's one way through a function,
 * kept and never met again), and the ones every module takes stay.
 *
 * @param {Map} store - the caller's: a run and a function's name → its entries; under '' the
 *   counts `[entries, taken, made, sweeps, made since the last sweep]`
 * @param {{ keep?: (name: string) => boolean, keptCheck?: boolean }} opts
 */
const KEPT_LIMIT = 3072, KEPT_TEXTS = 12, KEPT_NEXT = 4
const keeperOf = (store, opts) => {
  let counts = store.get('')
  if (!counts) store.set('', counts = [0, 0, 0, 0, 0])
  // the entries taken or made since the last sweep stay (`at`: the sweep an entry was last used in)
  const sweep = () => {
    const now = counts[3]
    let left = 0
    for (const [key, list] of store) {
      if (key === '') continue
      const used = list.filter(e => e.at === now)
      for (const e of used) e.next = e.next.filter(x => x.at === now)
      if (used.length) { store.set(key, used); left += used.length } else store.delete(key)
    }
    counts[0] = left
    counts[3] = now + 1
    counts[4] = 0
  }
  const keep = typeof opts.keep === 'function' ? opts.keep : null
  // a callee's effects as text, for this call (CALLFX stands over the whole of it)
  const sigs = new Map()
  const fxOf = (name) => {
    let sig = sigs.get(name)
    if (sig === undefined) {
      const e = CALLFX ? CALLFX.get(name) : undefined
      sig = (opts.pure.has(name) ? 'P' : 'p') + (!e ? '' : (e.unknown ? 'U' : 'k') + (e.wMem ? 'W' : 'w') + (e.rMem ? 'R' : 'r') + [...e.wGlob].sort().join(',') + '|' + [...e.rGlob].sort().join(','))
      sigs.set(name, sig)
    }
    return sig
  }
  const poolOf = (name) => { const v = opts.constF64 ? opts.constF64.get(name) : undefined; return v === undefined ? '' : typeof v + ':' + literalKey(v) }
  // the functions a tree calls and the globals it reads, folded or as bare tokens
  const readsOf = (fn) => {
    const calls = new Set(), globals = new Set()
    walkN(fn, (n) => {
      if (!Array.isArray(n)) return
      for (let k = 0; k + 1 < n.length; k++) {
        const x = n[k]
        if (typeof n[k + 1] !== 'string') continue
        if (x === 'call' || x === 'return_call') calls.add(n[k + 1])
        else if (x === 'global.get') globals.add(n[k + 1])
      }
    })
    return { calls: [...calls], globals: [...globals] }
  }
  // an entry of this run whose text `f` is, and whose reads the module answers as when it was made
  const fits = (e, f, id, voids) => {
    if (e.id !== id || !equal(f, e.in)) return false
    for (let i = 0; i < e.calls.length; i++) {
      if (fxOf(e.calls[i]) !== e.fx[i]) return false
      if (e.voids && voids.has(e.calls[i]) !== e.voids[i]) return false
    }
    for (let i = 0; i < e.globals.length; i++) if (poolOf(e.globals[i]) !== e.pool[i]) return false
    return true
  }
  // function node → the entry it last took or made. The entries that followed an entry are tried first: a function
  // goes the same way through the runs and the module passes between them in most modules that link it, so the
  // text is compared once, with the one it is.
  const last = new Map()
  return {
    keeps: (f) => typeof f[1] === 'string' && (keep === null || keep(f[1])),
    /** `f` through the run `id`: the kept tree copied into it, or `apply(f)` and its result kept. Returns the root. */
    through: (f, id, voids, apply) => {
      const was = last.get(f), key = id + '\n' + f[1] + '\n' + f.length
      let e = null, list = store.get(key)
      if (was !== undefined) for (let i = was.next.length - 1; i >= 0 && e === null; i--) if (fits(was.next[i], f, id, voids)) e = was.next[i]
      if (e === null && list !== undefined) for (let i = list.length - 1; i >= 0 && e === null; i--) if (!(was !== undefined && was.next.includes(list[i])) && fits(list[i], f, id, voids)) e = list[i]
      let r = f
      if (e !== null) {
        counts[1]++
        e.at = counts[3]
        if (opts.keptCheck && !equal(apply(clone(f)), e.out)) throw new Error(`[watr kept] ${f[1]} through ${id}: the kept tree is not what the passes make of it here: a pass read the module past its effects, its pool and its void functions`)
        // (copied: the passes after this run write into it)
        const out = clone(e.out)
        f.length = 0
        for (let i = 0; i < out.length; i++) f.push(out[i])
      } else {
        counts[2]++
        // (its text is the tree its last run left, where no module pass wrote into it since: kept once)
        const before = was !== undefined && equal(f, was.out) ? was.out : clone(f), reads = readsOf(before)
        r = apply(f)
        counts[4]++
        if (++counts[0] > KEPT_LIMIT && counts[4] > KEPT_LIMIT >> 1) { sweep(); counts[0]++; list = store.get(key) }
        e = { id, at: counts[3], in: before, out: clone(r), next: [], calls: reads.calls, fx: reads.calls.map(fxOf), voids: voids ? reads.calls.map(c => voids.has(c)) : null,
          globals: reads.globals, pool: reads.globals.map(poolOf) }
        if (list === undefined) store.set(key, list = [])
        else if (list.length >= KEPT_TEXTS) { list.shift(); counts[0]-- }
        list.push(e)
      }
      if (was !== undefined && !was.next.includes(e)) { if (was.next.length >= KEPT_NEXT) was.next.shift(); was.next.push(e) }
      last.set(r, e)
      return r
    },
  }
}

export default function optimize(ast, opts = true) {
  // Standalone passes must not inherit another module's same-named callees.
  // Restore an enclosing optimization when a logging hook invokes us recursively.
  const outer = CALLFX
  try { return optimizeModule(ast, opts) }
  finally { CALLFX = outer }
}

function optimizeModule(ast, opts) {
  CALLFX = null
  if (typeof ast === 'string') ast = parse(ast)   // accept WAT source directly
  const strictGuard = opts === true  // default: zero tolerance for bloat
  opts = normalize(opts)
  // `pin`: caller-supplied function names that inlineOnce/inline must NOT dissolve. Keeps
  // optimizer policy with the CALLER — e.g. jz pins the scalar transcendentals its own
  // auto-vectorizer later rewrites to f64x2 mirrors, so no consumer-specific names live here.
  opts.pin = opts.pin instanceof Set ? opts.pin : new Set(opts.pin || [])
  // `pure`: caller-vouched functions whose calls read and write nothing and cannot trap —
  // value numbering and scheduling move them like arithmetic (jz vouches for its math runtime).
  opts.pure = opts.pure instanceof Set ? opts.pure : new Set(opts.pure || [])

  const log = opts.log ? (msg, delta) => opts.log(msg, delta) : () => {}
  const verbose = opts.verbose || opts.log

  ast = clone(ast)
  CALLFX = computeCallEffects(ast)
  if (opts.conditions) conditions(ast)

  // devirt trades bytes for speed by design (guards + duplicated args), so it
  // runs ONCE after the rounds — its candidate shape (select of two i64 closure
  // constants) only emerges from fold/propagate, and its intended growth must
  // not trip the size-guard into reverting a whole round. A single sweep is
  // complete: every call_indirect is visited; rewritten sites keep the original
  // as the guarded fallback arm.
  // `inline` (multi-caller, size-for-speed) is like `devirt`: it INTENTIONALLY grows
  // the binary, so it must run OUTSIDE the per-round size-revert guard below (which
  // would otherwise undo it). Run it once after the rounds converge, then tidy the
  // (block (local.set $p arg) … body) wrappers it leaves with the same cleanup passes
  // a normal round would. opt-in (speed level); a no-op when no small callee qualifies.
  const runInline = (a) => {
    if (opts.inlineWrappers) {
      // propagate is per-function-local (its whole working set — CNT, known, scopes —
      // is scoped to one funcNode; see propagate's own declaration), so re-running it
      // on a function inlineWrappers didn't touch reproduces exactly nothing: every
      // function reachable here already sat at a propagate fixpoint (the round loop's
      // own post-round `for (const f of dirty) propagate(f)` sweep guarantees that
      // before finish() is ever called). A whole-module propagate(a) is therefore a
      // same-output, pure-cost re-scan of every untouched function — on a module this
      // large (jz×jz: ~6400 funcs) that dwarfs every sibling pass (watopt-mem session
      // profiling: propagate ≈20-40× its neighbours per func, and the scan forces a
      // major GC each time). touched, populated by inlineWrappers itself, is exactly
      // the set whose content actually changed.
      const touched = opts.propagate ? new Set() : null
      a = inlineWrappers(a, { pin: opts.pin, touched })
      if (touched) for (const f of touched) propagate(f)
      if (opts.coalesceLocals) a = coalesceLocals(a)
    }
    if (!opts.inline) return a
    // `inline: 'simd'` → SIMD-helper-only (jz's speed tier, avoids general bloat);
    // `inline: true` / `'all'` → general inlining of tiny functions. Same touched-set
    // narrowing as inlineWrappers above, same soundness argument.
    const touched2 = opts.propagate ? new Set() : null
    a = inline(a, { simdOnly: opts.inline === 'simd', pin: opts.pin, touched: touched2 })
    if (touched2) for (const f of touched2) propagate(f)
    if (opts.mergeBlocks) a = mergeBlocks(a)
    if (opts.vacuum) a = vacuum(a)
    if (opts.coalesceLocals) a = coalesceLocals(a)
    return a
  }
  // parse() returns [comment…, ['module',…]] when top-level trivia precedes the module —
  // whole-module passes key on ast[0] === 'module' and would silently no-op on the wrapper.
  // Run the pipeline on the module node itself and splice it back, so comments survive.
  let wrapper = null, slot = -1
  if (Array.isArray(ast) && ast[0] !== 'module') {
    const i = ast.findIndex(n => Array.isArray(n) && n[0] === 'module')
    if (i >= 0) wrapper = ast, slot = i, ast = ast[i]
  }

  // Strip comment trivia inside the module: parse keeps `;;`/`(;` as string children,
  // which blocks every adjacency-windowed pass (set→get fusion, dead-store pairs).
  // Top-level banner comments survive in the wrapper above.
  walkPostN(ast, n => {
    if (!Array.isArray(n)) return
    for (let i = n.length - 1; i >= 0; i--) {
      const c = n[i]
      if (typeof c === 'string' && (c[0] === ';' || (c[0] === '(' && c[1] === ';'))) n.splice(i, 1)
    }
  })

  // Mandatory NaN-payload canonicalization, ONCE before the rounds: these folds may
  // grow bytes yet must never revert — hoisting keeps the rounds size-monotone, so
  // the guard below can compare entry vs exit without penalizing required folds.
  if (opts.fold) walkPost(ast, nanFoldNode)

  const keeper = opts.kept instanceof Map && !opts.regionExit ? keeperOf(opts.kept, opts) : null

  // Immutable f64 const globals for per-function passes (intguard resolves
  // guard/else consts through the -Os const pool). Refreshed at each round
  // start — stripmut widens the pool; nothing ever makes a global mutable.
  opts.constF64 = constF64Globals(ast)

  // deadset runs ONCE before the rounds: its per-NAME liveness is sound only
  // while locals are un-coalesced — after a round's coalesce shares slots, a
  // "dead" const store to one name could clobber the slot's OTHER user (a
  // real "x"+1 → "x0" miscompile during development). Its target shape (an
  // inliner's zero-inits) is input-borne, so pre-rounds loses nothing.
  //
  // Lazy selection runs before local reuse and before the size-guard snapshot:
  // its bounded growth is an explicit speed trade. Value numbering/scheduling
  // then use the caller's shapes; rounds clean their holders and shared locals.
  //
  // Each of the four reads its function, the effects of the functions it calls and
  // `pure`: with a keeper a function goes through them at once, as through a round's run.
  const early = [['deadset', deadset], ['lazySelect', lazySelect], ['valueNumber', valueNumber], ['schedule', schedule]].filter(s => opts[s[0]])
  if (keeper === null) for (const s of early) s[1](ast, opts)
  else if (early.length) {
    const id = 'early ' + early.map(s => s[0]).join(' '), all = (f) => { for (const s of early) s[1](f, opts); return f }
    for (const f of ast) if (Array.isArray(f) && f[0] === 'func') { if (keeper.keeps(f)) keeper.through(f, id, null, all); else all(f) }
  }

  // licm runs ONCE after the rounds + inline: its invariants only exist after inlining, and a
  // later propagate round would forward a single-use hoist back into the loop, undoing it.
  // devirt must run BEFORE licm: its collector pattern-matches the in-loop closure-const
  // select chain feeding a call_indirect, and licm hoists exactly that chain into a local —
  // hoist first and no call site ever devirtualizes (jz speed tier, closures devirt tests).
  const finish = (a) => {
    a = runInline(a)
    if (opts.unroll2) a = unroll2(a)
    if (opts.devirt) a = devirt(a)
    if (opts.licm) a = licm(a)
    // cse runs ONCE at fixpoint: inside the rounds its tee'd locals block the very
    // collapses (propagate/sink/merge) that would erase the expressions outright,
    // and any net wobble trips the exit guard into unwinding a whole round.
    // After licm (its hoists are invariant terms here), before cse: the pointers' starts share
    // their terms there, and coalescing has not yet made one local hold several temporaries.
    if (opts.lsr) {
      a = lsr(a)
      if (opts.coalesce && !opts.cse) a = coalesceLocals(a)
      if (opts.locals && !opts.cse) a = localReuse(a)
    }
    if (opts.cse) {
      a = cse(a)
      if (opts.coalesce) a = coalesceLocals(a)
      if (opts.locals) a = localReuse(a)
    }
    // Pool after folding/inlining, before outlining prices repeated expressions.
    if (opts.poolConstants) a = poolConstants(a)
    if (opts.outline) a = outline(a)
    // Last: every pass above may declare, drop or renumber a local; the order
    // is read off the final body.
    if (opts.sortLocals) a = sortLocals(a)
    return wrapper ? (wrapper[slot] = a, wrapper) : a
  }

  // Fast path: jz owns this optimizer and feeds it a controlled, type-aware IR.
  // The only round passes that can *grow* the binary are inlineOnce/inline; when no
  // function is an inline candidate (the common case for scalar REPL kernels)
  // nothing can inflate, so we skip watr's per-round `binarySize` re-compile
  // guard — up to four full encodes per call — and iterate to a fixpoint with
  // zero compiles. A round that changes nothing is the natural exit.
  // Per-function convergence: passes that look only inside one function run over a
  // DIRTY set — a function untouched since the previous round is skipped (on a large
  // module the bulk converges in round one, so later rounds cost almost nothing).
  // Module-scoped passes always run; their mutations re-dirty functions through the
  // per-func snapshots.
  const MODULE_SCOPE = new Set(['stripmut', 'globals', 'macro', 'spec', 'inlineOnce',
    'dedupe', 'dedupTypes', 'packData', 'treeshake', 'minifyImports', 'reorder'])
  // (passes that look inside one function and run over every function each round)
  const EVERY = new Set(['guardRefine', 'unbranch', 'rettail'])
  const collectFuncs = () => { const out = []; for (const n of ast) if (Array.isArray(n) && n[0] === 'func') out.push(n); return out }
  let snapshots = new Map()  // let: region-arena Slice 1's regionExit hook rebinds this on relocation (see runRounds)
  let dirty = null // null = everything
  const runRounds = (skipInline, onRoundStart) => {
    // dirty sets make extra rounds nearly free — the cap is a safety net, not a cost
    let prevLen = -1
    for (let round = 0; round < 6; round++) {
      onRoundStart?.()
      // Region-arena Slice 1 (opt-in, additive — jz's region-arena design,
      // .work/region-arena-design.md in the jz repo): a caller MAY supply
      // regionMark()/regionExit(mark, root) hooks to reclaim each round's
      // transient allocation at round end, keeping only what's still reachable
      // from `ast` (plus this loop's own dirty/snapshots bookkeeping, bundled
      // alongside it since both are keyed on func-node identity and must
      // relocate in lockstep with the tree — see regionExit's own contract).
      // Every existing caller leaves opts.regionMark/regionExit undefined, so
      // `?.()` never fires and this is a complete no-op for them.
      const __regionMark = opts.regionMark?.()
      // refresh per round: round 1's stripmut turns never-written (mut f64)
      // const globals immutable, and intguard resolves guards through them.
      // A grown pool unlocks guard collapses in functions no pass dirtied —
      // drop the dirty filter for this round so they are revisited.
      const poolBefore = opts.constF64?.size ?? 0
      opts.constF64 = constF64Globals(ast)
      if (opts.constF64.size > poolBefore) dirty = null
      const funcsNow = collectFuncs()
      const work = dirty ? funcsNow.filter(f => dirty.has(f)) : funcsNow
      // The round's passes in their order, as runs: a pass over the module, or the passes between two
      // such that each look inside one function. A run takes a function through all of its passes
      // before the next function. A pass of that kind reads its function, the options, the effects
      // of the functions it calls (CALLFX), the pool of constant globals (opts.constF64) and, for
      // `rettail`, which functions leave nothing: none of them another function's passes change
      // within a run, so the order across functions is free.
      const through = (steps) => {
        let voids = null, simple = false, id = ''
        for (let si = 0; si < steps.length; si++) {
          if (steps[si][0] === 'rettail') voids = collectVoidFuncs(ast)
          else if (steps[si][0] === 'simplify') simple = true
          // (a kept run is named by its passes, the node rules by the ones that are on)
          if (keeper) id += (si ? ' ' : '') + (steps[si][0] === 'simplify' ? SIMPLIFY.filter(([k]) => opts[k]).map(([k]) => k).join('+') : steps[si][0])
        }
        // a walkPost-shaped pass may rebuild the func ROOT (e.g. vacuum cleaning the body list)
        const apply = (f) => {
          for (let si = 0; si < steps.length; si++) {
            const r = steps[si][0] === 'rettail' ? rettail(f, voids) : steps[si][1](f, opts)
            if (r && r !== f && Array.isArray(r)) f = r
          }
          return f
        }
        for (let wi = 0; wi < work.length; wi++) {
          const f = work[wi], r = keeper && keeper.keeps(f) ? keeper.through(f, id, voids, apply) : apply(f)
          // — write the replacement back and carry the identity forward
          if (r !== f) {
            const i = ast.indexOf(f)
            if (i >= 0) ast[i] = r
            work[wi] = r
            if (dirty?.has(f)) { dirty.delete(f); dirty.add(r) }
            const snap = snapshots.get(f)
            if (snap !== undefined) { snapshots.delete(f); snapshots.set(r, snap) }
          }
        }
        if (simple) for (const n of ast) if (Array.isArray(n) && n[0] !== 'func') simplify(n, opts)
        // Three of a run's passes are every function's each round, not the changed ones' alone: a module pass
        // of this round (an inlining into it) may have left a function they read anew, and the round after
        // would come to it behind its other passes.
        if (dirty && steps.some(s => EVERY.has(s[0]))) {
          const mine = new Set(work)
          for (const f of ast) if (Array.isArray(f) && f[0] === 'func' && !mine.has(f))
            for (let si = 0; si < steps.length; si++) if (EVERY.has(steps[si][0])) { if (steps[si][0] === 'rettail') rettail(f, voids); else steps[si][1](f, opts) }
        }
      }
      let run = null, fused = false
      for (const [key, fn] of PASSES) {
        // (`outline` is the module's, run once after the rounds: of one function it makes nothing)
        if (!opts[key] || key === 'inline' || key === 'inlineWrappers' || key === 'devirt' || key === 'licm' || key === 'lsr' || key === 'cse' || key === 'deadset' || key === 'conditions' || key === 'unroll2' || key === 'sortLocals' || key === 'poolConstants' || key === 'valueNumber' || key === 'schedule' || key === 'lazySelect' || key === 'outline' ||
            (skipInline && key === 'inlineOnce')) continue
        if (MODULE_SCOPE.has(key)) {
          if (run) { through(run); run = null }
          ast = fn(ast, opts)
          // stripmut just widened the immutable pool — refresh NOW so this
          // round's intguard (later in pass order) resolves through it. Waiting
          // for the next round loses the shapes: merge/coalesce share the guard
          // temps at round end and the counted gates never pass again.
          if (key === 'stripmut') opts.constF64 = constF64Globals(ast)
          continue
        }
        if (run === null) run = []
        // (the node rules run fused, at the first of them)
        if (!SIMPLIFY_KEYS.has(key)) run.push([key, fn])
        else if (!fused) { fused = true; run.push(['simplify', simplify]) }
      }
      if (run) through(run)
      const next = new Set()
      // convergence via content hash, not clone+equal: one pass per function, no
      // retained deep copies. A collision only marks a changed function clean —
      // it skips further rounds, never alters what already-applied passes did.
      // hashNode, not hashFunc: self-comparison across rounds needs no name
      // canonicalization and no serialized string (the string build dominated
      // the convergence cost on large modules).
      const nextHash = new Map()
      for (const f of collectFuncs()) {
        const h = hashNode(f)
        nextHash.set(f, h)
        if (snapshots.get(f) !== h) next.add(f)
      }
      const topStable = ast.length === prevLen
      prevLen = ast.length
      for (const [f, h] of nextHash) snapshots.set(f, h)
      dirty = next
      if (opts.regionExit) {
        // A region exit is a moving-GC safepoint: every heap value live after it
        // must be in this root bundle and every live local/field must be rebound
        // from the returned bundle. Module-scope scratch is dead here, so drain it
        // instead. CNT/CNT_FN (propagate's use counts) are normally already null;
        // SW/SW_MEM (substGets' write log) retain the last statement of the round.
        CNT = null; CNT_FN = null; SW.length = 0; SW_MEM = 0; SW_EXT = 0
        // constF64 survives into the next round through opts and is rebuilt only
        // AFTER its old .size is read, so it is a real root alongside the tree and
        // convergence maps. `next` is merely dirty's pre-safepoint alias: never
        // read it again after this call; use the rebound dirty below.
        // SW rides along too (see its own declaration comment): truncating its
        // LENGTH above doesn't touch its own backing pointer, which is just as
        // liable to be a round-local, unrooted allocation as `ast`'s own nodes —
        // it needs the identical relocate-and-rebind treatment, not a length reset
        // alone.
        const __regionOut = opts.regionExit(__regionMark, [ast, dirty, snapshots, opts.constF64, SW])
        ast = __regionOut[0]; dirty = __regionOut[1]; snapshots = __regionOut[2]; opts.constF64 = __regionOut[3]; SW = __regionOut[4]
      }
      if (verbose) log(`  round ${round + 1}: ${dirty.size} dirty funcs`)
      if (!dirty.size && topStable) break
    }
  }

  if (!((opts.inlineOnce || opts.inline) && mayInline(ast))) {
    // inlineOnce/inline can't fire here, so skip them — their candidate scan
    // (a 16-round whole-module walk) is the second-costliest thing after
    // propagate, and it would only confirm what `mayInline` already proved.
    runRounds(true)
    // treeshake/dedupe can EXPOSE single-caller candidates mid-rounds (dropping the
    // other callers) — the entry check was a snapshot; recheck before finishing
    if (!((opts.inlineOnce || opts.inline) && mayInline(ast))) return finish(ast)
  }

  // `guard: false` — caller explicitly waives the size-revert guard: no pristine
  // clone, no round-start clones, no exit encodes. For speed-profile callers whose
  // own pipeline gates output size (e.g. a compiler with corpus-wide size checks):
  // inlining-driven growth is the shape they asked for, and the two guard encodes
  // are the optimizer's costliest fixed overhead on large modules. Default (guard
  // on) is unchanged: optimize never inflates past tolerance.
  if (opts.guard === false) {
    runRounds(false)
    if (opts.propagate && dirty) for (const f of dirty) propagate(f)
    return finish(ast)
  }

  // Guarded path: inlining can inflate (a body bigger than the call it replaces).
  // Rounds run unmeasured — every non-inline pass is size-monotone (NaN folds were
  // hoisted above) — and a single exit encode compares against the entry size.
  // Net growth unwinds the last round, then everything: two encodes in the common
  // case instead of one per round; `binarySize` returns Infinity for invalid wat,
  // so a broken round unwinds the same way.
  const pristine = clone(ast)
  const countBefore = count(ast)
  const inflBefore = inflations
  let sizeBefore = null
  let beforeRound = null, cur = null
  // round-start clones exist only so the guard can unwind ONE round instead of
  // all of them — worth taking only once an inflating splice has actually fired
  // (before that, every executed pass was size-monotone; if inflation first
  // fires mid-round the unwind falls back to pristine, which is still correct)
  runRounds(false, () => { beforeRound = cur; cur = inflations !== inflBefore ? clone(ast) : null })
  // `cur` is the clone taken at the LAST round's start; if that round changed
  // nothing (converged), unwinding to it is identity — beforeRound covers the case
  if (cur && !equal(cur, ast)) beforeRound = cur

  // Second propagate sweep on whatever remained dirty: inlineOnce leaves fresh
  // (local.set $p arg) … (local.get $p) wrappers around each inlined call
  if (opts.propagate && dirty) for (const f of dirty) propagate(f)

  // No inflating splice fired and the node count didn't grow: every executed pass
  // was size-monotone, so both guard encodes (the optimizer's dominant cost on a
  // large module) are provably redundant.
  if (inflations === inflBefore && count(ast) <= countBefore) return finish(ast)

  // Default optimize must never inflate; explicit passes get slight leniency.
  // `opts.tolerance` (fraction of the pristine size, e.g. 0.05 = 5%) overrides both
  // defaults for callers — e.g. the 'speed' profile — that accept bounded growth in
  // exchange for a faster shape (default behavior is unchanged when unset).
  sizeBefore = binarySize(pristine)
  const tolerance = opts.tolerance != null ? Math.round(sizeBefore * opts.tolerance) : (strictGuard ? 0 : 16)
  let sizeAfter = binarySize(ast)
  if (sizeAfter - sizeBefore > tolerance && beforeRound) {
    if (verbose) log(`  ⚠ net +${sizeAfter - sizeBefore} bytes — unwinding last round`, sizeAfter - sizeBefore)
    ast = beforeRound
    sizeAfter = binarySize(ast)
    if (sizeAfter - sizeBefore > tolerance) ast = pristine
  }

  return finish(ast)
}

/** Count AST nodes (fast size heuristic). */
export { count as size, count, binarySize }
// Reset the per-compile counter of outlined helpers' names (`$__outN`, functions of
// the module). Callers that drive a full COMPILE PIPELINE (e.g. jz) call this ONCE
// at pipeline start, so a recompile emits the text of a first compile. The names
// made INSIDE a function (an inlined body's `$__inlN_*`, a merged tail's `$__tmN`,
// a chain's `$__ctN*`) are numbered within it (freshIn) and need no reset.
export const resetNameUids = () => { outUid = 0 }
// Also reachable as a property of the default export: callers on a published
// watr without this feature can probe `optimize.resetNameUids?.()` instead of
// a named import (which would hard-fail module resolution).
optimize.resetNameUids = resetNameUids
// Testing hook: true iff the region-boundary scratch caches (CNT/CNT_FN/SW/
// SW_MEM — runRounds' regionExit clear, see above) are drained right now. Not
// part of the optimize() pipeline; used by test/optimize.js's regionHooks test
// to verify the clear actually holds at the boundary, not just "no throw".
export const __regionScratchDrained = () => CNT === null && CNT_FN === null && SW.length === 0 && SW_MEM === 0 && SW_EXT === 0
export { optimize, valueNumber, schedule, lazySelect, lsr, bool, conditions, treeshake, fold, deadcode, localReuse, identity, strength, branch, propagate, mergeLocals, cse, inlineMacro, tailmerge, inline, inlineOnce, devirt, unroll2, normalize, OPTS, vacuum, peephole, globals, offset, unbranch, loopify, stripmut, brif, foldarms, dedupe, reorder, dedupTypes, packData, minifyImports, mergeBlocks, coalesceLocals, sortLocals }
