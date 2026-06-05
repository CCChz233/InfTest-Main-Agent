import { bootstrapInfTestHeadless } from '../src/inftest/headlessBootstrap.js'
import { assertBundledSubagentAdapters } from '../src/inftest/server/subagentAdapterPreflight.js'
import { shutdownLangfuse } from '../src/services/langfuse/client.js'
import { startInfTestTaskApiServer } from '../src/inftest/server/taskApi.js'

bootstrapInfTestHeadless()

try {
  assertBundledSubagentAdapters()
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`${message}\n`)
  process.exit(1)
}

const server = startInfTestTaskApiServer()

process.stdout.write(
  `InfTest task API listening on http://${server.hostname}:${server.port}\n`,
)

async function shutdown(): Promise<void> {
  await shutdownLangfuse()
  process.exit(0)
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
