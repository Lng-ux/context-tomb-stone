/** 启动器接入：给一条命令临时起个代理，用环境变量把它的流量引进来，命令退出就散。
 *
 *  和「baseURL 接入」的区别：不改客户端配置，也不装系统根证书——
 *  证书只经环境变量交给这一个子进程（NODE_EXTRA_CA_CERTS / SSL_CERT_FILE 等），
 *  命令结束，环境变量随之消失。跟 billion-context 的 `bili <client>` 是同一档。
 */
import { spawn } from 'node:child_process'
import { loadOrCreateCA, caPaths } from './ca.mjs'
import { startProxy } from './proxy.mjs'
import { openStore } from './store.mjs'
import { defaultDb, stateHome } from './paths.mjs'

/** 把一个端口的代理写进环境变量（只给子进程）。 */
export function proxyEnv(port, caFile) {
  const url = `http://127.0.0.1:${port}`
  const bypass = '127.0.0.1,localhost,::1'
  return {
    HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url,
    http_proxy: url, https_proxy: url, all_proxy: url,
    NO_PROXY: bypass, no_proxy: bypass,
    // 各语言栈信任我们那张叶证书的方式不同，能覆盖的都写上（多设不伤）。
    NODE_EXTRA_CA_CERTS: caFile,
    SSL_CERT_FILE: caFile,
    CURL_CA_BUNDLE: caFile,
    REQUESTS_CA_BUNDLE: caFile,
    GIT_SSL_CAINFO: caFile,
    AWS_CA_BUNDLE: caFile,
  }
}

/**
 * 起代理 → 跑命令 → 收摊。
 * @returns {Promise<number>} 子进程退出码
 */
export async function runWrapped(argv, { opts = {}, log = console.log } = {}) {
  // 允许 `ctm run -- <cmd>` 的写法
  const cmdArgs = argv[0] === '--' ? argv.slice(1) : argv
  if (!cmdArgs.length) throw new Error('用法：ctm run -- <命令> [参数…]（例：ctm run -- claude）')

  const store = openStore(defaultDb())
  const caDir = caPaths(stateHome()).dir
  const ca = loadOrCreateCA(caDir)

  // 端口给 0：让系统分配，多个 ctm run 并行也不会撞车
  const server = await startProxy({
    port: 0,
    upstream: 'http://127.0.0.1:9', // 启动器档只用 MITM，不靠 baseURL 转发
    store,
    opts,
    log,
    mitm: { ca, hosts: new Set(), allowAll: true, fallthroughFile: null },
  })
  const port = server.address().port
  const caFile = caPaths(caDir).cert

  log(`[ctm run] 代理：http://127.0.0.1:${port}（只对这个子进程生效）`)
  log(`[ctm run] 根证书：${caFile}`)
  log(`[ctm run] 启动：${cmdArgs.join(' ')}`)

  const child = spawn(cmdArgs[0], cmdArgs.slice(1), {
    stdio: 'inherit',
    env: { ...process.env, ...proxyEnv(port, caFile) },
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmdArgs[0]),
  })

  const stop = () => { try { child.kill('SIGINT') } catch { /* already gone */ } }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)

  const code = await new Promise((resolve) => {
    child.once('error', (err) => {
      log(`[ctm run] 起不来：${err.message}`)
      resolve(127)
    })
    child.once('exit', (c, sig) => resolve(c ?? (sig ? 130 : 1)))
  })

  await new Promise((resolve) => server.close(resolve))
  log(`[ctm run] 子进程退出（${code}），代理已收摊`)
  return code
}
