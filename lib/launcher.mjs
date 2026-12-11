/** 启动器接入：给一条命令临时起个代理，用环境变量把它的流量引进来，命令退出就散。
 *
 *  和「baseURL 接入」的区别：不改客户端配置，也不装系统根证书——
 *  证书只经环境变量交给这一个子进程（NODE_EXTRA_CA_CERTS / SSL_CERT_FILE 等），
 *  命令结束，环境变量随之消失。跟 billion-context 的 `bili <client>` 是同一档。
 */
import { spawn } from 'node:child_process'
import { loadOrCreateCA, caPaths, buildCombinedBundle } from './ca.mjs'
import { startProxy } from './proxy.mjs'
import { openStore } from './store.mjs'
import { defaultDb, stateHome } from './paths.mjs'
import { DEFAULT_MITM_HOSTS } from './mitm.mjs'
import path from 'node:path'

/** 把一个端口的代理写进环境变量（只给子进程）。 */
export function proxyEnv(port, caFile, bundleFile = caFile) {
  const url = `http://127.0.0.1:${port}`
  const bypass = '127.0.0.1,localhost,::1'
  // NODE_EXTRA_CA_CERTS 是「追加」，给我们的根就够；
  // SSL_CERT_FILE / CURL_CA_BUNDLE 等是「替换」，必须给合并包，否则别的 https 全不认。
  return {
    HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url,
    http_proxy: url, https_proxy: url, all_proxy: url,
    NO_PROXY: bypass, no_proxy: bypass,
    NODE_EXTRA_CA_CERTS: bundleFile,
    SSL_CERT_FILE: bundleFile,
    CURL_CA_BUNDLE: bundleFile,
    REQUESTS_CA_BUNDLE: bundleFile,
    GIT_SSL_CAINFO: bundleFile,
    AWS_CA_BUNDLE: bundleFile,
  }
}

/**
 * 起代理 → 跑命令 → 收摊。
 * @returns {Promise<number>} 子进程退出码
 */
/** 合并而不是覆盖：用户原有的 NODE_EXTRA_CA_CERTS / NO_PROXY 不能被我们压掉。 */
function mergedEnv(extra) {
  const env = { ...process.env, ...extra }
  if (process.env.NODE_EXTRA_CA_CERTS && extra.NODE_EXTRA_CA_CERTS) {
    env.NODE_EXTRA_CA_CERTS = `${process.env.NODE_EXTRA_CA_CERTS}${path.delimiter}${extra.NODE_EXTRA_CA_CERTS}`
  }
  if (process.env.NO_PROXY) env.NO_PROXY = `${process.env.NO_PROXY},${extra.NO_PROXY}`
  if (process.env.no_proxy) env.no_proxy = `${process.env.no_proxy},${extra.NO_PROXY}`
  return env
}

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
    mitm: { ca, hosts: new Set(DEFAULT_MITM_HOSTS), allowAll: false, fallthroughFile: null },
  })
  const port = server.address().port
  const caFile = caPaths(caDir).cert
  // 合并根（自己的 + 系统库里的）；拿不到就退回只给我们的根——那时替换型变量只对白名单域名有效。
  const bundle = buildCombinedBundle(ca, caPaths(caDir).combined)
  const bundleFile = bundle.ok ? bundle.path : caFile

  log(`[ctm run] 代理：http://127.0.0.1:${port}（只对这个子进程生效）`)
  log(`[ctm run] 根证书：${caFile}`)
  log(bundle.ok ? `[ctm run] 合并根：${bundle.path}（含 ${bundle.systemRoots} 张系统根，不装库也能用）` : `[ctm run] 合并根：不可用（${bundle.reason}），退回单根`)
  log(`[ctm run] 启动：${cmdArgs.join(' ')}`)

  const child = spawn(cmdArgs[0], cmdArgs.slice(1), {
    stdio: 'inherit',
    env: mergedEnv(proxyEnv(port, caFile, bundleFile)),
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

  await new Promise((resolve) => {
    server.closeAllConnections?.()
    const timer = setTimeout(resolve, 2000)
    server.close(() => { clearTimeout(timer); resolve() })
  })
  log(`[ctm run] 子进程退出（${code}），代理已收摊`)
  return code
}
