import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { DEFAULT_FOLLOW_UP_PROMPTS, FOLLOW_UP_OUTPUT_INSTRUCTION } from '../index.js'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const ROUTE = '/api/local/dsh-ask-before-send'

function fakeReact() {
  const Fragment = Symbol('Fragment')
  return {
    Fragment,
    createElement(type, props, ...children) {
      if (typeof type === 'function') {
        const injected = { ...(props || {}) }
        if (children.length > 0) injected.children = children.length === 1 ? children[0] : children
        return type(injected)
      }
      return { type, props: props || {}, children }
    },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
    useEffect() {},
    useRef(initial) { return { current: initial } },
    useMemo(factory) { return factory() },
    useReducer(initial) { return [initial, () => {}] },
  }
}

function loadClientModule() {
  let definition
  const sandbox = {
    window: {
      __ModuleLoader__: { load(value) { definition = value } },
      addEventListener() {},
      removeEventListener() {},
      sessionStorage: {
        store: new Map(),
        getItem(key) { return this.store.has(key) ? this.store.get(key) : null },
        setItem(key, value) { this.store.set(key, String(value)) },
        removeItem(key) { this.store.delete(key) },
      },
    },
    document: {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    },
    console,
    URL,
    Map,
    Set,
    Promise,
    Number,
    String,
    Object,
    Array,
    JSON,
    Math,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(definition, 'client module registered')
  return { definition, sandbox }
}

function makeFakeFetch(initialRequests) {
  const state = { requests: initialRequests, postCalls: [], getCalls: 0 }
  const fetch = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase()
    if (method === 'GET') {
      state.getCalls += 1
      return {
        ok: true,
        async json() { return { ok: true, requests: state.requests } },
      }
    }
    state.postCalls.push({ url, body: init.body ? JSON.parse(init.body) : null })
    return {
      ok: true,
      async json() { return { ok: true } },
    }
  }
  return { fetch, state }
}

function applyClient(initialRequests = []) {
  const { definition, sandbox } = loadClientModule()
  const React = fakeReact()
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react')
    return React
  })
  const { fetch, state: fetchState } = makeFakeFetch(initialRequests)
  sandbox.fetch = fetch

  const registrations = {
    namespace: null,
    dicts: null,
    slotInjectKey: null,
    slotInjectKeys: [],
    slot: null,
    slots: new Map(),
    effects: [],
  }
  const locale = {
    register(namespace, dicts) {
      registrations.namespace = namespace
      registrations.dicts = dicts
      return () => {}
    },
    bind() {
      return (key, vars) => {
        const dict = registrations.dicts?.en ?? {}
        let text = Object.hasOwn(dict, key) ? dict[key] : key
        if (vars) {
          text = String(text).replace(/\{(\w+)\}/g, (_, name) => (
            vars[name] === undefined ? '' : String(vars[name])
          ))
        }
        return text
      }
    },
    subscribe() { return () => {} },
    getLocale() { return { active: 'en', locales: [], revision: 0 } },
  }
  let intervalCallback = null
  sandbox.setInterval = (callback) => {
    intervalCallback = callback
    return 1
  }
  sandbox.clearInterval = () => {}

  const ctx = {
    locale,
    effect(callback) {
      const dispose = callback()
      registrations.effects.push(dispose)
      return dispose
    },
    slots: {
      inject(key, callback) {
        registrations.slotInjectKeys.push(key)
        if (key === 'shell.overlay') registrations.slotInjectKey = key
        callback()
      },
      register(options, component) {
        const entry = { options, component }
        registrations.slots.set(options.name, entry)
        if (options.name === 'shell.overlay') registrations.slot = entry
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  return {
    definition,
    plugin,
    registrations,
    fetchState,
    sandbox,
    intervalCallback: () => intervalCallback?.(),
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function collectStrings(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) collectStrings(child, out)
    return out
  }
  if (typeof node === 'object') {
    const propChildren = node.props?.children
    if (propChildren !== undefined) collectStrings(propChildren, out)
    if (node.children !== undefined && node.children !== propChildren) collectStrings(node.children, out)
  }
  return out
}

function findNode(node, predicate) {
  if (node === null || node === undefined || node === false) return null
  if (typeof node === 'string' || typeof node === 'number') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, predicate)
      if (found) return found
    }
    return null
  }
  if (typeof node === 'object') {
    if (predicate(node)) return node
    if (node.props) {
      const found = findNode(node.props.children, predicate)
      if (found) return found
    }
    if (node.children) return findNode(node.children, predicate)
  }
  return null
}

function collectNodes(node, predicate, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') return out
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, predicate, out)
    return out
  }
  if (typeof node === 'object') {
    if (predicate(node)) out.push(node)
    const propChildren = node.props?.children
    if (propChildren !== undefined) collectNodes(propChildren, predicate, out)
    if (node.children !== undefined && node.children !== propChildren) collectNodes(node.children, predicate, out)
  }
  return out
}

function Portal(props) {
  return { type: 'portal', props, children: props.children }
}

async function waitForPost(client, action) {
  for (let i = 0; i < 30; i += 1) {
    const found = client.fetchState.postCalls.find((call) => call.body?.action === action)
    if (found) return found
    await flush()
  }
  throw new Error(`timed out waiting for ${action}`)
}

const baseDto = {
  id: 'req-1',
  sessionId: 'session-1',
  kind: 'pre-send',
  mainQuestion: 'How do I start?',
  createdAt: 1000,
  roots: [{ id: 'root', text: 'How do I start?' }],
  followUps: [],
  revision: 1,
  generatingParentId: null,
  generationError: null,
  supplements: [],
}

const liveDto = {
  ...baseDto,
  id: 'req-live',
  kind: 'live',
  mainQuestion: '',
  roots: [{ id: 'root', text: '' }],
  followUps: [{ id: 'f-1', parentId: 'root', text: 'Which language?' }],
}

test('the client registers as a lazy module with the services the modal needs', () => {
  const { definition } = loadClientModule()
  assert.equal(definition.id, 'dsh-ask-before-send')
  assert.equal(typeof definition.factory, 'function')
  const plugin = definition.factory(() => fakeReact())
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale', 'remote', 'remote.settings'])
  assert.equal(typeof plugin.apply, 'function')
})

test('dictionaries are bilingual, exhaustive, and cover every literal t() call', () => {
  const { registrations } = applyClient()
  assert.equal(registrations.namespace, 'ask-before-send')
  const { en, zh } = registrations.dicts
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const key of Object.keys(en)) {
    assert.ok(String(en[key]).trim().length > 0, `empty English value for ${key}`)
    assert.ok(String(zh[key]).trim().length > 0, `empty Chinese value for ${key}`)
  }
  for (const key of [
    'dialog.title', 'hint.optional', 'hint.closeSends', 'hint.generating', 'hint.rootBefore',
    'action.close', 'action.submit', 'action.skip', 'action.sending', 'action.complete',
    'action.generateRoot', 'action.generateChildren', 'action.replaceChildren',
    'action.append', 'action.appending', 'append.label', 'append.placeholder',
    'error.grow_failed', 'error.model_unavailable', 'error.network',
    'dialog.liveTitle', 'live.fallbackAnchor', 'hint.closeLive', 'action.closeLive',
    'action.submitLive', 'action.endLive', 'error.busy', 'error.supplement_limit',
    'settings.followUpPromptCardTitle', 'settings.followUpPromptCardNote',
    'settings.followUpRootPrompt.label', 'settings.followUpRootPrompt.description',
    'settings.followUpChildPrompt.label', 'settings.followUpChildPrompt.description',
    'settings.followUpPromptReset', 'settings.followUpPromptRequired',
    'settings.followUpPromptFormatNote', 'settings.followUpFixedOutputLabel',
    'settings.followUpPlaceholderTitle',
    'settings.followUpPlaceholder.rootQuestion', 'settings.followUpPlaceholder.context',
    'settings.followUpPlaceholder.parentQuestion', 'settings.followUpPlaceholder.parentAnswer',
    'settings.followUpPlaceholder.branchContext', 'settings.followUpPlaceholder.maxFollowUps',
    'settings.followUpPlaceholder.mode', 'settings.followUpPlaceholderNote',
    'settings.accessCardTitle',
    'settings.followUpContextAccess.label', 'settings.followUpContextAccess.description',
    'settings.followUpFileAccess.label', 'settings.followUpFileAccess.description',
    'settings.followUpFileAccessWarningTitle', 'settings.followUpFileAccessWarning',
    'settings.followUpFileAccessRequirement', 'settings.followUpFileAccessLimits',
    'settings.followUpAccessNote',
  ]) {
    assert.ok(Object.hasOwn(en, key), `missing dictionary key ${key}`)
    assert.ok(Object.hasOwn(zh, key), `missing Chinese dictionary key ${key}`)
  }
  const literalKeys = new Set()
  for (const match of source.matchAll(/\bt\('([^']+)'/g)) literalKeys.add(match[1])
  for (const key of literalKeys) {
    assert.ok(Object.hasOwn(en, key), `literal t() key missing from English: ${key}`)
    assert.ok(Object.hasOwn(zh, key), `literal t() key missing from Chinese: ${key}`)
  }
})

test('client prompt reset values match the Host built-in prompt text', () => {
  for (const [mode, prompt] of Object.entries(DEFAULT_FOLLOW_UP_PROMPTS)) {
    for (const line of prompt.split('\n')) {
      if (!line.trim()) continue
      assert.ok(source.includes(line), `client.js is missing the ${mode} prompt line: ${line}`)
    }
  }
  assert.ok(source.includes(FOLLOW_UP_OUTPUT_INSTRUCTION), 'the fixed output instruction must be shown read-only')
})

test('the global overlay uses token-only modal styles and a tree-specific keyboard trap', () => {
  const { registrations } = applyClient([baseDto])
  assert.equal(registrations.slotInjectKey, 'shell.overlay')
  assert.ok(registrations.slot)
  assert.equal(registrations.slot.options.name, 'shell.overlay')
  assert.equal(registrations.slot.options.id, 'ask-before-send')
  assert.equal(registrations.slot.options.order, 900)
  assert.equal(registrations.slot.options.label(), 'Ask before send')
  assert.equal(typeof registrations.slot.component, 'function')
  assert.equal(registrations.slot.component.name, 'Root')
  assert.doesNotMatch(source, /conversation\.composer/)
  assert.doesNotMatch(source, /registerPendingInteraction/)

  assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b/)
  assert.doesNotMatch(source, /\brgba?\(/)
  assert.doesNotMatch(source, /\bhsla?\(/)
  assert.doesNotMatch(source, /dangerouslySetInnerHTML/)
  assert.doesNotMatch(source, /\bimport\s/)
  assert.doesNotMatch(source, /document\.body/)
  assert.doesNotMatch(source, /@deepseek-ai\/dsh-client-ui-primitives/)
  assert.match(source, /role: 'dialog'/)
  assert.match(source, /'aria-modal': 'true'/)
  assert.match(source, /choosingClose \? temporaryCloseDescriptionId : firstRootId/)
  assert.match(source, /useDocumentPortal/)
  assert.match(source, /\.dsh-abs-child::before/)
  assert.match(source, /\.dsh-abs-child::after/)
  assert.match(source, /\.dsh-abs-node-arrow/)
  assert.match(source, /prefers-reduced-motion/)
  assert.match(source, /document\.addEventListener\('keydown', listener, true\)/)
  assert.match(source, /ref: rootIndex === 0 \? expandRef : undefined/)
  assert.match(source, /'aria-label': dialogTitle/)
  assert.match(source, /isLive \? t\('dialog\.liveTitle'\) : t\('dialog\.title'\)/)
  assert.match(source, /requestAction\('ack'/)
  assert.match(source, /requestAction\('append'/)
  assert.match(source, /requestAction\('grow'/)
  assert.doesNotMatch(source, /requestAction\('expand'/)
  assert.match(source, /handleRootArrow/)
  assert.match(source, /completeNode/)
  assert.match(source, /clearCompleted/)
  assert.match(source, /renderSupplementSection/)
  assert.match(source, /const showSkip = isLive \|\| hasFollowUps \|\| activeParentId !== null/)
  assert.match(source, /ownsKeyboard\(\)/)
  assert.match(source, /handleGrow/)
  assert.match(source, /sendError/)
  assert.match(source, /onSettled\?\.\(matched\.id\)/)
  assert.match(source, /inject: \['slots', 'locale', 'remote', 'remote\.settings'\]/)
  assert.match(source, /ctx\.slots\.inject\('settings\.section'/)
  assert.match(source, /label: \(\) => t\('settings\.nav'\)/)
  assert.match(source, /ctx\.remote\.settings\.describe\(\)/)
  assert.match(source, /ctx\.remote\.settings\.mutate\(SETTINGS_NS,/)
  assert.match(source, /ctx\.remote\.\$on\('settings\/document-updated'/)
  assert.match(source, /SETTINGS_DEFAULTS = Object\.freeze\(\{/)
  assert.match(source, /temporaryCloseAction: 'discard'/)
  assert.match(source, /followUpContextAccess: false/)
  assert.match(source, /followUpFileAccess: false/)
  assert.match(source, /followUpContextAccess: contextAccessRaw === true/)
  assert.match(source, /followUpFileAccess: fileAccessRaw === true/)
  assert.match(source, /followUpContextAccess: draft\.followUpContextAccess === true/)
  assert.match(source, /followUpFileAccess: draft\.followUpFileAccess === true/)
  assert.match(source, /settings\.followUpFileAccessWarningTitle/)
  assert.match(source, /settings\.followUpFileAccessWarning/)
  assert.match(source, /settings\.followUpFileAccessRequirement/)
  assert.match(source, /settings\.followUpFileAccessLimits/)
  assert.match(source, /list_directory/)
  assert.match(source, /dsh-abs-set-access-retry/)
  const accessCardIndex = source.indexOf("'aria-labelledby': accessCardTitleId")
  const promptCardIndex = source.indexOf("t('settings.followUpPromptCardTitle')")
  assert.ok(accessCardIndex > 0 && promptCardIndex > 0 && accessCardIndex < promptCardIndex)
  assert.match(source, /settingsDraftErrors/)
  assert.match(source, /settings\.saveSuccess/)
  assert.match(source, /requestAction\('temporaryClose'/)
  assert.match(source, /requestAction\('restore'/)
  assert.match(source, /\.dsh-abs-secondary\.dsh-abs-temporary-close/)
  assert.match(source, /\.dsh-abs-temporary-close[\s\S]*state-error-primary/)
  assert.match(source, /\.dsh-abs-secondary\.dsh-abs-temporary-close \{[^}]*background: var\(--dsw-alias-state-error-primary\);/)
  assert.match(source, /\.dsh-abs-secondary\.dsh-abs-temporary-close \{[^}]*color: var\(--dsw-alias-label-primary-foreground\);/)
  assert.match(source, /function PausedPill/)
  assert.match(source, /pendingRequests\.find\(\(item\) => !item\.paused\)/)
  assert.match(source, /function handleChooseScope/)
  assert.match(source, /temporaryClose\.scopeCurrent\.label/)
  assert.match(source, /temporaryClose\.scopeSession\.label/)
  assert.match(source, /temporaryClose\.scopeManual\.label/)
  assert.match(source, /role: 'switch'/)
  assert.match(source, /settings\.temporaryCloseAction\.discard/)
  assert.match(source, /action\.temporaryClose/)
  assert.match(source, /followUpRootPrompt/)
  assert.match(source, /followUpChildPrompt/)
  assert.match(source, /dsh-abs-set-textarea/)
  assert.match(source, /settings\.followUpPromptReset/)
  assert.match(source, /path: \['followUpRootPrompt'\], value: values\.followUpRootPrompt/)
  assert.match(source, /path: \['followUpChildPrompt'\], value: values\.followUpChildPrompt/)
  assert.match(source, /errors\.followUpRootPrompt = true/)
  assert.match(source, /errors\.followUpChildPrompt = true/)
  assert.match(source, /path: \['followUpContextAccess'\], value: values\.followUpContextAccess/)
  assert.match(source, /path: \['followUpFileAccess'\], value: values\.followUpFileAccess/)
  assert.match(source, /draft\.followUpContextAccess === true/)
  assert.match(source, /draft\.followUpFileAccess === true/)
  assert.match(source, /dsh-abs-set-fixed-output/)
  assert.match(source, /FOLLOW_UP_OUTPUT_INSTRUCTION/)
  assert.match(source, /stripFixedOutputInstruction/)
})

test('the plugin registers its settings section with the reference layout', async () => {
  const { registrations } = applyClient([baseDto])
  await flush()
  assert.ok(registrations.slotInjectKeys.includes('shell.overlay'))
  assert.ok(registrations.slotInjectKeys.includes('settings.section'))
  const section = registrations.slots.get('settings.section')
  assert.ok(section, 'settings.section slot is registered')
  assert.equal(section.options.id, 'ask-before-send')
  assert.equal(section.options.order, 62)
  assert.equal(section.options.label(), 'Ask before send')
  assert.equal(typeof section.component, 'function')
  const tree = section.component()
  const strings = collectStrings(tree)
  assert.ok(strings.includes('Ask before send'))
  assert.ok(strings.some((text) => text.includes('Settings for question popups')))
  // The fake hooks do not run effects, so the initial render is the loading
  // state. The live page's describe/mutate path is covered by the source
  // checks above and by the Host Config checks in core.test.mjs.
  assert.ok(strings.includes('Loading…'))
})

test('a fresh pre-send modal shows the root and waits for an explicit grow', async () => {
  const { registrations } = applyClient([baseDto])
  await flush()
  const tree = registrations.slot.component({ useDocumentPortal: () => Portal })
  const strings = collectStrings(tree)
  const dialog = findNode(tree, (node) => node.props?.role === 'dialog')
  assert.ok(dialog, 'the dialog is rendered')
  assert.equal(dialog.props['aria-modal'], 'true')
  assert.equal(dialog.props['aria-label'], 'Ask before send')
  assert.match(dialog.props['aria-describedby'], /^dsh-abs-roottext-/)
  assert.ok(strings.includes('How do I start?'), 'the original question is visible')
  assert.ok(strings.includes('Click the arrow to have the AI suggest first-level questions.'))
  assert.ok(strings.includes('Submit and send'))
  assert.ok(strings.includes('Add as a new root question'))
  assert.ok(strings.includes('Add content (it becomes a new root question; use its arrow to generate follow-ups)'))
  assert.equal(strings.includes('Answers are optional; click Done to reveal a follow-up arrow; questions without an answer are left out.'), false)
  assert.equal(strings.includes('Closing or pressing Esc skips all questions and sends the original question with any added context.'), false)
  assert.equal(strings.includes('Send original question'), false)
  assert.equal(collectNodes(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'Generate child questions').length, 0)
  assert.equal(collectNodes(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'Generate first-level questions').length, 1)
  assert.equal(collectNodes(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'Show child questions').length, 0)
})

test('clicking a fresh root arrow sends a grow request with the root id and no answers', async () => {
  const client = applyClient([baseDto])
  await flush()
  const tree = client.registrations.slot.component({ useDocumentPortal: () => Portal })
  const arrow = findNode(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'Generate first-level questions')
  assert.ok(arrow)
  arrow.props.onClick()
  const grow = await waitForPost(client, 'grow')
  assert.equal(grow.body.parentId, 'root')
  assert.deepEqual(grow.body.answers, [])
  assert.equal(grow.body.requestId, 'req-1')
})

test('the popup exposes a temporary-close button and paused requests render a restore pill', async () => {
  const modalClient = applyClient([baseDto])
  await flush()
  const modalTree = modalClient.registrations.slot.component({ useDocumentPortal: () => Portal })
  const snoozeButton = findNode(modalTree, (node) => node.type === 'button'
    && collectStrings(node).includes('Temporarily close questions'))
  assert.ok(snoozeButton, 'the temporary-close button is part of the normal popup footer')
  assert.match(snoozeButton.props.className, /dsh-abs-temporary-close/)
  assert.equal(snoozeButton.props.disabled, false)

  const pausedDto = { ...baseDto, id: 'req-paused', paused: true }
  const pausedClient = applyClient([pausedDto])
  await flush()
  const pausedTree = pausedClient.registrations.slot.component({ useDocumentPortal: () => Portal })
  const pausedStrings = collectStrings(pausedTree)
  assert.ok(pausedStrings.includes('Resume paused questions (1)'))
  assert.equal(findNode(pausedTree, (node) => node.props?.role === 'dialog'), null)

  const mixedClient = applyClient([pausedDto, { ...liveDto, id: 'req-active' }])
  await flush()
  const mixedTree = mixedClient.registrations.slot.component({ useDocumentPortal: () => Portal })
  const mixedStrings = collectStrings(mixedTree)
  assert.ok(mixedStrings.includes('Which language?'), 'an active question takes precedence over the restore pill')
  assert.equal(mixedStrings.includes('Resume paused questions (1)'), false)
})

test('a live modal opens its initial children, hides child arrows until completion, and restores completion state', async () => {
  const fresh = applyClient([liveDto])
  await flush()
  const freshTree = fresh.registrations.slot.component({ useDocumentPortal: () => Portal })
  const freshStrings = collectStrings(freshTree)
  const freshDialog = findNode(freshTree, (node) => node.props?.role === 'dialog')
  assert.equal(freshDialog.props['aria-label'], 'AI follow-up questions')
  assert.ok(freshStrings.includes('The AI wants to confirm a few things before continuing.'))
  assert.ok(freshStrings.includes('Which language?'), 'the initial live questions are visible')
  assert.ok(freshStrings.includes('Submit answers'))
  assert.ok(freshStrings.includes('End questions'))
  assert.equal(collectNodes(freshTree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'Hide child questions').length, 1)
  assert.equal(collectNodes(freshTree, (node) => node.type === 'textarea').length, 2)
  assert.equal(collectNodes(freshTree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'Generate child questions').length, 0)

  const stored = applyClient([liveDto])
  await flush()
  stored.sandbox.window.sessionStorage.setItem(
    'dsh-ask-before-send:draft:req-live',
    JSON.stringify({ 'f-1': 'Rust' }),
  )
  stored.sandbox.window.sessionStorage.setItem(
    'dsh-ask-before-send:completed:req-live',
    JSON.stringify({ 'f-1': true }),
  )
  const storedTree = stored.registrations.slot.component({ useDocumentPortal: () => Portal })
  const storedStrings = collectStrings(storedTree)
  assert.ok(storedStrings.includes('Completed'))
  const childArrow = findNode(storedTree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'Generate child questions')
  assert.ok(childArrow, 'the arrow appears after a question is marked complete')
  assert.equal(childArrow.props.disabled, false)
  assert.match(childArrow.props['aria-describedby'] ?? '', /^dsh-abs-q-/)
  childArrow.props.onClick()
  const grow = await waitForPost(stored, 'grow')
  assert.equal(grow.body.parentId, 'f-1')
  assert.deepEqual(grow.body.answers, [{ questionId: 'f-1', answer: 'Rust' }])
})

test('multiple roots and nested branches render as a tree at arbitrary displayed depth', async () => {
  const dto = {
    ...liveDto,
    id: 'req-tree',
    roots: [
      { id: 'root', text: 'Root one?' },
      { id: 'root-1', text: 'Root two?' },
    ],
    followUps: [
      { id: 'f-1', parentId: 'root', text: 'Child one?' },
      { id: 'f-2', parentId: 'f-1', text: 'Grandchild one?' },
      { id: 'f-3', parentId: 'root-1', text: 'Child of root two?' },
    ],
  }
  const { registrations } = applyClient([dto])
  await flush()
  const tree = registrations.slot.component({ useDocumentPortal: () => Portal })
  const strings = collectStrings(tree)
  for (const text of ['Root one?', 'Root two?', 'Child one?', 'Grandchild one?', 'Child of root two?']) {
    assert.ok(strings.includes(text), `missing tree text ${text}`)
  }
  assert.ok(strings.includes('Added root'))
  // Three answerable questions plus the append textarea.
  assert.equal(collectNodes(tree, (node) => node.type === 'textarea').length, 4)
  assert.equal(collectNodes(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'Hide child questions').length, 2)
})

test('deep branches keep their text width by stopping the indentation at a fixed level', async () => {
  const followUps = []
  let parentId = 'root'
  for (let level = 1; level <= 9; level += 1) {
    followUps.push({ id: `f-${level}`, parentId, text: `Level ${level}?` })
    parentId = `f-${level}`
  }
  const dto = {
    ...liveDto,
    id: 'req-deep',
    followUps,
  }
  const { registrations } = applyClient([dto])
  await flush()
  const tree = registrations.slot.component({ useDocumentPortal: () => Portal })
  const strings = collectStrings(tree)
  for (let level = 1; level <= 9; level += 1) {
    assert.ok(strings.includes(`Level ${level}?`))
  }
  const deepContainers = collectNodes(tree, (node) => typeof node.props?.className === 'string'
    && node.props.className.split(' ').includes('dsh-abs-deep'))
  assert.ok(deepContainers.length >= 1, 'deep child containers switch to the capped-indent style')
  assert.equal(collectNodes(tree, (node) => node.type === 'textarea').length, 10)
})

test('a parent node visibly warns that regenerating replaces its child branch', async () => {
  const dto = {
    ...liveDto,
    id: 'req-parent',
    followUps: [
      { id: 'f-1', parentId: 'root', text: 'Parent?' },
      { id: 'f-2', parentId: 'f-1', text: 'Child?' },
    ],
  }
  const client = applyClient([dto])
  await flush()
  client.sandbox.window.sessionStorage.setItem(
    'dsh-ask-before-send:draft:req-parent',
    JSON.stringify({ 'f-1': 'Parent answer' }),
  )
  client.sandbox.window.sessionStorage.setItem(
    'dsh-ask-before-send:completed:req-parent',
    JSON.stringify({ 'f-1': true }),
  )
  const tree = client.registrations.slot.component({ useDocumentPortal: () => Portal })
  const strings = collectStrings(tree)
  assert.ok(strings.includes('Clicking the arrow again regenerates and replaces the whole branch below.'))
  const replaceArrow = findNode(tree, (node) => node.type === 'button'
    && node.props?.['aria-label'] === 'Regenerate and replace child questions')
  assert.ok(replaceArrow)
  assert.equal(replaceArrow.props.disabled, false)
  const parentAnswer = findNode(tree, (node) => node.type === 'textarea'
    && node.props?.['aria-labelledby'] === 'dsh-abs-q-req-parent-f-1')
  assert.ok(parentAnswer, 'the parent answer stays editable while its child branch is visible')
  assert.equal(parentAnswer.props.disabled, false)
})

test('live close sends current answers while pre-send close sends none', async () => {
  const live = applyClient([liveDto])
  await flush()
  live.sandbox.window.sessionStorage.setItem(
    'dsh-ask-before-send:draft:req-live',
    JSON.stringify({ 'f-1': 'Rust' }),
  )
  const liveTree = live.registrations.slot.component({ useDocumentPortal: () => Portal })
  const liveClose = findNode(liveTree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'End questions and continue')
  assert.ok(liveClose)
  liveClose.props.onClick()
  const liveSkip = await waitForPost(live, 'skip')
  assert.deepEqual(liveSkip.body.answers, [{ questionId: 'f-1', answer: 'Rust' }])

  const pre = applyClient([baseDto])
  await flush()
  const preTree = pre.registrations.slot.component({ useDocumentPortal: () => Portal })
  const preClose = findNode(preTree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'Skip questions and send the original question')
  assert.ok(preClose)
  preClose.props.onClick()
  const preSkip = await waitForPost(pre, 'skip')
  assert.equal('answers' in preSkip.body, false)
})

test('polling updates roots, child questions, revisions, and removes the modal when settled', async () => {
  const first = applyClient([baseDto])
  await flush()
  const renderStrings = () => {
    const tree = first.registrations.slot.component({ useDocumentPortal: () => Portal })
    return tree === null ? [] : collectStrings(tree)
  }
  assert.ok(first.fetchState.getCalls >= 1)
  assert.ok(renderStrings().includes('How do I start?'))

  first.fetchState.requests = [{
    ...baseDto,
    revision: 4,
    roots: [{ id: 'root', text: 'How do I start?' }, { id: 'root-1', text: 'Another root?' }],
    followUps: [
      { id: 'f-1', parentId: 'root', text: 'Which language?' },
      { id: 'f-2', parentId: 'f-1', text: 'Which version?' },
    ],
    generatingParentId: 'f-1',
  }]
  first.intervalCallback()
  await flush()
  const updated = renderStrings()
  assert.ok(updated.includes('How do I start?'))
  assert.ok(updated.includes('Another root?'))
  assert.ok(updated.includes('Which language?'))
  assert.ok(updated.includes('Which version?'))
  assert.ok(updated.includes('Added root'))
  assert.ok(updated.includes('The AI is thinking of follow-up questions…'), 'the footer explains the disabled buttons while generating')

  first.fetchState.requests = [{
    ...baseDto,
    revision: 5,
    roots: [{ id: 'root', text: 'How do I start?' }],
    followUps: [],
    generationError: { parentId: 'root', code: 'grow_failed' },
  }]
  first.intervalCallback()
  await flush()
  const failed = renderStrings()
  assert.ok(failed.some((text) => text.includes("Couldn't generate follow-up questions")))

  first.fetchState.requests = []
  first.intervalCallback()
  await flush()
  assert.equal(first.registrations.slot.component({ useDocumentPortal: () => Portal }), null)
})

test('teardown cleanup releases the polling effect without throwing', async () => {
  const { registrations } = applyClient([baseDto])
  assert.ok(registrations.effects.length >= 2)
  for (const dispose of registrations.effects) {
    if (typeof dispose === 'function') dispose()
  }
  assert.equal(registrations.slotInjectKey, 'shell.overlay')
})

test('the package manifest, locale metadata, icon, and runtime files exist', () => {
  const here = new URL('../', import.meta.url)
  const pkg = JSON.parse(fs.readFileSync(new URL('package.json', here), 'utf8'))
  assert.equal(pkg.name, 'dsh-ask-before-send')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.4')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-layout'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-api-remotes'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'))
  assert.ok(pkg.peerDependencies['@deepseek-ai/schemastery'])
  for (const file of [
    pkg.exports['.'],
    pkg.exports['./client'],
    pkg.icon,
    pkg.dsh.bundle.patch,
    './locale/en.json',
    './locale/zh.json',
    './clarify.js',
    './README.md',
  ]) {
    assert.ok(fs.existsSync(new URL(file.replace(/^\.\//, ''), here)), `missing packaged file ${file}`)
  }
  const en = JSON.parse(fs.readFileSync(new URL('locale/en.json', here), 'utf8'))
  const zh = JSON.parse(fs.readFileSync(new URL('locale/zh.json', here), 'utf8'))
  assert.equal(en.meta.title, 'Ask before send')
  assert.equal(zh.meta.title, '发送前追问')
  assert.ok(en.meta.description.includes('follow-up') || en.meta.description.includes('follow up'))
  assert.ok(zh.meta.description.includes('追问'))
  const icon = fs.readFileSync(new URL('icon.svg', here), 'utf8')
  assert.match(icon, /<svg[^>]+viewBox="0 0 36 36"/)
  assert.doesNotMatch(icon, /<script|<style|<image|foreignObject/i)
})
