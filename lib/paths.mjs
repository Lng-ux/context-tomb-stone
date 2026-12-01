import os from 'node:os'
import path from 'node:path'

/**
 * 我们自己的数据，永远不放在任何 harness 的目录里。
 * CTM_HOME 优先；否则 XDG_STATE_HOME/context-tomb-stone；Windows 退到 LOCALAPPDATA。
 */
export function stateHome() {
  const override = process.env.CTM_HOME?.trim()
  if (override) return override

  const xdg = process.env.XDG_STATE_HOME?.trim()
  if (xdg) return path.join(xdg, 'context-tomb-stone')

  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA?.trim()
    if (local) return path.join(local, 'context-tomb-stone')
  }

  return path.join(os.homedir(), '.local', 'state', 'context-tomb-stone')
}

export function defaultDb() {
  return path.join(stateHome(), 'ledger.sqlite')
}

export function dshHome() {
  const env = process.env.DSH_HOME?.trim()
  return env && env.length > 0 ? env : path.join(os.homedir(), '.dsh')
}

/** 会话目录：~/.dsh/sessions/<workspace>/<session-id>/ */
export function sessionsRoot() {
  return path.join(dshHome(), 'sessions')
}
