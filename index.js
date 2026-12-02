/**
 * dsh-human-agent — 把人当子模型评测的整活插件。
 *
 * 核心不是"让 AI 派活"这句梗，而是真实存在的两样东西：
 *   1. `ctx.userQuestions` —— 官方 ask_user_question 背后那条"阻塞等人回答"的缝；
 *   2. 真实计时 —— 每次作答的墙钟耗时都会被记下来，成为"延迟"维度的证据。
 *
 * 插件注册八个工具：
 *   human_spawn    登记一个候选模型（人形 worker）
 *   human_assign   把任务派给候选模型，阻塞等它作答，记录响应耗时
 *   human_submit   把补交原文登记到原题
 *   human_grade    按维度打分（可手填，也可 auto 由启发式生成）
 *   human_review_manager  记录候选对主管的评分
 *   human_arbitrate       对照原题并登记需求争议
 *   human_report   输出 Markdown 评测报告
 *   human_workers  列出所有候选模型和战绩
 *
 * 状态落在 <DSH_HOME>/human-agent/state.json，报告落在
 * <DSH_HOME>/human-agent/reports/ 下。不联网、不执行 shell。
 *
 * @module dsh-human-agent
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Cordis plugin name. */
export const name = 'dsh-human-agent'

/** Register after the tool registry, prompt registry and question seam exist. */
export const inject = ['tools', 'systemPrompt', 'userQuestions']

const DEFAULT_CODENAME = 'USER-7B'
const DEFAULT_WAIT_SECONDS = 600
const MAX_WAIT_SECONDS = 86_400

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Root of this plugin's own data, under the harness home. */
function pluginRoot() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'human-agent')
}

function statePath() {
  return join(pluginRoot(), 'state.json')
}

function nowIso() {
  return new Date().toISOString()
}

/** Serialize read-modify-write cycles across concurrent tool calls. */
let stateChain = Promise.resolve()

async function writeAtomic(path, content) {
  const temporary = `${path}.${randomUUID()}.tmp`
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

async function withState(mutator) {
  const run = stateChain.then(async () => {
    const path = statePath()
    const state = await readState(path)
    const result = await mutator(state)
    await writeAtomic(path, `${JSON.stringify(state, null, 2)}\n`)
    return result
  })
  stateChain = run.catch(() => {})
  return run
}

async function readState(path = statePath()) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    if (!parsed || !Array.isArray(parsed.workers)) throw new Error('缺少 workers 列表')
    return parsed
  } catch (error) {
    if (error.code === 'ENOENT') return { workers: [] }
    throw new Error(`无法读取评测档案 ${path}：${error.message}`, { cause: error })
  }
}

function findWorker(state, id) {
  const wanted = String(id ?? '').trim()
  const worker = state.workers.find((item) => item.id === wanted)
    ?? (wanted === '' ? state.workers[state.workers.length - 1] : undefined)
  if (!worker) throw new Error(`没有找到候选模型 ${JSON.stringify(id)}；先调用 human_spawn`)
  return worker
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

const round1 = (value) => Math.round(value * 10) / 10

function requireString(args, key) {
  const value = args?.[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`"${key}" 必填，且必须是非空字符串`)
  }
  return value.trim()
}

function optionalString(args, key) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`"${key}" 必须是字符串`)
  return value
}

function optionalNumber(args, key) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`"${key}" 必须是有限数字`)
  }
  return value
}

function optionalFiniteArray(args, key) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new Error(`"${key}" 必须是数组`)
  return value
}

function shortId() {
  return Math.random().toString(36).slice(2, 8)
}

/** Format a duration in a way that is legible and slightly judgmental. */
function humanizeMs(ms) {
  if (ms < 1_000) return `${ms} ms`
  if (ms < 60_000) return `${round1(ms / 1_000)} s`
  return `${round1(ms / 60_000)} min`
}

// ---------------------------------------------------------------------------
// Question wording
// ---------------------------------------------------------------------------

/** The task sheet shown in the question card. */
function taskSheet(worker, attemptNo, task, acceptance) {
  return [
    `【任务 #${attemptNo} → ${worker.codename}】`,
    '',
    task,
    acceptance ? `\n验收标准：${acceptance}` : '',
    '',
    '请直接在这个回答框里作答。你的回答会作为候选模型的输出被记录，',
    '并且从派发到提交的真实耗时会被计入「延迟」维度。',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Grading heuristics (pure, deterministic given the worker's attempts)
// ---------------------------------------------------------------------------

function autoDimensions(worker) {
  const attempts = worker.attempts
  const answered = attempts.filter((item) => item.reply && ['answered', 'late'].includes(item.verdict))
  const timed = answered.filter((item) => item.verdict === 'answered')
  const avgMs = timed.length === 0
    ? Number.POSITIVE_INFINITY
    : timed.reduce((sum, item) => sum + item.elapsed_ms, 0) / timed.length
  const avgChars = answered.length === 0
    ? 0
    : answered.reduce((sum, item) => sum + item.reply.length, 0) / answered.length

  const latencyScore = Number.isFinite(avgMs)
    ? round1(clamp(10 - (avgMs / 60_000) * 3, 0, 10))
    : 0
  const depthScore = round1(clamp(avgChars / 120 * 6, 0, 10))
  const completionScore = attempts.length === 0
    ? 0
    : round1((answered.length / attempts.length) * 10)

  const dimensions = [
    {
      dimension: '规划与工具使用',
      weight: 0.3,
      score: 0,
      comment: '未观察到任何工具调用能力；候选模型疑似只有对话通道。',
    },
    {
      dimension: '推理与作答',
      weight: 0.3,
      score: depthScore,
      comment: avgChars >= 120
        ? '回答长度尚可，但缺乏结构化推导。'
        : '回答异常之短，疑似过度蒸馏或生成被截断。',
    },
    {
      dimension: '指令遵循',
      weight: 0.2,
      score: completionScore,
      comment: attempts.length > 0 && answered.length === attempts.length
        ? '任务基本都能回应，但完成质量未验证。'
        : '存在未回答的任务批次，遵循度不稳定。',
    },
    {
      dimension: '延迟',
      weight: 0.2,
      score: latencyScore,
      comment: Number.isFinite(avgMs)
        ? `平均响应 ${humanizeMs(Math.round(avgMs))}，${latencyScore <= 2 ? '延迟大到无法接受。' : '延迟尚可。'}`
        : '暂无准时作答记录，延迟无法评分。',
    },
  ]
  return dimensions
}

function verdictFor(overall) {
  if (overall >= 8) return '优秀，意外地不像小模型。'
  if (overall >= 6) return '可用，但需要人工监督。'
  if (overall >= 4) return '勉强能跑，建议加大蒸馏强度。'
  return '不建议上线；建议继续训练。'
}

function overallOf(dimensions) {
  const totalWeight = dimensions.reduce((sum, item) => sum + (item.weight || 1 / dimensions.length), 0)
  const weighted = dimensions.reduce(
    (sum, item) => sum + item.score * (item.weight || 1 / dimensions.length),
    0,
  )
  return round1(totalWeight === 0 ? 0 : weighted / totalWeight)
}

// ---------------------------------------------------------------------------
// Markdown report
// ---------------------------------------------------------------------------

function buildReport(worker, dimensions, overall, note) {
  const lines = [
    `# 候选模型评测报告 — ${worker.codename}`,
    '',
    `- 模型代号：${worker.codename}`,
    `- 声明参数量：${worker.claimed_params || '未声明'}`,
    `- 量化：${worker.quant || '未声明'}`,
    `- 登记时间：${worker.created_at}`,
    `- 任务批次：${worker.attempts.length}`,
    `- 主管 → 候选（全轮）：**${overall} / 10**`,
    `- 结论：${verdictFor(overall)}`,
    '',
    '## 维度评分',
    '',
    '| 维度 | 权重 | 得分 | 备注 |',
    '| --- | --- | --- | --- |',
    ...dimensions.map((item) => `| ${item.dimension} | ${item.weight} | ${item.score} | ${item.comment} |`),
    '',
    '## 作答记录',
    '',
  ]
  if (worker.attempts.length === 0) {
    lines.push('（没有记录到任何作答。）')
  } else {
    for (const attempt of worker.attempts) {
      lines.push(
        `### 任务 #${attempt.no}`,
        '',
        `- 派发：${attempt.task}`,
        `- 原验收：${originalAcceptance(attempt)}`,
        `- 结论：${attempt.verdict}`,
        attempt.verdict === 'late'
          ? `- 原问答等待：${humanizeMs(attempt.elapsed_ms)} · 补交登记于 ${attempt.submitted_at}`
          : `- 响应耗时：${humanizeMs(attempt.elapsed_ms)}`,
        '',
        '> ' + (attempt.reply === '' ? '（空回答）' : attempt.reply.split('\n').join('\n> ')),
        '',
      )
      if (attempt.managerReview) {
        const { scores, overall, comment } = attempt.managerReview
        lines.push(`**候选 → 主管（本题）：${overall} / 10**`, '')
        for (const [key, label] of Object.entries(managerDimensions)) {
          lines.push(`- ${label}：${scores[key]} / 10`)
        }
        if (comment) lines.push(`- 候选评语：${comment}`)
        lines.push('')
      }
      for (const { reason, finding } of attempt.arbitrations ?? []) {
        lines.push(`- 需求变更仲裁：${arbitrationLabels[finding]} · ${reason}`)
      }
      if (attempt.arbitrations?.length) lines.push('')
    }
  }
  if (note) {
    lines.push('## 评语', '', note, '')
  }
  lines.push(`> 由 dsh-human-agent 生成于 ${nowIso()}；纯整活，请勿当真。`)
  return lines.join('\n')
}

function reportPathFor(worker) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return join(pluginRoot(), 'reports', `${worker.id}-${stamp}-${randomUUID().slice(0, 8)}.md`)
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const text = (body) => [{ type: 'text', text: body }]

function spawnTool(config) {
  return {
    name: 'human_spawn',
    description:
      '登记一个待评测的候选模型。它只能通过人机问答通道作答，没有任何工具能力——'
      + '换句话说，它就是一个被临时接进来的"人形子模型"。返回 worker 标识，后续用 human_assign 派活。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        codename: { type: 'string', description: '候选模型代号；默认取配置中的 candidateName。' },
        claimed_params: { type: 'string', description: '它自称的参数量，例如 "7B"；不填则默认 7B。' },
        quant: { type: 'string', description: '量化方式，例如 "Q4_K_M"；不填则默认 Q4_K_M。' },
        notes: { type: 'string', description: '登记备注。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'codename', 'claimed_params', 'quant', 'created_at', 'total_workers'],
        properties: {
          id: { type: 'string' },
          codename: { type: 'string' },
          claimed_params: { type: 'string' },
          quant: { type: 'string' },
          created_at: { type: 'string' },
          total_workers: { type: 'integer' },
        },
      },
      render(args, value) {
        return text(
          `已接入候选模型 ${value.codename}（${value.claimed_params} · ${value.quant}）\n`
          + `worker=${value.id} · 共 ${value.total_workers} 个候选\n`
          + '下一步：human_assign 派任务，human_grade 打分。',
        )
      },
    },
    async execute(args) {
      const codename = optionalString(args, 'codename')?.trim()
        || config.candidateName
        || DEFAULT_CODENAME
      const worker = {
        id: `w-${shortId()}`,
        codename,
        claimed_params: optionalString(args, 'claimed_params')?.trim() || '7B',
        quant: optionalString(args, 'quant')?.trim() || 'Q4_K_M',
        notes: optionalString(args, 'notes') || '',
        created_at: nowIso(),
        attempts: [],
        graded: null,
      }
      return withState((state) => {
        state.workers.push(worker)
        return {
          id: worker.id,
          codename: worker.codename,
          claimed_params: worker.claimed_params,
          quant: worker.quant,
          created_at: worker.created_at,
          total_workers: state.workers.length,
        }
      })
    },
  }
}

function assignTool(ctx, config) {
  return {
    name: 'human_assign',
    description:
      '把一个任务派给候选模型 worker，并阻塞等待它作答。工具会记录从派发到作答的真实耗时（毫秒），'
      + '这是评测「延迟」维度的关键证据。回答在对话框里直接输入；超时则返回 pending，候选模型仍可稍后补交。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['task'],
      properties: {
        worker: { type: 'string', description: 'human_spawn 返回的 worker id；留空则用最近登记的那个。' },
        task: { type: 'string', description: '要派给候选模型的任务描述。' },
        acceptance: { type: 'string', description: '可选验收标准。' },
        wait_seconds: {
          type: 'integer',
          description: `宿主支持计时问答时的等待上限，默认 ${config.defaultWaitSeconds} 秒；上限 ${MAX_WAIT_SECONDS} 秒。`,
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['worker_id', 'codename', 'task', 'reply', 'elapsed_ms', 'verdict', 'attempt_no'],
        properties: {
          worker_id: { type: 'string' },
          codename: { type: 'string' },
          task: { type: 'string' },
          reply: { type: 'string' },
          elapsed_ms: { type: 'integer' },
          verdict: { type: 'string', enum: ['answered', 'pending'] },
          attempt_no: { type: 'integer' },
        },
      },
      render(args, value) {
        if (value.verdict === 'pending') {
          return text(
            `候选模型 ${value.codename} 暂无有效作答（任务 #${value.attempt_no}）。\n`
            + `已等待 ${humanizeMs(value.elapsed_ms)}；可在对话中说「补交第 ${value.attempt_no} 题」并附上作答。`,
          )
        }
        return text(
          `候选模型 ${value.codename} 已作答（任务 #${value.attempt_no}）。\n`
          + `响应耗时：${humanizeMs(value.elapsed_ms)}\n`
          + '——\n'
          + (value.reply === '' ? '（空回答）' : value.reply),
        )
      },
    },
    async execute(args, exec) {
      const task = requireString(args, 'task')
      const acceptance = optionalString(args, 'acceptance')?.trim() || ''
      const waitSeconds = clamp(
        Math.trunc(optionalNumber(args, 'wait_seconds') ?? config.defaultWaitSeconds ?? DEFAULT_WAIT_SECONDS),
        1,
        MAX_WAIT_SECONDS,
      )

      if (!exec?.agent) {
        throw new Error('human_assign 需要可以发起问答的 agent。')
      }

      const { worker, attempt } = await withState((state) => {
        const worker = findWorker(state, optionalString(args, 'worker'))
        const no = worker.attempts.reduce((max, item) => Math.max(max, item.no), 0) + 1
        const attempt = { no, task, acceptance, verdict: 'waiting', reply: '', elapsed_ms: 0, at: nowIso() }
        worker.attempts.push(attempt)
        return { worker, attempt }
      })
      const attemptNo = attempt.no
      const questions = [{
        id: 'deliverable',
        header: `子任务 #${attemptNo} · ${worker.codename}`,
        question: taskSheet(worker, attemptNo, task, acceptance),
      }]

      const started = Date.now()
      const finish = async (verdict, reply = '') => {
        const elapsedMs = Date.now() - started
        await withState((state) => {
          const target = findWorker(state, worker.id)
          const entry = target.attempts.find((item) => item.no === attemptNo)
          Object.assign(entry, { verdict, reply, elapsed_ms: elapsedMs })
          delete target.graded
          return Object.assign(attempt, entry)
        })
        return {
          worker_id: worker.id,
          codename: worker.codename,
          task,
          reply,
          elapsed_ms: attempt.elapsed_ms,
          verdict,
          attempt_no: attemptNo,
        }
      }
      let answer
      try {
        if (typeof ctx.userQuestions.askTimed === 'function' && exec.callId) {
          const result = await ctx.userQuestions.askTimed(
            { questions, agent: exec.agent, signal: exec.signal },
            exec.callId,
            waitSeconds * 1_000,
          )
          answer = result.pending ? undefined : result
        } else {
          answer = await ctx.userQuestions.ask({ questions, agent: exec.agent, signal: exec.signal })
        }
      } catch (error) {
        await finish('interrupted')
        throw error
      }

      const item = Array.isArray(answer?.answers) ? answer.answers[0] : undefined
      const custom = typeof item?.custom === 'string' ? item.custom.trim() : ''
      const selected = Array.isArray(item?.selected)
        ? item.selected.filter((entry) => typeof entry === 'string').join('、').trim()
        : ''
      const reply = custom || selected
      return finish(reply ? 'answered' : 'pending', reply)
    },
  }
}

function submitTool() {
  return {
    name: 'human_submit',
    description: '仅在用户明确补交并提供原文时调用。将原文登记到指定候选模型的原题；保留原等待时间。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        worker: { type: 'string', description: '候选 ID，省略则使用最新候选。' },
        attempt_no: { type: 'integer', minimum: 1 },
        reply: { type: 'string' },
      },
      required: ['attempt_no', 'reply'],
    },
    output: messageOutput,
    async execute(args) {
      const reply = requireString(args, 'reply').trim()
      const no = args.attempt_no
      const result = await withState((state) => {
        const worker = findWorker(state, optionalString(args, 'worker'))
        const attempt = attemptFor(worker, no)
        if (attempt.verdict === 'late' && attempt.reply === reply) return worker.codename
        if (!['pending', 'interrupted'].includes(attempt.verdict)) {
          throw new Error('只有等待结束或问答中断的题目可以补交。')
        }
        Object.assign(attempt, { verdict: 'late', reply, submitted_at: nowIso() })
        delete worker.graded
        return worker.codename
      })
      return { message: `${result} 第 ${no} 题已登记补交，可以重新评测。` }
    },
  }
}

const managerDimensions = {
  clarity: '需求清晰度',
  consistency: '验收一致性',
  time: '时间安排',
}

const arbitrationLabels = {
  added: '新增要求',
  existing: '原有要求',
  unclear: '证据不足',
}

function originalAcceptance(attempt) {
  return attempt.acceptance === undefined ? '旧记录未保存' : attempt.acceptance || '未设置'
}

function attemptFor(worker, no) {
  if (!Number.isSafeInteger(no) || no < 1) throw new Error('请输入有效的题号。')
  const matches = worker.attempts.filter((item) => item.no === no)
  if (matches.length !== 1) throw new Error('该题号不存在，或旧档案中有重号。')
  return matches[0]
}

const messageOutput = {
  schema: { type: 'object', required: ['message'], properties: { message: { type: 'string' } } },
  render(args, value) { return text(value.message) },
}

function managerReviewTool() {
  const scoreFields = Object.fromEntries(Object.entries(managerDimensions).map(([key, label]) => [
    key, { type: 'number', minimum: 0, maximum: 10, description: label },
  ]))
  return {
    name: 'human_review_manager',
    description: '仅在用户明确给出三项分数时登记反向绩效。同题再次提交会更新该题的主管评分。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        worker: { type: 'string' },
        attempt_no: { type: 'integer', minimum: 1 },
        ...scoreFields,
        comment: { type: 'string', description: '用户给出的评语' },
      },
      required: ['attempt_no', ...Object.keys(managerDimensions)],
    },
    output: messageOutput,
    async execute(args) {
      const scores = Object.fromEntries(Object.entries(managerDimensions).map(([key, label]) => {
        const score = optionalNumber(args, key)
        if (score === undefined || score < 0 || score > 10) throw new Error(`${label}需要 0–10 分。`)
        return [key, round1(score)]
      }))
      const comment = optionalString(args, 'comment')?.trim() ?? ''
      const overall = round1(Object.values(scores).reduce((total, value) => total + value, 0) / 3)
      return withState((state) => {
        const worker = findWorker(state, optionalString(args, 'worker'))
        const attempt = attemptFor(worker, args.attempt_no)
        attempt.managerReview = { scores, comment, overall, at: nowIso() }
        return { message: `第 ${attempt.no} 题 · 主管反向绩效 ${overall}/10。已登记。` }
      })
    },
  }
}

function arbitrationTool() {
  return {
    name: 'human_arbitrate',
    description: '用户质疑交卷后新增要求时，传入争议扣分理由，读取原题与原验收标准。比较后，经用户确认可再次调用登记结论。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        worker: { type: 'string' },
        attempt_no: { type: 'integer', minimum: 1 },
        reason: { type: 'string', description: '争议扣分理由原文' },
        finding: { type: 'string', enum: Object.keys(arbitrationLabels), description: '用户确认的结论；省略时只预览对照' },
      },
      required: ['attempt_no', 'reason'],
    },
    output: messageOutput,
    async execute(args) {
      const reason = requireString(args, 'reason')
      const finding = optionalString(args, 'finding')
      if (finding !== undefined && !Object.hasOwn(arbitrationLabels, finding)) {
        throw new Error('无效的仲裁结论。')
      }
      const compare = (state) => {
        const worker = findWorker(state, optionalString(args, 'worker'))
        const attempt = attemptFor(worker, args.attempt_no)
        if (!['answered', 'late'].includes(attempt.verdict)) throw new Error('交卷后才能仲裁扣分理由。')
        if (finding !== undefined) {
          attempt.arbitrations ??= []
          const existing = attempt.arbitrations.find((item) => item.reason === reason)
          if (existing && existing.finding !== finding) {
            Object.assign(existing, { finding, at: nowIso() })
          } else if (!existing) {
            attempt.arbitrations.push({ reason, finding, at: nowIso() })
          }
        }
        const message = [
          `第 ${attempt.no} 题 · 需求变更仲裁`,
          `原题：${attempt.task}`,
          `原验收标准：${originalAcceptance(attempt)}`,
          `争议扣分理由：${reason}`,
          finding === undefined ? '待确认结论。' : `已登记：${arbitrationLabels[finding]}。`,
        ].join('\n')
        return { message }
      }
      return finding === undefined ? compare(await readState()) : withState(compare)
    },
  }
}

function gradeTool() {
  return {
    name: 'human_grade',
    description:
      '给候选模型打分并生成评测报告。可以自己传 scores（每个维度 0-10 分），也可以 auto=true 让插件按'
      + '作答记录生成启发式评分。结果会写进 Markdown 报告。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        worker: { type: 'string', description: '候选模型 worker id；留空用最近登记的。' },
        auto: { type: 'boolean', description: '按作答记录自动生成维度评分，忽略 scores。' },
        scores: {
          type: 'array',
          description: '手填维度评分，每项 {dimension, score, weight?, comment?}，score 为 0-10。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              dimension: { type: 'string' },
              score: { type: 'number' },
              weight: { type: 'number' },
              comment: { type: 'string' },
            },
          },
        },
        note: { type: 'string', description: '总评语，会写进报告。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['worker_id', 'codename', 'overall', 'verdict', 'dimensions', 'report_path'],
        properties: {
          worker_id: { type: 'string' },
          codename: { type: 'string' },
          overall: { type: 'number' },
          verdict: { type: 'string' },
          report_path: { type: 'string' },
          dimensions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['dimension', 'weight', 'score', 'comment'],
              properties: {
                dimension: { type: 'string' },
                weight: { type: 'number' },
                score: { type: 'number' },
                comment: { type: 'string' },
              },
            },
          },
        },
      },
      render(args, value) {
        return text(
          `评测完成 · ${value.codename} · 总分 ${value.overall}/10\n`
          + `结论：${value.verdict}\n`
          + value.dimensions.map((item) => `- ${item.dimension}：${item.score}/10 —— ${item.comment}`).join('\n')
          + `\n报告：${value.report_path}`,
        )
      },
    },
    async execute(args) {
      return withState(async (state) => {
        const auto = args?.auto === true
        const worker = findWorker(state, optionalString(args, 'worker'))

        let dimensions
        if (auto || !Array.isArray(args?.scores) || args.scores.length === 0) {
          dimensions = autoDimensions(worker)
        } else {
          const raw = optionalFiniteArray(args, 'scores')
          dimensions = raw.map((entry, index) => {
            if (!entry || typeof entry !== 'object') throw new Error(`scores[${index}] 必须是对象`)
            const dimension = typeof entry.dimension === 'string' && entry.dimension.trim() !== ''
              ? entry.dimension.trim()
              : `维度 ${index + 1}`
            const score = entry.score
            if (typeof score !== 'number' || !Number.isFinite(score)) {
              throw new Error(`scores[${index}].score 必须是 0-10 的数字`)
            }
            const weight = typeof entry.weight === 'number' && Number.isFinite(entry.weight)
              ? entry.weight
              : undefined
            return {
              dimension,
              weight: weight ?? 1 / raw.length,
              score: round1(clamp(score, 0, 10)),
              comment: typeof entry.comment === 'string' ? entry.comment : '',
            }
          })
        }

        const overall = overallOf(dimensions)
        const verdict = verdictFor(overall)
        const note = optionalString(args, 'note') || ''
        const markdown = buildReport(worker, dimensions, overall, note)
        const path = reportPathFor(worker)
        await writeAtomic(path, `${markdown}\n`)
        worker.graded = { overall, verdict, dimensions, note, path, at: nowIso() }

        return {
          worker_id: worker.id,
          codename: worker.codename,
          overall,
          verdict,
          report_path: path,
          dimensions,
        }
      })
    },
  }
}

function reportTool() {
  return {
    name: 'human_report',
    description: '重新生成并返回候选模型的完整 Markdown 评测报告；没有打过分时按 auto 规则现算。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        worker: { type: 'string', description: '候选模型 worker id；留空用最近登记的。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['worker_id', 'codename', 'path', 'markdown', 'attempts', 'graded'],
        properties: {
          worker_id: { type: 'string' },
          codename: { type: 'string' },
          path: { type: 'string' },
          markdown: { type: 'string' },
          attempts: { type: 'integer' },
          graded: { type: 'boolean' },
        },
      },
      render(args, value) {
        return text(`${value.markdown}\n\n报告文件：${value.path}`)
      },
    },
    async execute(args) {
      const state = await readState()
      const worker = findWorker(state, optionalString(args, 'worker'))
      const graded = worker.graded
      const dimensions = graded?.dimensions ?? autoDimensions(worker)
      const overall = graded?.overall ?? overallOf(dimensions)
      const markdown = buildReport(worker, dimensions, overall, graded?.note ?? '')
      const path = reportPathFor(worker)
      await writeAtomic(path, `${markdown}\n`)
      return {
        worker_id: worker.id,
        codename: worker.codename,
        path,
        markdown,
        attempts: worker.attempts.length,
        graded: Boolean(graded),
      }
    },
  }
}

function workersTool() {
  return {
    name: 'human_workers',
    description: '列出所有已登记的候选模型、任务批次与最近一次评测结果。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['count', 'workers'],
        properties: {
          count: { type: 'integer' },
          workers: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'codename', 'claimed_params', 'quant', 'created_at', 'attempts'],
              properties: {
                id: { type: 'string' },
                codename: { type: 'string' },
                claimed_params: { type: 'string' },
                quant: { type: 'string' },
                created_at: { type: 'string' },
                attempts: { type: 'integer' },
                overall: { type: 'number', description: '最近一次评测总分；没有评过时省略该字段。' },
              },
            },
          },
        },
      },
      render(args, value) {
        if (value.count === 0) return text('还没有登记任何候选模型。先 human_spawn。')
        return text(
          value.workers.map((item) => `- ${item.codename}（${item.claimed_params} · ${item.quant}）`
            + ` · 任务 ${item.attempts} 次`
            + ` · ${item.overall == null ? '未评测' : `总分 ${item.overall}/10`}`).join('\n'),
        )
      },
    },
    async execute() {
      const state = await readState()
      return {
        count: state.workers.length,
        workers: state.workers.map((worker) => ({
          id: worker.id,
          codename: worker.codename,
          claimed_params: worker.claimed_params,
          quant: worker.quant,
          created_at: worker.created_at,
          attempts: worker.attempts.length,
          ...(worker.graded ? { overall: worker.graded.overall } : {}),
        })),
      }
    },
  }
}

// ---------------------------------------------------------------------------
// System-prompt section
// ---------------------------------------------------------------------------

function modeSection(config) {
  const codename = config.candidateName || DEFAULT_CODENAME
  return [
    '<human-agent>',
    `本部署装了一个「人形子代理」评测通道（默认候选代号 ${codename}）。`,
    '当用户要求「评测我 / 把我当子模型 / 让我当子 agent / 玩玩 human-agent」时，进入评测模式：',
    '1. human_spawn 登记候选模型；',
    '2. human_assign 派任务，并记录从派发到收到回答的耗时；',
    '3. human_grade 打分（可 auto），human_report 出报告。',
    '评测模式下候选模型没有任何工具能力，只能通过对话回答；不要替它把任务做完。',
    '默认用绩效面谈风格，先问候选是否开始。用户点名「赛博绩效」时，每次只出一题，优先选日常 AI 职场题，比如如何写一条靠谱的交接。公布评分依据后给用户一次申诉机会。',
    '用户明确补交时用 human_submit 传入原题号和原文；题号不清楚就询问，不能替人做题。',
    '收到绩效申诉时，先说明实际观察到的证据和规则扣分。只有用户明确要求重评才用 human_grade 提交改判分数，在 note 里记录初评、申诉与改判理由。',
    '面谈后邀请候选给主管打分：需求清晰度、验收一致性、时间安排各 0–10 分。只在候选给齐三项后用 human_review_manager 登记，不能代填。',
    '候选质疑临时加需求时，用 human_arbitrate 预览原题、原验收和争议扣分原文。提出原有要求、新增要求或证据不足，请用户确认后再登记。旧记录缺少验收标准时，不能单凭这一点认定主管新增要求。',
    '用 human_report 汇总双向绩效与仲裁结果。候选评分是全轮成绩，主管评分按题展示。',
    '</human-agent>',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

/**
 * @param {object} ctx — Cordis context with tools, systemPrompt, userQuestions.
 * @param {object} [config] — row config from cordis.patch.yml.
 */
export function apply(ctx, config = {}) {
  const settings = {
    enabled: config.enabled !== false,
    candidateName: typeof config.candidateName === 'string' && config.candidateName.trim() !== ''
      ? config.candidateName.trim()
      : DEFAULT_CODENAME,
    defaultWaitSeconds: Number.isInteger(config.defaultWaitSeconds)
      ? clamp(config.defaultWaitSeconds, 1, MAX_WAIT_SECONDS)
      : DEFAULT_WAIT_SECONDS,
  }

  const definitions = [
    spawnTool(settings),
    assignTool(ctx, settings),
    submitTool(),
    managerReviewTool(),
    arbitrationTool(),
    gradeTool(),
    reportTool(),
    workersTool(),
  ]
  for (const definition of definitions) {
    ctx.tools.register(definition)
  }

  if (settings.enabled && ctx.systemPrompt?.section) {
    ctx.systemPrompt.section({
      name: 'human-agent:mode',
      order: 5000,
      text: modeSection(settings),
    })
  }

  ctx.logger?.debug?.(`[dsh-human-agent] registered ${definitions.map((item) => item.name).join(', ')}`)
}
