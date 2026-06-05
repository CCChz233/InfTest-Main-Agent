/** Required metadata quad for every InfTest Langfuse span (AGENT_CONTEXT §12). */
export type InfTestTraceLabels = {
  task_id: string
  task_name: string
  plan_id: string
  plan_name: string
}

export type PartialInfTestTraceLabels = Partial<InfTestTraceLabels> & {
  task_id: string
}

export type InfTestTaskTraceStatus = 'SUCCESS' | 'FAILED' | 'TERMINATED'

export type InfTestSpanUpdate = {
  level?: 'DEFAULT' | 'WARNING' | 'ERROR'
  statusMessage?: string
  input?: unknown
  output?: unknown
  extraMetadata?: Record<string, string>
}

export type InfTestSpanParams = {
  name: string
  module?: string
  input?: unknown
  extraMetadata?: Record<string, string>
}

/** Minimal span surface used by runInfTestSpan callbacks. */
export type InfTestLangfuseSpan = {
  update: (payload: Record<string, unknown>) => void
  end: () => void
}
