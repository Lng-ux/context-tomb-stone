/** 安装路径验证：不同平台的 home 环境变量下，数据目录/账本路径是否落在该落的地方 */
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const entry = pathToFileURL(path.resolve('lib/paths.mjs')).href
const probe = `
import { stateHome, defaultDb, dshHome, sessionsRoot } from ${JSON.stringify(entry)}
console.log(JSON.stringify({ stateHome: stateHome(), defaultDb: defaultDb(), dshHome: dshHome(), sessionsRoot: sessionsRoot() }))
`

const sub = (...p) => p.join(path.sep)
const cases = [
  {
    name: 'CTM_HOME 优先',
    env: { CTM_HOME: sub('D:', 'tmp', 'ctm-home') },
    check: (r) => r.defaultDb === sub('D:', 'tmp', 'ctm-home', 'ledger.sqlite'),
  },
  {
    name: 'XDG_STATE_HOME',
    env: { XDG_STATE_HOME: sub('C:', 'xdg-state') },
    check: (r) => r.defaultDb === sub('C:', 'xdg-state', 'context-tomb-stone', 'ledger.sqlite'),
  },
  process.platform === 'win32'
    ? {
        name: 'LOCALAPPDATA（Windows）',
        env: { LOCALAPPDATA: sub('C:', 'Users', 'x', 'AppData', 'Local') },
        check: (r) => r.defaultDb === sub('C:', 'Users', 'x', 'AppData', 'Local', 'context-tomb-stone', 'ledger.sqlite'),
      }
    : {
        name: 'LOCALAPPDATA 在非 Windows 被忽略',
        env: { LOCALAPPDATA: sub('C:', 'Users', 'x', 'AppData', 'Local') },
        check: (r) => r.defaultDb === sub(os.homedir(), '.local', 'state', 'context-tomb-stone', 'ledger.sqlite'),
      },
  {
    name: 'DSH_HOME（原料目录）',
    env: { DSH_HOME: sub('E:', 'dsh-home') },
    check: (r) => r.sessionsRoot === sub('E:', 'dsh-home', 'sessions'),
  },
]

const clean = { ...process.env }
for (const k of ['CTM_HOME', 'XDG_STATE_HOME', 'LOCALAPPDATA', 'DSH_HOME']) delete clean[k]

const fails = []
for (const c of cases) {
  const env = { ...clean, ...c.env }
  const out = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', probe], { env, encoding: 'utf8' }),
  )
  if (!c.check(out)) fails.push(`${c.name}\n  got  ${JSON.stringify(out)}`)
}

if (fails.length) {
  console.error('FAIL\n- ' + fails.join('\n- '))
  process.exit(1)
}
console.log(`PASS 安装路径 ${cases.length}/${cases.length}：${cases.map((c) => c.name).join(' / ')}`)
