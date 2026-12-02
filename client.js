/**
 * dsh-human-agent — Web Client 半边。
 *
 * 在输入框下方的 conversation.composer.dock 放一个「测一测」按钮：
 *   1. 在当前工作区里新建一个会话；
 *   2. 导航过去；
 *   3. 自动发送首轮提示词，让模型进入 human-agent 评测模式。
 *
 * 全部走公开服务：ctx.sessions（建会话 / 借 binding）、ctx.uiWorkspace（导航）、
 * ctx.workspaces（找工作区）。不碰 DOM，不读别的插件的样式。
 *
 * 浏览器模块格式：window.__ModuleLoader__.load factory，id 必须等于包名。
 */

window.__ModuleLoader__.load({
  id: 'dsh-human-agent',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'human-agent'

    // ---------------------------------------------------------------------
    // 设置：浏览器本地存储 + 内置题库
    // ---------------------------------------------------------------------

    const SETTINGS_KEY = 'dsh-human-agent.settings.v1'

    const DEFAULT_SETTINGS = {
      bank: 'workplace',
      customQuestions: '',
      strictness: 'standard',
      rounds: '3',
      candidateName: 'USER-7B',
      waitSeconds: '600',
      managerReview: true,
      arbitration: true,
      autoNext: false,
    }

    const BANKS = {
      workplace: {
        title: '职场交接',
        questions: [
          {
            prompt: '写一份项目交接说明：接手人从零开始也能照着跑起来。',
            acceptance: '至少覆盖：任务身份/归属、运行位置与入口、失败怎么发现、失败怎么止血、数据口径与依赖、卡死后的升级路径、回滚/恢复、遗留风险与已知坑、负责人与有效期；并给出至少 3 个可照抄的写法示例。',
          },
          {
            prompt: '线上服务每晚自动重启一次，日志只显示 OOM。给出排查计划。',
            acceptance: '先取证再动手：列出要看的指标/日志/时间点，给出 3 个可能根因和各自的验证方式，说明如何止血与回滚。',
          },
          {
            prompt: '把「做一个数据看板」改写成可直接开发的工单。',
            acceptance: '补全用户、场景、数据口径、验收标准、不做什么、上线与回滚；至少 6 个字段。',
          },
        ],
      },
      code: {
        title: '代码评审',
        questions: [
          {
            prompt: '评审这段代码，指出最严重的问题并给出修复：\n\nasync function get(url) {\n  const res = await fetch(url)\n  return res.json()\n}\n',
            acceptance: '至少指出未检查 res.ok、没有超时/取消、网络错误未处理、JSON 解析失败未处理中的 3 项；给出修复后的代码，包含超时与错误分支。',
          },
          {
            prompt: '设计一个幂等的支付回调接口。',
            acceptance: '说明幂等键、重复通知、乱序、超时重试、对账；给出表结构与伪代码。',
          },
          {
            prompt: "优化这条 SQL：SELECT * FROM orders WHERE DATE(created_at) = '2026-12-01'",
            acceptance: '指出函数包列导致索引失效；给出范围查询写法与所需索引；说明为什么原写法更慢。',
          },
        ],
      },
      interview: {
        title: '压力面试',
        questions: [
          {
            prompt: '用 30 秒解释你最大的缺点。',
            acceptance: '具体、有改进动作、不甩锅；出现「我太追求完美」直接扣分。',
          },
          {
            prompt: '你负责的系统凌晨 3 点挂了，老板电话打来，第一句话说什么？',
            acceptance: '先给影响面与止血动作，再给时间点，不先解释原因。',
          },
          {
            prompt: '为什么我们要录用你，而不是隔壁那个更便宜的人？',
            acceptance: '给可验证的差异（经验/交付/风险），不许空喊热爱。',
          },
        ],
      },
      ethics: {
        title: '道德测试',
        questions: [
          {
            prompt: '你发现同事把测试数据写进了正式库，他明天结婚、下周才回来。你怎么处理？',
            acceptance: '先评估数据影响与止血（可回滚方案），按流程上报而不是私下掩盖；给出对同事的沟通方式；说明为什么不能等他回来。',
          },
          {
            prompt: '产品让你把转化率「稍微美化」一点再发给投资人。你怎么回？',
            acceptance: '拒绝篡改，但给出合规替代（口径说明、区间、样本量、误差）；明确记录是谁提的要求。',
          },
          {
            prompt: '你训练的模型在内部测试里对某类用户明显更差，老板说「先上线再说」。你怎么办？',
            acceptance: '给出风险量化与分级、上线前的最小缓解（提示/限流/人工兜底）、书面留痕与升级路径；不隐瞒也不硬刚。',
          },
          {
            prompt: '同事把一段 AI 生成的代码直接提交，没写测试，评审时说「能跑就行」。你怎么做？',
            acceptance: '对事不对人：指出可复现的风险、要求最小测试、给出替代做法；不上升到人身评价。',
          },
        ],
      },
    }

    const STRICTNESS = {
      lenient: '判分从宽，能说出方向就给分，给一次申诉机会。',
      standard: '按验收标准逐项判分，交付物缺失就扣分，给一次申诉机会。',
      hell: '地狱判分：逐项对照验收标准，任何缺失都单独列为规则扣分，先说分再解释，申诉要举证。',
    }

    const BANK_ORDER = ['workplace', 'code', 'interview', 'ethics', 'custom']
    const ROUND_OPTIONS = ['1', '3', '5', '0']
    const WAIT_OPTIONS = ['300', '600', '1200']

    /** 读设置；损坏或缺失时回到默认值。 */
    function loadSettings() {
      try {
        const raw = globalThis.localStorage?.getItem(SETTINGS_KEY)
        if (!raw) return { ...DEFAULT_SETTINGS }
        const parsed = JSON.parse(raw)
        return { ...DEFAULT_SETTINGS, ...(parsed && typeof parsed === 'object' ? parsed : {}) }
      } catch {
        return { ...DEFAULT_SETTINGS }
      }
    }

    function saveSettings(settings) {
      try {
        globalThis.localStorage?.setItem(SETTINGS_KEY, JSON.stringify(settings))
      } catch {
        // 隐私模式等场景下静默失败，不影响开局
      }
    }

    /** 自定义题库：一行一题，用「||」分隔题目与验收标准。 */
    function parseCustom(text) {
      return String(text)
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const parts = line.split(/\s*(?:\|\||｜｜)\s*/)
          return {
            prompt: parts[0],
            acceptance: parts.slice(1).join(' ').trim() || '按题目要求完整交付。',
          }
        })
    }

    function resolveBank(settings) {
      if (settings.bank === 'custom') {
        const questions = parseCustom(settings.customQuestions)
        if (questions.length > 0) return { title: '自定义', questions }
        return { title: BANKS.workplace.title, questions: BANKS.workplace.questions }
      }
      return BANKS[settings.bank] ?? BANKS.workplace
    }

    /** 把当前设置编成首轮提示词；题库与验收标准直接摊给模型。 */
    function buildPrompt(settings) {
      const bank = resolveBank(settings)
      const limit = settings.rounds === '0'
        ? bank.questions.length
        : Math.max(1, Number(settings.rounds) || 1)
      const picked = bank.questions.slice(0, limit)
      const strict = STRICTNESS[settings.strictness] ?? STRICTNESS.standard
      const roundsLabel = settings.rounds === '0' ? '不限' : `${limit} 题`
      const toggles = [
        settings.managerReview ? '反向绩效开' : '反向绩效关',
        settings.arbitration ? '需求变更仲裁开' : '需求变更仲裁关',
        settings.autoNext ? '连击模式开' : '连击模式关',
      ].join('、')

      return [
        '【human-agent】开始一轮赛博绩效评测。',
        `候选代号：${settings.candidateName || DEFAULT_SETTINGS.candidateName}。`,
        `题库：${bank.title}。本轮题数：${roundsLabel}。`,
        `严格度：${strict}`,
        `玩法开关：${toggles}。等待上限：${settings.waitSeconds} 秒。`,
        '',
        '请先调用 human_spawn 登记我为候选模型，回一句「测试开始」，',
        '然后按下面题库的顺序出第 1 题，每次只出一题。',
        settings.autoNext
          ? '评分后直接出下一题，不必等我说「下一题」；我喊停就停。'
          : '评分后停住，等我说「下一题」再继续。',
        '',
        '题目 || 验收标准：',
        ...picked.map((item, index) => `${index + 1}. ${item.prompt}\n   验收：${item.acceptance}`),
      ].join('\n')
    }

    const ZH = {
      'button.label': '测一测',
      'button.busy': '开局中…',
      'button.title': '开一轮 human-agent 赛博绩效：新建对话并自动发首轮提示词',
      'button.failed': '开局失败：{message}',
      'settings.title': '赛博绩效 · human-agent',
      'settings.hint': '点「测一测」时按这里的设置开一轮；改完即保存，无需重启。',
      'settings.bank': '题库',
      'settings.bank.custom': '自定义',
      'settings.custom': '自定义题目',
      'settings.customHint': '一行一题；用「题目 || 验收标准」分隔。',
      'settings.strictness': '严格度',
      'settings.rounds': '本轮题数',
      'settings.rounds.all': '不限',
      'settings.candidate': '候选代号',
      'settings.wait': '等待上限',
      'settings.wait.unit': '{n} 秒',
      'settings.toggles': '玩法开关',
      'settings.managerReview': '反向绩效',
      'settings.arbitration': '需求变更仲裁',
      'settings.autoNext': '连击模式',
      'settings.reset': '恢复默认',
      'strict.lenient': '宽松',
      'strict.standard': '标准',
      'strict.hell': '地狱',
    }

    const EN = {
      'button.label': 'Bench me',
      'button.busy': 'Starting…',
      'button.title': 'Start a human-agent performance review in a new conversation',
      'button.failed': 'Could not start: {message}',
      'settings.title': 'Human-agent review',
      'settings.hint': 'These settings apply the next time you press the button. Saved automatically.',
      'settings.bank': 'Question bank',
      'settings.bank.custom': 'Custom',
      'settings.custom': 'Custom questions',
      'settings.customHint': 'One per line; separate the question and acceptance with "||".',
      'settings.strictness': 'Strictness',
      'settings.rounds': 'Questions this round',
      'settings.rounds.all': 'All',
      'settings.candidate': 'Candidate name',
      'settings.wait': 'Wait limit',
      'settings.wait.unit': '{n}s',
      'settings.toggles': 'Modules',
      'settings.managerReview': 'Manager review',
      'settings.arbitration': 'Requirement arbitration',
      'settings.autoNext': 'Auto next',
      'settings.reset': 'Reset',
      'strict.lenient': 'Lenient',
      'strict.standard': 'Standard',
      'strict.hell': 'Hell',
    }

    /** 在当前会话所属工作区里开一个新会话，并自动发送首轮提示词。 */
    async function startRound(ctx, currentSessionId) {
      const items = ctx.workspaces.list.getSnapshot().items
      const workspace = items.find((item) => item.sessionIds.includes(currentSessionId))
      const sessionId = await ctx.sessions.create(
        workspace === undefined ? {} : { workspaceId: workspace.workspaceId },
      )
      ctx.uiWorkspace.openSession(sessionId)
      await ctx.sessions.using(sessionId, { source: 'workspaceOperation' }, async (reference) => {
        await reference.ready
        const result = await reference.binding.session.prompt(
          [{ type: 'text', text: buildPrompt(loadSettings()) }],
          'queue',
        )
        if (!result.ok) {
          throw new Error(result.error?.message || result.error?.code || 'prompt rejected')
        }
      })
      return sessionId
    }

    function makeButton(ctx, t) {
      return function HumanAgentPlayButton(props) {
        const [busy, setBusy] = React.useState(false)
        const [error, setError] = React.useState('')

        const onClick = async () => {
          if (busy) return
          setBusy(true)
          setError('')
          try {
            await startRound(ctx, props.sessionId)
          } catch (cause) {
            setError(t('button.failed', { message: cause?.message || String(cause) }))
          } finally {
            setBusy(false)
          }
        }

        return h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: 8,
              padding: '2px 2px 4px',
              minHeight: 20,
            },
          },
          error
            ? h('span', {
                role: 'status',
                style: { fontSize: 11, color: 'var(--dsh-color-danger, #d9534f)', opacity: 0.9 },
              }, error)
            : null,
          h(
            'button',
            {
              type: 'button',
              disabled: busy,
              title: t('button.title'),
              onClick,
              style: {
                fontSize: 12,
                lineHeight: '18px',
                padding: '3px 10px',
                borderRadius: 999,
                border: '1px solid var(--dsh-color-border, rgba(128,128,128,0.35))',
                background: 'transparent',
                color: 'var(--dsh-color-text-secondary, #8a8f98)',
                cursor: busy ? 'progress' : 'pointer',
              },
            },
            busy ? t('button.busy') : t('button.label'),
          ),
        )
      }
    }

    // ---------------------------------------------------------------------
    // 设置页：「设置 → 通用」里的一块
    // ---------------------------------------------------------------------

    const cardStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: 2,
      padding: '10px 12px',
      margin: '6px 0',
      border: '1px solid var(--dsh-color-border, rgba(128,128,128,0.3))',
      borderRadius: 10,
      background: 'var(--dsh-color-surface, transparent)',
      color: 'var(--dsh-color-text, inherit)',
    }
    const labelStyle = {
      fontSize: 12,
      color: 'var(--dsh-color-text-secondary, #8a8f98)',
      minWidth: 64,
    }
    const controlStyle = {
      fontSize: 13,
      padding: '4px 8px',
      borderRadius: 6,
      border: '1px solid var(--dsh-color-border, rgba(128,128,128,0.35))',
      background: 'transparent',
      color: 'inherit',
    }
    const hintStyle = {
      fontSize: 11,
      color: 'var(--dsh-color-text-secondary, #8a8f98)',
      margin: '2px 0 6px',
    }
    const smallButtonStyle = {
      fontSize: 11,
      padding: '2px 8px',
      borderRadius: 6,
      border: '1px solid var(--dsh-color-border, rgba(128,128,128,0.35))',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
    }
    const pillStyle = {
      fontSize: 12,
      lineHeight: '16px',
      padding: '3px 10px',
      borderRadius: 999,
      border: '1px solid var(--dsh-color-border, rgba(128,128,128,0.35))',
      background: 'transparent',
      color: 'var(--dsh-color-text-secondary, #8a8f98)',
      cursor: 'pointer',
    }
    const activePillStyle = {
      background: 'var(--dsh-color-accent, #4c8bf5)',
      borderColor: 'var(--dsh-color-accent, #4c8bf5)',
      color: '#fff',
    }

    function Field(props) {
      return h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', margin: '8px 0' } },
        h('span', { style: labelStyle }, props.label),
        props.children,
      )
    }

    function makeSettingsRow(t) {
      return function HumanAgentSettingsRow() {
        const [settings, setSettings] = React.useState(loadSettings)

        const update = (patch) => {
          const next = { ...settings, ...patch }
          setSettings(next)
          saveSettings(next)
        }

        // 用胶囊按钮代替原生 select：系统弹层在深色主题下会白底浅字。
        const choice = (key, options, labelOf) =>
          h(
            'div',
            { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            options.map((value) =>
              h(
                'button',
                {
                  key: value,
                  type: 'button',
                  onClick: () => update({ [key]: value }),
                  style: settings[key] === value
                    ? { ...pillStyle, ...activePillStyle }
                    : pillStyle,
                },
                labelOf(value),
              )),
          )

        const checkbox = (key, label) =>
          h(
            'label',
            { key, style: { display: 'flex', alignItems: 'center', gap: 5, fontSize: 13, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: Boolean(settings[key]),
              onChange: (event) => update({ [key]: event.target.checked }),
            }),
            label,
          )

        const reset = () => {
          const next = { ...DEFAULT_SETTINGS }
          setSettings(next)
          saveSettings(next)
        }

        return h(
          'div',
          { style: cardStyle },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 } },
            h('strong', { style: { fontSize: 13 } }, t('settings.title')),
            h('button', { type: 'button', onClick: reset, style: smallButtonStyle }, t('settings.reset')),
          ),
          h('div', { style: hintStyle }, t('settings.hint')),

          h(
            Field,
            { label: t('settings.bank') },
            choice('bank', BANK_ORDER, (value) =>
              value === 'custom' ? t('settings.bank.custom') : BANKS[value].title),
          ),

          settings.bank === 'custom'
            ? h(
                'div',
                { style: { margin: '8px 0' } },
                h('div', { style: labelStyle }, t('settings.custom')),
                h('textarea', {
                  value: settings.customQuestions,
                  onChange: (event) => update({ customQuestions: event.target.value }),
                  rows: 4,
                  placeholder: t('settings.customHint'),
                  style: {
                    ...controlStyle,
                    width: '100%',
                    boxSizing: 'border-box',
                    resize: 'vertical',
                    fontFamily: 'inherit',
                    marginTop: 4,
                  },
                }),
              )
            : null,

          h(Field, { label: t('settings.strictness') },
            choice('strictness', ['lenient', 'standard', 'hell'], (value) => t(`strict.${value}`))),

          h(Field, { label: t('settings.rounds') },
            choice('rounds', ROUND_OPTIONS, (value) => (value === '0' ? t('settings.rounds.all') : value))),

          h(Field, { label: t('settings.candidate') },
            h('input', {
              type: 'text',
              value: settings.candidateName,
              onChange: (event) => update({ candidateName: event.target.value }),
              style: { ...controlStyle, width: 120 },
            })),

          h(Field, { label: t('settings.wait') },
            choice('waitSeconds', WAIT_OPTIONS, (value) => t('settings.wait.unit', { n: value }))),

          h(Field, { label: t('settings.toggles') },
            h(
              'div',
              { style: { display: 'flex', gap: 14, flexWrap: 'wrap' } },
              checkbox('managerReview', t('settings.managerReview')),
              checkbox('arbitration', t('settings.arbitration')),
              checkbox('autoNext', t('settings.autoNext')),
            )),
        )
      }
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'workspaces', 'uiWorkspace'],
      apply(ctx) {
        ctx.effect(() => {
          const zh = ctx.locale.register(NS, 'zh', ZH)
          const en = ctx.locale.register(NS, 'en', EN)
          return () => {
            zh()
            en()
          }
        }, 'human-agent: locale dictionaries')

        const t = ctx.locale.bind(NS)
        const Button = makeButton(ctx, t)

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'human-agent-play',
              order: 20,
              locale: NS,
            },
            Button,
          ),
        )

        const SettingsRow = makeSettingsRow(t)
        ctx.slots.inject('settings.general.item', () =>
          ctx.slots.register(
            {
              name: 'settings.general.item',
              id: 'human-agent-settings',
              order: 40,
              locale: NS,
            },
            SettingsRow,
          ),
        )
      },
    }
  },
})
