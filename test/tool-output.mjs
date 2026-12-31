// ctm_compact 的返回键都必须在 OUTPUT schema 里（宿主按 additionalProperties:false 校验；
// 曾因未声明的 capped 字段把用户刚搬的工具打成 invalid output）。
import { OUTPUT } from '../lib/dsh-plugin.mjs'

let pass = 0
const ok = (cond, label) => {
  if (!cond) throw new Error(`FAIL: ${label}`)
  pass++
  console.log('ok   ' + label)
}

const props = new Set(Object.keys(OUTPUT.properties ?? {}))
ok(OUTPUT.additionalProperties === false, 'schema 声明 additionalProperties:false')
ok(props.has('moved') && props.has('saved'), 'moved / saved 已声明')
ok(props.has('note'), 'note 已声明')
ok(props.has('capped'), 'capped 已声明（0.4.6 漏声明把已搬结果打成 invalid output 的那个）')

for (const shape of [
  { moved: 0, saved: 0, note: '先不搬：等 bili 折叠下一轮' },
  { moved: 1, saved: 7450, capped: true },
  { moved: 1, saved: 7450, capped: false },
]) {
  for (const key of Object.keys(shape)) ok(props.has(key), `返回键 ${key} 已声明`)
}

console.log(`\n全部通过（${pass} 条）`)
