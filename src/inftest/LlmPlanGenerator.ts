type LlmGeneratedTask = {
  task_name: string
  task_type: string
}

type LlmPlanOutput = {
  plan_detail: Record<string, unknown>
  tasks: LlmGeneratedTask[]
}

function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return null
  return text.slice(start, end + 1)
}

function normalizeTaskType(type: string): string {
  const upper = type.trim().toUpperCase()
  if (upper === 'FUNCTIONAL' || upper === 'INTEGRATION' || upper === 'SMOKE') {
    return upper
  }
  if (upper === 'FUNCTION') return 'FUNCTIONAL'
  return 'FUNCTIONAL'
}

const PLAN_DETAIL_SYSTEM_PROMPT = [
  '你是 InfTest 测试计划助手。只返回 JSON，不要 markdown 代码块。',
  '输出必须包含 plan_detail 与 tasks 两个键。',
  'plan_detail 必须且仅包含以下 7 个字符串字段（全部使用简体中文，每段 1-3 句，适合在测试管理平台分块展示）：',
  '- test_objectives：本测试计划要达成的质量目标（计划级，不是项目名称）',
  '- test_scope：测试范围，建议用「含：…；不含：…」描述模块或场景',
  '- test_target：被测对象/模块/版本（可参考 plan_name、PRD）；不要把 project_name 单独填为本字段',
  '  若需提及所属系统，写成「{被测对象}（所属系统：{project_name}）」',
  '- test_environment：测试环境、设备、依赖服务等',
  '- resources：资源与分工（负责人、执行人、Agent 等）',
  '- schedule：进度安排，阶段可用「 · 」分隔',
  '- deliverables：测试交付物列表',
  'tasks 为数组，元素含 task_name、task_type；task_type 取 FUNCTIONAL/INTEGRATION/SMOKE 之一。',
  '参考示例：test_target 可为「登录模块」；test_objectives 可为「验证登录模块在正常和异常输入下的功能正确性与稳定性。」',
].join('\n')

export async function generatePlanWithLlm(input: {
  plan_id: string
  plan_name?: string | null
  project_id?: string | null
  project_name?: string | null
  test_env_url?: string | null
  prd_file_key?: string | null
  prd_content?: string | null
  remark?: string | null
  test_strategies: string[]
  runner_mode: string
}): Promise<LlmPlanOutput | null> {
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

  const prompt = [
    `runner_mode=${input.runner_mode}`,
    `plan_id=${input.plan_id}`,
    `plan_name=${input.plan_name ?? ''}`,
    `project_id=${input.project_id ?? ''}`,
    `project_name=${input.project_name ?? ''}`,
    `test_env_url=${input.test_env_url ?? ''}`,
    `prd_file_key=${input.prd_file_key ?? ''}`,
    input.prd_content
      ? `prd_content=\n${input.prd_content.slice(0, 80_000)}`
      : '',
    input.remark ? `remark=${input.remark}` : '',
    `test_strategies=${JSON.stringify(input.test_strategies)}`,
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
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: PLAN_DETAIL_SYSTEM_PROMPT,
        },
        {
          role: 'user',
          content: prompt,
        },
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
  const planDetail =
    record.plan_detail && typeof record.plan_detail === 'object' && !Array.isArray(record.plan_detail)
      ? (record.plan_detail as Record<string, unknown>)
      : {}
  const tasksRaw = Array.isArray(record.tasks) ? record.tasks : []
  const tasks = tasksRaw
    .filter(task => task && typeof task === 'object' && !Array.isArray(task))
    .map(task => {
      const obj = task as Record<string, unknown>
      return {
        task_name:
          (typeof obj.task_name === 'string' && obj.task_name.trim()) ||
          'Generated task',
        task_type: normalizeTaskType(
          typeof obj.task_type === 'string' ? obj.task_type : 'FUNCTIONAL',
        ),
      }
    })
  if (tasks.length === 0) return null
  return { plan_detail: planDetail, tasks }
}
