import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  buildCaseGenExtraArgs,
  buildExecutionModelExtraArgs,
  executionModelFromPlanConfig,
  parsePlanDetailFromBody,
  parsePlanQaList,
  parseTaskMetaFromPublishBody,
} from '../server/planContextArtifacts.js'
import {
  executionTimeoutSecondsFromConfig,
  parsePlanConfigInfo,
} from '../schemas/planConfig.js'

test('parsePlanConfigInfo accepts doc-shaped config', () => {
  const config = parsePlanConfigInfo({
    case_execution_info: { max_timeout_minutes: 5 },
    case_generate_info: { max_depth: 3, included_case_nums: 20 },
  })
  expect(config?.case_execution_info?.max_timeout_minutes).toBe(5)
  expect(config?.case_generate_info?.included_case_nums).toBe(20)
})

test('executionTimeoutSecondsFromConfig converts minutes to seconds', () => {
  const seconds = executionTimeoutSecondsFromConfig(
    parsePlanConfigInfo({
      case_execution_info: { max_timeout_minutes: 5 },
    }),
    900,
  )
  expect(seconds).toBe(300)
})

test('parsePlanDetailFromBody maps seven sections', () => {
  const detail = parsePlanDetailFromBody({
    plan_detail: {
      test_objectives: 'obj',
      test_scope: 'scope',
      test_target: 'target',
      test_environment: 'env',
      resources: 'res',
      schedule: 'sched',
      deliverables: 'del',
    },
  })
  expect(detail?.test_objectives).toBe('obj')
  expect(detail?.deliverables).toBe('del')
})

test('parsePlanQaList and task meta from publish body', () => {
  const qa = parsePlanQaList({
    plan_qa_list: [{ question: 'Q1', answer: 'A1' }],
  })
  expect(qa).toHaveLength(1)
  const meta = parseTaskMetaFromPublishBody({
    tasks: [{ task_id: 't1', task_type: 'FUNCTION' }],
  })
  expect(meta[0]?.task_type).toBe('FUNCTION')
})

test('buildCaseGenExtraArgs maps case_generate_info', () => {
  const args = buildCaseGenExtraArgs(
    parsePlanConfigInfo({
      case_generate_info: { max_depth: 4, included_case_nums: 10 },
      llm_model_config_id: 7,
    }),
  )
  expect(args['max-depth']).toBe(4)
  expect(args['max-cases']).toBe(10)
})

test('buildCaseGenExtraArgs enforces minimum node budget for cli agent', () => {
  const args = buildCaseGenExtraArgs(
    parsePlanConfigInfo({
      case_generate_info: { max_depth: 5, included_case_nums: 5 },
    }),
  )
  expect(args['max-cases']).toBe(20)
})

test('executionModelFromPlanConfig reads llm_metadata.model_name', () => {
  const model = executionModelFromPlanConfig(
    parsePlanConfigInfo({
      model_config: {
        llm_metadata: { model_name: 'deepseek-v4-flash' },
      },
    }),
  )
  expect(model).toBe('deepseek-v4-flash')
})

test('buildExecutionModelExtraArgs returns used_model from workspace plan_config', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'inftest-exec-model-'))
  mkdirSync(join(workspace, 'input'), { recursive: true })
  writeFileSync(
    join(workspace, 'input', 'plan_config.json'),
    `${JSON.stringify({
      model_config: {
        llm_metadata: { model_name: 'deepseek-v4-flash' },
      },
    })}\n`,
    'utf8',
  )
  expect(buildExecutionModelExtraArgs(workspace)).toEqual({
    used_model: 'deepseek-v4-flash',
  })
})
