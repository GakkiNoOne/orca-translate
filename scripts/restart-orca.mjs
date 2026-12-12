// 带调试端口重启 Orca（macOS / Windows）。由 worker 以独立进程拉起：Orca 退出后本脚本继续跑，起来后就结束。
// 用法：node restart-orca.mjs <Orca 主程序路径> <端口>
// 只关 Orca 主进程：本插件的注入器、这个脚本自己也是用 Orca 的可执行文件以 Node 模式跑的，不能按程序名一把全杀。
import { execFile, spawn } from 'node:child_process'
import { basename } from 'node:path'

const MAIN = process.argv[2]
const PORT = Number(process.argv[3] || 9333)
const WIN = process.platform === 'win32'
const log = (...a) => console.log(`[restart] ${new Date().toISOString()}`, ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)))
})

async function portUp() {
  try {
    return (await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1000) })).ok
  } catch {
    return false
  }
}

/** Orca 主进程的 pid（不含渲染 / GPU 等子进程，也不含以 Node 模式跑脚本的进程） */
async function mainPids() {
  if (WIN) {
    const ps = `Get-CimInstance Win32_Process -Filter "Name='${basename(MAIN).replace(/'/g, "''")}'" | ForEach-Object { "$($_.ProcessId)\`t$($_.CommandLine)" }`
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps])
    return out.split(/\r?\n/).map((l) => l.split('\t')).filter(([pid, cmd]) => pid && cmd && !/--type=|\.m?js"?(\s|$)/i.test(cmd)).map(([pid]) => Number(pid))
  }
  const out = await run('/bin/ps', ['-axo', 'pid=,command='])
  return out.split('\n').map((l) => l.trim().match(/^(\d+)\s+(.*)$/)).filter((m) => m && (m[2] === MAIN || m[2].startsWith(MAIN + ' '))).map((m) => Number(m[1]))
}

async function quitOrca() {
  const pids = await mainPids()
  if (!pids.length) return
  log('退出 Orca', pids.join(','))
  if (WIN) {
    for (const pid of pids) await run('taskkill.exe', ['/PID', String(pid)])
  } else {
    const app = MAIN.slice(0, MAIN.indexOf('.app/') + 4)
    await run('/usr/bin/osascript', ['-e', `tell application ${JSON.stringify(app)} to quit`])
  }
  for (let i = 0; i < 20; i++) {
    await sleep(500)
    if (!(await mainPids()).length) return
  }
  log('10 秒没退出，强制结束')
  for (const pid of await mainPids()) {
    if (WIN) await run('taskkill.exe', ['/F', '/PID', String(pid)])
    else try { process.kill(pid, 'SIGKILL') } catch {}
  }
  await sleep(1000)
}

function launch() {
  // 去掉 Node 模式开关和 Orca / Electron 给插件进程设的变量，不然新开的 Orca 会以 Node 模式启动或继承插件环境
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ELECTRON_|ORCA_|NODE_OPTIONS$)/i.test(k)))
  const child = spawn(MAIN, [`--remote-debugging-port=${PORT}`, `--remote-allow-origins=http://127.0.0.1:${PORT}`], {
    detached: true,
    stdio: 'ignore',
    env
  })
  child.on('error', (e) => log('启动失败', e.message))
  child.unref()
  log('已启动', MAIN)
}

if (!MAIN) {
  log('缺 Orca 主程序路径')
  process.exit(1)
}
if (await portUp()) {
  log('端口已经开着，不用重启')
  process.exit(0)
}
await quitOrca()
launch()
for (let i = 0; i < 120; i++) {
  if (await portUp()) {
    log('Orca 已带调试端口启动')
    process.exit(0)
  }
  await sleep(500)
}
log('60 秒端口没起来，放弃')
process.exit(1)
