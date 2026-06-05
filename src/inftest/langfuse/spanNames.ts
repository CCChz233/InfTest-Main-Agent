import type { InfTestStage } from '../schemas/task.js'

const STAGE_SPAN_NAMES: Record<InfTestStage, string> = {
  PLANNING: 'Plan',
  DATA_GEN: 'DATA_GEN',
  COORDINATE: 'DEVICE_SCHEDULING',
  EXECUTING: 'Executor',
  REFLECTING: 'RESULT_ANALYSIS',
  COMPLETED: 'Finalize',
}

const AGENT_SPAN_NAMES: Record<string, string> = {
  CASE_GENERATION_AGENT: 'DATA_GEN',
  DEVICE_SCHEDULING_AGENT: 'DEVICE_SCHEDULING',
  CASE_EXECUTION_AGENT: 'Executor',
  RESULT_ANALYSIS_AGENT: 'RESULT_ANALYSIS',
}

export function spanNameForStage(stage: InfTestStage): string {
  return STAGE_SPAN_NAMES[stage]
}

export function spanNameForAgent(agentName: string): string {
  return AGENT_SPAN_NAMES[agentName] ?? agentName
}

export const EXECUTOR_SPAN_NAME = 'Executor'
