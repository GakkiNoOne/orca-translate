// 面板 <-> worker 的契约：src/panel.tsx 与 src/worker.ts 共用。
export {}

export type Provider = 'openai' | 'anthropic'

/** 翻译接口设置（存插件 storage，同步写到 ~/.orca/orca-translate/config.json 给本机脚本读） */
export type TranslateSettings = {
  provider: Provider
  /** 留空 = 默认地址（openai: https://api.deepseek.com，anthropic: https://api.anthropic.com） */
  baseUrl: string
  /** 留空 = 默认模型（openai: deepseek-chat，anthropic: claude-opus-5-5） */
  model: string
  timeoutSec: number
}

export type TrStatus = {
  /** 总开关 */
  enabled: boolean
  /** 注入器进程是否在跑 */
  running: boolean
  pid: number | null
  /** Orca 是否带调试端口启动 */
  portUp: boolean
  port: number
  /** Orca 加密存储里有没有 API Key */
  hasKey: boolean
  settings: TranslateSettings
  /** 数据目录（日志、缓存） */
  dataDir: string
  /** 最近一次操作的错误 */
  error: string | null
}

export type TestResult = {
  ok: boolean
  error?: string
  /** 测试译文 */
  text?: string
  ms?: number
  model?: string
}

declare module 'orca' {
  interface PluginRequests {
    'tr.status': { output: TrStatus }
    /** 开 / 关翻译（开会拉起注入器；关会让注入器卸载页面里的功能后自己退出） */
    'tr.setEnabled': { input: { enabled: boolean }; output: TrStatus }
    /** 保存接口设置；带 key 时写进 Orca 加密存储并重启注入器 */
    'tr.save': { input: { settings: TranslateSettings; key?: string }; output: TrStatus }
    /** 从加密存储删除 Key */
    'tr.clearKey': { output: TrStatus }
    /** 按当前设置实际翻一句，看通不通、多少毫秒 */
    'tr.test': { output: TestResult }
    'tr.restartInjector': { output: TrStatus }
    /** Orca 没带调试端口时：退出并带端口重开 Orca */
    'tr.restartOrca': { output: TrStatus }
  }
  interface PluginPanelEvents {
    'tr.changed': TrStatus
  }
}
