import { describe, expect, test } from 'bun:test'
import {
  buildFallbackPlanDetail,
  normalizePlanDetailFromSources,
  sanitizePlanDetailTarget,
} from '../server/planDetailContent.js'

describe('planDetailContent', () => {
  test('fallback uses plan_name for test_target not project_name alone', () => {
    const detail = buildFallbackPlanDetail({
      plan_id: 'plan-001',
      plan_name: 'lgj测试-权益核销',
      project_name: '理赔系统',
      test_env_url: 'https://test.example.com',
      test_strategies: ['FUNCTION'],
    })

    expect(detail.test_target).not.toBe('理赔系统')
    expect(detail.test_target).toContain('lgj测试-权益核销')
    expect(detail.test_target).toContain('理赔系统')
    expect(detail.test_objectives).toContain('lgj测试-权益核销')
    expect(detail.test_objectives).not.toContain('Validate core quality')
    expect(detail.test_scope).toContain('功能测试')
    expect(detail.deliverables).toContain('测试计划')
  })

  test('sanitizePlanDetailTarget fixes LLM returning project_name as test_target', () => {
    const fixed = sanitizePlanDetailTarget(
      {
        test_objectives: '验证登录模块稳定性。',
        test_scope: '含：登录相关场景',
        test_target: '理赔系统',
        test_environment: 'https://test.example.com',
        resources: '测试人员 1 人',
        schedule: '2 个工作日',
        deliverables: '测试用例、缺陷列表',
      },
      {
        plan_name: 'lgj测试-权益核销',
        project_name: '理赔系统',
      },
    )

    expect(fixed.test_target).toBe('lgj测试-权益核销（所属系统：理赔系统）')
  })

  test('normalizePlanDetailFromSources merges LLM with Chinese fallback', () => {
    const detail = normalizePlanDetailFromSources({
      llmPlanDetail: {
        test_objectives: '验证权益核销流程。',
        test_scope: '含：核销、退保',
        test_target: '理赔系统',
        test_environment: '预发环境',
        resources: '负责人 李经理',
        schedule: '05-14 执行',
        deliverables: '测试用例、报告',
      },
      body: {
        plan_name: 'lgj测试-权益核销',
        project_name: '理赔系统',
        test_env_url: 'https://test.example.com',
        test_strategies: ['FUNCTION'],
      },
      planId: 'plan-001',
    })

    expect(detail.test_objectives).toBe('验证权益核销流程。')
    expect(detail.test_target).toBe('lgj测试-权益核销（所属系统：理赔系统）')
  })

  test('normalizePlanDetailFromSources uses full fallback when LLM empty', () => {
    const detail = normalizePlanDetailFromSources({
      llmPlanDetail: null,
      body: {
        plan_name: '权益核销联调',
        project_name: '理赔系统',
        test_strategies: ['SMOKE', 'INTEGRATION'],
      },
      planId: 'plan-fallback',
    })

    expect(detail.test_target).toContain('权益核销联调')
    expect(detail.test_scope).toContain('冒烟测试')
    expect(detail.test_scope).toContain('集成测试')
    expect(detail.schedule).toContain('需求确认')
  })
})
