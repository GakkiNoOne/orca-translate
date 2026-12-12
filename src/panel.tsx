// Orca Translate 面板：总开关、接口设置、API Key（存 Orca 加密存储）、注入器状态、带调试端口重启 Orca。
import { atom, Badge, Button, Heading, Input, plugin, read, Row, Select, set, Stack, Switch, Text, type PanelContext } from 'orca'
import type { TrStatus } from './protocol'

const state = atom<TrStatus | null>(null)
const busy = atom(false)
// 表单：打开面板时从 status.settings 灌进来；Key 只在输入框里临时存在，保存后清空
const provider = atom('openai')
const baseUrl = atom('')
const model = atom('')
const timeout = atom('30')
const keyText = atom('')
const msg = atom<{ tone: 'success' | 'danger' | 'neutral'; text: string } | null>(null)
const confirmRestart = atom(false)
const DS_BASE = 'https://api.deepseek.com'
const DS_MODEL = 'deepseek-chat'

function fill(s: TrStatus): void {
  set(provider, s.settings.provider)
  set(baseUrl, s.settings.baseUrl)
  set(model, s.settings.model)
  set(timeout, String(s.settings.timeoutSec))
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('tr.changed', (s) => set(state, s)))
  void plugin.request('tr.status').then((s) => {
    set(state, s)
    fill(s)
  })
  // 面板开着时每 5 秒刷新状态（注入器 / 调试端口可能在面板外变化）；只刷状态，不动正在编辑的表单
  const timer = setInterval(() => {
    if (!read(busy)) void plugin.request('tr.status').then((s) => set(state, s)).catch(() => undefined)
  }, 5000)
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) })
}

async function run(p: Promise<TrStatus>): Promise<void> {
  set(busy, true)
  try {
    set(state, await p)
  } finally {
    set(busy, false)
  }
}

function switchProvider(v: string): void {
  set(provider, v)
  // 只预填 DeepSeek：切到 Anthropic 时清掉 DeepSeek 的地址 / 模型（留空 = 官方默认），切回来再填上
  if (v === 'anthropic') {
    if (read(baseUrl) === DS_BASE) set(baseUrl, '')
    if (read(model) === DS_MODEL) set(model, '')
  } else {
    if (!read(baseUrl)) set(baseUrl, DS_BASE)
    if (!read(model)) set(model, DS_MODEL)
  }
}

async function save(): Promise<void> {
  if (read(busy)) return
  const key = read(keyText).trim()
  set(msg, null)
  await run(plugin.request('tr.save', {
    settings: {
      provider: read(provider) === 'anthropic' ? 'anthropic' : 'openai',
      baseUrl: read(baseUrl).trim(),
      model: read(model).trim(),
      timeoutSec: Number(read(timeout)) || 30
    },
    ...(key ? { key } : {})
  }))
  set(keyText, '')
  const s = read(state)
  if (s && !s.error) set(msg, { tone: 'success', text: key ? '已保存，Key 已存进 Orca 加密存储' : '已保存' })
}

async function clearKey(): Promise<void> {
  if (read(busy)) return
  await run(plugin.request('tr.clearKey'))
  set(msg, { tone: 'neutral', text: '已删除 Key' })
}

async function testIt(): Promise<void> {
  if (read(busy)) return
  set(busy, true)
  set(msg, { tone: 'neutral', text: '测试中…' })
  try {
    const r = await plugin.request('tr.test')
    set(msg, r.ok
      ? { tone: 'success', text: `通了（${r.ms} ms，${r.model}）：${r.text}` }
      : { tone: 'danger', text: `失败：${r.error ?? '未知错误'}` })
  } finally {
    set(busy, false)
  }
}

function restartOrca(): void {
  if (!read(confirmRestart)) {
    set(confirmRestart, true)
    return
  }
  set(confirmRestart, false)
  // Orca 会退出，请求可能拿不到回复
  void run(plugin.request('tr.restartOrca')).catch(() => undefined)
}

export default function Panel() {
  const s = read(state)
  const isBusy = read(busy)
  const isAnthropic = read(provider) === 'anthropic'
  const m = read(msg)
  const altKey = typeof navigator !== 'undefined' && !/Mac/i.test(navigator.platform) ? 'Alt' : 'Option'
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Orca Translate</Heading>
        <Badge tone={s?.enabled && s.running && s.portUp ? 'success' : 'neutral'}>
          {!s ? '…' : !s.enabled ? '已关闭' : !s.portUp ? '无调试端口' : s.running ? '运行中' : '未运行'}
        </Badge>
      </Row>
      <Switch
        label="对话翻译：发送前中文转英文，消息上「EN | ZH」切换"
        checked={s?.enabled ?? false}
        disabled={!s || isBusy}
        onChange={(on) => void run(plugin.request('tr.setEnabled', { enabled: on }))}
      />

      <Stack gap="xs">
        <Text weight="semibold">翻译接口</Text>
        <Select
          label="接口类型"
          value={read(provider)}
          options={[
            { value: 'openai', label: 'OpenAI 兼容（DeepSeek 等）' },
            { value: 'anthropic', label: 'Anthropic（/v1/messages）' }
          ]}
          onChange={switchProvider}
        />
        <Input
          label="Base URL"
          value={read(baseUrl)}
          placeholder={isAnthropic ? '留空 = https://api.anthropic.com' : DS_BASE}
          onChange={(v) => set(baseUrl, v)}
        />
        <Input
          label="模型"
          value={read(model)}
          placeholder={isAnthropic ? '留空 = claude-opus-5-5' : DS_MODEL}
          onChange={(v) => set(model, v)}
        />
        <Input label="超时（秒）" value={read(timeout)} onChange={(v) => set(timeout, v)} />
        <Input
          label={s?.hasKey ? 'API Key（已保存，填新的会覆盖）' : 'API Key（存进 Orca 加密存储，不落文件）'}
          type="password"
          value={read(keyText)}
          placeholder={s?.hasKey ? '••••••（已保存）' : 'sk-...'}
          onChange={(v) => set(keyText, v)}
        />
        <Row gap="xs" align="center">
          <Button disabled={isBusy} onPress={() => void save()}>保存</Button>
          <Button disabled={isBusy || !s?.hasKey} onPress={() => void testIt()}>测试</Button>
          {s?.hasKey ? <Button disabled={isBusy} onPress={() => void clearKey()}>删除 Key</Button> : null}
          <Badge tone={s?.hasKey ? 'success' : 'neutral'}>{s?.hasKey ? '已有 Key' : '未配 Key'}</Badge>
        </Row>
        {m ? <Text size="xs" tone={m.tone}>{m.text}</Text> : null}
        <Text muted size="xs">
          输入框旁「ZH→EN」按对话单独开关，{altKey}+回车发原文；消息上「EN | ZH」切换译文。
        </Text>
      </Stack>

      <Row gap="xs" align="center">
        {s && !s.portUp ? (
          <Button disabled={isBusy} onPress={restartOrca}>
            {read(confirmRestart) ? '确定重启？正在跑的智能体会中断' : `重启 Orca（带调试端口 ${s.port}）`}
          </Button>
        ) : null}
        {s?.enabled ? (
          <Button disabled={isBusy} onPress={() => void run(plugin.request('tr.restartInjector'))}>
            重启注入器
          </Button>
        ) : null}
        {!s ? null : !s.enabled ? (
          <Text muted size="xs">翻译已关闭：打开上面的「对话翻译」开关后自动启动</Text>
        ) : (
          <Text tone={s.pid ? 'success' : 'danger'} weight="semibold">{s.pid ? `注入器 PID ${s.pid}` : '注入器未运行'}</Text>
        )}
      </Row>
      {s?.error ? <Text size="xs" tone="danger">{s.error}</Text> : null}
      {s ? <Text muted size="xs">日志和缓存：{s.dataDir}</Text> : null}
    </Stack>
  )
}
