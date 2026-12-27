import test from 'node:test'
import assert from 'node:assert/strict'

import { Config as PluginConfig, DEFAULT_FOLLOW_UP_PROMPTS } from '../index.js'
import {
  DEFAULT_CONFIG,
  DEFAULT_QUESTIONING_CONFIG,
  appendClarificationToMessage,
  appendUserClarificationsToMessage,
  buildClarificationBlock,
  buildSupplementsBlock,
  createClarifyManager,
  extractQuestionText,
  isUserQuestionMessage,
  normalizeFollowUps,
  resolveClarifyConfig,
  resolveQuestioningConfig,
  sanitizeModelSelection,
} from '../clarify.js'

function makeManager(options = {}) {
  let clock = 1_000_000
  const generatedCalls = []
  const manager = createClarifyManager({
    now: () => clock,
    makeId: () => 'req-1',
    autoTimers: false,
    ...options,
    generateFollowUps: async (request) => {
      generatedCalls.push(request)
      if (options.generateFollowUps) return options.generateFollowUps(request)
      return '{"questions":["Which language?","How deep?"]}'
    },
  })
  manager.noteClientSeen()
  return {
    manager,
    generatedCalls,
    advance(ms) { clock += ms },
  }
}

const questionOf = (request, id) => request.followUps.find((node) => node.id === id)

test('config clamps public settings and model selection is sanitized', () => {
  assert.deepEqual(resolveClarifyConfig(undefined), DEFAULT_CONFIG)
  assert.deepEqual(DEFAULT_CONFIG, { maxFollowUps: 3, followUpTimeoutMs: 30000 })
  assert.deepEqual(resolveClarifyConfig({ maxFollowUps: 99, followUpTimeoutMs: 1 }), {
    maxFollowUps: 5,
    followUpTimeoutMs: 3000,
  })
  assert.deepEqual(resolveClarifyConfig({ maxFollowUps: 0, followUpTimeoutMs: 999999 }), {
    maxFollowUps: 1,
    followUpTimeoutMs: 60000,
  })
  // Old total/round settings are gone: a deep tree has no global counters.
  assert.deepEqual(resolveClarifyConfig({ maxTotalFollowUps: 1, maxLiveRounds: 1 }), DEFAULT_CONFIG)
  assert.deepEqual(resolveClarifyConfig({
    maxFollowUps: { get: () => 4 },
    followUpTimeoutMs: { get: () => 45000 },
  }), {
    maxFollowUps: 4,
    followUpTimeoutMs: 45000,
  })
  assert.deepEqual(sanitizeModelSelection({ provider: 'p', model: 'm', reasoningEffort: 'high' }), {
    provider: 'p',
    model: 'm',
    reasoningEffort: 'high',
  })
  assert.equal(sanitizeModelSelection({ provider: '', model: 'm' }), null)
  assert.equal(sanitizeModelSelection({ provider: 'p', model: 3 }), null)
})

test('the exported Config schema defaults, validates, and exposes volatile refs', () => {
  const defaults = PluginConfig({})
  assert.equal(defaults.maxFollowUps.get(), 3)
  assert.equal(defaults.followUpTimeoutMs.get(), 30000)
  assert.equal(defaults.questionPopupsEnabled.get(), true)
  assert.equal(defaults.temporaryCloseAction.get(), 'discard')
  assert.equal(defaults.followUpRootPrompt.get(), DEFAULT_FOLLOW_UP_PROMPTS.root)
  assert.equal(defaults.followUpChildPrompt.get(), DEFAULT_FOLLOW_UP_PROMPTS.child)
  assert.match(defaults.followUpRootPrompt.get(), /\{\{maxFollowUps\}\}/)
  assert.match(defaults.followUpChildPrompt.get(), /\{\{maxFollowUps\}\}/)
  assert.equal(defaults.followUpContextAccess.get(), false)
  assert.equal(defaults.followUpFileAccess.get(), false)
  const custom = PluginConfig({
    maxFollowUps: 5,
    followUpTimeoutMs: 45000,
    questionPopupsEnabled: false,
    temporaryCloseAction: 'keep',
    followUpRootPrompt: 'Custom root {{maxFollowUps}}',
    followUpChildPrompt: 'Custom child',
    followUpContextAccess: true,
    followUpFileAccess: true,
  })
  assert.equal(custom.maxFollowUps.get(), 5)
  assert.equal(custom.followUpTimeoutMs.get(), 45000)
  assert.equal(custom.questionPopupsEnabled.get(), false)
  assert.equal(custom.temporaryCloseAction.get(), 'keep')
  assert.equal(custom.followUpRootPrompt.get(), 'Custom root {{maxFollowUps}}')
  assert.equal(custom.followUpChildPrompt.get(), 'Custom child')
  assert.equal(custom.followUpContextAccess.get(), true)
  assert.equal(custom.followUpFileAccess.get(), true)
  assert.throws(() => PluginConfig({ maxFollowUps: 6 }), /<= 5/)
  assert.throws(() => PluginConfig({ maxFollowUps: 0 }), />= 1/)
  assert.throws(() => PluginConfig({ followUpTimeoutMs: 2999 }), />= 3000/)
  assert.throws(() => PluginConfig({ followUpTimeoutMs: 60001 }), /<= 60000/)
  assert.throws(() => PluginConfig({ temporaryCloseAction: 'close' }))
  assert.throws(() => PluginConfig({ followUpRootPrompt: '' }))
  assert.throws(() => PluginConfig({ followUpChildPrompt: '   ' }))
})

test('questioning config defaults and unwraps volatile references', () => {
  assert.deepEqual(resolveQuestioningConfig(undefined), DEFAULT_QUESTIONING_CONFIG)
  assert.deepEqual(resolveQuestioningConfig({
    questionPopupsEnabled: { get: () => false },
    temporaryCloseAction: { get: () => 'abort' },
  }), {
    questionPopupsEnabled: false,
    temporaryCloseAction: 'abort',
  })
  assert.deepEqual(resolveQuestioningConfig({
    questionPopupsEnabled: true,
    temporaryCloseAction: 'nonsense',
  }), {
    questionPopupsEnabled: true,
    temporaryCloseAction: 'discard',
  })
  assert.equal(resolveQuestioningConfig({ questionPopupsEnabled: { get: () => null } }).questionPopupsEnabled, true)
})

test('only ordinary user text messages are eligible for holding', () => {
  const ordinary = {
    role: 'user',
    source: { kind: 'user', rpcId: 'r1' },
    content: [{ type: 'text', text: '  How do I profile this?  ' }],
  }
  assert.equal(isUserQuestionMessage(ordinary), true)
  assert.equal(extractQuestionText(ordinary), 'How do I profile this?')
  assert.equal(isUserQuestionMessage({ ...ordinary, source: { kind: 'runtime-context' } }), false)
  assert.equal(isUserQuestionMessage({ ...ordinary, source: { kind: 'user' } }), false)
  assert.equal(isUserQuestionMessage({ ...ordinary, source: { kind: 'user', rpcId: '' } }), false)
  assert.equal(isUserQuestionMessage({ ...ordinary, source: { kind: 'user-question-reply' } }), false)
  assert.equal(isUserQuestionMessage({ ...ordinary, content: [{ type: 'text', text: '   ' }] }), false)
  assert.equal(isUserQuestionMessage({ role: 'assistant', source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] }), false)
  assert.equal(isUserQuestionMessage(null), false)
})

test('follow-up parsing accepts strings, arrays, object forms, fences, dedupes, and enforces the per-node limit', () => {
  assert.deepEqual(normalizeFollowUps('{"questions":["Which OS?","What runtime?","What matters most?"]}', 2), [
    { id: 'f-1', text: 'Which OS?' },
    { id: 'f-2', text: 'What runtime?' },
  ])
  assert.deepEqual(normalizeFollowUps('```json\n{"questions":["same","same","different"]}\n```', 3), [
    { id: 'f-1', text: 'same' },
    { id: 'f-2', text: 'different' },
  ])
  assert.deepEqual(normalizeFollowUps(['  first   question ', { question: 'second' }, { text: 'third' }], 5).map(q => q.text), [
    'first question',
    'second',
    'third',
  ])
  assert.deepEqual(normalizeFollowUps('["bare", ""]', 3), [{ id: 'f-1', text: 'bare' }])
  assert.deepEqual(normalizeFollowUps('{"questions":["valid","second"]}', 1), [{ id: 'f-1', text: 'valid' }])
  assert.throws(() => normalizeFollowUps('not json', 3), /no follow-up questions/i)
  assert.throws(() => normalizeFollowUps('{"questions":[]}', 3), /no usable follow-up questions/i)
  assert.deepEqual(normalizeFollowUps('{"questions":[]}', 3, { allowEmpty: true }), [])
  assert.deepEqual(normalizeFollowUps('{"questions":["New?"]}', 3, { startIndex: 2 }), [
    { id: 'f-3', text: 'New?' },
  ])
  assert.deepEqual(normalizeFollowUps('{"questions":["which os?","New?"]}', 3, {
    existingQuestions: ['Which OS?'],
  }), [
    { id: 'f-1', text: 'New?' },
  ])
})

test('clarification blocks preserve answers, are localized, and append without mutating the message', () => {
  const answers = [
    { id: 'f-1', question: 'Which OS?', answer: 'Windows 11' },
    { id: 'f-2', question: 'What matters most?', answer: 'Readable code' },
  ]
  const zh = buildClarificationBlock(answers, 'zh-CN')
  assert.match(zh, /我在发送前补充回答了以下追问/)
  assert.match(zh, /Which OS\?/)
  assert.match(zh, /Windows 11/)
  assert.match(zh, /Readable code/)
  const en = buildClarificationBlock(answers, 'en-US')
  assert.match(en, /I answered these follow-up questions before sending/)
  assert.match(en, /1\. Q: Which OS\?/)
  assert.match(en, /A: Windows 11/)
  assert.equal(buildClarificationBlock([], 'en'), '')

  const original = {
    id: 'm1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Original' }, { type: 'image', attachmentId: 'a1' }],
  }
  const next = appendClarificationToMessage(original, answers, 'en')
  assert.notEqual(next, original)
  assert.deepEqual(next.content[0], original.content[0])
  assert.deepEqual(next.content[1], original.content[1])
  assert.equal(next.content.length, 3)
  assert.match(next.content[2].text, /Which OS\?/)
  assert.equal(original.content.length, 2)
  assert.equal(appendClarificationToMessage(original, [], 'en'), original)
})

test('supplement blocks are localized and combine with answers without losing order', () => {
  const zh = buildSupplementsBlock(['补充背景', '还有一个限制'], 'zh-CN')
  assert.match(zh, /我在发送前补充了以下内容/)
  assert.match(zh, /补充背景/)
  assert.match(zh, /还有一个限制/)
  const en = buildSupplementsBlock(['More context'], 'en')
  assert.match(en, /I added the following context before sending/)
  assert.equal(buildSupplementsBlock([], 'en'), '')
  assert.equal(buildSupplementsBlock(['   ', 3], 'en'), '')

  const original = {
    id: 'm1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Original' }],
  }
  const withAnswers = appendUserClarificationsToMessage(original, {
    supplements: ['Added context'],
    answers: [{ question: 'Which OS?', answer: 'Windows' }],
    locale: 'en',
  })
  assert.equal(original.content.length, 1)
  assert.equal(withAnswers.content.length, 3)
  assert.match(withAnswers.content[1].text, /I added the following context/)
  assert.match(withAnswers.content[2].text, /I answered these follow-up questions/)
  const supplementsOnly = appendUserClarificationsToMessage(original, {
    supplements: ['Only context'],
    answers: [],
    locale: 'en',
  })
  assert.equal(supplementsOnly.content.length, 2)
  assert.match(supplementsOnly.content[1].text, /Only context/)
  assert.equal(appendUserClarificationsToMessage(original, {
    supplements: [],
    answers: [],
    locale: 'en',
  }), original)
})

test('a pending request is a roots tree that does not generate until grow is called', async () => {
  const { manager, generatedCalls } = makeManager()
  const request = manager.createRequest({
    sessionId: 'session-1',
    mainQuestion: 'How should I design this?',
    context: 'secret prior context',
    modelSelection: { provider: 'p', model: 'm' },
  })
  assert.equal(request.id, 'req-1')
  assert.equal(manager.pendingCount, 1)
  assert.equal(generatedCalls.length, 0, 'creating a request never generates questions')

  const [publicRequest] = manager.listPublic()
  assert.deepEqual(publicRequest.roots, [{ id: 'root', text: 'How should I design this?' }])
  assert.deepEqual(publicRequest.followUps, [])
  assert.equal(publicRequest.revision, 1)
  assert.equal(publicRequest.generatingParentId, null)
  assert.equal(publicRequest.generationError, null)
  assert.equal(JSON.stringify(publicRequest).includes('secret prior context'), false)
  assert.equal('answers' in publicRequest, false)
  assert.equal('modelSelection' in publicRequest, false)

  assert.equal(manager.submit('req-1', [{ questionId: 'f-1', answer: 'nope' }], 'en').code, 'invalid_request')
  assert.equal(manager.ack('missing').code, 'stale_request')
  assert.equal((await manager.grow('missing', 'root', [], 'en')).code, 'stale_request')

  const grown = await manager.grow('req-1', 'root', [], 'en')
  assert.equal(grown.ok, true)
  assert.equal(grown.parentId, 'root')
  assert.equal(grown.count, 2)
  assert.equal(grown.followUps.length, 2)
  assert.equal(generatedCalls.length, 1)
  assert.equal(generatedCalls[0].mode, 'root')
  assert.equal(generatedCalls[0].rootText, 'How should I design this?')
  assert.equal(manager.listPublic()[0].followUps.length, 2)
  assert.equal(manager.listPublic()[0].generatingParentId, null)

  // A root is expanded once; clicking its arrow again is a UI toggle, not an
  // API call. A stale client gets a clear error instead of silently replacing.
  assert.equal((await manager.grow('req-1', 'root', [], 'en')).code, 'invalid_request')
  assert.equal(manager.submit('req-1', [{ questionId: 'f-1', answer: 'Postgres' }], 'zh-CN').ok, true)
  const outcome = await request.outcome
  assert.deepEqual(outcome, {
    action: 'submit',
    locale: 'zh',
    answers: [{ id: 'f-1', question: 'Which language?', answer: 'Postgres' }],
    supplements: [],
  })
  assert.equal(manager.pendingCount, 0)
  assert.equal(manager.submit('req-1', [], 'en').code, 'stale_request')
})

test('per-node generation enforces three children but depth and total question count have no caps', async () => {
  let counter = 0
  const { manager } = makeManager({
    maxFollowUps: 3,
    async generateFollowUps(request) {
      if (request.mode === 'root') {
        return JSON.stringify({ questions: ['A?', 'B?', 'C?', 'D?', 'E?'] })
      }
      counter += 1
      return JSON.stringify({ questions: [`Child ${counter}?`] })
    },
  })
  manager.createRequest({ sessionId: 's', mainQuestion: 'Root?', modelSelection: { provider: 'p', model: 'm' } })
  const rootResult = await manager.grow('req-1', 'root', [], 'en')
  assert.equal(rootResult.ok, true)
  assert.deepEqual(rootResult.followUps.map((node) => node.text), ['A?', 'B?', 'C?'])

  let currentId = rootResult.followUps[0].id
  const seen = new Set(rootResult.followUps.map((node) => node.id))
  const depth = 15
  for (let level = 0; level < depth; level += 1) {
    const result = await manager.grow('req-1', currentId, [{ questionId: currentId, answer: `answer ${level}` }], 'en')
    assert.equal(result.ok, true)
    const child = result.followUps.find((node) => node.parentId === currentId)
    assert.ok(child, `level ${level} generates a child`)
    assert.equal(seen.has(child.id), false)
    seen.add(child.id)
    currentId = child.id
  }
  const publicRequest = manager.listPublic()[0]
  // A 15-level chain plus its siblings is far beyond the old 12-question cap.
  assert.equal(publicRequest.followUps.length, 3 + depth)
  assert.equal(publicRequest.followUps.filter((node) => node.parentId === currentId).length, 0)
  assert.equal(publicRequest.followUps.filter((node) => node.parentId === rootResult.followUps[0].id).length, 1)
  assert.equal(publicRequest.followUps.filter((node) => node.parentId === 'root').length, 3)
  assert.equal(manager.maxFollowUps, 3)
})

test('a live config provider changes the next generation limit without recreating the manager', async () => {
  let runtime = { maxFollowUps: 2, followUpTimeoutMs: 30000 }
  const { manager } = makeManager({
    maxFollowUps: 2,
    getRuntimeConfig: () => runtime,
    async generateFollowUps(request) {
      return request.mode === 'root'
        ? '{"questions":["Root A?","Root B?","Root C?","Root D?"]}'
        : '{"questions":["Child A?","Child B?","Child C?","Child D?"]}'
    },
  })
  manager.createRequest({
    sessionId: 's',
    mainQuestion: 'Root?',
    modelSelection: { provider: 'p', model: 'm' },
  })
  const first = await manager.grow('req-1', 'root', [], 'en')
  assert.equal(first.ok, true)
  assert.deepEqual(first.followUps.map((node) => node.text), ['Root A?', 'Root B?'])
  runtime = { maxFollowUps: 4, followUpTimeoutMs: 45000 }
  const parent = first.followUps[0]
  const second = await manager.grow('req-1', parent.id, [
    { questionId: parent.id, answer: 'parent answer' },
  ], 'en')
  assert.equal(second.ok, true)
  assert.equal(second.followUps.filter((node) => node.parentId === parent.id).length, 4)
  assert.equal(manager.maxFollowUps, 4)
})

test('child growth requires an answer and replaces the old subtree only after success', async () => {
  const responses = [
    '{"questions":["Which language?","How deep?"]}',
    '{"questions":["C?","D?"]}',
    '{"questions":["E?"]}',
    '{"questions":["Fresh?","Fresh too?"]}',
  ]
  let failNext = false
  const { manager, generatedCalls } = makeManager({
    maxFollowUps: 3,
    async generateFollowUps() {
      if (failNext) {
        failNext = false
        throw new Error('model failed')
      }
      return responses.shift()
    },
  })
  manager.createRequest({
    sessionId: 's',
    mainQuestion: 'Root?',
    modelSelection: { provider: 'p', model: 'm' },
  })
  const rootGrow = await manager.grow('req-1', 'root', [], 'en')
  assert.deepEqual(rootGrow.followUps.map((n) => n.text), ['Which language?', 'How deep?'])
  const parent = rootGrow.followUps[0]
  const sibling = rootGrow.followUps[1]

  const emptyAnswer = await manager.grow('req-1', parent.id, [{ questionId: parent.id, answer: '   ' }], 'en')
  assert.equal(emptyAnswer.code, 'invalid_request')
  const callsBefore = generatedCalls.length

  const firstChildGrow = await manager.grow('req-1', parent.id, [{ questionId: parent.id, answer: 'Rust' }], 'en')
  assert.equal(firstChildGrow.ok, true)
  assert.equal(generatedCalls.length, callsBefore + 1)
  assert.equal(generatedCalls.at(-1).mode, 'child')
  assert.equal(generatedCalls.at(-1).parentQuestion, 'Which language?')
  assert.equal(generatedCalls.at(-1).parentAnswer, 'Rust')
  assert.deepEqual(generatedCalls.at(-1).branchAnswers, [])
  assert.deepEqual(generatedCalls.at(-1).existingQuestions, ['Which language?'])
  const cNode = firstChildGrow.followUps.find((n) => n.parentId === parent.id && n.text === 'C?')
  assert.ok(cNode)

  // Grow without an ancestor answer is allowed (the branch context is partial).
  const grandchildGrow = await manager.grow('req-1', cNode.id, [{ questionId: cNode.id, answer: 'yes' }], 'en')
  assert.equal(grandchildGrow.ok, true)
  assert.deepEqual(generatedCalls.at(-1).branchAnswers, [
    { question: 'Which language?', answer: '' },
  ])
  const before = manager.listPublic()[0]
  const oldIds = before.followUps.filter((n) => n.id === cNode.id || n.parentId === cNode.id).map((n) => n.id)
  assert.equal(oldIds.length, 2)

  failNext = true
  const failed = await manager.grow('req-1', parent.id, [{ questionId: parent.id, answer: 'Rust' }], 'en')
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'grow_failed')
  const afterFailure = manager.listPublic()[0]
  assert.equal(afterFailure.followUps.some((n) => n.id === cNode.id), true, 'old child survives failure')
  assert.equal(afterFailure.followUps.some((n) => n.id === oldIds[1]), true, 'old descendant survives failure')
  assert.deepEqual(afterFailure.generationError, { parentId: parent.id, code: 'grow_failed' })

  const replaced = await manager.grow('req-1', parent.id, [{ questionId: parent.id, answer: 'TypeScript' }], 'en')
  assert.equal(replaced.ok, true)
  assert.deepEqual(
    replaced.followUps.filter((n) => n.parentId === parent.id).map((n) => n.text),
    ['Fresh?', 'Fresh too?'],
  )
  assert.equal(replaced.followUps.some((n) => n.id === cNode.id), false)
  assert.equal(replaced.followUps.some((n) => n.id === oldIds[1]), false)
  assert.equal(replaced.followUps.some((n) => n.id === sibling.id), true, 'siblings are untouched')
  assert.equal(replaced.generationError, null)
  assert.equal(generatedCalls.at(-1).parentAnswer, 'TypeScript')
})

test('generation is single-flight and exposes its parent and timeout/model errors', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { manager } = makeManager({
    followUpTimeoutMs: 30000,
    async generateFollowUps() {
      await gate
      return '{"questions":["One?","Two?"]}'
    },
  })
  manager.createRequest({ sessionId: 's', mainQuestion: 'Main?', modelSelection: { provider: 'p', model: 'm' } })
  const first = manager.grow('req-1', 'root', [], 'en')
  await Promise.resolve()
  const during = manager.listPublic()[0]
  assert.equal(during.generatingParentId, 'root')
  assert.ok(during.revision > 1)
  assert.equal((await manager.grow('req-1', 'root', [], 'en')).code, 'busy')
  assert.equal(manager.submit('req-1', [], 'en').code, 'busy')
  assert.equal(manager.pendingCount, 1, 'a rejected submit must not abort the generation')
  release()
  const result = await first
  assert.equal(result.ok, true)
  assert.equal(result.generatingParentId, null)
  assert.equal(result.generationError, null)
  assert.equal(result.followUps.length, 2)

  const { manager: timeoutManager } = makeManager({
    followUpTimeoutMs: 10,
    generateFollowUps: () => new Promise(() => {}),
    makeId: () => 'timeout-1',
  })
  timeoutManager.createRequest({ sessionId: 's', mainQuestion: 'Timeout?', modelSelection: { provider: 'p', model: 'm' } })
  const result2 = await timeoutManager.grow('timeout-1', 'root', [], 'en')
  assert.equal(result2.code, 'grow_failed')
  const timedPublic = timeoutManager.listPublic()[0]
  assert.equal(timedPublic.generatingParentId, null)
  assert.deepEqual(timedPublic.generationError, { parentId: 'root', code: 'grow_failed' })
  assert.equal(timedPublic.followUps.length, 0)

  const { manager: modelManager } = makeManager({
    makeId: () => 'model-1',
    async generateFollowUps() {
      const error = new Error('no model')
      error.code = 'model_unavailable'
      throw error
    },
  })
  modelManager.createRequest({ sessionId: 's', mainQuestion: 'Model?', modelSelection: { provider: 'p', model: 'm' } })
  const noModel = await modelManager.grow('model-1', 'root', [], 'en')
  assert.equal(noModel.code, 'model_unavailable')
  assert.deepEqual(modelManager.listPublic()[0].generationError, { parentId: 'root', code: 'model_unavailable' })
})

test('appending adds a new root question without calling the model and keeps exact duplicates once', async () => {
  const { manager, generatedCalls } = makeManager({ maxFollowUps: 3 })
  manager.createRequest({ sessionId: 's', mainQuestion: 'Original?', modelSelection: { provider: 'p', model: 'm' } })
  const appended = manager.append('req-1', '  A second root  ', 'en')
  assert.equal(appended.ok, true)
  assert.equal(appended.rootId, 'root-1')
  assert.deepEqual(appended.roots, [
    { id: 'root', text: 'Original?' },
    { id: 'root-1', text: 'A second root' },
  ])
  assert.deepEqual(appended.followUps, [])
  assert.deepEqual(appended.supplements, ['A second root'])
  assert.equal(generatedCalls.length, 0)
  assert.equal(appended.revision > 1, true)

  const duplicate = manager.append('req-1', 'A second root', 'en')
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.roots.length, 2)
  assert.equal(manager.append('req-1', '   ', 'en').code, 'invalid_request')

  const grown = await manager.grow('req-1', 'root-1', [], 'en')
  assert.equal(grown.ok, true)
  assert.ok(grown.followUps.every((node) => node.parentId === 'root-1'))
  assert.equal(generatedCalls.at(-1).rootText, 'A second root')
  assert.equal(generatedCalls.at(-1).mode, 'root')

  const tooLong = 'x'.repeat(4001)
  assert.equal(manager.append('req-1', tooLong, 'en').code, 'supplement_limit')
})

test('append is rejected while a generation is active', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { manager } = makeManager({
    async generateFollowUps() {
      await gate
      return '{"questions":["Child?"]}'
    },
  })
  manager.createRequest({ sessionId: 's', mainQuestion: 'Root?', modelSelection: { provider: 'p', model: 'm' } })
  const growing = manager.grow('req-1', 'root', [], 'en')
  await Promise.resolve()
  assert.equal(manager.append('req-1', 'Added while growing', 'en').code, 'busy')
  release()
  await growing
  assert.equal(manager.append('req-1', 'Added after growing', 'en').ok, true)
})

test('submit is rejected while generation runs, but skip can still cancel it', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { manager } = makeManager({
    makeId: () => 'skip-while-grow',
    async generateFollowUps() {
      await gate
      return '{"questions":["Never installed?"]}'
    },
  })
  const request = manager.createRequest({
    sessionId: 's',
    mainQuestion: 'Root?',
    modelSelection: { provider: 'p', model: 'm' },
  })
  const growing = manager.grow('skip-while-grow', 'root', [], 'en')
  await Promise.resolve()
  assert.equal(manager.submit('skip-while-grow', [], 'en').code, 'busy')
  assert.equal(manager.pendingCount, 1)
  assert.equal(manager.skip('skip-while-grow', 'en').ok, true)
  const outcome = await request.outcome
  assert.equal(outcome.action, 'skip')
  assert.equal(manager.pendingCount, 0)
  release()
  assert.equal((await growing).code, 'stale_request')
})

test('submit flattens all answered nodes in depth-first tree order across roots', async () => {
  let rootCalls = 0
  let childCalls = 0
  const { manager } = makeManager({
    async generateFollowUps(request) {
      if (request.mode === 'root') {
        rootCalls += 1
        return rootCalls === 1
          ? '{"questions":["A?","B?"]}'
          : '{"questions":["X?"]}'
      }
      childCalls += 1
      return JSON.stringify({ questions: [`A-child-${childCalls}?`] })
    },
  })
  const request = manager.createRequest({
    sessionId: 's',
    mainQuestion: 'Original?',
    modelSelection: { provider: 'p', model: 'm' },
  })
  const firstRoot = await manager.grow('req-1', 'root', [], 'en')
  const aNode = firstRoot.followUps.find((node) => node.text === 'A?')
  const bNode = firstRoot.followUps.find((node) => node.text === 'B?')
  const aGrow = await manager.grow('req-1', aNode.id, [{ questionId: aNode.id, answer: 'A answer' }], 'en')
  const aChild = aGrow.followUps.find((node) => node.parentId === aNode.id)
  manager.append('req-1', 'Second root?', 'en')
  const secondRoot = await manager.grow('req-1', 'root-1', [], 'en')
  const xNode = secondRoot.followUps.find((node) => node.text === 'X?')

  // Deliberately send answers out of order; Host order must follow the tree.
  const submit = manager.submit('req-1', [
    { questionId: xNode.id, answer: 'X answer' },
    { questionId: bNode.id, answer: 'B answer' },
    { questionId: aChild.id, answer: 'A child answer' },
    { questionId: aNode.id, answer: 'A answer' },
    { questionId: aNode.id, answer: 'duplicate' },
  ], 'en', 'uncommitted extra')
  assert.equal(submit.code, 'invalid_request')

  const submitted = manager.submit('req-1', [
    { questionId: xNode.id, answer: 'X answer' },
    { questionId: bNode.id, answer: ' B answer ' },
    { questionId: aChild.id, answer: 'A child answer' },
    { questionId: aNode.id, answer: 'A answer' },
  ], 'en', 'uncommitted extra')
  assert.equal(submitted.ok, true)
  const outcome = await request.outcome
  assert.deepEqual(outcome.answers, [
    { id: aNode.id, question: 'A?', answer: 'A answer' },
    { id: aChild.id, question: 'A-child-1?', answer: 'A child answer' },
    { id: bNode.id, question: 'B?', answer: 'B answer' },
    { id: xNode.id, question: 'X?', answer: 'X answer' },
  ])
  assert.deepEqual(outcome.supplements, ['Second root?', 'uncommitted extra'])
  assert.equal(outcome.action, 'submit')
})

test('live skipping returns typed answers but pre-send skipping discards them; an added draft is kept', async () => {
  const { manager } = makeManager()
  const live = manager.createRequest({
    kind: 'live',
    sessionId: 's',
    mainQuestion: 'Anchor?',
    modelSelection: { provider: 'p', model: 'm' },
    questions: ['Which language?'],
  })
  const [initial] = manager.listPublic()
  assert.equal(initial.roots[0].id, 'root')
  assert.equal(initial.followUps[0].parentId, 'root')
  const skipped = manager.skip('req-1', 'en', 'saved draft', [{ questionId: initial.followUps[0].id, answer: 'Rust' }])
  assert.equal(skipped.ok, true)
  const liveOutcome = await live.outcome
  assert.equal(liveOutcome.action, 'skip')
  assert.deepEqual(liveOutcome.answers, [{ id: 'f-1', question: 'Which language?', answer: 'Rust' }])
  assert.deepEqual(liveOutcome.supplements, ['saved draft'])

  const { manager: preManager } = makeManager({ makeId: () => 'pre-1' })
  const pre = preManager.createRequest({ sessionId: 's', mainQuestion: 'Pre?', modelSelection: { provider: 'p', model: 'm' } })
  preManager.skip('pre-1', 'en', 'pre draft', [{ questionId: 'f-1', answer: 'ignored' }])
  const preOutcome = await pre.outcome
  assert.equal(preOutcome.action, 'skip')
  assert.equal('answers' in preOutcome, false)
  assert.deepEqual(preOutcome.supplements, ['pre draft'])
})

test('unanswered prompts and disappeared clients are released, and dispose releases everything', async () => {
  const { manager, advance } = makeManager({
    makeId: () => 'auto-1',
    ackTimeoutMs: 50,
    clientGraceMs: 100,
    clientPresenceWindowMs: 50,
  })
  const first = manager.createRequest({ sessionId: 's', mainQuestion: 'A?', modelSelection: { provider: 'p', model: 'm' } })
  advance(51)
  manager.tick()
  assert.equal((await first.outcome).reason, 'unacknowledged')
  assert.equal(manager.pendingCount, 0)

  manager.noteClientSeen()
  const second = manager.createRequest({ sessionId: 's', mainQuestion: 'B?', modelSelection: { provider: 'p', model: 'm' } })
  manager.ack('auto-1', 'en')
  assert.equal(manager.hasClient(), true)
  advance(110)
  assert.equal(manager.hasClient(), false)
  manager.tick()
  assert.equal((await second.outcome).reason, 'client-gone')

  const third = manager.createRequest({ sessionId: 's', mainQuestion: 'C?', modelSelection: { provider: 'p', model: 'm' } })
  manager.dispose()
  assert.equal((await third.outcome).reason, 'disposed')
  assert.equal(manager.pendingCount, 0)
})

test('every new pending request notifies the optional local reminder callback', () => {
  const seen = []
  const { manager } = makeManager({ onPending: (request) => { seen.push(request) } })
  manager.createRequest({ sessionId: 's', mainQuestion: 'First?', modelSelection: { provider: 'p', model: 'm' } })
  manager.createRequest({ sessionId: 's', mainQuestion: 'Second?', modelSelection: { provider: 'p', model: 'm' } })
  assert.deepEqual(seen.map((request) => request.mainQuestion), ['First?', 'Second?'])
})

test('paused, restored, and settled lifecycle hooks report each pending request once', async () => {
  const events = []
  const { manager } = makeManager({
    makeId: () => 'lifecycle-1',
    onPending: (request) => { events.push(['pending', request.id]) },
    onPaused: (request) => { events.push(['paused', request.id, request.paused]) },
    onRestored: (request) => { events.push(['restored', request.id, request.paused]) },
    onSettled: (request, outcome) => { events.push(['settled', request.id, outcome.action]) },
  })
  const request = manager.createRequest({
    sessionId: 'session-1',
    mainQuestion: 'Track my lifecycle?',
    modelSelection: { provider: 'p', model: 'm' },
  })
  assert.equal(manager.temporaryClose('lifecycle-1', 'keep', 'current', 'en').paused, true)
  manager.restore('lifecycle-1', 'en')
  manager.skip('lifecycle-1', 'en')
  await request.outcome
  assert.deepEqual(events, [
    ['pending', 'lifecycle-1'],
    ['paused', 'lifecycle-1', true],
    ['restored', 'lifecycle-1', false],
    ['settled', 'lifecycle-1', 'skip'],
  ])
})

test('temporary close pauses a request without timing it out, and restore resumes the same tree', async () => {
  const { manager, advance } = makeManager({
    makeId: () => 'pause-1',
    ackTimeoutMs: 50,
    clientGraceMs: 100,
    clientPresenceWindowMs: 50,
  })
  const request = manager.createRequest({
    sessionId: 'session-1',
    mainQuestion: 'Pause me?',
    modelSelection: { provider: 'p', model: 'm' },
  })
  manager.ack('pause-1', 'en')
  const paused = manager.temporaryClose('pause-1', 'keep', 'current', 'en')
  assert.equal(paused.ok, true)
  assert.equal(paused.closeAction, 'keep')
  assert.equal(paused.paused, true)
  assert.equal(manager.getPublic('pause-1').paused, true)
  const pausedRevision = manager.getPublic('pause-1').revision
  advance(10000)
  manager.tick()
  assert.equal(manager.pendingCount, 1, 'paused requests are not auto-skipped')
  assert.equal(manager.getPublic('pause-1').paused, true)

  const restored = manager.restore('pause-1', 'en')
  assert.equal(restored.ok, true)
  assert.equal(restored.paused, false)
  assert.ok(restored.revision > pausedRevision)
  manager.skip('pause-1', 'en')
  const outcome = await request.outcome
  assert.equal(outcome.action, 'skip')
})

test('temporary close can discard or abort the waiting request', async () => {
  const { manager } = makeManager({ makeId: () => 'close-1' })
  const discardRequest = manager.createRequest({
    sessionId: 'session-1',
    mainQuestion: 'Discard?',
    modelSelection: { provider: 'p', model: 'm' },
  })
  const discarded = manager.temporaryClose('close-1', 'discard', 'session', 'en')
  assert.equal(discarded.ok, true)
  assert.equal(discarded.closeAction, 'discard')
  assert.equal(discarded.scope, 'session')
  const discardOutcome = await discardRequest.outcome
  assert.equal(discardOutcome.action, 'skip')
  assert.equal(discardOutcome.temporaryClose, true)
  assert.equal(discardOutcome.scope, 'session')
  assert.equal('answers' in discardOutcome, false)

  const { manager: abortManager } = makeManager({ makeId: () => 'close-2' })
  const abortRequest = abortManager.createRequest({
    sessionId: 'session-1',
    mainQuestion: 'Abort?',
    modelSelection: { provider: 'p', model: 'm' },
  })
  const aborted = abortManager.temporaryClose('close-2', 'abort', 'current', 'en')
  assert.equal(aborted.ok, true)
  assert.equal(aborted.closeAction, 'abort')
  const abortOutcome = await abortRequest.outcome
  assert.equal(abortOutcome.action, 'abort')
  assert.equal(abortOutcome.temporaryClose, true)
  assert.equal(abortManager.pendingCount, 0)
})
