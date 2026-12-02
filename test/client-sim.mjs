/**
 * Client 半边离线冒烟测试：假 React + 假 DSH 服务 + 假 localStorage。
 * 覆盖「一键开局」和「设置页」两条链。
 *
 * 运行：node test/client-sim.mjs
 */

const memory = new Map()
globalThis.localStorage = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
}

let loaded
globalThis.window = {
  __ModuleLoader__: {
    load(module) {
      loaded = module
    },
  },
}

await import('../client.js')

const assert = (condition, message) => {
  if (!condition) throw new Error(`FAIL: ${message}`)
  console.log(`ok - ${message}`)
}

assert(loaded && loaded.id === 'dsh-human-agent', 'client module loads under the package id')

const calls = { create: [], opened: [], prompts: [] }
const noopDispose = () => {}

const fakeSessions = {
  async create(opts) {
    calls.create.push(opts)
    return 'sess-new'
  },
  async using(id, options, operation) {
    calls.using = { id, source: options.source }
    const binding = {
      session: {
        async prompt(content, mode) {
          calls.prompts.push({ content, mode })
          return { ok: true }
        },
      },
    }
    return operation({ binding, ready: Promise.resolve(binding) })
  },
}

const registered = new Map()
const ctx = {
  sessions: fakeSessions,
  workspaces: {
    list: {
      getSnapshot: () => ({
        items: [{ workspaceId: 'ws-1', sessionIds: ['sess-current'] }],
      }),
    },
  },
  uiWorkspace: {
    openSession(id) {
      calls.opened.push(id)
    },
  },
  locale: {
    register() {
      return noopDispose
    },
    bind() {
      return (key, params) => (params?.message ? `${key}:${params.message}` : key)
    },
  },
  slots: {
    inject(name, factory) {
      calls.injected = calls.injected ?? []
      calls.injected.push(name)
      factory()
    },
    register(options, component) {
      registered.set(options.name, { options, component })
      return noopDispose
    },
  },
  effect(fn) {
    return fn()
  },
}

// 极简 React：createElement 产出可搜索的树，useState 支持函数式初值。
const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children }
  },
  useState(initial) {
    return [typeof initial === 'function' ? initial() : initial, () => {}]
  },
}

const plugin = loaded.factory((id) => {
  if (id === 'react') return fakeReact
  throw new Error(`unexpected require(${id})`)
})

assert(Array.isArray(plugin.inject) && plugin.inject.includes('sessions'), 'client plugin declares service inject')
plugin.apply(ctx)

assert(registered.has('conversation.composer.dock'), 'button registers in the composer dock')
assert(registered.has('settings.general.item'), 'settings block registers in General settings')
assert(registered.get('conversation.composer.dock').options.id === 'human-agent-play', 'button has a stable slot id')
assert(registered.get('settings.general.item').options.id === 'human-agent-settings', 'settings has a stable slot id')

/** 深度优先收集指定类型的元素。 */
function findAll(node, type) {
  const out = []
  const walk = (current) => {
    if (Array.isArray(current)) {
      current.forEach(walk)
      return
    }
    if (!current || typeof current !== 'object') return
    if (current.type === type) out.push(current)
    for (const child of current.children ?? []) walk(child)
  }
  walk(node)
  return out
}

const button = findAll(registered.get('conversation.composer.dock').component({ sessionId: 'sess-current' }), 'button')[0]
assert(button !== undefined, 'renders a button')
assert(button.props.disabled === false, 'button starts enabled')

await button.props.onClick()

assert(calls.create.length === 1 && calls.create[0].workspaceId === 'ws-1', 'creates the new session in the current workspace')
assert(calls.opened[0] === 'sess-new', 'navigates to the new session')
assert(calls.using?.id === 'sess-new' && calls.using.source === 'workspaceOperation', 'retains the session while sending')
assert(calls.prompts.length === 1 && calls.prompts[0].mode === 'queue', 'sends the first prompt as a queued turn')
assert(calls.prompts[0].content[0].type === 'text', 'prompt is a text block')
assert(calls.prompts[0].content[0].text.includes('human_spawn'), 'prompt tells the model to spawn the candidate')
assert(calls.prompts[0].content[0].text.includes('测试开始'), 'prompt asks for the opening line')
assert(calls.prompts[0].content[0].text.includes('职场交接'), 'default prompt uses the workplace bank')

// ---------------------------------------------------------------------------
// 设置页
// ---------------------------------------------------------------------------

const settingsTree = registered.get('settings.general.item').component({})
const settingsButtons = findAll(settingsTree, 'button')
assert(settingsButtons.length >= 14, `settings renders choice pills and reset (${settingsButtons.length} buttons)`)
assert(findAll(settingsTree, 'input').length >= 4, 'settings renders inputs and checkboxes')
assert(findAll(settingsTree, 'select').length === 0, 'settings avoids native selects (dark-theme readability)')

// 点「道德测试」胶囊，应立即写入 localStorage。
const ethicsPill = settingsButtons.find((item) => item.children.flat().includes('道德测试'))
assert(ethicsPill !== undefined, 'bank choices include the ethics bank')
ethicsPill.props.onClick()

const saved = JSON.parse(memory.get('dsh-human-agent.settings.v1'))
assert(saved.bank === 'ethics', 'changing the bank persists to localStorage')

// 自定义题库：写入后提示词应带上自定义题目。
memory.set('dsh-human-agent.settings.v1', JSON.stringify({
  bank: 'custom',
  customQuestions: '向我解释什么是幂等 || 给出定义和一个例子\n再给一个反例 || 反例必须具体',
  strictness: 'hell',
  rounds: '1',
  candidateName: 'TEST-1B',
  waitSeconds: '300',
  managerReview: false,
  arbitration: true,
  autoNext: true,
}))

await button.props.onClick()
const prompt = calls.prompts.at(-1).content[0].text
assert(prompt.includes('自定义'), 'custom bank is named in the prompt')
assert(prompt.includes('向我解释什么是幂等'), 'custom question reaches the prompt')
assert(prompt.includes('TEST-1B'), 'candidate name from settings reaches the prompt')
assert(prompt.includes('地狱'), 'strictness from settings reaches the prompt')
assert(prompt.includes('连击模式开'), 'auto-next toggle reaches the prompt')

// 恢复默认：点击设置块里的「恢复默认」，localStorage 应回到默认题库。
const resetButton = settingsButtons.find((item) => item.children.flat().includes('settings.reset'))
assert(resetButton !== undefined, 'settings renders a reset button')
resetButton.props.onClick()
const reset = JSON.parse(memory.get('dsh-human-agent.settings.v1'))
assert(reset.bank === 'workplace', 'reset restores the default bank')

console.log('\nClient 冒烟通过：一键开局 + 设置页链路是通的。')
