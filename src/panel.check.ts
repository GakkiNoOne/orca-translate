// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh host.
import { defineCheck } from 'orca/testing'

export default defineCheck({
  fresh: {},
  configured: { storage: { enabled: false, settings: { provider: 'anthropic', baseUrl: '', model: '', timeoutSec: 30 } }, secrets: { apiKey: 'sk-test' } }
})
