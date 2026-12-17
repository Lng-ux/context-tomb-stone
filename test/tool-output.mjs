// ctm_compact 的返回键必须都在 OUTPUT schema 里（宿主按 additionalProperties:false 校验；
// 多带一个未声明的键，工具调用会被判成「invalid output」）。
import { OUTPUT } from '../lib/dsh-plugin.mjs'

let pass = 0
const ok = (cond, label) => {
  if (!cond) throw new Error(`FAIL: ${label}`)
  pass++
  console.log('ok   ' + label)
}

const props = new Set(Object.keys(OUTPUT.properties ?? {}))
ok(OUTPUT.additionalProperties === false, 'schema 仍是 additionalProperties:false')
ok(props.has('moved') && props.has('saved'), 'moved / saved 已声明')
ok(props.has('note'), 'note 已声明')
ok(props.has('capped'), 'capped 已声明（0.4.6 漏掉过：真的搬了东西就报 invalid output）')

// execute 里会返回的几种形状：每个键都得在 schema 里
const shapes = [
  { moved: 0, saved: 0, note: '先不搬：等 bili 折的那一轮' },
  { moved: 1, saved: 7450, capped: true },
  { moved: 1, saved: 7450, capped: false },
]
for (const shape of shapes) {
  for (const key of Object.keys(shape)) ok(props.has(key), `返回键 ${key} 已声明`)
}

console.log(`\n全部通过（${pass} 条）`)
