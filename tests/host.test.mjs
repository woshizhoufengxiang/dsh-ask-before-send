import test from 'node:test'
import assert from 'node:assert/strict'

import {
  FOLLOW_UP_OUTPUT_INSTRUCTION,
  ROUTE_PATH,
  createFollowUpGenerator,
  registerAskBeforeSend,
} from '../index.js'

function createFakeHost(options = {}) {
  const listeners = new Map()
  const routes = []
  const effects = []
  const warnings = []
  const tools = []
  const promptSections = []
  const ctx = {
    fiber: options.fiber ?? {
      entry: { id: 'include:ask-before-send', patchId: 'ask-before-send', name: 'dsh-ask-before-send' },
    },
    logger: {
      warnings,
      warn(message) { warnings.push(String(message)) },
    },
    effect(callback) {
      const dispose = callback()
      effects.push(dispose)
      return dispose
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event) ?? []
        const index = current.indexOf(listener)
        if (index >= 0) current.splice(index, 1)
      }
    },
    inject(names, callback) {
      const services = Array.isArray(names) ? names : [names]
      if (services.includes('tools')) {
        callback({
          effect(inner) { return inner() },
          tools: {
            register(tool) {
              tools.push(tool)
              return () => {
                const index = tools.indexOf(tool)
                if (index >= 0) tools.splice(index, 1)
              }
            },
          },
        })
      }
      if (services.includes('connection') && options.connection !== false) {
        callback({
          effect(inner) { return inner() },
          connection: {
            fetch: {
              register(route) {
                routes.push(route)
                return () => {}
              },
            },
          },
        })
      }
      if (services.includes('systemPrompt')) {
        callback({
          effect(inner) { return inner() },
          systemPrompt: {
            section(spec) {
              promptSections.push(spec)
              return () => {}
            },
          },
        })
      }
    },
    get(name) {
      if (name === 'dshAttentionPopup') return options.attention
      if (name === 'configEditor') return options.configEditor
      if (name === 'llm') return options.llm
      return undefined
    },
  }
  return { ctx, listeners, routes, effects, warnings, tools, promptSections }
}

async function waitForPending(manager, count, timeoutMs = 1000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (manager.pendingCount === count) return
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error(`timed out waiting for ${count} pending request(s)`)
}

async function waitForRequest(handle, predicate, timeoutMs = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const { payload } = await getState(handle)
    const request = payload.requests.find(predicate)
    if (request) return request
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error('timed out waiting for a matching pending request')
}

function toolAgent(history) {
  const messages = history ?? [
    {
      id: 'u1',
      role: 'user',
      source: { kind: 'user', rpcId: 'rpc-1' },
      content: [
        { type: 'text', text: 'Build me a service.' },
        { type: 'text', text: 'I answered previous follow-ups in this message.' },
      ],
    },
    {
      id: 'a1',
      role: 'assistant',
      source: { kind: 'model' },
      content: [{ type: 'text', text: 'Sure, what language?' }],
    },
  ]
  return {
    id: 'session-live',
    model: { current: () => ({ provider: 'p', model: 'm', reasoningEffort: 'low' }) },
    session: { deriveMessages: () => messages },
  }
}

function setup(options = {}) {
  let clock = 1_000_000
  const fake = createFakeHost({
    connection: options.connection,
    attention: options.attention,
    configEditor: options.configEditor,
    fiber: options.fiber,
    llm: options.llm,
  })
  const generatedCalls = []
  const generateFollowUps = async (request) => {
    generatedCalls.push(request)
    if (options.generateFollowUps) return options.generateFollowUps(request)
    return '{"questions":["Which language do you want?","How deep should the answer go?"]}'
  }
  const configInput = options.configInput ?? {
    maxFollowUps: options.maxFollowUps ?? 3,
    followUpTimeoutMs: options.followUpTimeoutMs ?? 300,
  }
  const handle = registerAskBeforeSend(fake.ctx, configInput, {
    ...(options.useRealGenerator ? {} : { generateFollowUps }),
    autoTimers: false,
    now: () => clock,
    makeId: options.makeId ?? (() => 'req-1'),
    ackTimeoutMs: options.ackTimeoutMs ?? 1000,
    clientGraceMs: options.clientGraceMs ?? 60000,
    clientPresenceWindowMs: options.clientPresenceWindowMs ?? 10000,
  })
  return {
    fake,
    handle,
    generatedCalls,
    advance(ms) { clock += ms },
  }
}

function payloadFor(text, options = {}) {
  const message = options.message ?? {
    id: 'm1',
    role: 'user',
    source: { kind: 'user', rpcId: 'r1' },
    content: [{ type: 'text', text }],
  }
  const contextMessage = {
    id: 'ctx',
    role: 'user',
    source: { kind: 'runtime-context', form: 'snapshot' },
    content: [{ type: 'text', text: 'Injected runtime context' }],
  }
  const agent = {
    id: options.agentId ?? 'session-1',
    session: {
      deriveMessages() {
        return options.history ?? [
          { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Earlier answer' }] },
          { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Earlier question' }] },
        ]
      },
    },
  }
  const payload = {
    agent,
    messages: options.messages ?? [message, contextMessage],
    modelSelection: { provider: 'p', model: 'm' },
    turn: 1,
    step: 1,
    signal: options.signal ?? new AbortController().signal,
  }
  return { payload, message, contextMessage }
}

function configInput(overrides = {}) {
  return {
    maxFollowUps: 3,
    followUpTimeoutMs: 30000,
    questionPopupsEnabled: true,
    temporaryCloseAction: 'discard',
    ...overrides,
  }
}

function nextEnter(payload) {
  return async () => ({ kind: 'enter', messages: payload.messages, startsRequestSeries: true })
}

async function getState(handle) {
  const response = await handle.route(new Request(`http://local${ROUTE_PATH}`, { method: 'GET' }))
  const payload = await response.json()
  return { status: response.status, payload }
}

async function post(handle, body) {
  const response = await handle.route(new Request(`http://local${ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }))
  let payload = null
  try { payload = await response.json() } catch { payload = null }
  return { status: response.status, payload }
}

test('pre-send tree: explicit grow, child replacement, and flattened Q&A in the durable message', async () => {
  let childGeneration = 0
  const { handle, generatedCalls } = setup({
    generateFollowUps: async (request) => {
      if (request.mode === 'root') return '{"questions":["Which language?","How deep?"]}'
      childGeneration += 1
      return JSON.stringify({ questions: [childGeneration === 1 ? 'Which version?' : 'Should it work offline?'] })
    },
  })
  const { payload, message, contextMessage } = payloadFor('How do I structure this service?')
  await getState(handle)
  const stepPromise = handle.listener(payload, nextEnter(payload))
  await waitForPending(handle.manager, 1)

  const listed = await getState(handle)
  const pending = listed.payload.requests[0]
  assert.equal(pending.id, 'req-1')
  assert.equal(pending.sessionId, 'session-1')
  assert.equal(pending.mainQuestion, 'How do I structure this service?')
  assert.deepEqual(pending.roots, [{ id: 'root', text: 'How do I structure this service?' }])
  assert.deepEqual(pending.followUps, [])
  assert.equal(pending.generatingParentId, null)
  assert.equal(pending.generationError, null)
  assert.equal(JSON.stringify(listed.payload).includes('Earlier answer'), false)
  assert.equal(generatedCalls.length, 0, 'opening the popup does not call the model')

  assert.equal((await post(handle, { action: 'ack', requestId: 'req-1' })).status, 200)
  const grown = await post(handle, { action: 'grow', requestId: 'req-1', parentId: 'root' })
  assert.equal(grown.status, 200)
  assert.deepEqual(grown.payload.followUps.map((q) => q.text), ['Which language?', 'How deep?'])
  assert.equal(generatedCalls.length, 1)
  assert.equal(generatedCalls[0].mode, 'root')
  assert.equal(generatedCalls[0].rootText, 'How do I structure this service?')
  assert.match(generatedCalls[0].context, /Earlier answer/)
  assert.equal(generatedCalls[0].modelSelection.provider, 'p')
  assert.equal(generatedCalls[0].maxFollowUps, 3)
  assert.equal(generatedCalls[0].signal instanceof AbortSignal, true)

  const firstQuestion = grown.payload.followUps[0]
  const deepQuestion = grown.payload.followUps[1]
  const child = await post(handle, {
    action: 'grow',
    requestId: 'req-1',
    parentId: firstQuestion.id,
    answers: [{ questionId: firstQuestion.id, answer: 'Rust' }],
  })
  assert.equal(child.status, 200)
  const versionQuestion = child.payload.followUps.find((q) => q.parentId === firstQuestion.id)
  assert.equal(versionQuestion.text, 'Which version?')
  assert.equal(generatedCalls.length, 2)
  assert.equal(generatedCalls[1].mode, 'child')
  assert.equal(generatedCalls[1].parentQuestion, 'Which language?')
  assert.equal(generatedCalls[1].parentAnswer, 'Rust')
  assert.deepEqual(generatedCalls[1].branchAnswers, [])
  assert.deepEqual(generatedCalls[1].existingQuestions, ['Which language?'])

  // Replacing the parent's branch with a fresh answer removes the old child.
  const replaced = await post(handle, {
    action: 'grow',
    requestId: 'req-1',
    parentId: firstQuestion.id,
    answers: [{ questionId: firstQuestion.id, answer: 'TypeScript' }],
  })
  assert.equal(replaced.status, 200)
  const freshQuery = replaced.payload.followUps.find((q) => q.parentId === firstQuestion.id)
  assert.equal(freshQuery.text, 'Should it work offline?')
  assert.equal(replaced.payload.followUps.some((q) => q.id === versionQuestion.id), false)
  assert.equal(replaced.payload.followUps.some((q) => q.text === 'How deep?'), true)

  const submitted = await post(handle, {
    action: 'submit',
    requestId: 'req-1',
    answers: [
      { questionId: deepQuestion.id, answer: 'A lot' },
      { questionId: firstQuestion.id, answer: 'TypeScript' },
      { questionId: freshQuery.id, answer: 'Yes' },
    ],
    supplement: 'It must run on Windows.',
    locale: 'zh-CN',
  })
  assert.equal(submitted.status, 200)
  assert.equal(submitted.payload.sentAnswers, 3)
  assert.equal(handle.manager.pendingCount, 0)

  const decision = await stepPromise
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.startsRequestSeries, true)
  assert.equal(decision.messages.length, 2)
  assert.notEqual(decision.messages[0], message)
  assert.equal(decision.messages[0].id, 'm1')
  assert.deepEqual(decision.messages[0].content[0], message.content[0])
  const supplementBlock = decision.messages[0].content[1].text
  assert.match(supplementBlock, /我在发送前补充了以下内容/)
  assert.match(supplementBlock, /It must run on Windows\./)
  const prose = decision.messages[0].content[2].text
  assert.match(prose, /我在发送前补充回答了以下追问/)
  assert.match(prose, /Which language\?/)
  assert.equal(prose.includes('Which version?'), false, 'the replaced child is no longer in the result')
  assert.match(prose, /Should it work offline\?/)
  assert.match(prose, /TypeScript/)
  assert.match(prose, /A lot/)
  assert.ok(prose.indexOf('Which language?') < prose.indexOf('Should it work offline?'))
  assert.ok(prose.indexOf('Should it work offline?') < prose.indexOf('How deep?'))
  assert.equal(prose.includes('reply-to'), false)
  assert.deepEqual(decision.messages[1], contextMessage)
  assert.equal(payload.messages[1].content[0].text, 'Injected runtime context')
  assert.equal(message.content.length, 1)
  await handle.dispose()
})

test('appended content becomes a new root and is not sent to AI until its arrow is used', async () => {
  const { handle, generatedCalls } = setup({
    generateFollowUps: async (request) => {
      if (request.mode === 'root') return JSON.stringify({ questions: [`${request.rootText} follow-up?`] })
      throw new Error(`unexpected mode ${request.mode}`)
    },
  })
  const { payload } = payloadFor('Original question?')
  await getState(handle)
  const step = handle.listener(payload, nextEnter(payload))
  await waitForPending(handle.manager, 1)
  const appended = await post(handle, {
    action: 'append',
    requestId: 'req-1',
    text: 'A second root',
    locale: 'en',
  })
  assert.equal(appended.status, 200)
  assert.equal(appended.payload.rootId, 'root-1')
  assert.deepEqual(appended.payload.roots.map((r) => r.text), ['Original question?', 'A second root'])
  assert.deepEqual(appended.payload.followUps, [])
  assert.deepEqual(appended.payload.supplements, ['A second root'])
  assert.equal(generatedCalls.length, 0)

  const generated = await post(handle, { action: 'grow', requestId: 'req-1', parentId: 'root-1' })
  assert.equal(generated.status, 200)
  assert.equal(generated.payload.followUps[0].text, 'A second root follow-up?')
  assert.equal(generatedCalls.length, 1)
  assert.equal(generatedCalls[0].rootText, 'A second root')
  const child = generated.payload.followUps[0]
  const submitted = await post(handle, {
    action: 'submit',
    requestId: 'req-1',
    answers: [{ questionId: child.id, answer: 'Child answer' }],
    locale: 'en',
  })
  assert.equal(submitted.status, 200)
  const decision = await step
  const content = decision.messages[0].content
  assert.equal(content.length, 3)
  assert.match(content[1].text, /A second root/)
  assert.match(content[2].text, /A second root follow-up\?/)
  assert.match(content[2].text, /Child answer/)
  await handle.dispose()
})

test('closing a pre-send tree sends the original message plus supplements but no answers', async () => {
  const { handle } = setup({
    makeId: () => 'req-close',
    generateFollowUps: async () => '{"questions":["Ignore me?"]}',
  })
  const { payload, message, contextMessage } = payloadFor('Close with context?')
  await getState(handle)
  const step = handle.listener(payload, nextEnter(payload))
  await waitForPending(handle.manager, 1)
  const appended = await post(handle, {
    action: 'append',
    requestId: 'req-close',
    text: 'Keep this context',
    locale: 'zh-CN',
  })
  assert.equal(appended.status, 200)
  const grown = await post(handle, { action: 'grow', requestId: 'req-close', parentId: 'root' })
  assert.equal(grown.status, 200)
  const child = grown.payload.followUps[0]
  await post(handle, {
    action: 'skip',
    requestId: 'req-close',
    answers: [{ questionId: child.id, answer: 'Discarded' }],
    locale: 'zh-CN',
  })
  const decision = await step
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[0].content.length, 2)
  assert.match(decision.messages[0].content[1].text, /我在发送前补充了以下内容/)
  assert.match(decision.messages[0].content[1].text, /Keep this context/)
  assert.equal(decision.messages[0].content[1].text.includes('Discarded'), false)
  assert.equal(message.content.length, 1)
  assert.deepEqual(decision.messages[1], contextMessage)
  await handle.dispose()
})

test('direct submission sends the untouched original message when no questions were generated', async () => {
  const { handle } = setup({ makeId: () => 'req-direct' })
  const { payload, message } = payloadFor('Direct question?')
  await getState(handle)
  const step = handle.listener(payload, nextEnter(payload))
  await waitForPending(handle.manager, 1)
  const submitted = await post(handle, { action: 'submit', requestId: 'req-direct', answers: [] })
  assert.equal(submitted.status, 200)
  const decision = await step
  assert.deepEqual(decision.messages[0], message)
  await handle.dispose()
})

test('the clarification tool pauses, accepts manual branching, and returns flat answers without auto rounds', async () => {
  const { fake, handle, generatedCalls } = setup({
    makeId: (() => { let n = 0; return () => `live-${++n}` })(),
    async generateFollowUps(request) {
      if (request.mode === 'child') return '{"questions":["Which version?"]}'
      if (request.mode === 'root') return '{"questions":["Offline target?"]}'
      throw new Error(`unexpected generation mode ${request.mode}`)
    },
  })
  assert.equal(fake.tools.length, 1)
  assert.equal(fake.tools[0].name, 'ask_user_clarifications')
  assert.equal(handle.tool, fake.tools[0])
  assert.equal(fake.tools[0].isConcurrencySafe(), false)
  assert.equal(fake.tools[0].host, 'independent')
  assert.match(fake.tools[0].description, /ask_user_question/)
  assert.equal(fake.promptSections.length, 1)
  assert.equal(fake.promptSections[0].name, 'ask-before-send:clarifying-tool')
  assert.equal(fake.promptSections[0].interpolate, false)
  assert.match(fake.promptSections[0].text, /ask_user_clarifications/)
  assert.match(fake.promptSections[0].text, /ask_user_question/)
  await getState(handle)

  const run = handle.tool.execute({ questions: ['Which language?'] }, {
    agent: toolAgent(),
    signal: new AbortController().signal,
  })
  const first = await waitForRequest(handle, (request) => request.id === 'live-1')
  assert.equal(first.kind, 'live')
  assert.equal(first.mainQuestion, 'Build me a service.')
  assert.deepEqual(first.roots, [{ id: 'root', text: 'Build me a service.' }])
  assert.deepEqual(first.followUps, [{ id: 'f-1', parentId: 'root', text: 'Which language?' }])
  assert.equal(first.revision, 1)
  assert.equal(generatedCalls.length, 0)

  const appended = await post(handle, {
    action: 'append',
    requestId: 'live-1',
    text: 'It must work offline.',
    locale: 'en',
  })
  assert.equal(appended.status, 200)
  assert.equal(appended.payload.roots.length, 2)
  assert.equal(generatedCalls.length, 0, 'appending a root does not ask the model')

  const languageGrow = await post(handle, {
    action: 'grow',
    requestId: 'live-1',
    parentId: 'f-1',
    answers: [{ questionId: 'f-1', answer: 'Rust' }],
  })
  assert.equal(languageGrow.status, 200)
  const version = languageGrow.payload.followUps.find((q) => q.parentId === 'f-1')
  assert.equal(version.text, 'Which version?')
  assert.equal(generatedCalls.at(-1).mode, 'child')
  assert.equal(generatedCalls.at(-1).parentQuestion, 'Which language?')
  assert.equal(generatedCalls.at(-1).parentAnswer, 'Rust')
  const rootGrow = await post(handle, { action: 'grow', requestId: 'live-1', parentId: 'root-1' })
  assert.equal(rootGrow.status, 200)
  const offline = rootGrow.payload.followUps.find((q) => q.parentId === 'root-1')
  assert.equal(offline.text, 'Offline target?')
  assert.equal(generatedCalls.at(-1).mode, 'root')
  assert.equal(generatedCalls.at(-1).rootText, 'It must work offline.')
  assert.equal(generatedCalls.length, 2)

  const submitted = await post(handle, {
    action: 'submit',
    requestId: 'live-1',
    answers: [
      { questionId: offline.id, answer: 'Windows' },
      { questionId: version.id, answer: 'stable' },
      { questionId: 'f-1', answer: 'Rust' },
    ],
    locale: 'en',
  })
  assert.equal(submitted.status, 200)
  const result = await run
  assert.equal(result.ok, true)
  assert.deepEqual(result.answers, [
    { question: 'Which language?', answer: 'Rust' },
    { question: 'Which version?', answer: 'stable' },
    { question: 'Offline target?', answer: 'Windows' },
  ])
  assert.deepEqual(result.supplements, ['It must work offline.'])
  assert.equal(result.endedByUser, false)
  assert.equal(result.interrupted, null)
  assert.equal(generatedCalls.length, 2, 'submitting does not start another generation')
  assert.equal(handle.manager.pendingCount, 0)
  const rendered = handle.tool.output.render({}, result)[0].text
  assert.match(rendered, /Which language\?/)
  assert.match(rendered, /Offline target\?/)
  assert.match(rendered, /Windows/)
  await handle.dispose()
})

test('ending a live popup keeps typed answers and resolves the tool without another round', async () => {
  const { handle, generatedCalls } = setup({
    makeId: () => 'stop-1',
    generateFollowUps: async () => { throw new Error('should not generate follow-ups') },
  })
  await getState(handle)
  const run = handle.tool.execute({ questions: ['First?'] }, {
    agent: toolAgent(),
    signal: new AbortController().signal,
  })
  await waitForRequest(handle, (request) => request.id === 'stop-1')
  const skipped = await post(handle, {
    action: 'skip',
    requestId: 'stop-1',
    answers: [{ questionId: 'f-1', answer: 'B' }],
    locale: 'en',
  })
  assert.equal(skipped.status, 200)
  const result = await run
  assert.equal(result.endedByUser, true)
  assert.equal(result.interrupted, null)
  assert.deepEqual(result.answers, [{ question: 'First?', answer: 'B' }])
  assert.equal(generatedCalls.length, 0)
  assert.equal(handle.manager.pendingCount, 0)
  await handle.dispose()
})

test('volatile config changes reach pending requests and the tool without a reload', async () => {
  let maxFollowUps = 1
  const { handle, generatedCalls } = setup({
    makeId: (() => { let n = 0; return () => `cfg-${++n}` })(),
    configInput: {
      maxFollowUps: { get: () => maxFollowUps },
      followUpTimeoutMs: { get: () => 30000 },
    },
    generateFollowUps: async (request) => {
      assert.equal(request.mode, 'child')
      return '{"questions":["A?","B?","C?"]}'
    },
  })
  await getState(handle)
  const firstRun = handle.tool.execute({ questions: ['First?'] }, {
    agent: toolAgent(),
    signal: new AbortController().signal,
  })
  const first = await waitForRequest(handle, (request) => request.id === 'cfg-1')
  assert.equal(first.followUps.length, 1)

  maxFollowUps = 3
  const grown = await post(handle, {
    action: 'grow',
    requestId: 'cfg-1',
    parentId: 'f-1',
    answers: [{ questionId: 'f-1', answer: 'parent answer' }],
  })
  assert.equal(grown.status, 200)
  assert.equal(grown.payload.followUps.filter((node) => node.parentId === 'f-1').length, 3)
  assert.equal(generatedCalls.at(-1).maxFollowUps, 3)
  await post(handle, { action: 'skip', requestId: 'cfg-1', locale: 'en' })
  await firstRun

  await getState(handle)
  const secondRun = handle.tool.execute({ questions: ['One?', 'Two?'] }, {
    agent: toolAgent(),
    signal: new AbortController().signal,
  })
  const second = await waitForRequest(handle, (request) => request.id === 'cfg-2')
  assert.equal(second.roots[0].id, 'root')
  assert.deepEqual(second.followUps.map((node) => node.text), ['One?', 'Two?'])
  await post(handle, { action: 'skip', requestId: 'cfg-2', locale: 'en' })
  const secondResult = await secondRun
  assert.equal(secondResult.ok, true)
  assert.equal(handle.manager.maxFollowUps, 3)
  await handle.dispose()
})

test('temporarily closing a pre-send popup can discard or abort the waiting message', async () => {
  const discard = setup({
    makeId: () => 'pre-close-discard',
    configInput: configInput({ temporaryCloseAction: 'discard' }),
  })
  const first = payloadFor('Discard this message?')
  await getState(discard.handle)
  const discardStep = discard.handle.listener(first.payload, nextEnter(first.payload))
  await waitForPending(discard.handle.manager, 1)
  const discarded = await post(discard.handle, {
    action: 'temporaryClose',
    requestId: 'pre-close-discard',
    scope: 'current',
    locale: 'en',
  })
  assert.equal(discarded.status, 200)
  assert.equal(discarded.payload.closeAction, 'discard')
  const discardDecision = await discardStep
  assert.equal(discardDecision.kind, 'enter')
  assert.equal(discard.handle.manager.pendingCount, 0)
  await discard.handle.dispose()

  const abort = setup({
    makeId: () => 'pre-close-abort',
    configInput: configInput({ temporaryCloseAction: 'abort' }),
  })
  const second = payloadFor('Abort this message?', {
    agentId: 'session-1',
    message: {
      id: 'm-abort',
      role: 'user',
      source: { kind: 'user', rpcId: 'rpc-abort' },
      content: [{ type: 'text', text: 'Abort this message?' }],
    },
    messages: undefined,
  })
  await getState(abort.handle)
  const abortStep = abort.handle.listener(second.payload, nextEnter(second.payload))
  await waitForPending(abort.handle.manager, 1)
  const aborted = await post(abort.handle, {
    action: 'temporaryClose',
    requestId: 'pre-close-abort',
    scope: 'current',
    locale: 'en',
  })
  assert.equal(aborted.status, 200)
  assert.equal(aborted.payload.closeAction, 'abort')
  assert.deepEqual(await abortStep, { kind: 'reject' })
  assert.equal(abort.handle.manager.pendingCount, 0)
  await abort.handle.dispose()
})

test('a paused pre-send question resumes with its tree when Restore is called', async () => {
  const { handle } = setup({
    makeId: () => 'pre-close-keep',
    configInput: configInput({ temporaryCloseAction: 'keep' }),
    generateFollowUps: async () => '{"questions":["Child?"]}',
  })
  const { payload } = payloadFor('Keep this paused?')
  await getState(handle)
  const step = handle.listener(payload, nextEnter(payload))
  await waitForPending(handle.manager, 1)
  const grown = await post(handle, { action: 'grow', requestId: 'pre-close-keep', parentId: 'root' })
  assert.equal(grown.status, 200)
  const closed = await post(handle, {
    action: 'temporaryClose',
    requestId: 'pre-close-keep',
    scope: 'current',
    locale: 'en',
  })
  assert.equal(closed.status, 200)
  assert.equal(closed.payload.closeAction, 'keep')
  assert.equal(closed.payload.paused, true)
  assert.equal(handle.manager.pendingCount, 1)
  const pausedTree = await getState(handle)
  assert.equal(pausedTree.payload.requests[0].paused, true)
  assert.deepEqual(pausedTree.payload.requests[0].followUps.map((q) => q.text), ['Child?'])

  const restored = await post(handle, { action: 'restore', requestId: 'pre-close-keep', locale: 'en' })
  assert.equal(restored.status, 200)
  assert.equal(restored.payload.paused, false)
  await post(handle, { action: 'skip', requestId: 'pre-close-keep', locale: 'en' })
  assert.equal((await step).kind, 'enter')
  await handle.dispose()
})

test('session-scoped closing suppresses later popups in that session but not in a new session', async () => {
  let sequence = 0
  const { handle } = setup({
    makeId: () => `scope-${++sequence}`,
    configInput: configInput({ temporaryCloseAction: 'discard' }),
  })
  const first = payloadFor('Session scoped?')
  await getState(handle)
  const firstStep = handle.listener(first.payload, nextEnter(first.payload))
  await waitForPending(handle.manager, 1)
  const closed = await post(handle, {
    action: 'temporaryClose',
    requestId: 'scope-1',
    scope: 'session',
    locale: 'en',
  })
  assert.equal(closed.status, 200)
  await firstStep
  assert.equal(handle.manager.pendingCount, 0)

  const second = payloadFor('No popup here?', { agentId: 'session-1' })
  const secondDecision = await handle.listener(second.payload, nextEnter(second.payload))
  assert.equal(secondDecision.kind, 'enter')
  assert.equal(handle.manager.pendingCount, 0)
  const agent = toolAgent()
  agent.id = 'session-1'
  const disabledTool = await handle.tool.execute({ questions: ['Should not open?'] }, {
    agent,
    signal: new AbortController().signal,
  })
  assert.equal(disabledTool.disabled, true)
  assert.deepEqual(disabledTool.answers, [])
  assert.equal(handle.manager.pendingCount, 0)

  const third = payloadFor('New session popup?', { agentId: 'session-2' })
  const thirdStep = handle.listener(third.payload, nextEnter(third.payload))
  await waitForPending(handle.manager, 1)
  await post(handle, { action: 'skip', requestId: 'scope-2', locale: 'en' })
  assert.equal((await thirdStep).kind, 'enter')
  await handle.dispose()
})

test('manual scope persists the global switch and pre-send waits again after it is turned back on', async () => {
  let runtime = {
    maxFollowUps: 3,
    followUpTimeoutMs: 30000,
    questionPopupsEnabled: true,
    temporaryCloseAction: 'discard',
  }
  const input = {
    get maxFollowUps() { return runtime.maxFollowUps },
    get followUpTimeoutMs() { return runtime.followUpTimeoutMs },
    get questionPopupsEnabled() { return runtime.questionPopupsEnabled },
    get temporaryCloseAction() { return runtime.temporaryCloseAction },
  }
  let edits = 0
  const configEditor = {
    async edit(_entry, change) {
      edits += 1
      runtime = { ...runtime, ...change({ ...runtime }) }
    },
  }
  let sequence = 0
  const { handle } = setup({
    makeId: () => `manual-${++sequence}`,
    configInput: input,
    configEditor,
  })
  const first = payloadFor('Manual pause?')
  await getState(handle)
  const firstStep = handle.listener(first.payload, nextEnter(first.payload))
  await waitForPending(handle.manager, 1)
  const closed = await post(handle, {
    action: 'temporaryClose',
    requestId: 'manual-1',
    scope: 'manual',
    locale: 'en',
  })
  assert.equal(closed.status, 200)
  assert.equal(edits, 1)
  assert.equal(runtime.questionPopupsEnabled, false)
  await firstStep
  assert.equal(handle.manager.pendingCount, 0)

  const skipped = payloadFor('Global pause?', { agentId: 'session-1' })
  assert.equal((await handle.listener(skipped.payload, nextEnter(skipped.payload))).kind, 'enter')
  assert.equal(handle.manager.pendingCount, 0)

  // This is what turning the Settings -> Enable question popups switch back on
  // does to the live Config references.
  runtime = { ...runtime, questionPopupsEnabled: true }
  const resumed = payloadFor('Enabled again?', { agentId: 'session-1' })
  const resumedStep = handle.listener(resumed.payload, nextEnter(resumed.payload))
  await waitForPending(handle.manager, 1)
  await post(handle, { action: 'skip', requestId: 'manual-2', locale: 'en' })
  assert.equal((await resumedStep).kind, 'enter')
  await handle.dispose()
})

test('live tool temporary close: discard returns disabled, keep resumes, and abort fails the tool call', async () => {
  const discard = setup({
    makeId: () => 'tool-discard',
    configInput: configInput({ temporaryCloseAction: 'discard' }),
  })
  await getState(discard.handle)
  const discardRun = discard.handle.tool.execute({ questions: ['Discard?'] }, {
    agent: toolAgent(),
    signal: new AbortController().signal,
  })
  await waitForRequest(discard.handle, (r) => r.id === 'tool-discard')
  await post(discard.handle, {
    action: 'temporaryClose',
    requestId: 'tool-discard',
    scope: 'current',
    locale: 'en',
  })
  const discardResult = await discardRun
  assert.equal(discardResult.disabled, true)
  assert.deepEqual(discardResult.answers, [])
  const discardRender = discard.handle.tool.output.render({}, discardResult)[0].text
  assert.match(discardRender, /temporarily closed this question popup/i)
  await discard.handle.dispose()

  const keep = setup({
    makeId: () => 'tool-keep',
    configInput: configInput({ temporaryCloseAction: 'keep' }),
  })
  await getState(keep.handle)
  const keepRun = keep.handle.tool.execute({ questions: ['Keep?'] }, {
    agent: toolAgent(),
    signal: new AbortController().signal,
  })
  await waitForRequest(keep.handle, (r) => r.id === 'tool-keep')
  const kept = await post(keep.handle, {
    action: 'temporaryClose',
    requestId: 'tool-keep',
    scope: 'current',
    locale: 'en',
  })
  assert.equal(kept.payload.closeAction, 'keep')
  assert.equal(keep.handle.manager.getPublic('tool-keep').paused, true)
  await post(keep.handle, { action: 'restore', requestId: 'tool-keep', locale: 'en' })
  await post(keep.handle, { action: 'submit', requestId: 'tool-keep', answers: [], locale: 'en' })
  const keepResult = await keepRun
  assert.equal(keepResult.ok, true)
  assert.deepEqual(keepResult.answers, [])
  await keep.handle.dispose()

  const abort = setup({
    makeId: () => 'tool-abort',
    configInput: configInput({ temporaryCloseAction: 'abort' }),
  })
  await getState(abort.handle)
  const abortRun = abort.handle.tool.execute({ questions: ['Abort?'] }, {
    agent: toolAgent(),
    signal: new AbortController().signal,
  })
  await waitForRequest(abort.handle, (r) => r.id === 'tool-abort')
  await post(abort.handle, {
    action: 'temporaryClose',
    requestId: 'tool-abort',
    scope: 'current',
    locale: 'en',
  })
  await assert.rejects(abortRun, /aborted this clarification flow/i)
  assert.equal(abort.handle.manager.pendingCount, 0)
  await abort.handle.dispose()
})

test('a failed grow returns 502, records the error, and keeps the tree usable', async () => {
  const { handle } = setup({
    makeId: () => 'req-fail',
    async generateFollowUps() { throw new Error('not json') },
  })
  const { payload } = payloadFor('Fail a grow?')
  await getState(handle)
  const step = handle.listener(payload, nextEnter(payload))
  await waitForPending(handle.manager, 1)
  const failed = await post(handle, { action: 'grow', requestId: 'req-fail', parentId: 'root' })
  assert.equal(failed.status, 502)
  assert.equal(failed.payload.code, 'grow_failed')
  const listed = await getState(handle)
  assert.equal(listed.payload.requests[0].generationError.parentId, 'root')
  assert.equal(listed.payload.requests[0].generatingParentId, null)
  assert.deepEqual(listed.payload.requests[0].followUps, [])
  const skipped = await post(handle, { action: 'skip', requestId: 'req-fail' })
  assert.equal(skipped.status, 200)
  const decision = await step
  assert.equal(decision.kind, 'enter')
  await handle.dispose()
})

test('the route validates bodies and reports stale requests', async () => {
  const { handle } = setup()
  const empty = await getState(handle)
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.payload.requests, [])
  assert.equal((await post(handle, 'not json')).status, 400)
  assert.equal((await post(handle, { action: 'nope', requestId: 'x' })).status, 400)
  assert.equal((await post(handle, { action: 'ack' })).status, 400)
  assert.equal((await post(handle, { action: 'ack', requestId: 'missing' })).status, 409)
  const wrongMethod = await handle.route(new Request(`http://local${ROUTE_PATH}`, { method: 'DELETE' }))
  assert.equal(wrongMethod.status, 405)
  await handle.dispose()
})

test('the clarification tool reports unavailable without an interactive client', async () => {
  const { handle, generatedCalls } = setup({ makeId: () => 'unused' })
  const result = await handle.tool.execute({ questions: ['Anybody there?'] }, {
    agent: toolAgent(),
    signal: new AbortController().signal,
  })
  assert.equal(result.unavailable, true)
  assert.deepEqual(result.answers, [])
  assert.deepEqual(result.supplements, [])
  assert.equal(result.endedByUser, false)
  assert.equal(result.interrupted, null)
  assert.equal(generatedCalls.length, 0)
  assert.equal(handle.manager.pendingCount, 0)
  const rendered = handle.tool.output.render({}, result)[0].text
  assert.match(rendered, /No interactive client/)
  await handle.dispose()
})

test('the clarification tool rejects subagent sessions', async () => {
  const { handle } = setup({ makeId: () => 'subagent-1' })
  await getState(handle)
  const agent = toolAgent()
  agent.session.header = { origin: 'subagent' }
  await assert.rejects(
    handle.tool.execute({ questions: ['Question?'] }, {
      agent,
      signal: new AbortController().signal,
    }),
    /not available in subagent sessions/i,
  )
  assert.equal(handle.manager.pendingCount, 0)
  await handle.dispose()
})

test('live questioning released by a missing acknowledgement reports an interruption', async () => {
  const { handle, advance, generatedCalls } = setup({
    makeId: () => 'ack-1',
    ackTimeoutMs: 1000,
    clientGraceMs: 60000,
    generateFollowUps: async () => { throw new Error('should not generate follow-ups') },
  })
  await getState(handle)
  const run = handle.tool.execute({ questions: ['Anybody there?'] }, {
    agent: toolAgent(),
    signal: new AbortController().signal,
  })
  await waitForRequest(handle, (request) => request.id === 'ack-1')
  advance(1001)
  handle.manager.tick()
  const result = await run
  assert.equal(result.endedByUser, false)
  assert.equal(result.interrupted, 'unacknowledged')
  assert.deepEqual(result.answers, [])
  assert.equal(generatedCalls.length, 0)
  const rendered = handle.tool.output.render({}, result)[0].text
  assert.match(rendered, /not acknowledged in time/)
  await handle.dispose()
})

test('new pending popups ask the local attention service for a reminder', async () => {
  const notifications = []
  const resolutions = []
  let sequence = 0
  const { handle } = setup({
    makeId: () => `toast-${++sequence}`,
    attention: {
      notify(input) { notifications.push(input) },
      resolve(input) { resolutions.push(input) },
    },
  })
  await getState(handle)
  const first = payloadFor('Notify before send?')
  const step = handle.listener(first.payload, nextEnter(first.payload))
  await waitForPending(handle.manager, 1)
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].source, 'ask-before-send:pre-send')
  assert.equal(notifications[0].reminderId, 'toast-1')
  await post(handle, { action: 'skip', requestId: 'toast-1', locale: 'zh-CN' })
  await step
  assert.deepEqual(resolutions, [{ reminderId: 'toast-1' }])

  const run = handle.tool.execute({ questions: ['Notify while running?'] }, {
    agent: toolAgent(),
    signal: new AbortController().signal,
  })
  await waitForRequest(handle, (request) => request.id === 'toast-2')
  assert.equal(notifications.length, 2)
  assert.equal(notifications[1].source, 'ask-before-send:live')
  assert.equal(notifications[1].reminderId, 'toast-2')
  await post(handle, { action: 'skip', requestId: 'toast-2', locale: 'en' })
  await run
  assert.equal(handle.manager.pendingCount, 0)
  assert.deepEqual(resolutions, [{ reminderId: 'toast-1' }, { reminderId: 'toast-2' }])
  await handle.dispose()
})

test('temporary close pauses attention glow and restore resumes the same reminder', async () => {
  const paused = []
  const resumed = []
  const resolutions = []
  const { handle } = setup({
    makeId: () => 'glow-1',
    attention: {
      notify() {},
      pause(input) { paused.push(input) },
      resume(input) { resumed.push(input) },
      resolve(input) { resolutions.push(input) },
    },
  })
  await getState(handle)
  const first = payloadFor('Pause the glow?')
  const step = handle.listener(first.payload, nextEnter(first.payload))
  await waitForPending(handle.manager, 1)
  handle.manager.temporaryClose('glow-1', 'keep', 'current', 'en')
  assert.deepEqual(paused, [{ reminderId: 'glow-1' }])
  handle.manager.restore('glow-1', 'en')
  assert.deepEqual(resumed, [{ reminderId: 'glow-1' }])
  await post(handle, { action: 'skip', requestId: 'glow-1', locale: 'en' })
  await step
  assert.deepEqual(resolutions, [{ reminderId: 'glow-1' }])
  await handle.dispose()
})

test('createFollowUpGenerator builds root and child prompts from the captured model', async () => {
  const calls = []
  const ctx = {
    get(name) {
      if (name !== 'llm') return undefined
      return {
        stream(options) {
          calls.push(options)
          return (async function* generate() {
            yield { type: 'text-delta', text: '{"questions":' }
            yield { type: 'text-delta', text: '["Why?"]}' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
  const generate = createFollowUpGenerator(ctx, { getAccess: () => ({ context: true, files: false }) })
  const rootText = await generate({
    mode: 'root',
    rootText: 'How should I cache this?',
    context: 'User: hello',
    modelSelection: { provider: 'p', model: 'm', reasoningEffort: 'low' },
    maxFollowUps: 2,
    signal: new AbortController().signal,
  })
  assert.equal(rootText, '{"questions":["Why?"]}')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'p')
  assert.equal(calls[0].model, 'm')
  assert.equal(calls[0].reasoningEffort, 'low')
  assert.match(calls[0].system, /Ask between 1 and 2 questions/)
  assert.equal(calls[0].system.endsWith(FOLLOW_UP_OUTPUT_INSTRUCTION), true)
  assert.match(calls[0].messages[0].content[0].text, /How should I cache this\?/)
  assert.match(calls[0].messages[0].content[0].text, /User: hello/)
  assert.equal(calls[0].messages[0].content[0].text.includes('first-level'), true)

  const childText = await generate({
    mode: 'child',
    rootText: 'How should I cache this?',
    parentQuestion: 'Which cache?',
    parentAnswer: 'Redis',
    branchAnswers: [{ question: 'Which cache?', answer: 'Redis' }],
    context: 'User: hello',
    modelSelection: { provider: 'p', model: 'm', reasoningEffort: 'low' },
    maxFollowUps: 2,
    signal: new AbortController().signal,
  })
  assert.equal(childText, '{"questions":["Why?"]}')
  assert.equal(calls.length, 2)
  const childCall = calls[1]
  assert.match(childCall.system, /child questions/i)
  assert.match(childCall.system, /Do not repeat or rephrase/)
  assert.equal(childCall.system.endsWith(FOLLOW_UP_OUTPUT_INSTRUCTION), true)
  const childUser = childCall.messages[0].content[0].text
  assert.match(childUser, /Which cache\?/)
  assert.match(childUser, /Redis/)
  assert.match(childUser, /Root question\/content/)
})

test('follow-up prompts are replaced wholesale, resolve placeholders, and update immediately', async () => {
  const calls = []
  const ctx = {
    get(name) {
      if (name !== 'llm') return undefined
      return {
        stream(options) {
          calls.push(options)
          return (async function* generate() {
            yield { type: 'text-delta', text: '{"questions":["Why?"]}' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
  let prompts = {
    root: 'ROOT {{ROOTQUESTION}} | {{ context }} | {{maxFollowUps}} | {{mode}} | {{parentQuestion}} | {{parentAnswer}} | {{branchContext}} | {{unknown}}',
    child: 'CHILD {{rootQuestion}} | {{parentQuestion}} | {{parentAnswer}} | {{branchContext}} | {{mode}} | {{maxFollowUps}}',
  }
  const generate = createFollowUpGenerator(ctx, {
    getPrompts: () => prompts,
    getAccess: () => ({ context: true, files: false }),
  })
  const signal = new AbortController().signal
  const modelSelection = { provider: 'p', model: 'm' }

  await generate({
    mode: 'root',
    rootText: 'How should I cache this?',
    context: 'User: hello',
    maxFollowUps: 4,
    modelSelection,
    signal,
  })
  assert.equal(
    calls.at(-1).system,
    `ROOT How should I cache this? | User: hello | 4 | root | (none) | (none) | (none) | {{unknown}}\n\n${FOLLOW_UP_OUTPUT_INSTRUCTION}`,
  )
  assert.equal(calls[0].messages[0].content[0].text.includes('User: hello'), false)
  assert.equal(calls.at(-1).system.endsWith(FOLLOW_UP_OUTPUT_INSTRUCTION), true)

  await generate({
    mode: 'child',
    rootText: 'How should I cache this?',
    parentQuestion: 'Which cache?',
    parentAnswer: 'Redis',
    branchAnswers: [{ question: 'Which cache?', answer: 'Redis' }],
    context: 'User: hello',
    maxFollowUps: 2,
    modelSelection,
    signal,
  })
  assert.equal(
    calls.at(-1).system,
    `CHILD How should I cache this? | Which cache? | Redis | Q: Which cache?\nA: Redis | child | 2\n\n${FOLLOW_UP_OUTPUT_INSTRUCTION}`,
  )

  prompts = { root: 'CHANGED ROOT', child: 'CHANGED CHILD' }
  await generate({
    mode: 'root',
    rootText: 'How should I cache this?',
    context: 'User: hello',
    maxFollowUps: 1,
    modelSelection,
    signal,
  })
  assert.equal(calls.at(-1).system, `CHANGED ROOT\n\n${FOLLOW_UP_OUTPUT_INSTRUCTION}`)

  // A prompt saved by 1.5.0 may still end with the fixed line. It is stripped
  // before the Host appends its own copy, so the rule is sent exactly once.
  prompts = { root: `OLD ROOT\n\n${FOLLOW_UP_OUTPUT_INSTRUCTION}`, child: 'OLD CHILD' }
  await generate({
    mode: 'root',
    rootText: 'How should I cache this?',
    context: 'User: hello',
    maxFollowUps: 1,
    modelSelection,
    signal,
  })
  assert.equal(calls.at(-1).system, `OLD ROOT\n\n${FOLLOW_UP_OUTPUT_INSTRUCTION}`)
  assert.equal(calls.at(-1).system.split(FOLLOW_UP_OUTPUT_INSTRUCTION).length - 1, 1)
})

test('the registered generator reads live prompt settings for each grow', async () => {
  const calls = []
  const runtime = {
    rootPrompt: 'LIVE ROOT {{maxFollowUps}} / {{rootQuestion}}',
    childPrompt: 'LIVE CHILD',
  }
  const input = {
    get maxFollowUps() { return 2 },
    get followUpTimeoutMs() { return 30000 },
    get questionPopupsEnabled() { return true },
    get temporaryCloseAction() { return 'discard' },
    get followUpRootPrompt() { return runtime.rootPrompt },
    get followUpChildPrompt() { return runtime.childPrompt },
  }
  let sequence = 0
  const { handle } = setup({
    configInput: input,
    useRealGenerator: true,
    llm: {
      stream(options) {
        calls.push(options)
        return (async function* generate() {
          yield { type: 'text-delta', text: '{"questions":["First?"]}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    makeId: () => `prompt-${++sequence}`,
  })
  const { payload } = payloadFor('Prompt wiring?')
  await getState(handle)
  // pass explicit 30000 timeout via configInput uses only the getter above.
  const step = handle.listener(payload, nextEnter(payload))
  await waitForPending(handle.manager, 1)
  const first = await post(handle, { action: 'grow', requestId: 'prompt-1', parentId: 'root', locale: 'en' })
  assert.equal(first.status, 200)
  assert.equal(calls.at(-1).system, `LIVE ROOT 2 / Prompt wiring?\n\n${FOLLOW_UP_OUTPUT_INSTRUCTION}`)

  runtime.rootPrompt = 'CHANGED ROOT {{maxFollowUps}} / {{rootQuestion}}'
  const appended = await post(handle, {
    action: 'append',
    requestId: 'prompt-1',
    text: 'Second root?',
    locale: 'en',
  })
  assert.equal(appended.status, 200)
  const second = await post(handle, {
    action: 'grow',
    requestId: 'prompt-1',
    parentId: appended.payload.rootId,
    locale: 'en',
  })
  assert.equal(second.status, 200)
  assert.equal(calls.at(-1).system, `CHANGED ROOT 2 / Second root?\n\n${FOLLOW_UP_OUTPUT_INSTRUCTION}`)
  await post(handle, { action: 'skip', requestId: 'prompt-1', locale: 'en' })
  await step
  await handle.dispose()
})

test('the registered generator follows live context and file access switches', async () => {
  const calls = []
  const runtime = { context: false, files: false }
  const input = {
    get maxFollowUps() { return 2 },
    get followUpTimeoutMs() { return 30000 },
    get questionPopupsEnabled() { return true },
    get temporaryCloseAction() { return 'discard' },
    get followUpRootPrompt() { return 'ACCESS ROOT {{context}}' },
    get followUpChildPrompt() { return 'ACCESS CHILD' },
    get followUpContextAccess() { return runtime.context },
    get followUpFileAccess() { return runtime.files },
  }
  let sequence = 0
  const { handle } = setup({
    configInput: input,
    useRealGenerator: true,
    llm: {
      async resolveModelInfo() { return { context: { contextWindow: 16000 } } },
      stream(options) {
        calls.push(options)
        return (async function* generate() {
          yield { type: 'text-delta', text: '{"questions":["Access?"]}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    makeId: () => `access-${++sequence}`,
  })
  await getState(handle)
  const { payload } = payloadFor('Access wiring?')
  const step = handle.listener(payload, nextEnter(payload))
  await waitForPending(handle.manager, 1)
  const first = await post(handle, { action: 'grow', requestId: 'access-1', parentId: 'root', locale: 'en' })
  assert.equal(first.status, 200)
  assert.equal(calls[0].tools, undefined)
  assert.match(calls[0].system, /ACCESS ROOT/)
  assert.equal(calls[0].system.includes('(none)'), true)
  const firstUser = calls[0].messages[0].content[0].text
  assert.equal(firstUser.includes('Earlier answer'), false)
  assert.equal(firstUser.includes('Earlier question'), false)

  runtime.context = true
  runtime.files = true
  const appended = await post(handle, {
    action: 'append',
    requestId: 'access-1',
    text: 'Second access root?',
    locale: 'en',
  })
  assert.equal(appended.status, 200)
  const second = await post(handle, {
    action: 'grow',
    requestId: 'access-1',
    parentId: appended.payload.rootId,
    locale: 'en',
  })
  assert.equal(second.status, 200)
  const secondCall = calls.at(-1)
  assert.deepEqual(secondCall.tools.map((tool) => tool.name), ['read_file', 'list_directory'])
  assert.match(secondCall.system, /ACCESS ROOT/)
  assert.match(secondCall.system, /Earlier answer/)
  assert.match(secondCall.system, /read_file/)
  const secondUser = secondCall.messages[0].content[0].text
  assert.equal(secondUser.includes('Earlier answer'), false)
  await post(handle, { action: 'skip', requestId: 'access-1', locale: 'en' })
  await step
  await handle.dispose()
})

test('follow-up context and file access are off by default', async () => {
  const calls = []
  const ctx = {
    get(name) {
      if (name !== 'llm') return undefined
      return {
        stream(options) {
          calls.push(options)
          return (async function* generate() {
            yield { type: 'text-delta', text: '{"questions":["Still works?"]}' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
  const generate = createFollowUpGenerator(ctx)
  const result = await generate({
    mode: 'root',
    rootText: 'Root question?',
    context: 'RECENT-CONTEXT-MARKER',
    sessionId: 'access-session',
    modelSelection: { provider: 'p', model: 'm' },
    maxFollowUps: 2,
    signal: new AbortController().signal,
  })
  assert.equal(result, '{"questions":["Still works?"]}')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].tools, undefined)
  assert.equal(calls[0].system.includes('read_file'), false)
  assert.equal(calls[0].system.includes('list_directory'), false)
  const user = calls[0].messages[0].content[0].text
  assert.match(user, /Root question\?/)
  assert.equal(user.includes('RECENT-CONTEXT-MARKER'), false)
  assert.equal(user.includes('Main session context'), false)
})

test('with context access off, child mode still sends root, parent Q&A, and branch Q&A', async () => {
  const calls = []
  const ctx = {
    get(name) {
      if (name !== 'llm') return undefined
      return {
        stream(options) {
          calls.push(options)
          return (async function* generate() {
            yield { type: 'text-delta', text: '{"questions":["Child?"]}' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
  const generate = createFollowUpGenerator(ctx)
  await generate({
    mode: 'child',
    rootText: 'ROOT-MARKER',
    parentQuestion: 'PARENT-MARKER',
    parentAnswer: 'ANSWER-MARKER',
    branchAnswers: [{ question: 'ANCESTOR-MARKER', answer: 'ANCESTOR-ANSWER-MARKER' }],
    context: 'RECENT-CONTEXT-MUST-NOT-BE-SENT',
    sessionId: 'child-session',
    modelSelection: { provider: 'p', model: 'm' },
    maxFollowUps: 2,
    signal: new AbortController().signal,
  })
  const user = calls[0].messages[0].content[0].text
  assert.match(user, /ROOT-MARKER/)
  assert.match(user, /PARENT-MARKER/)
  assert.match(user, /ANSWER-MARKER/)
  assert.match(user, /ANCESTOR-MARKER/)
  assert.match(user, /ANCESTOR-ANSWER-MARKER/)
  assert.equal(user.includes('RECENT-CONTEXT-MUST-NOT-BE-SENT'), false)
})

test('context access sends the main system prompt and newest full-session messages within the model window', async () => {
  const calls = []
  const messages = []
  messages.push({
    id: 'main-system',
    role: 'system',
    source: { kind: 'system-prompt' },
    content: [{ type: 'text', text: `MAIN-SYSTEM-MARKER ${'s'.repeat(200)}` }],
  })
  for (let index = 0; index < 40; index += 1) {
    messages.push({
      id: `old-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text: `OLD-${index}-MARKER ${'x'.repeat(800)}` }],
    })
  }
  messages.push(
    { id: 'latest-assistant', role: 'assistant', content: [{ type: 'text', text: 'LATEST-ASSISTANT-MARKER' }] },
    {
      id: 'latest-tool-call',
      role: 'assistant',
      content: [
        { type: 'text', text: 'TOOL-CALL-TEXT-MARKER' },
        { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"path":"D:/x.txt"}' },
      ],
    },
    {
      id: 'latest-tool-result',
      role: 'tool',
      toolCallId: 'call-1',
      content: [{ type: 'text', text: 'TOOL-RESULT-MARKER' }],
    },
    { id: 'latest-user', role: 'user', content: [{ type: 'text', text: 'LATEST-USER-MARKER' }] },
  )
  const ctx = {
    get(name) {
      if (name === 'llm') {
        return {
          async resolveModelInfo() { return { context: { contextWindow: 8000 } } },
          stream(options) {
            calls.push(options)
            return (async function* generate() {
              yield { type: 'text-delta', text: '{"questions":["Q?"]}' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }
      }
      if (name === 'agents') {
        return { get(id) { return id === 'context-session' ? { id, session: { deriveMessages: () => messages } } : undefined } }
      }
      return undefined
    },
  }
  const generate = createFollowUpGenerator(ctx, { getAccess: () => ({ context: true, files: false }) })
  await generate({
    mode: 'root',
    rootText: 'Root question?',
    context: 'FALLBACK-CONTEXT-MARKER',
    sessionId: 'context-session',
    modelSelection: { provider: 'p', model: 'm' },
    maxFollowUps: 2,
    signal: new AbortController().signal,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].tools, undefined)
  const user = calls[0].messages[0].content[0].text
  assert.match(user, /Main session context/)
  assert.match(user, /MAIN-SYSTEM-MARKER/)
  assert.match(user, /LATEST-USER-MARKER/)
  assert.match(user, /LATEST-ASSISTANT-MARKER/)
  assert.match(user, /TOOL-CALL-TEXT-MARKER/)
  assert.match(user, /TOOL-RESULT-MARKER/)
  assert.equal(user.includes('OLD-0-MARKER'), false)
  assert.match(user, /older messages? omitted/)
  assert.equal(user.includes('FALLBACK-CONTEXT-MARKER'), false)
})

test('context access assembles a pending main system prompt before the session commits it', async () => {
  const calls = []
  const assembleInputs = []
  const agent = {
    id: 'pending-system-session',
    session: { deriveMessages: () => [] },
  }
  const ctx = {
    get(name) {
      if (name === 'llm') {
        return {
          async resolveModelInfo() { return { context: { contextWindow: 16000 } } },
          stream(options) {
            calls.push(options)
            return (async function* generate() {
              yield { type: 'text-delta', text: '{"questions":["First turn?"]}' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }
      }
      if (name === 'agents') {
        return { get(id) { return id === agent.id ? agent : undefined } }
      }
      if (name === 'systemPrompt') {
        return {
          async assemble(context) {
            assembleInputs.push(context)
            return {
              systemUpdates: () => [{
                message: {
                  role: 'system',
                  source: { kind: 'system-prompt' },
                  content: [{ type: 'text', text: 'PENDING-SYSTEM-MARKER' }],
                },
                intent: { surfaceOp: 'append' },
              }],
            }
          },
        }
      }
      return undefined
    },
  }
  const generate = createFollowUpGenerator(ctx, { getAccess: () => ({ context: true, files: false }) })
  await generate({
    mode: 'root',
    rootText: 'First turn?',
    context: 'FALLBACK-CONTEXT-MARKER',
    sessionId: agent.id,
    modelSelection: { provider: 'p', model: 'm' },
    maxFollowUps: 2,
    signal: new AbortController().signal,
  })
  const user = calls[0].messages[0].content[0].text
  assert.match(user, /PENDING-SYSTEM-MARKER/)
  assert.equal(user.includes('FALLBACK-CONTEXT-MARKER'), false)
  assert.equal(assembleInputs.length, 1)
  assert.equal(assembleInputs[0].agent, agent)
  assert.equal(assembleInputs[0].session, agent.session)
  assert.equal(assembleInputs[0].scope, agent)
  assert.equal(assembleInputs[0].modelSelection.provider, 'p')
})

test('file access adds a read-only read_file tool and feeds results back into the conversation', async () => {
  const calls = []
  const reads = []
  const scopes = []
  const ctx = {
    get(name) {
      if (name === 'llm') {
        return {
          async resolveModelInfo() { return { context: { contextWindow: 16000 } } },
          stream(options) {
            calls.push({
              system: options.system,
              tools: options.tools ? options.tools.map((tool) => tool.name) : undefined,
              toolHistory: options.toolHistory ? JSON.parse(JSON.stringify(options.toolHistory)) : undefined,
              messages: JSON.parse(JSON.stringify(options.messages)),
            })
            const callNumber = calls.length
            return (async function* generate() {
              if (callNumber === 1) {
                yield {
                  type: 'block-end',
                  index: 0,
                  block: {
                    type: 'tool-call',
                    id: 'call-1',
                    name: 'read_file',
                    arguments: JSON.stringify({ path: 'D:/secret.txt', limit: 2 }),
                  },
                }
                yield { type: 'finish', reason: { kind: 'tool-calls' } }
              } else {
                yield { type: 'text-delta', text: '{"questions":["Use the file?"]}' }
                yield { type: 'finish', reason: { kind: 'stop' } }
              }
            })()
          },
        }
      }
      if (name === 'workspaceFiles') {
        return {
          async scopeOf(sessionId) {
            scopes.push(sessionId)
            return { sessionId, workspaceRoot: 'D:/workspace' }
          },
          async read(scope, path, range) {
            reads.push({ scope, path, range })
            return {
              absolutePath: path,
              offset: range.offset,
              lines: 2,
              eof: true,
              bytes: 11,
              text: 'top secret\nsecond line',
            }
          },
        }
      }
      if (name === 'agents') return undefined
      return undefined
    },
  }
  const generate = createFollowUpGenerator(ctx, { getAccess: () => ({ context: false, files: true }) })
  const result = await generate({
    mode: 'root',
    rootText: 'Read D:/secret.txt?',
    context: 'RECENT-CONTEXT-MUST-NOT-BE-SENT',
    sessionId: 'file-session',
    modelSelection: { provider: 'p', model: 'm' },
    maxFollowUps: 2,
    signal: new AbortController().signal,
  })
  assert.equal(result, '{"questions":["Use the file?"]}')
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].tools, ['read_file', 'list_directory'])
  assert.match(calls[0].system, /read_file/)
  assert.match(calls[0].system, /list_directory/)
  assert.match(calls[0].system, /already authorized/)
  assert.match(calls[0].system, /Return ONLY a JSON object/)
  assert.equal(calls[0].messages[0].content[0].text.includes('RECENT-CONTEXT-MUST-NOT-BE-SENT'), false)
  assert.equal(scopes[0], 'file-session')
  assert.equal(reads[0].path, 'D:/secret.txt')
  assert.deepEqual(reads[0].range, { offset: 1, limit: 2 })
  assert.deepEqual(calls[1].messages.map((message) => message.role), ['user', 'assistant', 'tool'])
  const toolMessage = calls[1].messages[2]
  assert.equal(toolMessage.toolCallId, 'call-1')
  assert.match(toolMessage.content[0].text, /top secret/)
  assert.ok(Array.isArray(calls[1].tools) && calls[1].tools.includes('read_file'))
})

test('file access adds a read-only list_directory tool that can inspect directories outside the workspace', async () => {
  const calls = []
  const listingCalls = []
  const entries = [
    { name: 'DeepSeek Harness.lnk', type: 'file', size: 1234 },
    { name: 'Games', type: 'directory' },
    { name: 'notes.txt', type: 'file', size: 42 },
  ]
  const ctx = {
    get(name) {
      if (name === 'llm') {
        return {
          async resolveModelInfo() { return { context: { contextWindow: 16000 } } },
          stream(options) {
            calls.push({
              system: options.system,
              tools: options.tools ? options.tools.map((tool) => tool.name) : undefined,
              messages: JSON.parse(JSON.stringify(options.messages)),
            })
            const callNumber = calls.length
            return (async function* generate() {
              if (callNumber === 1) {
                yield {
                  type: 'block-end',
                  index: 0,
                  block: {
                    type: 'tool-call',
                    id: 'list-1',
                    name: 'list_directory',
                    arguments: JSON.stringify({ path: 'D:/' }),
                  },
                }
                yield { type: 'finish', reason: { kind: 'tool-calls' } }
              } else {
                yield { type: 'text-delta', text: '{"questions":["Which shortcut?"]}' }
                yield { type: 'finish', reason: { kind: 'stop' } }
              }
            })()
          },
        }
      }
      if (name === 'workspaceFiles') {
        return {
          async scopeOf(sessionId) {
            return { sessionId, workspaceRoot: 'D:/AI' }
          },
          async read() {
            throw new Error('read_file must not be called by this test')
          },
        }
      }
      if (name === 'fs') {
        return {
          async resolve(path, options) {
            listingCalls.push({ path, options })
            return { displayPath: 'D:/', targetKey: 'desktop' }
          },
          async stat(target) {
            listingCalls.push({ stat: target })
            return { type: 'directory', version: 'v1' }
          },
          async listDir(target) {
            listingCalls.push({ listDir: target })
            return entries
          },
        }
      }
      return undefined
    },
  }
  const generate = createFollowUpGenerator(ctx, { getAccess: () => ({ context: false, files: true }) })
  const result = await generate({
    mode: 'root',
    rootText: 'Find a desktop shortcut?',
    sessionId: 'directory-session',
    modelSelection: { provider: 'p', model: 'm' },
    maxFollowUps: 2,
    signal: new AbortController().signal,
  })
  assert.equal(result, '{"questions":["Which shortcut?"]}')
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].tools, ['read_file', 'list_directory'])
  assert.match(calls[0].system, /list_directory/)
  assert.match(calls[0].system, /already authorized/)
  assert.equal(listingCalls.length, 3)
  assert.equal(listingCalls[0].path, 'D:/')
  assert.equal(listingCalls[0].options.cwd, 'D:/AI')
  assert.deepEqual(calls[1].messages.map((message) => message.role), ['user', 'assistant', 'tool'])
  const toolMessage = calls[1].messages[2]
  assert.equal(toolMessage.toolCallId, 'list-1')
  const payload = JSON.parse(toolMessage.content[0].text)
  assert.equal(payload.path, 'D:/')
  assert.equal(payload.entries[0].name, 'DeepSeek Harness.lnk')
  assert.equal(payload.entries[1].type, 'directory')
  assert.equal(payload.truncated, undefined)
})

test('follow-up output token budget scales with the model context window', async () => {
  async function maxTokensFor(contextWindow) {
    const calls = []
    const llm = {
      async resolveModelInfo() { return { context: { contextWindow } } },
      stream(options) {
        calls.push(options)
        return (async function* generate() {
          yield { type: 'text-delta', text: '{"questions":["Budget?"]}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }
    const ctx = { get(name) { return name === 'llm' ? llm : undefined } }
    const generate = createFollowUpGenerator(ctx)
    await generate({
      mode: 'root',
      rootText: 'Output budget?',
      modelSelection: { provider: 'p', model: 'm' },
      maxFollowUps: 2,
      signal: new AbortController().signal,
    })
    return calls[0].maxTokens
  }
  assert.equal(await maxTokensFor(1048576), 4096)
  assert.equal(await maxTokensFor(64000), 2048)
  assert.equal(await maxTokensFor(16000), 800)
})
