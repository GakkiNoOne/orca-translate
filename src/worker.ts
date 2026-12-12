// Orca Translate 的 worker：管开关和设置、把 API Key 存进 Orca 加密存储、拉起常驻注入器 scripts/injector.mjs。
// 注入器独立运行（detached）：worker 空闲退出、Orca 重启后它都还在；Key 在启动注入器时通过环境变量传过去，不落文件。
// 数据目录 ~/.orca/orca-translate/（Windows: %USERPROFILE%\.orca\orca-translate\）。
import type { OrcaWorkerApi } from 'orca/worker'
import type { Provider, TestResult, TranslateSettings, TrStatus } from './protocol'
import { spawn } from 'node:child_process'
import { mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PORT = 9333
const DATA_DIR = join(homedir(), '.orca', 'orca-translate')
/** 面板上显示的数据目录：不带用户名 */
const DATA_DIR_LABEL = process.platform === 'win32' ? '%USERPROFILE%\\.orca\\orca-translate' : '~/.orca/orca-translate'
const CONFIG_FILE = join(DATA_DIR, 'config.json')
const PID_FILE = join(DATA_DIR, 'injector.pid')
const LOG_FILE = join(DATA_DIR, 'injector.log')
const RESTART_LOG = join(DATA_DIR, 'restart.log')
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const INJECTOR = join(ROOT, 'scripts', 'injector.mjs')
const TRANSLATE = join(ROOT, 'scripts', 'translate.mjs')
const RESTART = join(ROOT, 'scripts', 'restart-orca.mjs')
const PAGE_SCRIPT = join(ROOT, 'page', 'translate.js')
const KEY_NAME = 'apiKey'
const LOG_MAX = 2 * 1024 * 1024

const DEFAULT_SETTINGS: TranslateSettings = { provider: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', timeoutSec: 30 }

let lastError: string | null = null

let queue: Promise<unknown> = Promise.resolve()
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn)
  queue = next.catch(() => undefined)
  return next
}

async function readEnabled(orca: OrcaWorkerApi): Promise<boolean> {
  return (await orca.storage.get('enabled')) === true
}

function cleanSettings(v: unknown): TranslateSettings {
  const s = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  const provider: Provider = s.provider === 'anthropic' ? 'anthropic' : 'openai'
  const str = (x: unknown, d: string) => (typeof x === 'string' ? x.trim() : d)
  const t = Number(s.timeoutSec)
  return {
    provider,
    baseUrl: str(s.baseUrl, provider === 'openai' ? DEFAULT_SETTINGS.baseUrl : ''),
    model: str(s.model, provider === 'openai' ? DEFAULT_SETTINGS.model : ''),
    timeoutSec: Number.isFinite(t) ? Math.min(120, Math.max(5, Math.round(t))) : DEFAULT_SETTINGS.timeoutSec
  }
}

async function readSettings(orca: OrcaWorkerApi): Promise<TranslateSettings> {
  return cleanSettings((await orca.storage.get('settings')) ?? DEFAULT_SETTINGS)
}

async function readKey(orca: OrcaWorkerApi): Promise<string> {
  try {
    return (await orca.secrets.get(KEY_NAME)) ?? ''
  } catch {
    return ''
  }
}

/** 本机脚本读的配置：总开关 + 接口设置（Key 不在这里） */
async function writeConfig(orca: OrcaWorkerApi, enabled?: boolean): Promise<void> {
  mkdirSync(DATA_DIR, { recursive: true })
  const on = enabled ?? (await readEnabled(orca))
  writeFileSync(CONFIG_FILE, JSON.stringify({ enabled: on, ...(await readSettings(orca)) }, null, 2))
}

function injectorPid(): number | null {
  try {
    const pid = JSON.parse(readFileSync(PID_FILE, 'utf8')).pid
    if (typeof pid !== 'number') return null
    process.kill(pid, 0)
    return pid
  } catch {
    return null
  }
}

async function portUp(): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1500) })).ok
  } catch {
    return false
  }
}

/** 以 Node 模式跑本插件的脚本：用 Orca 自带的可执行文件，不依赖系统里装没装 node */
function nodeEnv(key: string): NodeJS.ProcessEnv {
  return { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORCA_TRANSLATE_KEY: key }
}

function openLog(file: string): number {
  mkdirSync(DATA_DIR, { recursive: true })
  try {
    if (statSync(file).size > LOG_MAX) rmSync(file, { force: true })
  } catch {
    // 还没有日志
  }
  return openSync(file, 'a')
}

async function startInjector(orca: OrcaWorkerApi): Promise<void> {
  if (injectorPid() !== null) return
  const child = spawn(process.execPath, [INJECTOR, String(PORT), PAGE_SCRIPT], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', openLog(LOG_FILE), openLog(LOG_FILE)],
    env: nodeEnv(await readKey(orca))
  })
  child.unref()
  if (!child.pid) {
    lastError = `注入器启动失败，见 ${LOG_FILE}`
    return
  }
  // 注入器启动后自己也会写 pid 文件，但要几十毫秒；先写上，紧接着查状态才不会误报「未运行」
  writeFileSync(PID_FILE, JSON.stringify({ pid: child.pid, port: PORT }))
  orca.log(`injector started pid=${child.pid}`)
}

function stopInjector(): void {
  const pid = injectorPid()
  if (pid !== null) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // 已退出
    }
  }
  rmSync(PID_FILE, { force: true })
}

async function restartInjector(orca: OrcaWorkerApi): Promise<void> {
  stopInjector()
  await new Promise((r) => setTimeout(r, 300))
  await startInjector(orca)
}

/** Orca 主程序：macOS 上 worker 跑在 Orca Helper 里，要换成 .app 里的主程序；Windows 上就是同一个 exe */
function orcaMainExe(): string {
  const exe = process.execPath
  if (process.platform === 'darwin') {
    const i = exe.indexOf('.app/Contents/')
    if (i >= 0) {
      const app = exe.slice(0, i + 4)
      return join(app, 'Contents', 'MacOS', basename(app, '.app'))
    }
  }
  return exe
}

async function status(orca: OrcaWorkerApi): Promise<TrStatus> {
  const pid = injectorPid()
  return {
    enabled: await readEnabled(orca),
    running: pid !== null,
    pid,
    portUp: await portUp(),
    port: PORT,
    hasKey: (await readKey(orca)) !== '',
    settings: await readSettings(orca),
    dataDir: DATA_DIR_LABEL,
    error: lastError
  }
}

async function noPortHint(): Promise<void> {
  if (!(await portUp())) lastError = `Orca 没有带调试端口 ${PORT} 启动，点「重启 Orca」后生效`
}

async function setEnabled(orca: OrcaWorkerApi, on: boolean): Promise<TrStatus> {
  lastError = null
  await orca.storage.set('enabled', on)
  // 关：只改配置，注入器下一轮卸掉页面里的功能后自己退出
  await writeConfig(orca, on)
  if (on) {
    await startInjector(orca)
    await noPortHint()
  }
  return status(orca)
}

async function save(orca: OrcaWorkerApi, settings: TranslateSettings, key?: string): Promise<TrStatus> {
  lastError = null
  await orca.storage.set('settings', cleanSettings(settings))
  await writeConfig(orca)
  const k = (key ?? '').trim()
  if (k) {
    try {
      await orca.secrets.set(KEY_NAME, k)
    } catch (e) {
      lastError = `Key 没存进 Orca 加密存储：${(e as Error)?.message ?? e}`
      return status(orca)
    }
    // Key 只在启动注入器时传入，换了 Key 要重启它
    if (await readEnabled(orca)) await restartInjector(orca)
  }
  return status(orca)
}

async function clearKey(orca: OrcaWorkerApi): Promise<TrStatus> {
  lastError = null
  await orca.secrets.delete(KEY_NAME)
  if (await readEnabled(orca)) await restartInjector(orca)
  return status(orca)
}

/** 跑 scripts/translate.mjs --test：按当前设置实际翻一句 */
async function test(orca: OrcaWorkerApi): Promise<TestResult> {
  await writeConfig(orca)
  const key = await readKey(orca)
  if (!key) return { ok: false, error: '还没填 API Key' }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TRANSLATE, '--test'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: nodeEnv(key) })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill()
      resolve({ ok: false, error: '超过 130 秒' })
    }, 130_000)
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ ok: false, error: e.message })
    })
    child.on('exit', () => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(out) as TestResult)
      } catch {
        resolve({ ok: false, error: (err || out).slice(0, 300) || '无输出' })
      }
    })
  })
}

async function restartOrca(orca: OrcaWorkerApi): Promise<TrStatus> {
  lastError = null
  await writeConfig(orca)
  if (await readEnabled(orca)) await startInjector(orca)
  if (await portUp()) return status(orca)
  const child = spawn(process.execPath, [RESTART, orcaMainExe(), String(PORT)], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', openLog(RESTART_LOG), openLog(RESTART_LOG)],
    env: nodeEnv('')
  })
  child.unref()
  orca.log('restart script launched')
  return status(orca)
}

/** 开着翻译但注入器没在跑（比如电脑重启过）：补上 */
async function ensure(orca: OrcaWorkerApi): Promise<void> {
  if (!(await readEnabled(orca)) || injectorPid() !== null) return
  await writeConfig(orca)
  await startInjector(orca)
}

/** 状态栏「译」：绿 = 在工作；黄 = 开着但没生效（没端口 / 注入器没跑 / 没 Key）；灰 = 关着 */
async function paintStatusBar(orca: OrcaWorkerApi, s: TrStatus): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  const ok = s.enabled && s.running && s.portUp && s.hasKey
  const why = !s.enabled ? '已关闭' : !s.portUp ? `Orca 没带调试端口 ${s.port} 启动` : !s.hasKey ? '没配 API Key' : !s.running ? '注入器没在跑' : '运行中'
  try {
    await orca.host.call('statusBar.update', {
      id: 'status',
      text: '译',
      icon: 'globe',
      tone: ok ? 'success' : s.enabled ? 'warning' : 'neutral',
      tooltip: `Orca Translate：${why}`
    })
  } catch {
    // 状态栏只是提示，更新失败不影响翻译
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const reply = (fn: () => Promise<TrStatus>) => async () => {
    const s = await serial(fn)
    orca.panels.post('tr.changed', s)
    void paintStatusBar(orca, s)
    return s
  }
  orca.panels.handle('tr.status', () => status(orca))
  orca.panels.handle('tr.setEnabled', ({ enabled }) => reply(() => setEnabled(orca, enabled))())
  orca.panels.handle('tr.save', ({ settings, key }) => reply(() => save(orca, settings, key))())
  orca.panels.handle('tr.clearKey', reply(() => clearKey(orca)))
  orca.panels.handle('tr.test', () => test(orca))
  orca.panels.handle('tr.restartInjector', reply(async () => {
    lastError = null
    await writeConfig(orca)
    await restartInjector(orca)
    await noPortHint()
    return status(orca)
  }))
  orca.panels.handle('tr.restartOrca', reply(() => restartOrca(orca)))
  // 有状态栏项的插件，worker 随 Orca 启动并一直运行：启动时补起注入器，之后每 30 秒自检一次、刷新状态栏
  const check = () => serial(async () => {
    await ensure(orca)
    await paintStatusBar(orca, await status(orca))
  })
  void check()
  const timer = setInterval(() => void check(), 30_000)
  deactivateHook = () => clearInterval(timer)
}

let deactivateHook: (() => void) | null = null

export function deactivate(): void {
  deactivateHook?.()
}
