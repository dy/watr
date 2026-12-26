// Ambient source/position for err()'s "at line:col" suffix — set by assemble()
// as it walks a module (err.loc/err.src used to be expando properties on the
// `err` function itself; a self-hosted compile-clear-compile loop bump-allocates
// a HASH props table the first time a property lands on a function value, and
// that table dangles across an arena `_clear` between compiles — corrupting the
// SECOND self-host compile. Plain module-level `let`s are a global-set, not a
// dynamic-key write, so they carry no such table and are `_clear`-safe.
let errLoc, errSrc

/**
 * `;;@` source-location annotation (Binaryen convention, C's #line analog):
 * `;;@ file:line:col` or `;;@ file:line:col:symbol`; bare `;;@` clears.
 * Groups: [, file, line, col, symbol] — all undefined for the bare form.
 */
export const LOC = /^;;@(?:[ \t]+(.*?):(\d+):(\d+)(?::(\S+))?)?[ \t]*\r?\n?$/

/**
 * Throws an error with optional source position.
 * Uses the ambient errSrc for source and errLoc for default position.
 * If pos provided or errLoc set, appends "at line:col", plus the original
 * source position from the nearest preceding `;;@` annotation, if any.
 *
 * @param {string} text - Error message
 * @param {number} [pos] - Byte offset in source (defaults to errLoc)
 * @throws {Error}
 */
export const err = (text, pos=errLoc) => {
  if (pos != null && errSrc) {
    let line = 1, col = 1
    for (let i = 0; i < pos && i < errSrc.length; i++) {
      if (errSrc.charCodeAt(i) === 10) line++, col = 1
      else col++
    }
    text += ` at ${line}:${col}`
    // nearest preceding ;;@ annotation → original source position (#line semantics:
    // a bare ;;@ clears, matching LOC with no file group and suppressing the suffix)
    const at = errSrc.lastIndexOf(';;@', pos)
    if (at >= 0) {
      const eol = errSrc.indexOf('\n', at)
      const m = LOC.exec(errSrc.slice(at, eol < 0 ? errSrc.length : eol))
      if (m?.[1] != null) text += ` (${m[1]}:${m[2]}:${m[3]})`
    }
  }
  throw Error(text)
}
// Accessors for the ambient position/source (compile.js is the only writer).
export const setErrLoc = (loc) => { errLoc = loc }
export const setErrSrc = (src) => { errSrc = src }
export const getErrLoc = () => errLoc
export const getErrSrc = () => errSrc

/** Regex to detect invalid underscore placement in numbers */
export const sepRE = /^_|_$|[^\da-f]_|_[^\da-f]/i

/** Regex to match valid integer literals (decimal or hex) */
export const intRE = /^[+-]?(?:0x[\da-f]+|\d+)$/i

const tenc = new TextEncoder();
const tdec = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** UTF-8 encode a JS string to a plain byte array */
export const utf8 = s => [...tenc.encode(s)]
const escape = { n: 10, r: 13, t: 9, '"': 34, "'": 39, '\\': 92 }
const hexDigit = c => c >= 48 && c < 58 ? c - 48 : c >= 97 && c < 103 ? c - 87 : c >= 65 && c < 71 ? c - 55 : -1


/**
 * Convert WAT string literal (with quotes) to byte array.
 * Handles escape sequences: \n, \t, \r, \xx (hex), \u{xxxx} (unicode).
 * Attaches valueOf() returning original string for roundtrip.
 *
 * @param {string} s - String literal including quotes, e.g. '"hello\n"'
 * @returns {number[]} Byte array with valueOf() method
 */
export const str = s => {
  const bytes = [], end = s.length - 1 // inside the quotes
  let wide = '' // characters past ASCII in a row: one may take two code units, so they are encoded together
  const commit = () => {
    const encoded = tenc.encode(wide)
    for (let j = 0; j < encoded.length; j++) bytes.push(encoded[j])
    wide = ''
  }

  for (let i = 1; i < end;) {
    let code = s.charCodeAt(i++)
    if (code > 127) { wide += s[i - 1]; continue }
    if (code === 92) {
      if (i >= end) err('Unterminated string escape')
      // \u{abcd}
      if (s[i] === 'u') {
        const close = s.indexOf('}', i + 2), digits = s.slice(i + 2, close)
        if (s[i + 1] !== '{' || close < 0 || !/^[0-9a-fA-F]+$/.test(digits)) err('Invalid Unicode escape')
        const point = parseInt(digits, 16)
        if (point > 0x10ffff || point >= 0xd800 && point <= 0xdfff) err('Invalid Unicode escape')
        wide += String.fromCodePoint(point)
        i = close + 1
        continue
      }
      // \n, \t, \r
      code = escape[s[i]]
      if (code) i++
      // \00 - raw bytes
      else {
        const hi = hexDigit(s.charCodeAt(i)), lo = hexDigit(s.charCodeAt(i + 1))
        if (hi < 0 || lo < 0) err('Invalid byte escape')
        code = hi * 16 + lo
        i += 2
      }
    }
    if (wide) commit()
    bytes.push(code)
  }
  if (wide) commit()

  bytes.valueOf = () => s
  return bytes
}


/**
 * Unescapes a WAT string literal by parsing escapes to bytes, then UTF-8 decoding.
 * Reuses str() for escape parsing to eliminate duplication.
 *
 * @param {string} s - String with quotes and escapes, e.g. '"hello\\nworld"'
 * @returns {string} Unescaped string without quotes, e.g. 'hello\nworld'
 */
export const unescape = s => tdec.decode(new Uint8Array(str(s)))


// AST traversal — every watr AST node is an s-expression array `[head, ...args]`.

/**
 * Deep clone an AST node.
 * @param {any} node
 * @returns {any}
 */
export const clone = (node) => Array.isArray(node) ? node.map(clone) : node

/**
 * Walk AST depth-first (pre-order), call fn on each node. Read-only.
 * @param {any} node
 * @param {Function} fn - (node, parent, idx) => void
 * @param {any} [parent]
 * @param {number} [idx]
 */
export const walk = (node, fn, parent, idx) => {
  fn(node, parent, idx)
  if (Array.isArray(node)) for (let i = 0; i < node.length; i++) {
    const c = node[i]
    // leaves get their visit inline — half of all nodes are strings/numbers, and a
    // full recursive frame per leaf dominates traversal cost on big modules
    if (Array.isArray(c)) walk(c, fn, node, i)
    else fn(c, node, i)
  }
}

/**
 * walk, ARRAYS ONLY: fn sees every array node (pre-order); string/number leaves
 * are skipped entirely. Most optimizer callbacks guard `!Array.isArray(node)`
 * out as their first act — but in the self-host kernel every leaf visit still
 * pays a full boxed closure call, and leaves are half of all nodes (profiled
 * ~10% of self-host compile inside the walkers). Use plain `walk` when the
 * callback scans FLAT-form tokens (bare string opcodes are leaves — the
 * jump/trap scanners need them); use walkN when the callback only ever acts
 * on arrays.
 */
export const walkN = (node, fn, parent, idx) => {
  fn(node, parent, idx)
  if (Array.isArray(node)) for (let i = 0; i < node.length; i++) {
    const c = node[i]
    if (Array.isArray(c)) walkN(c, fn, node, i)
  }
}

/**
 * Walk AST depth-first (post-order): children are visited before their parent.
 *
 * A node is replaced either way a callback chooses to express it:
 *   - return a new node — walkPost writes it into `parent[idx]`
 *   - mutate `parent[idx]` in place and return undefined — walkPost leaves it
 * so both the transforming (optimize) and mutating (polyfill) styles compose.
 *
 * @param {any} node
 * @param {Function} fn - (node, parent, idx) => newNode | undefined
 * @param {any} [parent]
 * @param {number} [idx]
 * @returns {any} The (possibly replaced) node
 */
export const walkPost = (node, fn, parent, idx) => {
  if (Array.isArray(node)) for (let i = 0; i < node.length; i++) {
    const c = node[i]
    if (Array.isArray(c)) walkPost(c, fn, node, i)
    else { const r = fn(c, node, i); if (r !== undefined) node[i] = r }
  }
  const result = fn(node, parent, idx)
  if (result !== undefined && parent) parent[idx] = result
  return result !== undefined ? result : node
}

/**
 * walkPost, ARRAYS ONLY: children before parents, string/number leaves skipped
 * (leaf REPLACEMENT is impossible here — use walkPost when a callback rewrites
 * flat-form tokens). Same replace contract as walkPost for array nodes.
 */
export const walkPostN = (node, fn, parent, idx) => {
  if (Array.isArray(node)) for (let i = 0; i < node.length; i++) {
    const c = node[i]
    if (Array.isArray(c)) walkPostN(c, fn, node, i)
  }
  const result = fn(node, parent, idx)
  if (result !== undefined && parent) parent[idx] = result
  return result !== undefined ? result : node
}

