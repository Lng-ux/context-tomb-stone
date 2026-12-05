// 账本用的是 node:sqlite（Node 22 起才有）。更老的版本连模块都加载不了，
// 所以必须在任何重模块被求值之前先拦下来：bin/ctm.mjs 的第一行 import 就是它。
const major = Number(process.versions.node.split('.')[0])
if (!Number.isFinite(major) || major < 22) {
  process.stderr.write(
    `context-tomb-stone 需要 Node 22 或更新（当前 v${process.versions.node}）。\n` +
    `账本用的是 Node 自带的 node:sqlite，Node 22 之前没有这个模块。\n` +
    `升级：https://nodejs.org/ 或 nvm install 22\n`,
  )
  process.exit(1)
}
