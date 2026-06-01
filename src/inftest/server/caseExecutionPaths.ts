import { join } from 'path'

export function perCaseResultPath(workspace: string, caseId: string): string {
  return join(workspace, 'execution', 'cases', caseId, 'case_result.json')
}

export function legacyCaseResultPath(workspace: string): string {
  return join(workspace, 'execution', 'results', 'case_result.json')
}

export function perCaseBindSlicePath(workspace: string, caseId: string): string {
  return join(
    workspace,
    'execution',
    'cases',
    caseId,
    'device_case_bind.json',
  )
}
