// Orca Translate 注入器：常驻的本机 Node 进程，通过 Orca 的调试端口（默认 9333）把 page/translate.js 注入 Orca 主界面，
// 并替页面调翻译接口（页面里没有 Key，也不能跨域请求）。
// 用法：node injector.mjs <端口> <page/translate.js 路径>；Key 由 worker 通过环境变量 ORCA_TRANSLATE_KEY 传入。
// - 每 5 秒读一次 ~/.orca/orca-translate/config.json：enabled=true 就保证页面里装着最新版（文件一改自动换新），
//   enabled=false 就把页面里的卸掉，然后自己退出
// - Orca 退出后不退出，等端口回来自动补注入；单实例（新进程启动时停掉 pid 文件里的旧进程）
// - 页面 → 本机只走调试协议的绑定 __orcaTranslateCall；页面里的全局名都带 orcaTranslate 前缀，
//   和别的注入类插件（如 orca-hook）同时连同一个端口也互不干扰
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_FILE, DATA_DIR, handleRpc } from './translate.mjs'

const PORT = Number(process.argv[2] || 9333)
const PAGE_SCRIPT = process.argv[3]
const KEY = process.env.ORCA_TRANSLATE_KEY || ''
const PID_FILE = join(DATA_DIR, 'injector.pid')
const NS = '__orcaTranslate'
const BINDING = '__orcaTranslateCall'
const ACK = '__orcaTranslateAck'
const TICK_MS = 5000

const log = (...a) => console.log(`[injector] ${new Date().toISOString()}`, ...a)

mkdirSync(DATA_DIR, { recursive: true })
try {
  const old = JSON.parse(readFileSync(PID_FILE, 'utf8')).pid
  if (old && old !== process.pid) process.kill(old, 'SIGTERM')
} catch {}
writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, port: PORT }))

function exit(code = 0) {
  try {
    if (JSON.parse(readFileSync(PID_FILE, 'utf8')).pid === process.pid) rmSync(PID_FILE, { force: true })
  } catch {}
  process.exit(code)
}
process.on('SIGTERM', () => exit(0))
process.on('SIGINT', () => exit(0))

function enabled() {
  try { return JSON.parse(readFileSync(CONFIG_FILE, 'utf8')).enabled === true } catch { return false }
}

/** 每轮执行的页面脚本：先保证页面 ↔ 本机的通道在，再按开关装 / 卸翻译功能（版本 = 文件内容哈希，没变就跳过） */
function buildScript(on) {
  const src = readFileSync(PAGE_SCRIPT, 'utf8').trim().replace(/;+$/, '')
  const ver = JSON.stringify(createHash('sha1').update(src).digest('hex').slice(0, 12))
  return `(() => {
  const ns = window.${NS} || (window.${NS} = {})
  if (!ns.pending) ns.pending = new Map()
  window.${ACK} = (id, result) => {
    const e = ns.pending.get(id)
    if (e) { ns.pending.delete(id); clearTimeout(e.timer); e.resolve(result || {}) }
  }
  ns.call = (msg, timeoutMs = 45000) => new Promise((resolve) => {
    if (typeof window.${BINDING} !== 'function') return resolve({ ok: false, error: '还没连上本机注入器，稍等几秒再试' })
    const id = 'otr-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
    const timer = setTimeout(() => {
      if (ns.pending.delete(id)) resolve({ ok: false, error: '请求超时 (' + Math.round(timeoutMs / 1000) + 's)' })
    }, timeoutMs)
    ns.pending.set(id, { resolve, timer })
    window.${BINDING}(JSON.stringify({ ...msg, id }))
  })
  const drop = () => {
    if (ns.destroy) { try { ns.destroy() } catch (e) { console.error('[orca-translate]', e) } }
    ns.destroy = null
  }
  if (${on ? 'true' : 'false'}) {
    if (ns.version === ${ver}) return 'same'
    drop()
    ns.version = ${ver}
    try { ns.destroy = (${src}\n)() } catch (e) { console.error('[orca-translate]', e) }
    return 'installed'
  }
  const had = !!ns.destroy
  drop()
  ns.version = null
  return had ? 'removed' : 'absent'
})()`
}

// ---- 每个主界面页面一条常驻连接：走浏览器级 WebSocket + Target.attachToTarget（可以和 DevTools、别的插件的连接并存）----
const live = new Map() // targetId -> { ws, evalExpr }

function ensureLive(t, browserWsUrl) {
  const existing = live.get(t.id)
  if (existing && (existing.ws.readyState === WebSocket.OPEN || existing.ws.readyState === WebSocket.CONNECTING)) return existing
  const mux = Boolean(browserWsUrl)
  const ws = new WebSocket(browserWsUrl || t.webSocketDebuggerUrl)
  let seq = 0
  let sessionId = null
  const pending = new Map()
  const send = (method, params, sid = sessionId) => {
    const id = ++seq
    try { ws.send(JSON.stringify(sid ? { id, sessionId: sid, method, params } : { id, method, params })) } catch {}
    return id
  }
  let resolveReady
  const ready = new Promise((r) => { resolveReady = r })
  const init = () => {
    send('Runtime.enable', {})
    send('Runtime.addBinding', { name: BINDING })
    resolveReady(true)
  }

  ws.onopen = () => {
    if (!mux) return init()
    const id = send('Target.attachToTarget', { targetId: t.id, flatten: true }, null)
    pending.set(id, (m) => {
      sessionId = m?.result?.sessionId || null
      if (!sessionId) {
        resolveReady(false)
        try { ws.close() } catch {}
        return
      }
      init()
    })
  }
  ws.onmessage = (ev) => {
    let m
    try { m = JSON.parse(ev.data) } catch { return }
    if (m.method === 'Target.detachedFromTarget') {
      try { ws.close() } catch {}
      return
    }
    if (m.id && pending.has(m.id)) {
      const cb = pending.get(m.id)
      pending.delete(m.id)
      cb(m)
      return
    }
    if (m.method !== 'Runtime.bindingCalled' || m.params?.name !== BINDING) return
    if (mux && m.sessionId && m.sessionId !== sessionId) return
    let msg
    try { msg = JSON.parse(m.params.payload) } catch { return }
    const ack = (result) => send('Runtime.evaluate', {
      expression: `window.${ACK} && window.${ACK}(${JSON.stringify(msg?.id ?? null)}, ${JSON.stringify(result)})`
    })
    const t0 = Date.now()
    handleRpc(msg, KEY)
      .then((res) => {
        if (msg.type === 'tr:translate') log(`${msg.dir} ${msg.items?.length ?? 0} 段 ${res.cached ? '缓存' : `${Date.now() - t0}ms`}`)
        ack(res)
      })
      .catch((err) => {
        log(`${msg?.type} 失败 (${Date.now() - t0}ms):`, err?.message || err)
        ack({ ok: false, error: err?.message || String(err) })
      })
  }
  const cleanup = () => {
    if (live.get(t.id)?.ws === ws) live.delete(t.id)
    resolveReady(false)
    for (const cb of pending.values()) cb(null)
    pending.clear()
  }
  ws.onclose = cleanup
  ws.onerror = () => {
    try { ws.close() } catch {}
    cleanup()
  }

  const evalExpr = async (expression, timeoutMs = 4000) => {
    if (!(await ready) || ws.readyState !== WebSocket.OPEN) return null
    return new Promise((resolve) => {
      const id = send('Runtime.evaluate', { expression, returnByValue: true })
      const timer = setTimeout(() => { if (pending.delete(id)) resolve(null) }, timeoutMs)
      pending.set(id, (m) => {
        clearTimeout(timer)
        if (!m) return resolve(null)
        const ex = m.result?.exceptionDetails
        resolve(ex ? 'ERR ' + (ex.exception?.description || ex.text) : m.result?.result?.value ?? null)
      })
    })
  }

  const entry = { ws, evalExpr }
  live.set(t.id, entry)
  return entry
}

// 只要 Orca 主界面：排除插件 iframe、内置浏览器里打开的外部网页
const isOrcaPage = (t) =>
  t.type === 'page' && t.webSocketDebuggerUrl && /^(file|app|orca|http:\/\/localhost)/.test(t.url) && !/^https?:\/\/(?!localhost)/.test(t.url)

const lastReport = new Map()
let wasUp = true
let busy = false

async function tick() {
  if (busy) return
  busy = true
  try {
    const on = enabled()
    let targets
    let browserWsUrl = null
    try {
      const [tRes, vRes] = await Promise.all([
        fetch(`http://127.0.0.1:${PORT}/json`, { signal: AbortSignal.timeout(1500) }),
        fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1500) }).catch(() => null)
      ])
      targets = await tRes.json()
      if (vRes?.ok) browserWsUrl = (await vRes.json())?.webSocketDebuggerUrl || null
    } catch {
      if (!on) return exit(0)
      if (wasUp) log(`端口 ${PORT} 不可用，等 Orca 带调试端口启动`)
      wasUp = false
      return
    }
    if (!wasUp) log(`端口 ${PORT} 已连上`)
    wasUp = true
    let script
    try { script = buildScript(on) } catch (e) { log('读取页面脚本失败', e.message); return }
    for (const t of targets) {
      if (!isOrcaPage(t)) continue
      const r = await ensureLive(t, browserWsUrl).evalExpr(script)
      if (r !== null && lastReport.get(t.id) !== r && r !== 'same') log(`${t.url.slice(0, 80)} -> ${r}`)
      if (r !== null) lastReport.set(t.id, r)
    }
    if (!on) {
      log('已关闭，退出')
      return exit(0)
    }
  } finally {
    busy = false
  }
}

log(`启动 pid=${process.pid} 端口=${PORT} Key=${KEY ? '有' : '无'}`)
await tick()
setInterval(tick, TICK_MS)
