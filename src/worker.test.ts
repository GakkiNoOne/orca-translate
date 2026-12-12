// Runs src/worker.ts's activate(orca) over a mock host. Only reads status: the other requests write
// ~/.orca/orca-translate/config.json and start processes, so they are left to a real Orca.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('fresh install: off, no key, DeepSeek defaults', async () => {
  const worker = await mountWorker(main, { host: mockHost() })
  const s = await worker.request('tr.status')
  assert.equal(s.enabled, false)
  assert.equal(s.hasKey, false)
  assert.deepEqual(s.settings, { provider: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', timeoutSec: 30 })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('reads the key from secrets and settings from storage', async () => {
  const host = mockHost({
    storage: { enabled: false, settings: { provider: 'anthropic', baseUrl: '', model: '', timeoutSec: 500 } },
    secrets: { apiKey: 'sk-test' }
  })
  const worker = await mountWorker(main, { host })
  const s = await worker.request('tr.status')
  assert.equal(s.hasKey, true)
  assert.deepEqual(s.settings, { provider: 'anthropic', baseUrl: '', model: '', timeoutSec: 120 })
  await worker.deactivate()
})
