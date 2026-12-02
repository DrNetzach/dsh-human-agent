/**
 * 模拟 DSH 问答宿主，验证八个工具。
 * 运行：node test/verify.mjs
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'dsh-human-agent-'))
process.env.DSH_HOME = home

const { apply, name } = await import('../index.js')

const registered = new Map()
const sections = []
let questionCount = 0

const ctx = {
  logger: { debug() {} },
  tools: {
    register(definition) {
      registered.set(definition.name, definition)
      return () => registered.delete(definition.name)
    },
  },
  systemPrompt: {
    section(section) {
      sections.push(section)
      return () => {}
    },
  },
  userQuestions: {
    // 模拟人作答：等 120ms，然后交一段作业
    async askTimed(request, callId, timeoutMs) {
      if (!Array.isArray(request.questions) || request.questions.length === 0) {
        throw new Error('no questions')
      }
      if (timeoutMs <= 0) throw new Error('bad timeout')
      questionCount += 1
      await new Promise((resolve) => setTimeout(resolve, 120))
      return {
        answers: [{
          id: request.questions[0].id,
          selected: [],
          custom: '好的，这是作业：\n1. 用 Map + 双向链表实现 O(1) 的 LRU。\n2. 写完了，但只有 3 行注释。',
        }],
      }
    },
  },
}

apply(ctx, { enabled: true, candidateName: 'USER-7B', defaultWaitSeconds: 5 })

const assert = (condition, message) => {
  if (!condition) throw new Error(`FAIL: ${message}`)
  console.log(`ok - ${message}`)
}

assert(name === 'dsh-human-agent', 'plugin name')
assert(registered.size === 8, `registered 8 tools (got ${registered.size})`)
assert([...registered.keys()].join(',') === 'human_spawn,human_assign,human_submit,human_review_manager,human_arbitrate,human_grade,human_report,human_workers', 'tool names')
assert(sections.length === 1 && sections[0].text.includes('USER-7B'), 'mode prompt section injected')

const exec = { agent: { id: 'agent-1' }, callId: 'call-1', signal: new AbortController().signal }

const spawned = await registered.get('human_spawn').execute({ codename: 'USER-7B', claimed_params: '7B' })
assert(spawned.id.startsWith('w-'), 'spawn returns worker id')
assert(spawned.total_workers === 1, 'spawn counts workers')

const assigned = await registered.get('human_assign').execute(
  { worker: spawned.id, task: '实现一个线程安全的 LRU 缓存。', acceptance: 'O(1) get/put，附测试。' },
  exec,
)
assert(assigned.verdict === 'answered', 'assign got an answer')
assert(assigned.reply.includes('LRU'), 'assign kept the answer body')
assert(assigned.elapsed_ms >= 100, `assign measured elapsed time (${assigned.elapsed_ms} ms)`)
assert(questionCount === 1, 'assign went through userQuestions')

const pendingCtx = {
  ...ctx,
  userQuestions: {
    async askTimed() {
      return { pending: true, callId: 'call-2' }
    },
  },
}
const pendingDefinitions = new Map()
const pendingPlugin = await import('../index.js?pending=1')
pendingPlugin.apply(
  { ...pendingCtx, tools: { register: (definition) => pendingDefinitions.set(definition.name, definition) } },
  { defaultWaitSeconds: 1 },
)
const pending = await pendingDefinitions.get('human_assign').execute(
  { worker: spawned.id, task: '再写一个快排。' },
  { agent: { id: 'agent-1' }, callId: 'call-2', signal: new AbortController().signal },
)
assert(pending.verdict === 'pending' && pending.reply === '', 'timeout is recorded as pending')

const graded = await registered.get('human_grade').execute({ worker: spawned.id, auto: true })
assert(graded.dimensions.length === 4, 'auto grade yields 4 dimensions')
assert(graded.dimensions[0].score === 0 && graded.dimensions[0].dimension === '规划与工具使用', 'tool-use dimension is zero')
assert(graded.overall >= 0 && graded.overall <= 10, `overall in range (${graded.overall})`)
assert(typeof graded.verdict === 'string', 'verdict present')

const reportText = await readFile(graded.report_path, 'utf8')
assert(reportText.includes('# 候选模型评测报告'), 'report file written')
assert(reportText.includes('规划与工具使用'), 'report contains dimensions')

const report = await registered.get('human_report').execute({ worker: spawned.id })
assert(report.markdown.includes('USER-7B') && report.attempts === 2, 'report tool sees both attempts')

const review = registered.get('human_review_manager')
const arbitrate = registered.get('human_arbitrate')
const firstTask = { worker: spawned.id, attempt_no: assigned.attempt_no }
const scores = { ...firstTask, clarity: 8, consistency: 2, time: 5, comment: '交卷后才要求基准测试。' }
await review.execute(scores)
await review.execute({ ...scores, clarity: -1 }).then(
  () => { throw new Error('FAIL: invalid manager score was accepted') },
  () => console.log('ok - invalid manager score is rejected'),
)
const dispute = { ...firstTask, reason: '没有附性能基准测试。' }
const preview = await arbitrate.execute(dispute)
assert(preview.message.includes('O(1) get/put，附测试。') && preview.message.includes(dispute.reason), 'arbitration previews original acceptance and deduction')
const unconfirmed = await registered.get('human_report').execute(firstTask)
assert(!unconfirmed.markdown.includes('需求变更仲裁'), 'preview does not record a ruling')
await arbitrate.execute({ ...dispute, finding: 'added' })
await arbitrate.execute({ ...dispute, finding: 'added' })
const combined = await registered.get('human_report').execute(firstTask)
assert(combined.markdown.includes('候选 → 主管（本题）：5 / 10') && combined.markdown.includes(`**${graded.overall} / 10**`), 'report retains candidate score and includes manager score')
assert(combined.markdown.split('新增要求 ·').length === 2, 'confirmed ruling appears once in report')
assert(await readFile(graded.report_path, 'utf8') === reportText, 'new reports leave original grades intact')

const workers = await registered.get('human_workers').execute({})
assert(workers.count === 1 && workers.workers[0].overall === graded.overall, 'workers tool reports overall')

let rejected = false
await registered.get('human_assign').execute({}, exec).catch(() => { rejected = true })
assert(rejected, 'missing task is rejected')

const submit = registered.get('human_submit')
const late = { worker: spawned.id, attempt_no: pending.attempt_no, reply: '这是第 2 题的补交原文。' }
await submit.execute(late)
await submit.execute(late)
const updated = await registered.get('human_report').execute({ worker: spawned.id })
assert(updated.attempts === 2 && updated.markdown.includes(late.reply), 'late submission fills the original attempt once')
assert(!updated.graded && updated.markdown.includes('原问答等待'), 'late submission invalidates scoring and preserves wait time')
assert((await readFile(graded.report_path, 'utf8')).includes('pending'), 'original grading report still records the timeout')

const concurrent = await Promise.all(['甲', '乙'].map((task) =>
  registered.get('human_assign').execute({ worker: spawned.id, task }, exec),
))
assert(new Set(concurrent.map((item) => item.attempt_no)).size === 2, 'concurrent assignments reserve distinct numbers')

const stateFile = join(home, 'human-agent', 'state.json')
await writeFile(stateFile, '{invalid', 'utf8')
let protectedState = false
await registered.get('human_spawn').execute({}).catch(() => { protectedState = true })
assert(protectedState && await readFile(stateFile, 'utf8') === '{invalid', 'corrupt history is preserved')

await rm(home, { recursive: true, force: true })
console.log('\n全部通过。纯整活，机制是真的。')
