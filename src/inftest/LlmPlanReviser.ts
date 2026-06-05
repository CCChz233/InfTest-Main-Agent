import type { PlanDetailInfo } from './adapters/ProxyClient.js'
import { sanitizePlanDetailTarget } from './server/planDetailContent.js'
import type { PlanQaEntry } from './server/planContextArtifacts.js'

function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return null
  return text.slice(start, end + 1)
}

function stringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function normalizePlanDetail(record: Record<string, unknown>): PlanDetailInfo {
  return {
    test_objectives: stringValue(record.test_objectives),
    test_scope: stringValue(record.test_scope),
    test_target: stringValue(record.test_target),
    test_environment: stringValue(record.test_environment),
    resources: stringValue(record.resources),
    schedule: stringValue(record.schedule),
    deliverables: stringValue(record.deliverables),
  }
}

const REVISION_SYSTEM_PROMPT = [
  '你是 InfTest 测试计划修订助手。只返回 JSON，不要 markdown 代码块。',
  '根据用户指令更新 plan_detail，保留全部 7 个字段，使用简体中文，风格与测试管理平台计划详情一致。',
  '字段含义：test_objectives=测试目标；test_scope=测试范围；test_target=被测对象/模块（勿单独填项目名称）；',
  'test_environment=测试环境；resources=资源分工；schedule=进度；deliverables=交付物。',
  '输出键：plan_detail（7 字段对象）、revision_summary（简短中文修订说明）。',
].join('\n')

export type RevisePlanWithLlmInput = {
  plan_id: string
  user_instruction: string
  current_plan_detail: PlanDetailInfo
  plan_qa_list?: PlanQaEntry[]
  remark?: string | null
  project_name?: string | null
}

export type RevisePlanWithLlmResult = {
  plan_detail: PlanDetailInfo
  summary_markdown: string
}

export async function revisePlanWithLlm(
  input: RevisePlanWithLlmInput,
): Promise<RevisePlanWithLlmResult | null> {
  const apiKey = process.env.OPENAI_API_KEY?.trim()
  if (!apiKey) return null

  const baseUrl =
    process.env.OPENAI_BASE_URL?.trim() ??
    process.env.BASE_URL?.trim() ??
    'https://api.openai.com/v1'
  const model =
    process.env.INFTEST_MODEL?.trim() ??
    process.env.OPENAI_MODEL?.trim() ??
    'gpt-4o-mini'

  const qaBlock =
    input.plan_qa_list && input.plan_qa_list.length > 0
      ? input.plan_qa_list
          .map(
            (qa, i) =>
              `Q${i + 1}: ${qa.question}\nA${i + 1}: ${qa.answer}`,
          )
          .join('\n\n')
      : ''

  const prompt = [
    '请根据用户指令修订测试计划。',
    `plan_id=${input.plan_id}`,
    `user_instruction=${input.user_instruction}`,
    input.remark ? `remark=${input.remark}` : '',
    input.project_name ? `project_name=${input.project_name}` : '',
    `current_plan_detail=${JSON.stringify(input.current_plan_detail)}`,
    qaBlock ? `plan_qa_history=\n${qaBlock}` : '',
  ]
    .filter(Boolean)
    .join('\n')

  const response = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      temperature: 0.3,
      messages: [
        {
          role: 'system',
          content: REVISION_SYSTEM_PROMPT,
        },
        { role: 'user', content: prompt },
      ],
    }),
  })

  if (!response.ok) return null
  const body = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>
  }
  const raw = body.choices?.[0]?.message?.content
  if (!raw || typeof raw !== 'string') return null
  const jsonText = extractJsonObject(raw)
  if (!jsonText) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const detailRaw =
    record.plan_detail &&
    typeof record.plan_detail === 'object' &&
    !Array.isArray(record.plan_detail)
      ? (record.plan_detail as Record<string, unknown>)
      : record
  let plan_detail = normalizePlanDetail(detailRaw)
  plan_detail = sanitizePlanDetailTarget(plan_detail, {
    project_name: input.project_name,
  })
  const summary_markdown = stringValue(
    record.revision_summary,
    '测试计划已根据用户指令更新。',
  )
  return { plan_detail, summary_markdown }
}

/** Split revision summary into SSE-sized chunks. */
export function chunkRevisionText(text: string, chunkSize = 120): string[] {
  const normalized = text.trim()
  if (!normalized) return ['']
  const chunks: string[] = []
  for (let i = 0; i < normalized.length; i += chunkSize) {
    chunks.push(normalized.slice(i, i + chunkSize))
  }
  return chunks
}
