// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import type { TrStatus } from './protocol'
import * as panel from './panel'

const base: TrStatus = {
  enabled: true,
  running: true,
  pid: 123,
  portUp: true,
  port: 9333,
  hasKey: false,
  settings: { provider: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', timeoutSec: 30 },
  dataDir: '/home/me/.orca/orca-translate',
  error: null
}

test('saves settings and the key, then shows the key as stored', async () => {
  let saved: unknown = null
  const host = mockHost({
    requests: {
      'tr.status': () => base,
      'tr.save': (input) => {
        saved = input
        return { ...base, hasKey: true }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '未配 Key' }))
  await view.type({ label: 'API Key（存进 Orca 加密存储，不落文件）' }, 'sk-abc')
  await view.press({ text: '保存' })
  assert.deepEqual(saved, { settings: base.settings, key: 'sk-abc' })
  assert.ok(view.find({ text: '已有 Key' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('restart Orca asks for a second press', async () => {
  let restarted = 0
  const host = mockHost({
    requests: {
      'tr.status': () => ({ ...base, portUp: false }),
      'tr.restartOrca': () => {
        restarted++
        return base
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: '重启 Orca（带调试端口 9333）' })
  assert.equal(restarted, 0)
  await view.press({ text: '确定重启？正在跑的智能体会中断' })
  assert.equal(restarted, 1)
  await view.unmount()
})
