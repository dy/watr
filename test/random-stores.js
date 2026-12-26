// Random functions whose locals take constants often, as written against with their dead constant stores
// dropped (deadset): the result, a thrown value and what each call was handed must agree. Stores stand
// before branches and in their operands, in the arms, tests and values of ifs and blocks, in loops of a few
// rounds, and under handlers of throws that calls make at random, a thrown value's own among them.
import { test } from 'node:test'
import assert from 'node:assert'
import optimize from '../src/optimize.js'
import { parse, print, compile } from './runner.js'

const random = (s) => () => { s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
/** Function `$f` of module `seed`; `g` answers its result or what it throws, the calls' random bits from global `s`. */
const program = (seed) => {
  const r = random(seed * 7919 + 13), int = (n) => Math.floor(r() * n), pick = (a) => a[int(a.length)], chance = (p) => r() < p
  const wide = chance(.15), L = Array.from({ length: wide ? 40 : 2 + int(4) }, (_, i) => '$a' + i)
  let left = 30 + int(60), names = 0, k0 = 1; const blocks = [], tries = []
  const C = () => `(i32.const ${k0++})`
  const get = () => `(local.get ${pick(L)})`
  const expr = (d) => { left--; const k = r()
    if (d <= 0 || left <= 0 || k < .4) return chance(.8) ? get() : C()
    if (k < .5) return `(local.tee ${pick(L)} ${chance(.5) ? C() : expr(d - 1)})`
    if (k < .7) return `(i32.${pick(['add', 'xor', 'mul'])} ${expr(d - 1)} ${expr(d - 1)})`
    if (k < .76) return `(call $m ${expr(d - 1)})`
    if (k < .82) return `(if (result i32) ${cond(d)} (then ${set()} ${expr(d - 1)}) (else ${chance(.5) ? set() : ''} ${expr(d - 1)}))`
    if (k < .9) { const v = `$v${names++}`; return `(block ${v} (result i32) ${chance(.6) ? set() : ''} (drop (br_if ${v} (block (result i32) ${set()} ${expr(d - 1)}) ${cond(d)})) ${chance(.6) ? set() : ''} ${expr(d - 1)})` }
    return `(block (result i32) ${set()} ${expr(d - 1)})` }
  const cond = (d) => chance(.6) ? `(i32.and (call $c) (i32.const ${1 + int(3)}))` : expr(d - 1)
  const set = () => `(local.set ${pick(L)} ${C()})`
  const body = (n, d) => Array.from({ length: n }, () => '\n' + stmt(d)).join('')
  const stmt = (d) => { left--; const k = r()
    if (k < .36 || d <= 0 || left <= 0) return set()
    if (k < .44) return `(local.set ${pick(L)} ${expr(d)})`
    if (k < .5) return `(call $out ${get()})`
    if (k < .58 && blocks.length) return `(br_if ${pick(blocks)} ${cond(d)})`
    if (k < .62 && blocks.length) return `(if ${cond(d)} (then${body(int(3), d - 1)} (br ${pick(blocks)})))`
    if (k < .66 && blocks.length) return `(if ${cond(d)} (then${body(int(2), d - 1)} (br_table ${Array.from({ length: 1 + int(3) }, () => pick(blocks)).join(' ')} (block (result i32) ${set()} (i32.and (call $c) (i32.const 3))))))`
    if (k < .69) return `(if ${cond(d)} (then${body(int(2), d - 1)} (return ${expr(d - 1)})))`
    if (k < .73) return `(if ${cond(d)} (then${body(int(2), d - 1)} (throw $e ${expr(d - 1)})))`
    if (k < .8) return `(if ${cond(d)} (then${body(1 + int(3), d - 1)})${chance(.6) ? ` (else${body(1 + int(3), d - 1)})` : ''})`
    const out = `$x${names++}`
    if (k < .86) { const c = `$k${names++}`
      const inner = () => { blocks.push(out); const b = body(1 + int(4), d - 1); blocks.pop(); return b }
      return chance(.5)
        ? `(block ${out} (local.set ${pick(L)} (block ${c} (result i32) (try_table (catch $e ${c})${inner()}\n (call $t)${chance(.5) ? inner() : ''}) (br ${out}))))`
        : `(block ${out} (block ${c} (try_table (catch_all ${c})${inner()}\n (call $t)) (br ${out}))${body(1 + int(2), d - 1)})` }
    blocks.push(out)
    let s
    if (k < .92) s = `(block ${out}${body(2 + int(4), d - 1)})`
    else { const loop = `$l${names++}`; const head = body(int(3), d - 1); blocks.push(loop); const b = body(1 + int(4), d - 1); blocks.pop()
      s = `(block ${out} (loop ${loop} (br_if ${out} (i32.eqz (call $fuel)))${head}${b}\n${chance(.6) ? `(br ${loop})` : `(br_if ${loop} ${cond(d)})`}))` }
    blocks.pop(); return s }
  const main = body(4 + int(8), 3 + int(3)), read = L.filter(() => chance(wide ? .05 : .3))
  return `(module (tag $e (param i32)) (global $s (export "s") (mut i32) (i32.const 0)) (global $n (export "n") (mut i32) (i32.const 0)) (global $h (export "h") (mut i32) (i32.const 0))
(func $c (result i32) (global.set $s (i32.add (i32.mul (global.get $s) (i32.const 1103515245)) (i32.const 12345))) (i32.shr_u (global.get $s) (i32.const 16)))
(func $fuel (result i32) (global.set $n (i32.sub (global.get $n) (i32.const 1))) (i32.gt_s (global.get $n) (i32.const 0)))
(func $out (param $x i32) (global.set $h (i32.add (i32.mul (global.get $h) (i32.const 31)) (local.get $x))))
(func $m (param $x i32) (result i32) (if (i32.eqz (i32.and (call $c) (i32.const 7))) (then (throw $e (i32.const 77)))) (i32.add (local.get $x) (i32.const 1)))
(func $t (if (i32.eqz (i32.and (call $c) (i32.const 1))) (then (throw $e (i32.const 99)))))
(func $f (result i32) ${L.map(l => `(local ${l} i32)`).join(' ')}${main}
${(read.length ? read : [L[0]]).reduce((a, n) => a ? `(i32.xor (i32.mul ${a} (i32.const 31)) (local.get ${n}))` : `(local.get ${n})`, '')})
(func (export "g") (result i32) (block $z (result i32) (return (try_table (result i32) (catch $e $z) (call $f))))))`
}

const answers = (wat) => {
  const { g, s, n, h } = new WebAssembly.Instance(new WebAssembly.Module(compile(wat))).exports
  return Array.from({ length: 10 }, (_, i) => {
    s.value = i * 7717 + 1; n.value = 40; h.value = 0
    let out
    try { out = g() } catch (e) { out = String(e.message) }
    return `${out},${h.value}`
  }).join(' ')
}
const stores = (n) => !Array.isArray(n) ? 0 : (n[0] === 'local.set' && n[2]?.[0] === 'i32.const' ? 1 : 0) + n.reduce((c, x) => c + stores(x), 0)

test('deadset: random functions of constant stores answer the same without the dead ones', () => {
  let all = 0, kept = 0
  for (let seed = 0; seed < 1500; seed++) {
    const src = program(seed), tree = parse(src), want = answers(src)
    all += stores(tree)
    const out = optimize(tree, 'deadset')
    kept += stores(out)
    assert.equal(answers(print(out)), want, `program ${seed}:\n${src}`)
  }
  assert(kept < all * .5, `${kept} of ${all} stores kept`)
})
