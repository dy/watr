import * as encode from './encode.js'
import { uleb, i32, i64 } from './encode.js'
import { SECTION, TYPE, KIND, OPCODE, IMM, DEFTYPE, unknownType } from './const.js'
import parse from './parse.js'
import { err, unescape, str, utf8, LOC, setErrLoc, setErrSrc, getErrLoc, getErrSrc } from './util.js'


/**
 * Clean up AST: remove comments, normalize quoted ids, convert strings to bytes.
 * Preserves @custom and @metadata.code.* annotations. Preserves .loc for error reporting.
 *
 * @param {any} node - AST node
 * @param {Array} [result] - Internal accumulator
 * @returns {any} Cleaned node
 */
// Comments (;; … or (; … ;)) and non-custom (@…) annotations carry no semantic
// load past parse — strip them. Exception: `;;@ file:line:col` source-location
// annotations (Binaryen convention) survive as ['@loc', …] markers and feed the
// result's .sourceMap. Predicate stays separate from `cleanup` so
// neither has to invent a "drop me" sentinel and risk colliding with a
// legitimate `null`/`undefined` immediate in the AST.
// A block-comment token is `(;…` (parse.js: `buf = '(' + ';'`) — checking n[1]===';'
// ALONE (without also requiring n[0]==='(') also matches an ordinary quoted STRING
// whose CONTENT happens to start with ';' (a string token always starts with n[0]==='"',
// so n[1] is its first content byte). A data-segment string is exactly this shape once
// packData splits a segment at a zero run and the surviving byte run starts with ';'
// (e.g. a WAT-text stdlib template's own comment, interned as static data) — cleanup()
// then silently drops that segment's whole content as if it were a comment. Mirrors the
// already-correct guard in optimize.js's own comment-strip (`c[0]==='(' && c[1]===';'`).
const isDroppable = (n) =>
  (typeof n === 'string' && (n[0] === ';' ? !LOC.test(n) : n[0] === '(' && n[1] === ';')) ||
  (Array.isArray(n) && n[0]?.[0] === '@' && n[0] !== '@custom' && n[0] !== '@loc' && !n[0]?.startsWith?.('@metadata.code.'))

// ;;@ annotation comment → ['@loc', file, line, col, symbol?] marker; bare ;;@ → ['@loc'] (clear)
const loc = (s, m = LOC.exec(s)) =>
  m[1] == null ? ['@loc'] : m[4] == null ? ['@loc', m[1], +m[2], +m[3]] : ['@loc', m[1], +m[2], +m[3], m[4]]

const cleanup = (node, result) => {
  if (typeof node === 'string') return (
    // normalize quoted ids: $"name" -> $name (if no escapes), else $unescaped
    node[0] === '$' && node[1] === '"' ? (node.includes('\\') ? '$' + unescape(node.slice(1)) : '$' + node.slice(2, -1)) :
    // convert string literals to byte arrays with valueOf
    node[0] === '"' ? str(node) :
    // ;;@ source-location annotation (the only comment isDroppable keeps)
    node[0] === ';' ? loc(node) :
    node
  )
  if (!Array.isArray(node)) return node
  // Copy a node only above a change (a dropped comment, a converted literal):
  // the rest of the tree stays the caller's, shared, and nothing after this
  // point mutates a node it did not make (the section items are copies of the
  // top-level nodes; typedef and the readers work on copies or work stacks).
  for (let i = 0; i < node.length; i++) {
    const c = node[i]
    if (isDroppable(c)) { if (!result) result = node.slice(0, i); continue }
    const r = cleanup(c)
    if (result) result.push(r)
    else if (r !== c) { result = node.slice(0, i); result.push(r) }
  }
  if (!result) result = node
  else result.loc = node.loc
  // unwrap single-element array containing module (after dropping comments), preserve .loc
  return result.length === 1 && result[0]?.[0] === 'module' ? result[0] : result
}

// string literal node: byte array from str() (carries valueOf() -> source text)
const isStr = n => Array.isArray(n) && typeof n.valueOf() === 'string'

// A growable packed byte buffer for the code section: one byte per byte
// (a plain array of byte values costs a word per element under a self-hosted
// engine, and the section is copied per function, per merge and per frame).
// `push(...bytes)` and `length` are what the instruction encoders use on an
// array (`out.push`, `out.length`), so an encoder writes either. A plain
// object of methods, not a class: this file is compiled by jz's own kernel.
const makeByteBuf = (cap) => {
  const b = { buf: new Uint8Array(cap), length: 0 }
  b.ensure = (n) => {
    if (b.length + n <= b.buf.length) return
    let cap2 = b.buf.length * 2 || 1024
    while (cap2 < b.length + n) cap2 *= 2
    const nb = new Uint8Array(cap2)
    nb.set(b.buf.subarray(0, b.length))
    b.buf = nb
  }
  b.push = (...xs) => { b.ensure(xs.length); for (let i = 0; i < xs.length; i++) b.buf[b.length++] = xs[i]; return b.length }
  b.append = (other) => { b.ensure(other.length); b.buf.set(other.buf.subarray(0, other.length), b.length); b.length += other.length }
  b.bytes = () => b.buf.subarray(0, b.length)
  return b
}
// `out[i]++` on either an array (an initializer expression's bytes) or a ByteBuf
const incAt = (out, i) => { if (Array.isArray(out)) out[i]++; else out.buf[i]++ }


// Internal: assemble the module. sizeOnly=false → wasm bytes (Uint8Array); sizeOnly=true →
// just the byte LENGTH, skipping materialization of the multi-MB binary — that's size()'s
// reason to exist (the optimizer's size-revert guard can't afford to build bytes it discards).
function assemble(nodes, sizeOnly) {
  // normalize to (module ...) form
  if (typeof nodes === 'string') setErrSrc(nodes), nodes = parse(nodes) || []
  else setErrSrc('') // clear source if AST passed directly
  setErrLoc(0)

  nodes = isDroppable(nodes) ? [] : (cleanup(nodes) ?? [])

  let idx = 0, pendingLoc // module-level ;;@ awaiting the next defined function

  // module abbr https://webassembly.github.io/spec/core/text/modules.html#id10
  if (nodes[0] === 'module') idx++, isId(nodes[idx]) && idx++
  // single node, not module
  else if (typeof nodes[0] === 'string') nodes = [nodes]

  // binary abbr "\00" "\0x61" ...
  if (nodes[idx] === 'binary') { const b = Uint8Array.from(nodes.slice(++idx).flat()); return sizeOnly ? b.length : b }

  // quote "a" "b"
  if (nodes[idx] === 'quote') return assemble(nodes.slice(++idx).map(v => v.valueOf().slice(1, -1)).flat().join(''), sizeOnly)

  // expand grouped imports: (import "mod" (item "name" type)*) -> individual imports
  // compact import section (Phase 3)
  nodes = nodes.flatMap((n, i) => {
    if (i < idx || !Array.isArray(n) || n[0] !== 'import') return [n]
    const [, mod, ...rest] = n
    if (!rest.some(r => Array.isArray(r) && r[0] === 'item')) return [n]
    const lastIsType = Array.isArray(rest.at(-1)) && rest.at(-1)[0] !== 'item'
    if (lastIsType) {
      const type = rest.at(-1)
      return rest.slice(0, -1).filter(r => r[0] === 'item').map(([, nm]) => ['import', mod, nm, type])
    }
    return rest.filter(r => r[0] === 'item').map(([, nm, type]) => ['import', mod, nm, type])
  })

  // scopes are aliased by key as well, eg. section.func.$name = section[SECTION.func] = idx
  const ctx = []
  for (let kind in SECTION) (ctx[SECTION[kind]] = ctx[kind] = []).name = kind
  ctx.metadata = {} // code metadata storage: { type: [[funcIdx, [[pos, data]...]]] }
  ctx.tokens = [] // one body's flattened tokens, reused per function

  // initialize types
  nodes.slice(idx).filter((n) => {
    if (!Array.isArray(n)) {
      // find token as standalone word (not substring of another token)
      let pos = getErrLoc(), src = getErrSrc(), c
      while ((pos = src.indexOf(n, pos)) >= 0) {
        c = src.charCodeAt(pos - 1)
        // check not preceded by word char or $
        if (pos > 0 && (c > 47 && c < 58 || c > 64 && c < 91 || c > 96 && c < 123 || c === 95 || c === 36)) { pos++; continue }
        c = src.charCodeAt(pos + n.length)
        // check not followed by word char
        if (c > 47 && c < 58 || c > 64 && c < 91 || c > 96 && c < 123 || c === 95) { pos++; continue }
        break
      }
      if (pos >= 0) setErrLoc(pos)
      err(`Unexpected token ${n}`)
    }
    let [kind, ...node] = n
    setErrLoc(n.loc) // track position for errors
    // (@custom "name" placement? data) - custom section support
    if (kind === '@custom') {
      ctx.custom.push(node)
    }
    // (rec (type $a (sub final? $sup* (func ...))...) (type $b ...)) -> save subtypes
    else if (kind === 'rec') {
      // node contains a list of subtypes, (type ...) or (type (sub final? ...))
      // convert rec type into regular type (first subtype) with stashed subtypes length
      // add rest of subtypes as regular type nodes with subtype flag
      for (let i = 0; i < node.length; i++) {
        let [, ...subnode] = node[i]
        name(subnode, ctx.type)
        // extract top-level descriptor/describes (custom descriptors, Phase 3)
        const tdesc = []
        while (subnode[0]?.[0] === 'descriptor' || subnode[0]?.[0] === 'describes') tdesc.push(subnode.shift())
        ;(subnode = typedef(subnode, ctx)).push(i ? true : [ctx.type.length, node.length])
        if (tdesc.length) subnode.desc = subnode.desc ? [...tdesc, ...subnode.desc] : tdesc
        ctx.type.push(subnode)
      }
    }
    // (type (func param* result*))
    // (type (array (mut i8)))
    // (type (struct (field a)*)
    // (type (sub final? $nm* (struct|array|func ...)))
    else if (kind === 'type') {
      name(node, ctx.type)
      // extract top-level descriptor/describes (custom descriptors, Phase 3)
      const tdesc = []
      while (node[0]?.[0] === 'descriptor' || node[0]?.[0] === 'describes') tdesc.push(node.shift())
      const td = typedef(node, ctx)
      if (tdesc.length) td.desc = td.desc ? [...tdesc, ...td.desc] : tdesc
      ctx.type.push(td)
    }
    // other sections may have id
    else if (kind === 'export') {
      if (!isStr(node[0])) err('Missing export name')
      if (!Array.isArray(node[1])) err('Missing export desc')
      ctx.export.push(node)
    }
    else if (kind === 'start') ctx.start.push(node)

    else return true
  })

    // prepare/normalize nodes
    .forEach((n) => {
      let [kind, ...node] = n
      // ;;@ at module level — flows into the next defined function's body (#line)
      if (kind === '@loc') { pendingLoc = n; return }
      setErrLoc(n.loc) // track position for errors
      let imported // if node needs to be imported

      // import abbr
      // (import m n (table|memory|global|func id? type)) -> (table|memory|global|func id? (import m n) type)
      if (kind === 'import') {
        imported = node
        if (!isStr(imported[0]) || !isStr(imported[1])) err('Missing import name')
        if (imported.length !== 3 || !Array.isArray(imported[2])) err('Bad import desc')
        ;[kind, ...node] = imported.pop()
      }

      // index, alias
      let items = ctx[kind];
      if (!items) err(`Unknown section ${kind}`)
      name(node, items);

      // export abbr
      // (table|memory|global|func|tag id? (export n)* ...) -> (table|memory|global|func|tag id ...) (export n (table|memory|global|func id))
      while (node[0]?.[0] === 'export') {
        let ex = node.shift(), [, nm, ...rest] = ex
        if (!isStr(nm) || rest.length) err('Bad export name', ex.loc ?? n.loc)
        ctx.export.push([nm, [kind, items.length]])
      }

      // for import nodes - redirect output to import
      if (node[0]?.[0] === 'import') {
        let im = node.shift(); [, ...imported] = im
        if (imported.length !== 2 || !isStr(imported[0]) || !isStr(imported[1])) err('Missing import name', im.loc ?? n.loc)
      }

      // table abbr: (table id? i64? reftype (elem ...)) -> (table id? i64? n n reftype) + (elem ...)
      if (kind === 'table') {
        const is64 = node[0] === 'i64', idx = is64 ? 1 : 0
        if (node[idx + 1]?.[0] === 'elem') {
          let [reftype, [, ...els]] = [node[idx], node[idx + 1]]
          node = is64 ? ['i64', els.length, els.length, reftype] : [els.length, els.length, reftype]
          ctx.elem.push([['table', items.length], ['offset', [is64 ? 'i64.const' : 'i32.const', is64 ? 0n : 0]], reftype, ...els])
        }
      }

      // data abbr: (memory id? i64? (data str)) -> (memory id? i64? n n) + (data ...)
      else if (kind === 'memory') {
        const is64 = node[0] === 'i64', idx = is64 ? 1 : 0
        if (node[idx]?.[0] === 'data') {
          const ps = (node.find(n => Array.isArray(n) && n[0] === 'pagesize')?.[1]) ?? 65536
          let [, ...data] = node.splice(idx, 1)[0], m = '' + Math.ceil(data.reduce((s, d) => s + d.length, 0) / ps)
          ctx.data.push([['memory', items.length], [is64 ? 'i64.const' : 'i32.const', is64 ? 0n : 0], ...data])
          node = is64 ? ['i64', m, m] : [m, m]
        }
      }

      // dupe to code section, save implicit type
      else if (kind === 'func') {
        // ;;@ markers between the func head and its params belong to the body
        let locs = []
        while (node[0]?.[0] === '@loc') locs.push(node.shift())
        // the rest is a work stack (its end is the next node): the type use, then the body
        node.reverse()
        let [idx, param, result] = typeuse(node, ctx);
        idx ??= regtype(param, result, ctx)

        // flatten + normalize function body into the shared scratch, then copy it out exact-size
        // after the header and the ;;@ markers (a body grown in place pays every doubling)
        if (!imported) {
          pendingLoc && (locs.unshift(pendingLoc), pendingLoc = null)
          const tokens = normalize(node, ctx, ctx.tokens)
          ctx.code.push([[idx, param, result], ...locs, ...tokens])
          tokens.length = 0
        }
        node = [['type', idx]]
      }

      // tag has a type similar to func
      else if (kind === 'tag') {
        node.reverse()
        let [idx, param] = typeuse(node, ctx);
        idx ??= regtype(param, [], ctx)
        node = [['type', idx]]
      }

      // import writes to import section amd adds placeholder for (kind) section
      if (imported) ctx.import.push([...imported, [kind, ...node]]), node = null

      items.push(node)
    })

  // convert nodes to bytes
  const bin = (kind, count = true) => {
    const items = ctx[kind]
      .filter(Boolean)  // filter out (type, imported) placeholders
      .map(item => build[kind](item, ctx))
      .filter(Boolean)  // filter out unrenderable things (subtype or data.length)

    // Custom sections - each is output as separate section with own header
    if (kind === SECTION.custom) return items.flatMap(content => [kind, ...vec(content)])

    return !items.length ? [] : [kind, ...vec(count ? vec(items) : items.flat())]
  }

  // Generate metadata custom sections
  const binMeta = () => {
    let sections = []
    for (const type in ctx.metadata) {
      const name = vec(str(`"metadata.code.${type}"`))
      const content = vec(ctx.metadata[type].map(([funcIdx, instances]) =>
        [...uleb(funcIdx), ...vec(instances.map(([pos, data]) => [...uleb(pos), ...vec(data)]))]
      ))
      sections = [...sections, 0, ...vec([...name, ...content])]  // (no push of a spread: a call takes some 120,000 arguments)
    }
    return sections
  }


  // pre-compute sections that may collect string constants (for strings section ordering)
  const globalSection = bin(SECTION.global)
  const elemSection = bin(SECTION.elem)
  // measure: byte LENGTH only — skip building + materializing the multi-MB code byte array
  // (the optimizer's size-revert guard only needs the count). Sizes the code section via
  // codeItemSize; other sections are small, built normally + summed. Same string-collection
  // ORDER as the emit path (global, elem, code, meta, data → strings).
  if (sizeOnly) {
    const codeSizes = ctx.code.filter(Boolean).map(item => codeItemSize(item, ctx))
    const innerLen = codeSizes.length ? ulebSize(codeSizes.length) + codeSizes.reduce((a, b) => a + b, 0) : 0
    const codeSecLen = codeSizes.length ? 1 + ulebSize(innerLen) + innerLen : 0  // SECTION.code + vec(vec(items))
    const metaSection = binMeta()
    const dataSection = bin(SECTION.data)
    const stringsSection = ctx.strings.length ? [SECTION.strings, ...vec([0x00, ...vec(ctx.strings.map(s => vec(s)))])] : []
    const others = [
      bin(SECTION.custom), bin(SECTION.type), bin(SECTION.import), bin(SECTION.func),
      bin(SECTION.table), bin(SECTION.memory), bin(SECTION.tag), stringsSection,
      globalSection, bin(SECTION.export), bin(SECTION.start, false), elemSection,
      bin(SECTION.datacount, false), metaSection, dataSection
    ]
    return 8 + codeSecLen + others.reduce((s, sec) => s + sec.length, 0)   // 8 = magic + version
  }

  // The code section: every function's item written straight into one packed
  // buffer (build.code takes the buffer and the per-function scratch), the
  // section frame a small array before it. `codeItemLens` keeps each item's
  // byte length for the metadata offsets below.
  const codeList = ctx.code.filter(Boolean)
  const codeBody = makeByteBuf(codeList.length ? 4096 : 0), codeScratch = makeByteBuf(codeList.length ? 4096 : 0)
  const codeItemLens = []
  if (codeList.length) uleb(codeList.length, codeBody)
  for (const item of codeList) codeItemLens.push(build[SECTION.code](item, ctx, codeBody, codeScratch))
  const codeSection = codeList.length ? [SECTION.code, ...uleb(codeBody.length)] : []
  const codeBytes = codeBody.bytes()
  const metaSection = binMeta()
  const dataSection = bin(SECTION.data)
  const stringsSection = ctx.strings.length ? [SECTION.strings, ...vec([0x00, ...vec(ctx.strings.map(s => vec(s)))])] : []

  // sections in binary order (each a byte array — lengths feed offset math)
  const sections = [
    bin(SECTION.custom),
    bin(SECTION.type),
    bin(SECTION.import),
    bin(SECTION.func),
    bin(SECTION.table),
    bin(SECTION.memory),
    bin(SECTION.tag),
    stringsSection,
    globalSection,
    bin(SECTION.export),
    bin(SECTION.start, false),
    elemSection,
    bin(SECTION.datacount, false),
    metaSection, // ahead of the code it is of: an engine that compiles as it reads has the hints in time
    codeSection,
    codeBytes,
    dataSection
  ]

  // build final binary — sections are flat byte arrays (the code section's body
  // a packed one); copy them into place instead of flattening a multi-MB nested
  // array through Uint8Array.from
  let total = 8
  for (const sec of sections) total += sec.length
  const wasm = new Uint8Array(total)
  wasm.set([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
  let off = 8
  for (const sec of sections) { if (sec.length) { wasm.set(sec, off); off += sec.length } }

  // Lift any (@metadata.code.*) annotations to absolute binary offsets and hang
  // them off the result, so a source-map emitter can correlate wasm back to
  // source. The result stays a Uint8Array; .metadata appears only when the WAT
  // actually carried annotations — the common (annotation-free) path stays free.
  const md = metadataOffsets()
  if (md) wasm.metadata = md
  const sm = sourceMap()
  if (sm) wasm.sourceMap = sm

  return wasm

  // Shared offset math for metadataOffsets()/sourceMap(): absolute byte offset of
  // each function body (start of locals vec), imported-func count (funcIdx → code
  // index), and the end of the code section.
  function bodyOffsets() {
    // 8 = magic + version; sections before code give the code section's base
    const codeBase = 8 + sections.slice(0, sections.indexOf(codeSection)).reduce((n, s) => n + s.length, 0)
    // function items are the tail of the code section (after id + size + count)
    const itemsBase = codeBase + codeSection.length + codeBytes.length - codeItemLens.reduce((n, l) => n + l, 0)
    // per code index → absolute offset of its function body (start of locals vec)
    const bodyBase = []
    for (let i = 0, off = itemsBase; i < codeItemLens.length; i++) {
      bodyBase[i] = off + (ctx.codeSizePrefix?.[i] ?? 0)
      off += codeItemLens[i]
    }
    return [bodyBase, ctx.import.filter(imp => imp[2][0] === 'func').length, codeBase + codeSection.length + codeBytes.length]
  }

  // Map each recorded code-metadata position (function-body-relative, as stored
  // by build.code) to its absolute byte offset in the final binary.
  // → { [type]: [[absoluteByteOffset, data], ...] } sorted by offset, or
  //   undefined when no annotations were present.
  function metadataOffsets() {
    let has = false
    for (const _ in ctx.metadata) has = true // any annotations? (no break — jz self-host lowers for-in without one)
    if (!has) return
    const [bodyBase, importedFuncs] = bodyOffsets()
    const out = {}
    for (const type in ctx.metadata) {
      const entries = []
      for (const [funcIdx, instances] of ctx.metadata[type]) {
        const base = bodyBase[funcIdx - importedFuncs]
        for (const [pos, data] of instances) entries.push([base + pos, data])
      }
      out[type] = entries.sort((a, b) => a[0] - b[0])
    }
    return out
  }

  // Source map (v3) from ;;@ annotations, Binaryen-compatible: one generated line,
  // generated column = absolute byte offset in the binary; ;;@ line is 1-based
  // (stored 0-based), column stored as-is; bare ;;@ emits a 1-field segment
  // (maps to nothing); a final clear closes the code section so trailing sections
  // don't inherit the last location. Undefined when no ;;@ were present.
  function sourceMap() {
    if (!ctx.sourcemap) return
    const [bodyBase, importedFuncs, codeEnd] = bodyOffsets()
    const entries = []
    for (const [funcIdx, locs] of ctx.sourcemap)
      for (const e of locs) entries.push([bodyBase[funcIdx - importedFuncs] + e[0], ...e.slice(1)])
    entries.push([codeEnd])
    const sources = [], names = [], mappings = []
    let cleared = true, p0 = 0, p1 = 0, p2 = 1, p3 = 0, p4 = 0
    for (const [off, file, line, col, sym] of entries) {
      if (file == null) { // clear — emit only if a location is active
        if (!cleared) mappings.push(vlq(off - p0)), p0 = off, cleared = true
        continue
      }
      let seg = vlq(off - p0); p0 = off, cleared = false
      let s = sources.indexOf(file); s < 0 && (s = sources.push(file) - 1)
      seg += vlq(s - p1) + vlq(line - p2) + vlq(col - p3)
      p1 = s, p2 = line, p3 = col
      if (sym != null) {
        let n = names.indexOf(sym); n < 0 && (n = names.push(sym) - 1)
        seg += vlq(n - p4), p4 = n
      }
      mappings.push(seg)
    }
    return { version: 3, sources, names, mappings: mappings.join(',') }
  }
}

// base64 VLQ (source map v3): sign bit in LSB, 5 bits per digit, bit 6 = continuation
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const vlq = (n) => {
  let v = n < 0 ? (-n << 1) | 1 : n << 1, s = ''
  do { s += B64[v > 31 ? (v & 31) | 32 : v], v >>>= 5 } while (v)
  return s
}

/**
 * Convert a WAT tree (or source string) to a wasm binary (Uint8Array). When the WAT carries
 * `@metadata.code.<type>` annotations the result also exposes `.metadata` —
 * `{ [type]: [[absByteOffset, data], ...] }`. When it carries `;;@ file:line:col`
 * source-location comments (Binaryen convention) the result exposes `.sourceMap` —
 * a standard source map v3 object `{ version, sources, names, mappings }`.
 */
export default function compile(nodes) { return assemble(nodes) }

/**
 * Append a `sourceMappingURL` custom section to a compiled binary. Appended at the
 * end, so existing byte offsets — and the source map built from them — stay valid.
 *
 * @param {Uint8Array} wasm - wasm binary
 * @param {string} url - source map location (path or object URL)
 * @returns {Uint8Array} new binary with the section appended
 */
export function sourceMapURL(wasm, url) {
  const section = [0, ...vec([...vec(utf8('sourceMappingURL')), ...vec(utf8(url))])]
  const out = new Uint8Array(wasm.length + section.length)
  out.set(wasm), out.set(section, wasm.length)
  return out
}

/**
 * Byte size of `compile(nodes)` without materializing the binary — a peer transform for
 * tooling (the optimizer's size-revert guard, size budgeting). Exactly `compile(nodes).length`,
 * summed from section sizes instead of building them (invariant-tested).
 */
export function size(nodes) { return assemble(nodes, true) }

/** Check if node is a valid index reference ($name or number) */
const isIdx = n => n?.[0] === '$' || !isNaN(n)
/** Check if node is an identifier (starts with $) */
const isId = n => n?.[0] === '$'
/** Check if node is align/offset memory parameter */
const isMemParam = n => (n?.[0] === 'a' && n[1] === 'l') || (n?.[0] === 'o' && n[1] === 'f')

/**
 * Normalize and flatten function body to stack form.
 * Converts folded S-expressions to linear instruction sequence.
 * Handles blocks, if/then/else, try_table, and metadata annotations.
 *
 * @param {Array} nodes - Function body nodes
 * @param {Object} ctx - Compilation context with type info
 * @returns {Array} Flattened instruction sequence
 */
// bare-token classification — one lookup replaces a six-way string-scan chain
// (unknown tokens fall through untouched). Built EAGERLY at module load like
// OPCODE/IMM/SIZE_HANDLER: it derives purely from the static table, eagerness
// drops the rebuild branch from the per-token hot path, and a lazily-built
// module-level cache is a landmine for warm embeddings that reset their heap
// between compiles (self-hosted jz: round 2 saw the stale truthy handle, read
// garbage classes, and mis-consumed `end` as a memory idx — "Unknown memory end").
const NCLS = Object.create(null)
for (const k in OPCODE) {
  if (k === 'block' || k === 'if' || k === 'loop' || k === 'try_table') NCLS[k] = 1
  else if (k === 'else' || k === 'end') NCLS[k] = 2
  else if (k === 'select') NCLS[k] = 3
  else if (k.endsWith('call_indirect')) NCLS[k] = 4
  else if (k === 'table.init') NCLS[k] = 5
  else if (k === 'table.copy' || k === 'memory.copy') NCLS[k] = 6
  else if (k.startsWith('table.')) NCLS[k] = 7
  else if (k === 'memory.init') NCLS[k] = 8
  else if (k === 'data.drop' || k === 'array.new_data' || k === 'array.init_data') NCLS[k] = 9
  else if (k.startsWith('memory.') || k.endsWith('load') || k.endsWith('store')) NCLS[k] = 10
}
const nclsOf = (op) => NCLS[op]

// A folded node's leading immediates: not an array, a string literal (its own
// valueOf) or one of the type forms.
const isImm = (n) => !Array.isArray(n) || n.valueOf !== Array.prototype.valueOf || 'type,param,result,ref,exact,on'.includes(n[0])
// Push `node[from..to)` onto the work stack so they surface in order.
const pushRev = (stk, node, from, to = node.length) => { for (let j = to - 1; j >= from; j--) stk.push(node[j]) }
// Markers on the work stack: a folded block's `end`, an `if`'s `else`, and an
// `if`'s head (`if`, its label and blocktype), pushed under its condition and
// emitted after it.
const END = ['end'], ELSE = ['else'], IF_HEAD = ['if']
// a try_table's catch clause: (catch $tag $l), (catch_ref …), (catch_all $l), (catch_all_ref $l)
const isCatch = (n) => n?.[0] === 'catch' || n?.[0] === 'catch_ref' || n?.[0] === 'catch_all' || n?.[0] === 'catch_all_ref'

/**
 * Normalize and flatten a function body to stack form: `stk` is a work stack
 * (its end is the next node), consumed. A folded S-expression is linearized by
 * pushing its operands, then its op and immediates, back onto the stack in
 * reverse, so no node is copied, shifted or re-queued. Handles blocks,
 * if/then/else, try_table, and metadata annotations.
 *
 * @param {Array} stk - Function body nodes, reversed
 * @param {Object} ctx - Compilation context with type info
 * @param {Array} [out=[]] - Output, appended to
 * @returns {Array} Flattened instruction sequence
 */
function normalize(stk, ctx, out = []) {
  while (stk.length) {
    let node = stk.pop()
    if (typeof node === 'string') {
      out.push(node)
      const cls = nclsOf(node)
      if (cls === undefined) continue
      if (cls === 1) {
        if (isId(top(stk))) out.push(stk.pop())
        out.push(blocktype(stk, ctx))
        if (node === 'try_table') while (isCatch(top(stk))) out.push(stk.pop())
      }
      else if (cls === 2) {
        if (isId(top(stk))) stk.pop()
      }
      else if (cls === 3) out.push(paramres(stk)[1])
      else if (cls === 4) {
        let tableidx = isIdx(top(stk)) ? stk.pop() : 0, [idx, param, result] = typeuse(stk, ctx)
        out.push(tableidx, ['type', idx ?? regtype(param, result, ctx)])
      }
      else if (cls === 5) out.push(isIdx(top(stk, 1)) ? stk.pop() : 0, stk.pop())
      else if (cls === 6) out.push(isIdx(top(stk)) ? stk.pop() : 0, isIdx(top(stk)) ? stk.pop() : 0)
      else if (cls === 7) out.push(isIdx(top(stk)) ? stk.pop() : 0)
      else if (cls === 8) {
        if (isIdx(top(stk, 1))) { const a = stk.pop(), b = stk.pop(); out.push(b, a) }
        else out.push(stk.pop(), 0)
        ctx.datacount && (ctx.datacount[0] = true)
      }
      else if (cls === 9) {
        node === 'data.drop' && out.push(stk.pop())
        ctx.datacount && (ctx.datacount[0] = true)
      }
      // memory.* instructions and load/store with optional memory index
      else if (isIdx(top(stk))) out.push(stk.pop())
    }
    else if (node === END) out.push('end')
    else if (node === ELSE) out.push('else')
    else if (Array.isArray(node)) {
      let op = node[0]
      if (op === IF_HEAD) { for (let i = 1; i < node.length; i++) out.push(node[i]); continue }
      node.loc != null && setErrLoc(node.loc) // track position for errors

      // code metadata annotations - pass through as marker with metadata type and data
      // (@metadata.code.<type> data:str)
      if (op?.startsWith?.('@metadata.code.')) {
        let type = op.slice(15) // remove '@metadata.code.' prefix
        out.push(['@metadata', type, node[1]])
        continue
      }

      // Check if node is a valid instruction (string with a known opcode)
      if (typeof op !== 'string' || typeof OPCODE[op] !== 'number') { out.push(node); continue }
      if (op === 'block' || op === 'loop') {
        out.push(op)
        stk.push(END)
        pushRev(stk, node, 1)
        if (isId(top(stk))) out.push(stk.pop())
        out.push(blocktype(stk, ctx))
      }
      else if (op === 'if') {
        // (if label? blocktype? cond* (then …) (else …)?): the condition, the
        // head, the bodies and `end` surface in that order, straight into
        // `out`; types register in source order (the blocktype, the condition,
        // then, else).
        let end = node.length, els = null, then = null
        if (node[end - 1]?.[0] === 'else') els = node[--end]
        if (node[end - 1]?.[0] === 'then') then = node[--end]
        stk.push(END)
        if (els && els.length > 1) { pushRev(stk, els, 1); stk.push(ELSE) }
        if (then) pushRev(stk, then, 1)
        const head = [IF_HEAD, op]
        stk.push(head)
        pushRev(stk, node, 1, end)
        if (isId(top(stk))) head.push(stk.pop())
        head.push(blocktype(stk, ctx))
      }
      else if (op === 'try_table') {
        out.push(op)
        stk.push(END)
        pushRev(stk, node, 1)
        if (isId(top(stk))) out.push(stk.pop())
        out.push(blocktype(stk, ctx))
        while (isCatch(top(stk))) out.push(stk.pop())
      }
      else if (op === 'ref.test' || op === 'ref.cast') {
        const type = node[1]
        const isNullable = !Array.isArray(type) || type[1] === 'null' || type[0] !== 'ref'
        if (isNullable) op += '_null'
        stk.push(type, op)
        pushRev(stk, node, 2)
      }
      else {
        // the operands surface first, then the op with its immediates behind it
        let k = 1
        while (k < node.length && isImm(node[k])) k++
        pushRev(stk, node, 1, k)
        stk.push(op)
        pushRev(stk, node, k)
      }
    } else out.push(node)
  }
  return out
}

/**
 * Register implicit function type, return type index.
 * Creates canonical name like '$i32,i32>i32' for deduplication.
 *
 * @param {string[]} param - Parameter types
 * @param {string[]} result - Result types
 * @param {Object} ctx - Compilation context
 * @param {string} [idx] - Type identifier
 * @returns {string} Type index/identifier
 */
const regtype = (param, result, ctx, idx = '$' + param + '>' + result) => (ctx.type[idx] ??= ctx.type.push(['func', [param, result]]) - 1, idx)

/**
 * Collect field sequence: (field a) (field b c) → [a, b, c].
 * Tracks named fields for index lookup.
 *
 * @param {Array} stk - Work stack to consume from (its end is the next node)
 * @param {string} field - Field keyword ('param', 'result', 'field')
 * @returns {Array} Collected values with named indices
 */
// The readers take a work stack: the next node is its last.
const top = (stk, back = 0) => stk[stk.length - 1 - back]
const fieldseq = (stk, field) => {
  let seq = []
  while (top(stk)?.[0] === field) {
    let [, ...args] = stk.pop(), nm = isId(args[0]) && args.shift()
    if (nm) nm in seq ? (() => { throw Error(`Duplicate ${field} ${nm}`) })() : seq[nm] = seq.length
    seq.push(...args)
  }
  return seq
}

/**
 * Consume (param ...)* (result ...)* from nodes.
 *
 * @param {Array} stk - Work stack to consume from (its end is the next node)
 * @returns {[string[], string[]]} [params, results]
 */
const paramres = (stk) => {
  let param = fieldseq(stk, 'param'), result = fieldseq(stk, 'result')
  if (top(stk)?.[0] === 'param') throw Error('Unexpected param')
  return [param, result]
}

/**
 * Consume typeuse: (type idx)? (param ...)* (result ...)*.
 * Resolves type reference or returns inline signature.
 *
 * @param {Array} stk - Work stack to consume from (its end is the next node)
 * @param {Object} ctx - Compilation context with type table
 * @returns {[string|undefined, string[], string[]]} [typeIdx, params, results]
 */
const typeuse = (stk, ctx) => {
  if (top(stk)?.[0] !== 'type') return [, ...paramres(stk)]
  let [, idx] = stk.pop(), [param, result] = paramres(stk)
  const entry = ctx.type[(typeof idx === 'string' && isNaN(idx)) ? ctx.type[idx] : +idx]
  if (!entry) throw Error(`Unknown type ${idx}`)
  if (!param.length && !result.length) return [idx, ...entry[1]]
  if (entry[1].join('>') !== param + '>' + result) throw Error(`Type ${idx} mismatch`)
  // the inline params match the type's and carry their names
  return [idx, param, result]
}

/**
 * Resolve blocktype: void | (result t) | (type idx).
 * Returns abbreviated form when possible.
 *
 * @param {Array} stk - Work stack to consume from (its end is the next node)
 * @param {Object} ctx - Compilation context
 * @returns {Array|undefined} Blocktype node or undefined for void
 */
const blocktype = (stk, ctx) => {
  const t = top(stk), form = t?.[0]
  if (form !== 'type' && form !== 'param' && form !== 'result') return
  // (result t) alone, the common block: the node itself
  if (form === 'result' && t.length === 2 && !isId(t[1])) {
    const next = top(stk, 1)?.[0]
    if (next !== 'result' && next !== 'param') return stk.pop()
  }
  let [idx, param, result] = typeuse(stk, ctx)
  if (!param.length && !result.length) return
  if (!param.length && result.length === 1) return ['result', ...result]
  return ['type', idx ?? regtype(param, result, ctx)]
}



/**
 * Consume and register section item name (e.g., $foo).
 * Stores alias in list for later index resolution.
 *
 * @param {Array} node - Node array (mutated)
 * @param {Array} list - Section list with name property
 * @returns {string|false} Name if found, false otherwise
 */
const name = (node, list) => {
  let nm = isId(node[0]) && node.shift();
  if (nm) nm in list ? err(`Duplicate ${list.name} ${nm}`) : list[nm] = list.length; // save alias
  return nm
}

/**
 * Parse type definition: func, array, struct, cont, or sub(type).
 * Handles recursive types, subtyping, and custom descriptor clauses (Phase 3).
 *
 * @param {Array} node - [definition] where definition is func/array/struct/cont/sub
 * @param {Object} ctx - Compilation context
 * @returns {Array} [kind, fields, subkind, supertypes] with optional .desc property
 */
const typedef = ([dfn], ctx) => {
  let subkind = 'subfinal', supertypes = [], compkind, desc = []
  if (dfn[0] === 'sub') {
    // (sub final? $super* dfn): read without mutating the node (it is the caller's tree)
    let at = 1
    subkind = 'sub', dfn[1] === 'final' && (subkind += dfn[at++])
    supertypes = dfn.slice(at, -1)
    dfn = dfn[dfn.length - 1] // last item is definition
    // extract descriptor/describes from supertypes (custom descriptors, Phase 3)
    supertypes = supertypes.filter(n => Array.isArray(n) && (n[0] === 'descriptor' || n[0] === 'describes') ? (desc.push(n), false) : true)
  }

  [compkind, ...dfn] = dfn // composite type kind
  dfn.reverse() // a work stack for the readers

  if (compkind === 'func') dfn = paramres(dfn), ctx.type['$' + dfn.join('>')] ??= ctx.type.length
  else if (compkind === 'struct') dfn = fieldseq(dfn, 'field')
  else if (compkind === 'array') [dfn] = dfn
  // cont type: (cont $ft) - continuation wrapping function type (stack switching, Phase 3)

  const result = [compkind, dfn, subkind, supertypes]
  if (desc.length) result.desc = desc
  return result
}


// build section binary [by section codes] (non consuming)
const build = [
  // (@custom "name" placement? data) - custom section builder
  ([name, ...rest], ctx) => {
    // Check if second arg is placement directive (before|after section)
    let data = rest
    if (rest[0]?.[0] === 'before' || rest[0]?.[0] === 'after') {
      // Skip placement for now - would need more complex section ordering
      data = rest.slice(1)
    }
    // Custom section format: name (vec string) + raw content bytes
    // parse already returns strings as byte arrays, so just vec them
    return [...vec(name), ...data.flat()]
  },
  // type kinds
  // (func params result)
  // (array i8)
  // (struct ...fields)
  // (cont $ft) - stack switching (Phase 3)
  (node, ctx) => {
    const [kind, fields, subkind, supertypes, rec] = node
    if (rec === true) return // ignore rec subtypes cept for 1st one

    // descriptor/describes prefix bytes (custom descriptors, Phase 3)
    const descPfx = (node.desc ?? []).flatMap(([clause, ref]) =>
      [clause === 'descriptor' ? 0x4D : 0x4C, ...uleb(id(ref, ctx.type))])

    // build comptype bytes without sub wrapper or descriptor prefix
    const comptype = (k, f) => {
      if (k === 'func') return [DEFTYPE.func, ...vec(f[0].map(t => reftype(t, ctx))), ...vec(f[1].map(t => reftype(t, ctx)))]
      if (k === 'array') return [DEFTYPE.array, ...fieldtype(f, ctx)]
      if (k === 'struct') return [DEFTYPE.struct, ...vec(f.map(t => fieldtype(t, ctx)))]
      if (k === 'cont') return [DEFTYPE.cont, ...uleb(id(f[0] ?? f, ctx.type))]
      return [DEFTYPE[k]]
    }

    // (rec (sub ...)*)
    if (rec) {
      let [from, length] = rec
      const subtypes = Array.from({ length }, (_, i) => {
        const t = ctx.type[from + i], sub = t.slice(0, 4)
        if (t.desc) sub.desc = t.desc
        return build[SECTION.type](sub, ctx)
      })
      return [DEFTYPE.rec, ...vec(subtypes)]
    }
    // (sub final? sups* (type...))
    else if (subkind === 'sub' || supertypes?.length) {
      return [DEFTYPE[subkind], ...vec(supertypes.map(n => id(n, ctx.type))), ...descPfx, ...comptype(kind, fields)]
    }

    return [...descPfx, ...comptype(kind, fields)]
  },

  // (import "math" "add" (func|table|global|memory|tag dfn?))
  ([mod, field, [kind, ...dfn]], ctx) => {
    let details, kindByte = KIND[kind]

    if (kind === 'func') {
      // exact func import: (func exact (type $t)) - custom descriptors (Phase 3)
      const isExact = dfn[0] === 'exact' && dfn.shift()
      if (isExact) kindByte = 0x20
      // we track imported funcs in func section to share namespace, and skip them on final build
      let [[, typeidx]] = dfn
      details = uleb(id(typeidx, ctx.type))
    }
    else if (kind === 'tag') {
      let [[, typeidx]] = dfn
      details = [0x00, ...uleb(id(typeidx, ctx.type))]
    }
    else if (kind === 'memory') {
      details = limits(dfn)
    }
    else if (kind === 'global') {
      details = fieldtype(dfn[0], ctx)
    }
    else if (kind === 'table') {
      details = [...reftype(dfn.pop(), ctx), ...limits(dfn)]
    }
    else err(`Unknown kind ${kind}`)

    return ([...vec(mod), ...vec(field), kindByte, ...details])
  },

  // (func $name? ...params result ...body)
  ([[, typeidx]], ctx) => (uleb(id(typeidx, ctx.type))),

  // (table 1 2 funcref)
  (node, ctx) => {
    let lims = limits(node), t = reftype(node.shift(), ctx)
    return node.length ? [0x40, 0x00, ...t, ...lims, ...exprs(node, ctx)] : [...t, ...lims]
  },

  // (memory id? export* min max shared)
  (node, ctx) => limits(node),

  // (global $id? (mut i32) (i32.const 42)), or flat: i32.const 1 i32.const 2 i32.add
  ([t, ...init], ctx) => [...fieldtype(t, ctx), ...exprs(init, ctx)],

  // (export "name" (func|table|mem $name|idx))
  ([nm, [kind, l]], ctx) => ([...vec(nm), KIND[kind], ...uleb(id(l, ctx[kind]))]),

  // (start $main)
  ([l], ctx) => uleb(id(l, ctx.func)),

  // (elem elem*) - passive
  // (elem declare elem*) - declarative
  // (elem (table idx)? (offset expr)|(expr) elem*) - active
  // ref: https://webassembly.github.io/spec/core/binary/modules.html#element-section
  (parts, ctx) => {
    let passive = 0, declare = 0, elexpr = 0, nofunc = 0, tabidx, offset, rt

    // declare?
    if (parts[0] === 'declare') parts.shift(), declare = 1

    // table?
    if (parts[0]?.[0] === 'table') {
      [, tabidx] = parts.shift()
      tabidx = id(tabidx, ctx.table)
    }
    // Handle abbreviated form: (elem tableidx (offset ...) ...) where tableidx is directly a number/identifier
    else if ((typeof parts[0] === 'string' || typeof parts[0] === 'number') &&
             (parts[1]?.[0] === 'offset' || (Array.isArray(parts[1]) && parts[1][0] !== 'item' && !parts[1][0]?.startsWith('ref')))) {
      tabidx = id(parts.shift(), ctx.table)
    }

    // (offset expr)|expr
    if (parts[0]?.[0] === 'offset' || (Array.isArray(parts[0]) && parts[0][0] !== 'item' && !parts[0][0].startsWith('ref'))) {
      offset = parts.shift()
      offset = exprs(offset[0] === 'offset' ? offset.slice(1) : [offset], ctx)
    }
    // no offset = passive
    else if (!declare) passive = 1

    // funcref|externref|(ref ...)
    if (TYPE[parts[0]] || parts[0]?.[0] === 'ref') rt = reftype(parts.shift(), ctx)
    // func ... abbr https://webassembly.github.io/function-references/core/text/modules.html#id7
    else if (parts[0] === 'func') rt = [TYPE[parts.shift()]]
    // or anything else
    else rt = [TYPE.func]

    // deabbr els sequence, detect expr usage
    parts = parts.map(el => {
      // (item ref.func $f) or (item (ref.func $f)) → $f
      if (el[0] === 'item') el = el.length === 3 && el[1] === 'ref.func' ? el[2] : el[1]
      // (ref.func $f) → $f
      if (el[0] === 'ref.func') [, el] = el
      // (ref.null func) and other expressions turn expr els mode
      if (typeof el !== 'string') elexpr = 1
      return el
    })

    // reftype other than (ref null? func) forces table index via nofunc flag
    // also it forces elexpr
    if (rt[0] !== TYPE.funcref) nofunc = 1, elexpr = 1

    // mode:
    // bit 0 indicates a passive or declarative segment
    // bit 1 indicates the presence of an explicit table index for an active segment
    // and otherwise distinguishes passive from declarative segments
    // bit 2 indicates the use of element type and element expressions instead of elemkind=0x00 and element indices.
    let mode = (elexpr << 2) | ((passive || declare ? declare : (!!tabidx || nofunc)) << 1) | (passive || declare);

    return ([
      mode,
      ...(
        // 0b000 e:expr y*:vec(funcidx)                     | type=(ref func), init ((ref.func y)end)*, active (table=0,offset=e)
        mode === 0b000 ? offset :
          // 0b001 et:elkind y*:vec(funcidx)                  | type=0x00, init ((ref.func y)end)*, passive
          mode === 0b001 ? [0x00] :
            // 0b010 x:tabidx e:expr et:elkind y*:vec(funcidx)  | type=0x00, init ((ref.func y)end)*, active (table=x,offset=e)
            mode === 0b010 ? [...uleb(tabidx || 0), ...offset, 0x00] :
              // 0b011 et:elkind y*:vec(funcidx)                  | type=0x00, init ((ref.func y)end)*, passive declare
              mode === 0b011 ? [0x00] :
                // 0b100 e:expr el*:vec(expr)                       | type=(ref null func), init el*, active (table=0, offset=e)
                mode === 0b100 ? offset :
                  // 0b101 et:reftype el*:vec(expr)                   | type=et, init el*, passive
                  mode === 0b101 ? rt :
                    // 0b110 x:tabidx e:expr et:reftype el*:vec(expr)   | type=et, init el*, active (table=x, offset=e)
                    mode === 0b110 ? [...uleb(tabidx || 0), ...offset, ...rt] :
                      // 0b111 et:reftype el*:vec(expr)                   | type=et, init el*, passive declare
                      rt
      ),
      ...vec(
        parts.map(elexpr ?
          // ((ref.func y)end)*
          el => expr(typeof el === 'string' ? ['ref.func', el] : el, ctx) :
          // el*
          el => uleb(id(el, ctx.func))
        )
      )
    ])
  },

  // (code): the item appended to the section buffer `out` through the per-function `scratch`; returns its length
  (body, ctx, out, scratch) => {
    let [typeidx, param] = body.shift()
    if (!param) [, [param]] = ctx.type[id(typeidx, ctx.type)]

    // provide param/local in ctx
    ctx.local = Object.create(param) // list of local variables - some of them are params
    ctx.block = [] // control instructions / blocks stack

    // display names for error messages
    ctx.local.name = 'local'
    ctx.block.name = 'block'

    // Track current code index for code metadata
    if (ctx._codeIdx === undefined) ctx._codeIdx = 0
    let codeIdx = ctx._codeIdx++

    takeLocals(body, ctx)

    // Setup metadata / source-location tracking for this function
    ctx.meta = {}
    ctx.loc = []
    scratch.length = 0
    const bytes = instr(body, ctx, scratch)

    // squash locals into (n:u32 t:valtype)*, n is number and t is type
    // we skip locals provided by params
    let loctypes = ctx.local.slice(param.length).reduce((a, type) => (type == a[a.length - 1]?.[1] ? a[a.length - 1][0]++ : a.push([1, type]), a), [])
    const locals = vec(loctypes.map(([n, t]) => [...uleb(n), ...reftype(t, ctx)]))

    // Store collected metadata. instr() records positions relative to the
    // instruction stream; shift them past the locals vec so they are
    // function-body-relative — the reference point the code-metadata spec (and
    // wabt/binaryen) use for the metadata.code.* sections.
    const funcIdx = ctx.import.filter(imp => imp[2][0] === 'func').length + codeIdx
    for (const type in ctx.meta) {
      for (const inst of ctx.meta[type]) inst[0] += locals.length
      ;((ctx.metadata ??= {})[type] ??= []).push([funcIdx, ctx.meta[type]])
    }
    // lift ;;@ source-location entries the same way (function-body-relative)
    if (ctx.loc.length) {
      for (const e of ctx.loc) e[0] += locals.length
      ;(ctx.sourcemap ??= []).push([funcIdx, ctx.loc])
    }

    // cleanup tmp state
    ctx.local = ctx.block = ctx.meta = ctx.loc = null

    // https://webassembly.github.io/spec/core/binary/modules.html#code-section
    // The item, appended to the section buffer: its size, the locals, the body
    // bytes copied out of the scratch. Returns the item's byte length.
    const size = uleb(locals.length + bytes.length)
    ;(ctx.codeSizePrefix ??= [])[codeIdx] = size.length // = vec prefix width
    const at = out.length
    out.push(...size)
    for (const byte of locals) out.push(byte)
    out.append(bytes)
    return out.length - at
  },

  // (data (i32.const 0) "\aa" "\bb"?)
  // (data (memory ref) (offset (i32.const 0)) "\aa" "\bb"?)
  // (data (global.get $x) "\aa" "\bb"?)
  // (data (i8 1 2 3) ...) numeric values (WAT numeric values, Phase 2)
  (inits, ctx) => {
    let offset, memidx = 0

    // (memory ref)?
    if (inits[0]?.[0] === 'memory') {
      [, memidx] = inits.shift()
      memidx = id(memidx, ctx.memory)
    }
    // Handle abbreviated form: (data memidx (offset ...) ...) where memidx is directly a number/identifier
    else if ((typeof inits[0] === 'string' || typeof inits[0] === 'number') &&
             (inits[1]?.[0] === 'offset' || (Array.isArray(inits[1]) && typeof inits[1][0] === 'string'))) {
      memidx = id(inits.shift(), ctx.memory)
    }

    // (offset (i32.const 0)) or (i32.const 0)
    if (Array.isArray(inits[0]) && typeof inits[0]?.[0] === 'string') {
      offset = inits.shift()
      offset = offset[0] === 'offset' ? offset.slice(1) : [offset]
      offset.length || err('Bad offset')
    }

    return ([
      ...(
        // active: 2, x=memidx, e=expr
        memidx ? [2, ...uleb(memidx), ...exprs(offset, ctx)] :
          // active: 0, e=expr
          offset ? [0, ...exprs(offset, ctx)] :
            // passive: 1
            [1]
      ),
      ...vec(inits.flatMap(item => numdata(item) ?? [...item]))
    ])
  },

  // datacount
  (nodes, ctx) => uleb(ctx.data.length),

  // (tag $name? (type idx))
  ([[, typeidx]], ctx) => [0x00, ...uleb(id(typeidx, ctx.type))]
]

// Build reference type encoding (ref/refnull forms, not related to regtype which handles func types)
// https://webassembly.github.io/gc/core/binary/types.html#reference-types
// (exact $T) support added for custom descriptors (Phase 3): encoded as 0x62 typeidx
const reftype = (t, ctx) => (
  t[0] === 'ref' ?
    t[1] == 'null' ?
      // (ref null (exact $T)) - exact nullable ref
      Array.isArray(t[2]) && t[2][0] === 'exact' ? [TYPE.refnull, 0x62, ...uleb(id(t[2][1], ctx.type))] :
      TYPE[t[2]] ? [TYPE[t[2]]] : [TYPE.refnull, ...heaptype(t[t.length - 1], ctx)] :
      // (ref (exact $T)) - exact non-null ref
      Array.isArray(t[1]) && t[1][0] === 'exact' ? [TYPE.ref, 0x62, ...uleb(id(t[1][1], ctx.type))] :
      [TYPE.ref, ...heaptype(t[t.length - 1], ctx)] :
    // abbrs
    [TYPE[t] ?? err(`Unknown type ${t}`)]
);

// a heap type is an s33: an abstract one is its code, a type index from 64 on takes a byte more than as a u32
const heaptype = (h, ctx) => TYPE[h] ? [TYPE[h]] : i32(id(h, ctx.type))

// build type with mutable flag (mut t) or t
const fieldtype = (t, ctx, mut = t[0] === 'mut' ? 1 : 0) => [...reftype(mut ? t[1] : t, ctx), mut];





// Immediate encoders, keyed by immediate type (IMM in const.js maps op name → immediate type)
// leb into `out` (returning undefined — the write-mode sentinel) or a fresh array
const wleb = (v, out) => { if (out) { uleb(v, out); return } return uleb(v) }

const HANDLER = {
  reversed: (n, c) => { let t = n.pop(), e = n.pop(); return [...uleb(id(e, c.elem)), ...uleb(id(t, c.table))] },
  block: (n, c, op, out) => {
    c.block.push(1)
    isId(instrPeek(n)) && (c.block[n.pop()] = c.block.length)
    let t = n.pop()
    // a type index is an s33: the 64th and past read negative as an unsigned byte
    const b = !t ? [TYPE.void] : t[0] === 'result' ? reftype(t[1], c) : encode.i32(id(t[1], c.type))
    if (out) { for (let i = 0; i < b.length; i++) out.push(b[i]); return }
    return b
  },
  try_table: (n, c) => {
    isId(instrPeek(n)) && (c.block[n.pop()] = c.block.length + 1)
    let blocktype = n.pop()
    let result = !blocktype ? [TYPE.void] : blocktype[0] === 'result' ? reftype(blocktype[1], c) : encode.i32(id(blocktype[1], c.type))
    // Collect catch clauses BEFORE pushing try_table to block stack (catch labels are relative to outer blocks)
    let catches = [], count = 0
    while (instrPeek(n)?.[0] === 'catch' || instrPeek(n)?.[0] === 'catch_ref' || instrPeek(n)?.[0] === 'catch_all' || instrPeek(n)?.[0] === 'catch_all_ref') {
      let clause = n.pop()
      let kind = clause[0] === 'catch' ? 0x00 : clause[0] === 'catch_ref' ? 0x01 : clause[0] === 'catch_all' ? 0x02 : 0x03
      if (kind <= 0x01) catches.push(kind, ...uleb(id(clause[1], c.tag)), ...uleb(blockid(clause[2], c.block)))
      else catches.push(kind, ...uleb(blockid(clause[1], c.block)))
      count++
    }
    c.block.push(1)  // NOW push try_table to block stack after processing catches
    return [...result, ...uleb(count), ...catches]
  },
  end: (_n, c) => (c.block.pop(), []),
  call_indirect: (n, c, op, out) => {
    let t = n.pop(), [, idx] = n.pop()
    if (out) { uleb(id(idx, c.type), out); uleb(id(t, c.table), out); return }
    return [...uleb(id(idx, c.type)), ...uleb(id(t, c.table))]
  },
  br_table: (n, c) => {
    let labels = [], count = 0
    while (instrPeek(n) && (!isNaN(instrPeek(n)) || isId(instrPeek(n)))) (labels.push(...uleb(blockid(n.pop(), c.block))), count++)
    return [...uleb(count - 1), ...labels]
  },
  select: (n, c) => { let r = n.pop() || []; return r.length ? vec(r.map(t => reftype(t, c))) : [] },
  ref_null: (n, c) => { let t = n.pop(); return Array.isArray(t) && t[0] === 'exact' ? [0x62, ...uleb(id(t[1], c.type))] : heaptype(t, c) },
  memarg: (n, c, op, out) => memargEnc(n, op, isIdx(instrPeek(n)) && !isMemParam(instrPeek(n)) ? id(n.pop(), c.memory) : 0, out),
  // memarg + trailing ordering keyword (acquire-release atomics): seqcst=0x00, acqrel=0x01;
  // flags bit 4 signals the ordering byte, placed between align (+memidx) and offset
  memarg_order: (n, c, op, out) => {
    const memIdx = isIdx(instrPeek(n)) && !isMemParam(instrPeek(n)) ? id(n.pop(), c.memory) : 0
    const [a, o] = memarg(n)
    const ord = instrPeek(n) === 'seqcst' ? 0 : instrPeek(n) === 'acqrel' ? 1 : -1
    if (ord >= 0) n.pop()
    const alignVal = (a ?? align(op)) | (memIdx && 0x40) | (ord >= 0 && 0x10)
    if (out) { uleb(alignVal, out); if (memIdx) uleb(memIdx, out); if (ord >= 0) out.push(ord); uleb(o ?? 0, out); return }
    const r = uleb(alignVal)
    if (memIdx) r.push(...uleb(memIdx))
    if (ord >= 0) r.push(ord)
    r.push(...uleb(o ?? 0))
    return r
  },
  opt_memory: (n, c, op, out) => wleb(id(isIdx(instrPeek(n)) ? n.pop() : 0, c.memory), out),
  reftype: (n, c) => { let ht = reftype(n.pop(), c); return ht.length > 1 ? ht.slice(1) : ht },
  reftype2: (n, c) => { let b = blockid(n.pop(), c.block), h1 = reftype(n.pop(), c), h2 = reftype(n.pop(), c), ht = h => h.length > 1 ? h.slice(1) : h; return [((h2[0] !== TYPE.ref) << 1) | (h1[0] !== TYPE.ref), ...uleb(b), ...ht(h1), ...ht(h2)] },
  v128const: (n) => {
    let [t, num] = n.pop().split('x'), bits = +t.slice(1), stride = bits >>> 3; num = +num
    if (t[0] === 'i') {
      let arr = num === 16 ? new Uint8Array(16) : num === 8 ? new Uint16Array(8) : num === 4 ? new Uint32Array(4) : new BigUint64Array(2)
      for (let j = 0; j < num; j++) arr[j] = encode[t].parse(n.pop())
      return [...new Uint8Array(arr.buffer)]
    }
    let arr = new Uint8Array(16)
    for (let j = 0; j < num; j++) arr.set(encode[t](n.pop()), j * stride)
    return [...arr]
  },
  shuffle: (n) => {
    let result = []
    for (let j = 0; j < 16; j++) result.push(parseUint(n.pop(), 32))
    if (typeof instrPeek(n) === 'string' && !isNaN(instrPeek(n))) err(`invalid lane length`)
    return result
  },
  memlane: (n, c, op) => {
    // SIMD lane: [memidx?] [offset/align]* laneidx - memidx present if isId OR (isIdx AND (next is memParam OR isIdx))
    const memIdx = isId(instrPeek(n)) || (isIdx(instrPeek(n)) && (isMemParam(instrPeek(n, 1)) || isIdx(instrPeek(n, 1)))) ? id(n.pop(), c.memory) : 0
    return [...memargEnc(n, op, memIdx), ...uleb(parseUint(n.pop()))]
  },
  // *idx types — write-mode (out present) pushes in place and returns undefined;
  // return-mode hands back a fresh array. The sentinel is EXPLICIT: a boxed-
  // pointer identity compare (`returned !== out`) misfires under the jz kernel.
  labelidx: (n, c, op, out) => wleb(blockid(n.pop(), c.block), out),
  laneidx: (n, c, op, out) => { const v = parseUint(n.pop(), 0xff); if (out) { out.push(v); return } return [v] },
  funcidx: (n, c, op, out) => wleb(id(n.pop(), c.func), out),
  typeidx: (n, c, op, out) => wleb(id(n.pop(), c.type), out),
  tableidx: (n, c, op, out) => wleb(id(n.pop(), c.table), out),
  memoryidx: (n, c, op, out) => wleb(id(n.pop(), c.memory), out),
  globalidx: (n, c, op, out) => wleb(id(n.pop(), c.global), out),
  localidx: (n, c, op, out) => wleb(id(n.pop(), c.local), out),
  dataidx: (n, c, op, out) => wleb(id(n.pop(), c.data), out),
  elemidx: (n, c, op, out) => wleb(id(n.pop(), c.elem), out),
  tagidx: (n, c, op, out) => wleb(id(n.pop(), c.tag), out),
  'memoryidx?': (n, c, op, out) => wleb(id(isIdx(instrPeek(n)) ? n.pop() : 0, c.memory), out),
  stringidx: (n, c, op, out) => { let s = n.pop(), key = s.valueOf(), idx = c.strings.findIndex(x => x.valueOf() === key); if (idx < 0) idx = c.strings.push(s) - 1; return wleb(idx, out) },

  // Value type
  i32: (n, c, op, out) => { if (out) { encode.i32(n.pop(), out); return } return encode.i32(n.pop()) },
  i64: (n, c, op, out) => { if (out) { encode.i64(n.pop(), out); return } return encode.i64(n.pop()) },
  f32: (n, c, op, out) => encode.f32(n.pop(), out),
  f64: (n, c, op, out) => encode.f64(n.pop(), out),
  v128: (n) => encode.v128(n.pop()),

  // Combinations
  typeidx_field: (n, c) => { let typeId = id(n.pop(), c.type); return [...uleb(typeId), ...uleb(id(n.pop(), c.type[typeId][1]))] },
  typeidx_multi: (n, c) => [...uleb(id(n.pop(), c.type)), ...uleb(n.pop())],
  typeidx_dataidx: (n, c) => [...uleb(id(n.pop(), c.type)), ...uleb(id(n.pop(), c.data))],
  typeidx_elemidx: (n, c) => [...uleb(id(n.pop(), c.type)), ...uleb(id(n.pop(), c.elem))],
  typeidx_typeidx: (n, c) => [...uleb(id(n.pop(), c.type)), ...uleb(id(n.pop(), c.type))],
  dataidx_memoryidx: (n, c) => [...uleb(id(n.pop(), c.data)), ...uleb(id(n.pop(), c.memory))],
  memoryidx_memoryidx: (n, c) => [...uleb(id(n.pop(), c.memory)), ...uleb(id(n.pop(), c.memory))],
  tableidx_tableidx: (n, c) => [...uleb(id(n.pop(), c.table)), ...uleb(id(n.pop(), c.table))],

  // stack switching handlers (Phase 3)
  cont_bind: (n, c) => [...uleb(id(n.pop(), c.type)), ...uleb(id(n.pop(), c.type))],
  switch_cont: (n, c) => [...uleb(id(n.pop(), c.type)), ...uleb(id(n.pop(), c.tag))],
  resume: (n, c) => {
    const typeidx = uleb(id(n.pop(), c.type))
    const handlers = []; let cnt = 0
    while (instrPeek(n)?.[0] === 'on') {
      const [, tag, label] = n.pop()
      if (label === 'switch') handlers.push(0x01, ...uleb(id(tag, c.tag)))
      else handlers.push(0x00, ...uleb(id(tag, c.tag)), ...uleb(blockid(label, c.block)))
      cnt++
    }
    return [...typeidx, ...uleb(cnt), ...handlers]
  },
  resume_throw: (n, c) => {
    const typeidx = uleb(id(n.pop(), c.type))
    const exnidx = uleb(id(n.pop(), c.tag))
    const handlers = []; let cnt = 0
    while (instrPeek(n)?.[0] === 'on') {
      const [, tag, label] = n.pop()
      if (label === 'switch') handlers.push(0x01, ...uleb(id(tag, c.tag)))
      else handlers.push(0x00, ...uleb(id(tag, c.tag)), ...uleb(blockid(label, c.block)))
      cnt++
    }
    return [...typeidx, ...exnidx, ...uleb(cnt), ...handlers]
  },
  resume_throw_ref: (n, c) => {
    const typeidx = uleb(id(n.pop(), c.type))
    const handlers = []; let cnt = 0
    while (instrPeek(n)?.[0] === 'on') {
      const [, tag, label] = n.pop()
      if (label === 'switch') handlers.push(0x01, ...uleb(id(tag, c.tag)))
      else handlers.push(0x00, ...uleb(id(tag, c.tag)), ...uleb(blockid(label, c.block)))
      cnt++
    }
    return [...typeidx, ...uleb(cnt), ...handlers]
  }
};


// Instruction bodies are already private, normalized token arrays. Reverse them
// once in place and consume from the end: Array.pop() is O(1), unlike the old
// front-shift whose repeated backing-store moves made a body O(n²). Every
// immediate handler consumes through pop() and peeks through instrPeek(), so no
// per-body wrapper, copied array, or closure is needed (important for watr's
// no-GC self-hosted wasm build).
const instrPeek = (nodes, ahead = 0) => nodes[nodes.length - 1 - ahead]

// instruction encoder — bytes land DIRECTLY in the output stream (write-mode
// handlers push immediates themselves; cold handlers still return small arrays)
const instr = (nodes, ctx, out = []) => {
  nodes.reverse()
  let meta = []

  while (nodes.length) {
    let op = nodes.pop()

    // Handle code metadata marker - store for next instruction
    // ['@metadata', type, data]
    if (op?.[0] === '@metadata') {
      meta.push(op.slice(1))
      continue
    }

    // ;;@ source-location marker — record at the next instruction's byte offset
    // ['@loc', file, line, col, symbol?] sets, bare ['@loc'] clears (#line semantics)
    if (op?.[0] === '@loc') {
      const locs = ctx.loc
      if (locs) {
        const e = [out.length, ...op.slice(1)]
        // same position → last annotation wins
        locs.length && locs[locs.length - 1][0] === out.length ? locs[locs.length - 1] = e : locs.push(e)
      }
      continue
    }

    // Array = unknown instruction passed through from normalize
    if (Array.isArray(op)) {
      op.loc != null && setErrLoc(op.loc)
      err(`Unknown instruction ${op[0]}`)
    }

    const code = OPCODE[op]
    if (typeof code !== 'number') err(`Unknown instruction ${op}`)

    // Attach any pending annotations to this instruction's byte position, then
    // clear — a (@metadata.code.*) annotation applies to the next instruction only
    if (meta.length) {
      for (const [type, data] of meta) ((ctx.meta[type] ??= []).push([out.length, data]))
      meta = []
    }

    const at = out.length
    // unpack: top byte is the page prefix (0xfb-0xfe), low bits the uleb-encoded subopcode
    if (code > 0xffff) { out.push(code >>> 16); uleb(code & 0xffff, out) }
    else out.push(code)

    // immediate encoding
    const imm = IMM[op]
    if (imm) {
      // select: becomes typed select (opcode+1) if next node is an array with result types
      if (op === 'select' && instrPeek(nodes)?.length) incAt(out, at)
      // ref.type|cast: opcode+1 if type is nullable: (ref null $t) or (funcref, anyref, etc.)
      else if (imm === 'reftype' && !op.endsWith('_null') && (instrPeek(nodes)[1] === 'null' || instrPeek(nodes)[0] !== 'ref')) {
        incAt(out, out.length - 1)
      }
      const b = HANDLER[imm](nodes, ctx, op, out)
      if (b) for (let i = 0; i < b.length; i++) out.push(b[i])
    }
  }

  return out.push(0x0b), out
}

// LEB128 byte-width of a non-negative number (7 bits per byte). Non-number
// input (BigInt, numeric string) falls back to the real encoder's length.
const ulebSize = (n) => {
  if (typeof n !== 'number' || n < 0) return uleb(n).length
  let k = 1; n >>>= 7
  while (n) k++, n >>>= 7
  return k
}

// Signed-LEB byte-width of an i32 immediate (mirrors encode.i32's loop).
const slebSize32 = (n) => {
  if (typeof n === 'string') n = i32.parse(n)
  let k = 1
  while (true) {
    const byte = n & 0x7F
    n >>= 7
    if ((n === 0 && (byte & 0x40) === 0) || (n === -1 && (byte & 0x40) !== 0)) return k
    k++
  }
}

// Width of a memarg (align + optional memidx + offset) without building it.
const memargSize = (nodes, op, memIdx = 0) => {
  const [a, o] = memarg(nodes), alignVal = (a ?? align(op)) | (memIdx && 0x40)
  return memIdx ? ulebSize(alignVal) + ulebSize(memIdx) + ulebSize(o ?? 0) : ulebSize(alignVal) + ulebSize(o ?? 0)
}

// Width-only twins of the HOT immediate handlers: identical token consumption
// and ctx side effects (block stack, string interning), integer widths instead
// of materialized byte arrays — immediate allocation dominates instrSize on
// multi-MB modules. Cold immtypes fall back to the real handler's .length, so
// the tables cannot drift; equality with compile().length is invariant-tested.
const SIZE_HANDLER = {}
for (const k in HANDLER) SIZE_HANDLER[k] = (n, c, op) => HANDLER[k](n, c, op).length
Object.assign(SIZE_HANDLER, {
  i32: (n) => slebSize32(n.pop()),
  f32: (n) => (n.pop(), 4),
  f64: (n) => (n.pop(), 8),
  localidx: (n, c) => ulebSize(id(n.pop(), c.local)),
  funcidx: (n, c) => ulebSize(id(n.pop(), c.func)),
  typeidx: (n, c) => ulebSize(id(n.pop(), c.type)),
  tableidx: (n, c) => ulebSize(id(n.pop(), c.table)),
  memoryidx: (n, c) => ulebSize(id(n.pop(), c.memory)),
  globalidx: (n, c) => ulebSize(id(n.pop(), c.global)),
  dataidx: (n, c) => ulebSize(id(n.pop(), c.data)),
  elemidx: (n, c) => ulebSize(id(n.pop(), c.elem)),
  tagidx: (n, c) => ulebSize(id(n.pop(), c.tag)),
  labelidx: (n, c) => ulebSize(blockid(n.pop(), c.block)),
  laneidx: (n) => (parseUint(n.pop(), 0xff), 1),
  memarg: (n, c, op) => memargSize(n, op, isIdx(instrPeek(n)) && !isMemParam(instrPeek(n)) ? id(n.pop(), c.memory) : 0),
  opt_memory: (n, c) => ulebSize(id(isIdx(instrPeek(n)) ? n.pop() : 0, c.memory)),
  'memoryidx?': (n, c) => ulebSize(id(isIdx(instrPeek(n)) ? n.pop() : 0, c.memory)),
  call_indirect: (n, c) => { const t = n.pop(), [, ti] = n.pop(); return ulebSize(id(ti, c.type)) + ulebSize(id(t, c.table)) },
  block: (n, c) => {
    c.block.push(1)
    isId(instrPeek(n)) && (c.block[n.pop()] = c.block.length)
    const t = n.pop()
    return !t ? 1 : t[0] === 'result' ? reftype(t[1], c).length : slebSize32(id(t[1], c.type))
  },
  end: (_n, c) => (c.block.pop(), 0),
  stringidx: (n, c) => {
    const str = n.pop(), key = str.valueOf()
    let idx = c.strings.findIndex(x => x.valueOf() === key)
    if (idx < 0) idx = c.strings.push(str) - 1
    return ulebSize(idx)
  },
})

// Size-only twin of instr(): the byte LENGTH of the encoded instruction stream,
// WITHOUT building the (multi-MB) byte array. Reuses every HANDLER for exact
// immediate widths + index resolution — only `out.push(...bytes)` accumulation is
// replaced by integer summation (the dominant cost on large modules). The
// opcode-value tweaks in instr() (typed-select / nullable-reftype) change a byte
// VALUE, not the length, so they're irrelevant here. MUST equal instr(...).length
// (asserted by the byteSize↔compile invariant test).
const instrSize = (nodes, ctx) => {
  nodes.reverse()
  let size = 0, meta = []
  while (nodes.length) {
    let op = nodes.pop()
    if (op?.[0] === '@metadata') { meta.push(op.slice(1)); continue }
    if (op?.[0] === '@loc') continue // ;;@ marker — no bytes, no size effect
    if (Array.isArray(op)) { op.loc != null && setErrLoc(op.loc); err(`Unknown instruction ${op[0]}`) }
    const code = OPCODE[op]
    if (typeof code !== 'number') err(`Unknown instruction ${op}`)
    let n = code > 0xffff ? 1 + ulebSize(code & 0xffff) : 1
    if (IMM[op]) n += SIZE_HANDLER[IMM[op]](nodes, ctx, op)
    if (meta.length) { for (const [type, data] of meta) ((ctx.meta[type] ??= []).push([size, data])); meta = [] }
    size += n
  }
  return size + 1   // trailing 0x0b (end)
}

// Declare a code item's leading (local …) in ctx.local and take them off the body
// in one splice, the ;;@ markers among them kept, in order, ahead of the
// instructions. A shift a local moved the rest of the body each time: the
// locals times the body.
const takeLocals = (body, ctx) => {
  let i = 0, n = 0
  for (; i < body.length; i++) {
    const node = body[i]
    if (node?.[0] === '@loc') { body[n++] = node; continue }
    if (node?.[0] !== 'local') break
    let [, ...types] = node
    if (isId(types[0])) {
      let nm = types.shift()
      if (nm in ctx.local) err(`Duplicate local ${nm}`)
      else ctx.local[nm] = ctx.local.length
    }
    ctx.local.push(...types)
  }
  // the markers sit at [0, n): move them to just before the first instruction
  for (let j = n; j--;) body[i - n + j] = body[j]
  body.splice(0, i - n)
}

// Size-only twin of build[SECTION.code]: byte LENGTH of one function's code item.
// Mirrors the builder exactly (local setup, squash, metadata bookkeeping, vec
// framing) but uses instrSize for the body — so locals/strings/metadata side
// effects on ctx stay identical, only the body byte array is never materialized.
const codeItemSize = (body, ctx) => {
  let [typeidx, param] = body.shift()
  if (!param) [, [param]] = ctx.type[id(typeidx, ctx.type)]
  ctx.local = Object.create(param); ctx.block = []
  ctx.local.name = 'local'; ctx.block.name = 'block'
  if (ctx._codeIdx === undefined) ctx._codeIdx = 0
  let codeIdx = ctx._codeIdx++
  takeLocals(body, ctx)   // the ;;@ markers it keeps have no bytes
  ctx.meta = {}
  const bytesLen = instrSize(body, ctx)
  let loctypes = ctx.local.slice(param.length).reduce((a, type) => (type == a[a.length - 1]?.[1] ? a[a.length - 1][0]++ : a.push([1, type]), a), [])
  const locals = vec(loctypes.map(([n, t]) => [...uleb(n), ...reftype(t, ctx)]))
  const funcIdx = ctx.import.filter(imp => imp[2][0] === 'func').length + codeIdx
  for (const type in ctx.meta) { for (const inst of ctx.meta[type]) inst[0] += locals.length; ((ctx.metadata ??= {})[type] ??= []).push([funcIdx, ctx.meta[type]]) }
  ctx.local = ctx.block = ctx.meta = null
  const bodyLen = locals.length + bytesLen
  ;(ctx.codeSizePrefix ??= [])[codeIdx] = ulebSize(bodyLen)   // = vec prefix width
  return ulebSize(bodyLen) + bodyLen                          // vec([...locals, ...bytes]).length
}

// instantiation time value initializer (consuming) - normalize then encode + add end byte
const expr = (node, ctx) => instr(normalize([node], ctx), ctx)
// the same for a sequence, folded or flat: (offset i32.const 1 i32.const 2 i32.add)
const exprs = (nodes, ctx) => instr(normalize(nodes.slice().reverse(), ctx), ctx)

// deref id node to numeric idx
// dense index spaces: a resolved name or an in-range number needs no second
// dictionary hit — `n in list` only arbitrates the miss path
const id = (nm, list, n) => (n = isId(nm) ? list[nm] : +nm, n >= 0 && n < list.length ? n : n in list ? n : err(list.name === 'type' ? unknownType(nm) : `Unknown ${list.name} ${nm}`))

// block id - same as id but for block
// index indicates how many block items to pop
const blockid = (nm, block, i) => (
  i = isId(nm) ? block.length - block[nm] : +nm,
  isNaN(i) || i > block.length ? err(`Bad label ${nm}`) : i
)

// consume align/offset params
const memarg = (args) => {
  let align, offset, k, v
  while (isMemParam(instrPeek(args))) [k, v] = args.pop().split('='), k === 'offset' ? offset = +v : k === 'align' ? align = +v : err(`Unknown param ${k}=${v}`)

  if (offset < 0 || offset > 0xffffffff) err(`Bad offset ${offset}`)
  if (align <= 0 || align > 0xffffffff) err(`Bad align ${align}`)
  if (align) ((align = Math.log2(align)) % 1) && err(`Bad align ${align}`)
  return [align, offset]
}

// Encode memarg (align + offset) with default values based on instruction
// If memIdx is non-zero, set bit 6 in alignment flags and insert memIdx after align
const memargEnc = (nodes, op, memIdx = 0, out) => {
  const [a, o] = memarg(nodes), alignVal = (a ?? align(op)) | (memIdx && 0x40)
  if (out) {
    uleb(alignVal, out)
    if (memIdx) uleb(memIdx, out)
    uleb(o ?? 0, out)
    return
  }
  return memIdx ? [...uleb(alignVal), ...uleb(memIdx), ...uleb(o ?? 0)] : [...uleb(alignVal), ...uleb(o ?? 0)]
}

// const ALIGN = {
//   'i32.load': 4, 'i64.load': 8, 'f32.load': 4, 'f64.load': 8,
//   'i32.load8_s': 1, 'i32.load8_u': 1, 'i32.load16_s': 2, 'i32.load16_u': 2,
//   'i64.load8_s': 1, 'i64.load8_u': 1, 'i64.load16_s': 2, 'i64.load16_u': 2, 'i64.load32_s': 4, 'i64.load32_u': 4, 'i32.store': 4,
//   'i64.store': 8, 'f32.store': 4, 'f64.store': 8, 'i32.store8': 1, 'i32.store16': 2, 'i64.store8': 1, 'i64.store16': 2, 'i64.store32': 4,
//   'v128.load': 16, 'v128.load8x8_s': 8, 'v128.load8x8_u': 8, 'v128.load16x4_s': 8, 'v128.load16x4_u': 8, 'v128.load32x2_s': 8, 'v128.load32x2_u': 8, 'v128.load8_splat': 1, 'v128.load16_splat': 2, 'v128.load32_splat': 4, 'v128.load64_splat': 8, 'v128.store': 16,
//   'v128.load': 16, 'v128.load8_lane': 1, 'v128.load16_lane': 2, 'v128.load32_lane': 4, 'v128.load64_lane': 8, 'v128.store8_lane': 1, 'v128.store16_lane': 2, 'v128.store32_lane': 4, 'v128.store64_lane': 8, 'v128.load32_zero': 4, 'v128.load64_zero': 8
// }
const align = (op) => {
  let i = op.indexOf('.', 3) + 1, group = op.slice(1, op[0] === 'v' ? 4 : 3) // type: i32->32, v128->128
  if (op[i] === 'a') i = op.indexOf('.', i) + 1 // skip 'atomic.'
  if (op[0] === 'm') return op.includes('64') ? 3 : 2 // memory.*.wait64 vs wait32/notify
  if (op[i] === 'r') { // rmw: extract size from rmw##
    let m = op.slice(i, i + 6).match(/\d+/)
    return m ? Math.log2(m[0] / 8) : Math.log2(+group / 8)
  }
  // load/store: extract size after operation name
  let k = op[i] === 'l' ? i + 4 : i + 5, m = op.slice(k).match(/(\d+)(x|_|$)/)
  return Math.log2(m ? (m[2] === 'x' ? 8 : m[1] / 8) : +group / 8)
}

// Convert WAT numeric data (i8/i16/i32/i64/f32/f64 lists) to bytes (Phase 2: WAT numeric values)
export const numdata = (item) => {
  if (!Array.isArray(item)) return null
  const [t, ...vs] = item
  if (t !== 'i8' && t !== 'i16' && t !== 'i32' && t !== 'i64' && t !== 'f32' && t !== 'f64') return null
  const out = [], dv = new DataView(new ArrayBuffer(8))
  for (const v of vs) {
    if (t === 'i8') out.push((i32.parse(v) & 0xFF + 0x100) & 0xFF)
    else if (t === 'i16') (dv.setInt16(0, i32.parse(v), true), out.push(...new Uint8Array(dv.buffer, 0, 2)))
    else if (t === 'i32') (dv.setInt32(0, i32.parse(v), true), out.push(...new Uint8Array(dv.buffer, 0, 4)))
    else if (t === 'i64') (dv.setBigInt64(0, BigInt(v), true), out.push(...new Uint8Array(dv.buffer, 0, 8)))
    else if (t === 'f32') out.push(...encode.f32(v))
    else if (t === 'f64') out.push(...encode.f64(v))
  }
  return out
}

// build limits sequence (consuming)
// Memory64: i64 index type uses flags 0x04-0x07 (bit 2 = is_64)
// Custom page sizes (Phase 3): (pagesize N) attr adds bit 3, appends log2(pagesize) as u32
const limits = (node) => {
  const is64 = node[0] === 'i64' && node.shift()
  const shared = node[node.length - 1] === 'shared' && node.pop()
  // custom page size: (pagesize N) sub-node
  const psIdx = node.findIndex(n => Array.isArray(n) && n[0] === 'pagesize')
  let psLog2 = -1
  if (psIdx >= 0) psLog2 = Math.log2(+node.splice(psIdx, 1)[0][1])
  const hasMax = !isNaN(parseInt(node[1]))
  const flag = (psLog2 >= 0 ? 8 : 0) | (is64 ? 4 : 0) | (shared ? 2 : 0) | (hasMax ? 1 : 0)
  // For i64, parse as unsigned BigInt (limits are always unsigned)
  const parse = is64 ? v => {
    if (typeof v === 'bigint') return v
    const str = typeof v === 'string' ? v.replaceAll('_', '') : String(v)
    return BigInt(str)
  } : parseUint
  const ps = psLog2 >= 0 ? uleb(psLog2) : []

  return hasMax
    ? [flag, ...uleb(parse(node.shift())), ...uleb(parse(node.shift())), ...ps]
    : [flag, ...uleb(parse(node.shift())), ...ps]
}

// check if node is valid int in a range
const parseUint = (v, max = 0xFFFFFFFF) => {
  const n = typeof v === 'string' && v[0] !== '+' ? i32.parse(v) : typeof v === 'number' ? v : err(`Bad int ${v}`)
  return n > max ? err(`Value out of range ${v}`) : n
}


// serialize binary array
const vec = a => [...uleb(a.length), ...a.flat()]
