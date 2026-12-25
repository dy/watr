// Random functions over i32 locals, as written against optimized: the result or trap, the global and
// the memory after each call must agree. What compilers leave is drawn often: a local written by one
// tee and read by one copy, two stores of one local close together, a branch out of a statement or of
// an operand between them, loops of a few rounds, a call that writes the global and the memory.
import { test } from 'node:test'
import assert from 'node:assert'
import optimize from '../src/optimize.js'
import { parse, print, compile } from './runner.js'

const random = (s) => () => { s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
const BINARY = ['add', 'sub', 'xor', 'and', 'or', 'mul', 'shl', 'shr_u', 'shr_s', 'eq', 'ne', 'lt_s', 'gt_u', 'rotl']

export const program = (seed) => {
  const r = random(seed * 7919 + 13), int = (n) => Math.floor(r() * n), pick = (a) => a[int(a.length)], chance = (p) => r() < p
  const locals = ['$a', '$b', '$c', '$d', '$e', '$f'].slice(0, 3 + int(4)), all = [...locals, '$p', '$q']
  // the blocks a branch may leave for; the locals of one tee whose one read is still to come
  const blocks = [], pending = []
  let left = 26 + int(40), names = 0, temps = 0, last = null
  const temp = () => { const t = '$t' + temps++; pending.push(t); return t }
  const taken = () => pending.splice(int(pending.length), 1)[0]
  const address = (d) => `(i32.and ${expr(d - 1)} (i32.const 60))`
  const cond = (d) => chance(.35) ? `(i32.lt_s ${expr(d - 1)} (i32.const ${int(9) - 2}))` : chance(.4) ? `(i32.and ${expr(d - 1)} (i32.const ${1 + int(3)}))` : expr(d - 1)
  const body = (n, d) => Array.from({ length: n }, () => '\n' + stmt(d)).join('')
  const expr = (d) => {
    left--
    if (pending.length && chance(.08)) return `(local.get ${taken()})`
    if (d <= 0 || left <= 0 || chance(.28)) return chance(.72) ? `(local.get ${pick(all)})` : chance(.9) ? `(i32.const ${pick([0, 1, 2, 3, 5, 7, -1, 16, 255])})` : '(global.get $g)'
    if (blocks.length && chance(.09)) return `(block (result i32) (br_if ${pick(blocks)} ${cond(d)}) ${expr(d - 1)})`
    const k = r()
    if (k < .24) { const v = expr(d - 1); return `(local.tee ${chance(.55) ? temp() : pick(locals)} ${v})` }
    if (k < .62) return `(i32.${pick(BINARY)} ${expr(d - 1)} ${expr(d - 1)})`
    if (k < .67) return `(i32.eqz ${expr(d - 1)})`
    if (k < .73) return `(select ${expr(d - 1)} ${expr(d - 1)} ${cond(d)})`
    if (k < .79) return `(call $h ${expr(d - 1)})`
    if (k < .83) return `(i32.load ${address(d)})`
    if (k < .89) return `(if (result i32) ${cond(d)} (then${body(int(2), d - 1)} ${expr(d - 1)}) (else${body(int(2), d - 1)} ${expr(d - 1)}))`
    const v = `$v${names++}`
    return `(block ${v} (result i32)${body(int(2), d - 1)} (drop (br_if ${v} ${expr(d - 1)} ${cond(d)}))${body(int(2), d - 1)} ${expr(d - 1)})`
  }
  const stmt = (d) => {
    left--
    if (pending.length && chance(.3)) return `(local.set ${pick(locals)} (local.get ${taken()}))`
    const k = r()
    if (k < .34 || d <= 0 || left <= 0) return `(local.set ${last = last && chance(.35) ? last : pick(locals)} ${chance(.35) ? `(local.get ${pick(all)})` : expr(d)})`
    if (k < .5 && blocks.length) return `(br_if ${pick(blocks)} ${cond(d)})`
    if (k < .54 && blocks.length) return `(if ${cond(d)} (then${body(int(2), d - 1)} (br ${pick(blocks)})))`
    if (k < .59) return `(drop ${expr(d)})`
    if (k < .63) return `(global.set $g ${expr(d)})`
    if (k < .68) return `(i32.store ${address(d)} ${expr(d)})`
    if (k < .8) return `(if ${cond(d)} (then${body(1 + int(3), d - 1)})${chance(.5) ? ` (else${body(1 + int(2), d - 1)})` : ''})`
    if (k < .82) return `(if ${cond(d)} (then (return ${expr(d - 1)})))`
    const out = `$x${names++}`, loop = `$l${names++}`
    blocks.push(out)
    const s = k < .9 ? `(block ${out}${body(2 + int(4), d - 1)})`
      : `(block ${out} (loop ${loop}${chance(.5) ? body(1 + int(3), d - 1) : ''}
(br_if ${out} (i32.eqz (local.get $left)))
(local.set $left (i32.sub (local.get $left) (i32.const 1)))${body(1 + int(5), d - 1)}
${chance(.6) ? `(br ${loop})` : `(br_if ${loop} ${cond(d)})`}))`
    blocks.pop()
    return s
  }
  const main = body(3 + int(6), 3 + int(2)), read = all.filter(() => chance(.3))
  const answer = (read.length ? read : [pick(locals)]).reduce((a, n) => a ? `(i32.xor (i32.mul ${a} (i32.const 31)) (local.get ${n}))` : `(local.get ${n})`, '')
  return `(module (memory (export "memory") 1) (global $g (export "g") (mut i32) (i32.const 0))
(func $h (param $x i32) (result i32)
(global.set $g (i32.add (i32.mul (global.get $g) (i32.const 7)) (local.get $x)))
(i32.store (i32.const 64) (i32.add (i32.load (i32.const 64)) (i32.const 1)))
(i32.xor (local.get $x) (i32.const 85)))
(func (export "f") (param $p i32) (param $q i32) (result i32) ${[...locals, ...Array.from({ length: temps }, (_, i) => '$t' + i), '$left'].map(l => `(local ${l} i32)`).join(' ')}
(local.set $left (i32.const 5))${main}
${answer}))`
}

const ARGS = [[0, 0], [1, 2], [3, -1], [-7, 5], [2, 16], [100, 0]]
export const answers = (wat) => {
  const { f, g, memory } = new WebAssembly.Instance(new WebAssembly.Module(compile(wat))).exports
  return ARGS.map((args) => {
    let out
    try { out = f(...args) } catch (e) { out = e.message }
    return `f(${args}) = ${out}, g ${g.value}, memory ${new Int32Array(memory.buffer, 0, 17)}`
  })
}

// (the last: the passes a compiler that inlines and hoists on its own asks for)
const OPTIONS = ['propagate', true, 'size', 'speed',
  { profile: 'speed', loopify: false, devirt: true, licm: true, lsr: true, ifset: true, lazySelect: true, conditions: true, bool: true, valueNumber: true, schedule: true }]
test('random functions over locals answer the same optimized', () => {
  for (let seed = 0; seed < 600; seed++) {
    const src = program(seed), want = answers(src)
    for (const options of OPTIONS)
      assert.deepEqual(answers(print(optimize(parse(src), options))), want, `program ${seed} at ${JSON.stringify(options)}:\n${src}`)
  }
})
