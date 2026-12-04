import { describe, it, expect } from 'bun:test'
import type { SessionGoal } from '@craft-agent/core/types'
import { GOAL_CONDITION_MAX_LENGTH, goalFeedbackReason, goalVerdictFromTranscript, isStopHookFeedback, nextGoal, parseGoalCommand } from '../goal'

const active = (over: Partial<SessionGoal> = {}): SessionGoal => ({ condition: 'tests pass', status: 'active', setAt: 1, iterations: 0, ...over })

// Verbatim from the SDK (claude-agent-sdk 0.3.321)
const FEEDBACK = 'Stop hook feedback:\n[tests pass]: The test run still shows 2 failures in auth.test.ts.'

describe('parseGoalCommand', () => {
  it('reads a condition', () => {
    expect(parseGoalCommand('/goal tests pass')).toEqual({ kind: 'set', condition: 'tests pass' })
    expect(parseGoalCommand('  /GOAL   all lint\nerrors fixed  ')).toEqual({ kind: 'set', condition: 'all lint\nerrors fixed' })
  })

  it('reads status and every clear alias', () => {
    expect(parseGoalCommand('/goal')).toEqual({ kind: 'status' })
    expect(parseGoalCommand('/goal   ')).toEqual({ kind: 'status' })
    for (const word of ['clear', 'stop', 'off', 'reset', 'none', 'Cancel']) {
      expect(parseGoalCommand(`/goal ${word}`)).toEqual({ kind: 'clear' })
    }
  })

  it('rejects a condition the SDK would refuse', () => {
    expect(parseGoalCommand(`/goal ${'x'.repeat(GOAL_CONDITION_MAX_LENGTH)}`)?.kind).toBe('set')
    expect(parseGoalCommand(`/goal ${'x'.repeat(GOAL_CONDITION_MAX_LENGTH + 1)}`)).toEqual({ kind: 'rejected' })
  })

  it('ignores other messages', () => {
    expect(parseGoalCommand('/goals')).toBeNull()
    expect(parseGoalCommand('set a /goal for me')).toBeNull()
    expect(parseGoalCommand('/compact')).toBeNull()
  })
})

describe('goal feedback', () => {
  it('recognizes Stop hook feedback and takes the reason for this goal', () => {
    expect(isStopHookFeedback(FEEDBACK)).toBe(true)
    expect(isStopHookFeedback('hello')).toBe(false)
    expect(goalFeedbackReason(FEEDBACK, 'tests pass')).toBe('The test run still shows 2 failures in auth.test.ts.')
    expect(goalFeedbackReason(FEEDBACK, 'something else')).toBeNull()
  })

  it('handles a condition with brackets', () => {
    const text = 'Stop hook feedback:\n[file [a].txt exists]: Not created yet.'
    expect(goalFeedbackReason(text, 'file [a].txt exists')).toBe('Not created yet.')
  })
})

describe('nextGoal', () => {
  it('sets, replaces and clears', () => {
    const set = nextGoal(undefined, { type: 'turn_start', command: { kind: 'set', condition: 'tests pass' }, fromUser: true, at: 5 })
    expect(set).toEqual({ condition: 'tests pass', status: 'active', setAt: 5, iterations: 0 })
    const replaced = nextGoal(active({ iterations: 3 }), { type: 'turn_start', command: { kind: 'set', condition: 'b' }, fromUser: true, at: 6 })
    expect(replaced).toEqual({ condition: 'b', status: 'active', setAt: 6, iterations: 0 })
    expect(nextGoal(active(), { type: 'turn_start', command: { kind: 'clear' }, fromUser: true, at: 7 })).toBeUndefined()
  })

  it('keeps the goal on status, rejected and plain turns', () => {
    const goal = active()
    for (const command of [{ kind: 'status' as const }, { kind: 'rejected' as const }, null]) {
      expect(nextGoal(goal, { type: 'turn_start', command, fromUser: true, at: 2 })).toBe(goal)
    }
  })

  it('drops an achieved goal when the user moves on, not on a background turn', () => {
    const achieved = active({ status: 'achieved', achievedAt: 3 })
    expect(nextGoal(achieved, { type: 'turn_start', command: null, fromUser: false, at: 4 })).toBe(achieved)
    expect(nextGoal(achieved, { type: 'turn_start', command: null, fromUser: true, at: 4 })).toBeUndefined()
  })

  it('counts checks that are not met yet', () => {
    const once = nextGoal(active(), { type: 'feedback', text: FEEDBACK })
    expect(once).toMatchObject({ iterations: 1, lastReason: 'The test run still shows 2 failures in auth.test.ts.' })
    const other = active()
    expect(nextGoal(other, { type: 'feedback', text: 'Stop hook feedback:\n[lint clean]: no' })).toBe(other)
    const achieved = active({ status: 'achieved' })
    expect(nextGoal(achieved, { type: 'feedback', text: FEEDBACK })).toBe(achieved)
  })

  it('is achieved only when the SDK recorded the check as met', () => {
    const end = { type: 'turn_end' as const, command: null, verdict: { kind: 'met' as const }, at: 9 }
    expect(nextGoal(active(), end)).toMatchObject({ status: 'achieved', achievedAt: 9 })
    expect(nextGoal(active(), { ...end, command: { kind: 'set', condition: 'tests pass' } })?.status).toBe('achieved')
  })

  it('stays active when the turn ended without a verdict, or ran a command', () => {
    const goal = active()
    const end = { type: 'turn_end' as const, command: null, verdict: { kind: 'pending' as const }, at: 9 }
    // e.g. the turn ended while background work ran: the SDK skipped the check and still pursues the goal
    expect(nextGoal(goal, end)).toBe(goal)
    expect(nextGoal(goal, { ...end, verdict: { kind: 'met' }, command: { kind: 'status' } })).toBe(goal)
    expect(nextGoal(undefined, { ...end, verdict: { kind: 'met' } })).toBeUndefined()
  })

  it('is dropped when the SDK judged it impossible or cleared it after an error', () => {
    const end = { type: 'turn_end' as const, command: null, at: 9 }
    expect(nextGoal(active(), { ...end, verdict: { kind: 'impossible', reason: 'r' } })).toBeUndefined()
    expect(nextGoal(active(), { ...end, verdict: { kind: 'cleared' } })).toBeUndefined()
  })

  it('follows the SDK state when it reports one', () => {
    const goal = active({ setAt: 1, lastReason: 'old' })
    expect(nextGoal(goal, { type: 'sdk_state', goal: { condition: 'tests pass', iterations: 4 }, at: 8 }))
      .toEqual({ condition: 'tests pass', status: 'active', setAt: 1, iterations: 4, lastReason: 'old' })
    expect(nextGoal(goal, { type: 'sdk_state', goal: { condition: 'new', iterations: 0, lastReason: 'r' }, at: 8 }))
      .toEqual({ condition: 'new', status: 'active', setAt: 8, iterations: 0, lastReason: 'r' })
    expect(nextGoal(goal, { type: 'sdk_state', goal: null, at: 8 })).toMatchObject({ status: 'achieved', achievedAt: 8 })
    expect(nextGoal(undefined, { type: 'sdk_state', goal: null, at: 8 })).toBeUndefined()
  })
})

// Rows as the SDK writes them to its session transcript (claude-agent-sdk 0.3.321), other fields trimmed
const row = (at: string, attachment: Record<string, unknown>) =>
  JSON.stringify({ parentUuid: 'p', isSidechain: false, type: 'attachment', uuid: 'u', timestamp: at, attachment: { type: 'goal_status', ...attachment } })
const SET = row('2026-12-04T08:12:49.525Z', { met: false, sentinel: true, condition: 'tests pass' })
const NOT_MET = row('2026-12-04T08:18:26.310Z', { met: false, condition: 'tests pass', reason: 'Not satisfied. 2 failures remain.' })
const MET = row('2026-12-04T08:30:00.000Z', { met: true, condition: 'tests pass', reason: 'bun test reports 0 fail.', iterations: 2, durationMs: 1000, tokens: 10 })
const IMPOSSIBLE = row('2026-12-04T08:30:00.000Z', { met: false, failed: true, condition: 'tests pass', reason: 'The suite cannot run here.', iterations: 2 })
const ERROR_CLEARED = row('2026-12-04T08:30:00.000Z', { met: true, sentinel: true, condition: 'tests pass' })
const NOTICE = JSON.stringify({ type: 'system', subtype: 'informational', content: 'Goal cleared after an unrecoverable error (authentication failed): "tests pass". Run /goal again to continue.', level: 'warning', timestamp: '2026-12-04T08:30:00.000Z' })
const ASSISTANT = JSON.stringify({ type: 'assistant', timestamp: '2026-12-04T08:31:00.000Z', message: { content: [{ type: 'text', text: 'We are 4th, not 1st.' }] } })
const SINCE = Date.parse('2026-12-04T08:12:00.000Z')

describe('goalVerdictFromTranscript', () => {
  it('reads a met check', () => {
    expect(goalVerdictFromTranscript([SET, NOT_MET, MET, ASSISTANT], 'tests pass', SINCE)).toEqual({ kind: 'met', reason: 'bun test reports 0 fail.' })
  })

  it('is pending when the turn ended without a check, or the last check found it not met', () => {
    // The false "achieved" this guards against: the turn ended, no check ran
    expect(goalVerdictFromTranscript([SET, ASSISTANT], 'tests pass', SINCE)).toEqual({ kind: 'pending' })
    expect(goalVerdictFromTranscript([SET, NOT_MET, ASSISTANT], 'tests pass', SINCE)).toEqual({ kind: 'pending' })
    expect(goalVerdictFromTranscript([], 'tests pass', SINCE)).toEqual({ kind: 'pending' })
  })

  it('reads an impossible verdict and a clear after an error', () => {
    expect(goalVerdictFromTranscript([SET, IMPOSSIBLE], 'tests pass', SINCE)).toEqual({ kind: 'impossible', reason: 'The suite cannot run here.' })
    expect(goalVerdictFromTranscript([SET, ERROR_CLEARED, NOTICE], 'tests pass', SINCE))
      .toEqual({ kind: 'cleared', message: 'Goal cleared after an unrecoverable error (authentication failed): "tests pass". Run /goal again to continue.' })
  })

  it('the latest row wins: a goal set again after an error is pending', () => {
    expect(goalVerdictFromTranscript([SET, ERROR_CLEARED, NOTICE, SET.replace('08:12:49', '08:31:49')], 'tests pass', SINCE)).toEqual({ kind: 'pending' })
  })

  it('ignores verdicts from before the turn and on other conditions', () => {
    expect(goalVerdictFromTranscript([MET], 'tests pass', Date.parse('2026-12-04T09:00:00.000Z'))).toEqual({ kind: 'pending' })
    expect(goalVerdictFromTranscript([MET], 'lint clean', SINCE)).toEqual({ kind: 'pending' })
  })

  it('skips lines it cannot read', () => {
    expect(goalVerdictFromTranscript([MET, '{"goal_status" broken', 'not json'], 'tests pass', SINCE)).toEqual({ kind: 'met', reason: 'bun test reports 0 fail.' })
  })
})
