// 翻译后端：跑在本机 Node 进程里（注入器 injector.mjs 调用；面板的「测试」按钮也通过命令行调用）。
// - 接口两种，都是直接发 HTTP，不装任何依赖：
//   openai    = OpenAI 兼容的 {baseUrl}/chat/completions（DeepSeek 等）
//   anthropic = Anthropic 的 {baseUrl}/v1/messages
// - API Key 由插件 worker 从 Orca 的加密存储里取出，通过环境变量 ORCA_TRANSLATE_KEY 传进来，不落文件
// - 数据都在 ~/.orca/orca-translate/（Windows 是 %USERPROFILE%\.orca\orca-translate\）：
//   translations/<哈希>.json 译文缓存 / sent.json 发送前的中文原话 / sessions.json 哪些对话开了发送前翻译
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DATA_DIR = join(homedir(), '.orca', 'orca-translate')
export const CONFIG_FILE = join(DATA_DIR, 'config.json')
const CACHE_DIR = join(DATA_DIR, 'translations')
const SENT_FILE = join(DATA_DIR, 'sent.json')
const SENT_MAX = 3000
const SESSIONS_FILE = join(DATA_DIR, 'sessions.json')

export const DEFAULTS = {
  provider: 'openai', // 'openai' | 'anthropic'
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  timeoutSec: 30
}
const ANTHROPIC_BASE = 'https://api.anthropic.com'
const ANTHROPIC_MODEL = 'claude-opus-5-5'
// 中转不认新版本号时可改成 2023-06-01，请求体两个版本都适用（没传 temperature 等新版本会拒绝的字段）
const ANTHROPIC_VERSION = '2026-10-21'

const sha1 = (s) => createHash('sha1').update(s).digest('hex')

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback }
}

function writeJson(file, value) {
  mkdirSync(DATA_DIR, { recursive: true })
  writeFileSync(file, JSON.stringify(value))
}

/** 当前设置：config.json 里的值盖在默认值上 */
export function readOptions() {
  const c = readJson(CONFIG_FILE, {})
  return { ...DEFAULTS, ...(c && typeof c === 'object' ? c : {}) }
}

// ---- 提示词 ----
const COMMON_RULES = `Input is JSON {"items": [...]}. Reply with JSON {"t": [...]} only: exactly one translation per item, same order, no extra keys, no commentary.
Rules:
- Placeholders like ⟦0⟧ must appear in your output exactly as given, each exactly once.
- Tags like <t0>...</t0> wrap formatted text: keep every tag exactly (same number), translate only the text between them.
- Never translate or change code, file paths, URLs, shell commands, identifiers (camelCase, snake_case, CONSTANTS), version numbers, error messages quoted from tools, or names already written in Latin letters.
- Keep line breaks and markdown markers (#, -, *, 1., >, |) as they are.
- If an item is already in the target language, return it unchanged.`

const PROMPTS = {
  zh2en: `You translate a software developer's messages to an AI coding agent from Chinese into clear, natural, precise English. Preserve intent and tone; do not add or drop information; do not answer the message.\n${COMMON_RULES}`,
  en2zh: `You translate an AI coding agent's replies from English into natural Simplified Chinese for a Chinese software developer. Keep common technical terms in English where Chinese developers normally do (e.g. commit, merge request, token, API, bug). Do not add or drop information.\n${COMMON_RULES}`
}

function parseT(text, n) {
  const s = String(text ?? '')
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a < 0 || b <= a) throw new Error('模型没返回 JSON')
  let obj
  try { obj = JSON.parse(s.slice(a, b + 1)) } catch { throw new Error('模型返回的 JSON 解析失败') }
  const t = obj?.t
  if (!Array.isArray(t) || t.length !== n || t.some((x) => typeof x !== 'string')) throw new Error(`译文条数不对（要 ${n} 条）`)
  return t
}

// ---- HTTP ----
async function postJson(url, headers, body, timeoutMs) {
  let res
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (e) {
    const what = `${e?.name} ${e?.message}`
    throw new Error(/timeout|abort/i.test(what) ? `${Math.round(timeoutMs / 1000)} 秒没响应` : `连不上 ${url}：${e?.cause?.code || e?.message}`)
  }
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch {}
  if (!res.ok) {
    const msg = data?.error?.message || text.slice(0, 200)
    if (res.status === 401) throw new Error(`API Key 无效（401）：${msg}`)
    if (res.status === 429) throw new Error(`被限流了，稍后再试（429）：${msg}`)
    throw new Error(`接口返回 ${res.status}：${msg}`)
  }
  if (!data) throw new Error('接口返回的不是 JSON')
  return data
}

const trimBase = (u, fallback) => String(u || fallback).trim().replace(/\/+$/, '')

async function callOpenAI(cfg, key, system, user, timeoutMs) {
  const base = trimBase(cfg.baseUrl, DEFAULTS.baseUrl)
  const data = await postJson(`${base}/chat/completions`, { authorization: `Bearer ${key}` }, {
    model: cfg.model || DEFAULTS.model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    response_format: { type: 'json_object' },
    stream: false
  }, timeoutMs)
  return data?.choices?.[0]?.message?.content ?? ''
}

async function callAnthropic(cfg, key, system, user, timeoutMs) {
  // 地址填到 /v1 也行，统一去掉再拼 /v1/messages
  const base = trimBase(cfg.baseUrl, ANTHROPIC_BASE).replace(/\/v1$/, '')
  const data = await postJson(`${base}/v1/messages`, { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION }, {
    model: cfg.model || ANTHROPIC_MODEL,
    max_tokens: 16000,
    system,
    messages: [{ role: 'user', content: user }]
  }, timeoutMs)
  if (data.stop_reason === 'refusal') throw new Error('模型拒绝翻译这段内容')
  if (data.stop_reason === 'max_tokens') throw new Error('内容太长，译文被截断')
  return (data.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('')
}

// ---- 翻译（带缓存）----
export async function translate(cfgIn, key, dir, items) {
  const cfg = { ...DEFAULTS, ...cfgIn }
  if (!PROMPTS[dir]) throw new Error(`不支持的方向 ${dir}`)
  if (!Array.isArray(items) || !items.length) return { items: [], cached: true }
  const cacheKey = sha1(JSON.stringify([dir, cfg.provider, cfg.model, items]))
  const cacheFile = join(CACHE_DIR, `${cacheKey}.json`)
  if (existsSync(cacheFile)) {
    const c = readJson(cacheFile, null)
    if (Array.isArray(c?.out) && c.out.length === items.length) return { items: c.out, cached: true }
  }
  if (!key) throw new Error('没配 API Key：打开 Orca Translate 面板填上')
  const timeoutMs = Math.max(5, Number(cfg.timeoutSec) || DEFAULTS.timeoutSec) * 1000
  const user = JSON.stringify({ items })
  const call = cfg.provider === 'anthropic' ? callAnthropic : callOpenAI
  const out = parseT(await call(cfg, key, PROMPTS[dir], user, timeoutMs), items.length)
  mkdirSync(CACHE_DIR, { recursive: true })
  writeFileSync(cacheFile, JSON.stringify({ dir, model: cfg.model, at: Date.now(), src: items, out }))
  return { items: out, cached: false }
}

// ---- 每个对话的开关：{ "<对话 scope>": true }，新对话默认关 ----
function readSessions() {
  const v = readJson(SESSIONS_FILE, {})
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
}

function setSession(scope, on) {
  const all = readSessions()
  if (on) all[scope] = true
  else delete all[scope]
  writeJson(SESSIONS_FILE, all)
  return all
}

// ---- 发送前的中文原文（按英文译文的哈希存，用来在自己的消息上点「ZH」时显示原话）----
// 输入框里的附件在文字里是 [Image](orca-image:…) 这种引用，气泡里不显示，存和查之前都去掉
const stripRefs = (s) => String(s ?? '').replace(/!?\[[^\]\n]*\]\((?:orca-[a-z-]+|file):[^)\s]*\)/g, ' ')
const normEn = (s) => stripRefs(s).replace(/\s+/g, ' ').trim()

function remember(en, zh) {
  const all = readJson(SENT_FILE, {}) || {}
  all[sha1(normEn(en))] = { zh: stripRefs(zh).replace(/[ \t]+\n/g, '\n').trim(), at: Date.now() }
  const keys = Object.keys(all)
  if (keys.length > SENT_MAX) {
    keys.sort((a, b) => (all[a].at || 0) - (all[b].at || 0)).slice(0, keys.length - SENT_MAX).forEach((k) => delete all[k])
  }
  writeJson(SENT_FILE, all)
}

/** 页面发来的消息（type 以 tr: 开头）；key 来自注入器的环境变量 */
export async function handleRpc(msg, key) {
  switch (msg?.type) {
    case 'tr:translate': {
      const t0 = Date.now()
      const r = await translate(readOptions(), key, msg.dir, msg.items)
      return { ok: true, items: r.items, cached: r.cached, ms: Date.now() - t0 }
    }
    case 'tr:remember':
      if (typeof msg.en === 'string' && typeof msg.zh === 'string' && msg.en.trim()) remember(msg.en, msg.zh)
      return { ok: true }
    case 'tr:original': {
      const hit = (readJson(SENT_FILE, {}) || {})[sha1(normEn(msg.en))]
      return { ok: true, zh: hit?.zh ?? null }
    }
    case 'tr:status':
      return { ok: true, hasKey: !!key, sessions: readSessions() }
    case 'tr:session-set':
      if (typeof msg.scope !== 'string' || !msg.scope) return { ok: false, error: '缺 scope' }
      return { ok: true, sessions: setSession(msg.scope, !!msg.on) }
    default:
      return { ok: false, error: `未知消息 ${msg?.type}` }
  }
}

// ---- 命令行自测（面板「测试」按钮经 worker 调用）：node translate.mjs --test ----
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[2] === '--test') {
  const opts = readOptions()
  const t0 = Date.now()
  const done = (o) => { process.stdout.write(JSON.stringify(o)); process.exit(0) }
  translate(opts, process.env.ORCA_TRANSLATE_KEY || '', 'zh2en', [`你好，帮我看下这个 bug（${new Date().toLocaleTimeString()}）`])
    .then((r) => done({ ok: true, text: r.items[0], ms: Date.now() - t0, model: opts.model || (opts.provider === 'anthropic' ? ANTHROPIC_MODEL : DEFAULTS.model) }))
    .catch((e) => done({ ok: false, error: e.message, ms: Date.now() - t0 }))
}
