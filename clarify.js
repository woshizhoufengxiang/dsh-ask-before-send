/**
 * Host-side state for Ask before send.
 *
 * A pending request is a small forest of questions:
 * - roots are the user's original question and any in-popup "append as a new
 *   root question" additions;
 * - each generated follow-up is a node under its parent; a node has no answer
 *   until the user fills it in and clicks "完成";
 * - clicking a node's arrow asks the model for new children. If the node
 *   already had children, the whole old subtree is replaced atomically.
 *
 * There is no depth or total-question limit. Only one node may generate at a
 * time, and the children of one node are capped by maxFollowUps (default 3).
 */

import { randomUUID } from 'node:crypto'

export const DEFAULT_CONFIG = Object.freeze({
  maxFollowUps: 3,
  followUpTimeoutMs: 30000,
})

export const TEMPORARY_CLOSE_ACTIONS = Object.freeze(['discard', 'keep', 'abort'])
export const DEFAULT_QUESTIONING_CONFIG = Object.freeze({
  questionPopupsEnabled: true,
  temporaryCloseAction: 'discard',
})

export const CLIENT_PRESENCE_WINDOW_MS = 10000
export const CLIENT_GRACE_MS = 120000
export const ACK_TIMEOUT_MS = 8000
export const MAX_REQUEST_BYTES = 2 * 1024 * 1024
export const MAX_MAIN_QUESTION_CHARS = 20000
export const MAX_ANSWER_CHARS = 4000
export const MAX_FOLLOWUP_QUESTION_CHARS = 300
export const MAX_CONTEXT_CHARS = 3500
export const MAX_SUPPLEMENTS = 8
export const MAX_SUPPLEMENT_CHARS = 4000
export const MAX_SUPPLEMENTS_TOTAL_CHARS = 12000

function clampInteger(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/**
 * Schemastery `.volatile()` fields arrive as `{ get() }` references. Direct
 * callers (tests, simple hosts) may still pass plain numbers, so unwrap both.
 */
export function configValue(value) {
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

export function resolveClarifyConfig(source) {
  const input = source && typeof source === 'object' && !Array.isArray(source) ? source : {}
  return {
    maxFollowUps: clampInteger(configValue(input.maxFollowUps), 1, 5, DEFAULT_CONFIG.maxFollowUps),
    followUpTimeoutMs: clampInteger(configValue(input.followUpTimeoutMs), 3000, 60000, DEFAULT_CONFIG.followUpTimeoutMs),
  }
}

/** Read the two live switches added for the "temporarily close questions" flow. */
export function resolveQuestioningConfig(source) {
  const input = source && typeof source === 'object' && !Array.isArray(source) ? source : {}
  const enabled = configValue(input.questionPopupsEnabled)
  const action = configValue(input.temporaryCloseAction)
  return {
    // Only an explicit false disables popups. Missing or malformed values fall
    // back to the enabled default so a bad profile value cannot silently stop
    // every question popup.
    questionPopupsEnabled: enabled !== false,
    temporaryCloseAction: TEMPORARY_CLOSE_ACTIONS.includes(action) ? action : DEFAULT_QUESTIONING_CONFIG.temporaryCloseAction,
  }
}

export function clipText(value, maxLength) {
  const text = typeof value === 'string' ? value : ''
  if (!Number.isFinite(maxLength) || maxLength <= 0 || text.length <= maxLength) return text
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`
}

export function cleanQuestion(value) {
  return clipText(String(value ?? '').replace(/\s+/g, ' ').trim(), MAX_FOLLOWUP_QUESTION_CHARS)
}

export function localeKind(value) {
  return typeof value === 'string' && value.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

/** Extract the text blocks of a user message, preserving its own line breaks. */
export function extractQuestionText(message) {
  if (!message || typeof message !== 'object') return ''
  if (typeof message.content === 'string') return message.content.trim()
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n\n')
    .trim()
}

/**
 * Only ordinary human prompts submitted through the Session RPC enter the
 * pre-send flow. Requiring `rpcId` excludes synthetic user-role messages
 * created by commands such as /plan and /goal, which carry
 * `source.kind: 'user'` without a browser request identity.
 */
export function isUserQuestionMessage(message) {
  return Boolean(message)
    && message.role === 'user'
    && message.source
    && message.source.kind === 'user'
    && typeof message.source.rpcId === 'string'
    && message.source.rpcId.length > 0
    && extractQuestionText(message).length > 0
}

export function sanitizeModelSelection(selection) {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) return null
  if (typeof selection.provider !== 'string' || !selection.provider.trim()) return null
  if (typeof selection.model !== 'string' || !selection.model.trim()) return null
  return {
    provider: selection.provider.trim(),
    model: selection.model.trim(),
    ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort
      ? { reasoningEffort: selection.reasoningEffort }
      : {}),
  }
}

/**
 * Parse the model's follow-up output. Accepts a JSON object with a `questions`
 * array, a bare array, or strings wrapped in a Markdown fence. Object forms
 * are tolerated for resilience.
 *
 * @param {unknown} raw - model text or an already parsed value.
 * @param {number} maxFollowUps - per-generation cap (1-5).
 * @param {{allowEmpty?: boolean, startIndex?: number, existingQuestions?: unknown[]}} [options]
 */
export function normalizeFollowUps(raw, maxFollowUps, options = {}) {
  const limit = clampInteger(maxFollowUps, 1, 5, DEFAULT_CONFIG.maxFollowUps)
  const allowEmpty = options.allowEmpty === true
  const startIndex = Number.isSafeInteger(options.startIndex) && options.startIndex > 0
    ? options.startIndex
    : 0
  let parsed = raw
  if (typeof raw === 'string') {
    let text = raw.trim()
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)
    if (fence) text = fence[1].trim()
    try {
      parsed = JSON.parse(text)
    } catch {
      const objectStart = text.indexOf('{')
      const objectEnd = text.lastIndexOf('}')
      if (objectStart >= 0 && objectEnd > objectStart) {
        try {
          parsed = JSON.parse(text.slice(objectStart, objectEnd + 1))
        } catch {
          parsed = null
        }
      }
      if (parsed === null) {
        const arrayStart = text.indexOf('[')
        const arrayEnd = text.lastIndexOf(']')
        if (arrayStart >= 0 && arrayEnd > arrayStart) {
          try {
            parsed = JSON.parse(text.slice(arrayStart, arrayEnd + 1))
          } catch {
            parsed = null
          }
        }
      }
    }
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray(parsed.questions)
      ? parsed.questions
      : null
  if (!list) throw new Error('The model returned no follow-up questions.')

  const seen = new Set()
  if (Array.isArray(options.existingQuestions)) {
    for (const item of options.existingQuestions) {
      const text = typeof item === 'string'
        ? item
        : item && typeof item === 'object'
          ? (typeof item.text === 'string' ? item.text : typeof item.question === 'string' ? item.question : '')
          : ''
      const cleaned = cleanQuestion(text)
      if (cleaned) seen.add(cleaned.toLowerCase())
    }
  }
  const questions = []
  for (const item of list) {
    const text = typeof item === 'string'
      ? item
      : item && typeof item === 'object'
        ? (typeof item.question === 'string' ? item.question : typeof item.text === 'string' ? item.text : '')
        : ''
    const cleaned = cleanQuestion(text)
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    questions.push({ id: `f-${startIndex + questions.length + 1}`, text: cleaned })
    if (questions.length >= limit) break
  }
  if (questions.length === 0 && !allowEmpty) {
    throw new Error('The model returned no usable follow-up questions.')
  }
  return questions
}

/** Build the text appended to the user's message for the model and the log. */
export function buildClarificationBlock(answers, locale) {
  if (!Array.isArray(answers) || answers.length === 0) return ''
  const zh = localeKind(locale) === 'zh'
  const header = zh
    ? '我在发送前补充回答了以下追问：'
    : 'I answered these follow-up questions before sending:'
  const footer = zh
    ? '回答我的原问题时，请把这些信息一并考虑。'
    : 'Please use these answers when responding to my original question.'
  const lines = answers.map((item, index) => zh
    ? `${index + 1}. 问：${item.question}\n   答：${item.answer}`
    : `${index + 1}. Q: ${item.question}\n   A: ${item.answer}`)
  return `\n\n---\n${header}\n\n${lines.join('\n\n')}\n\n${footer}`
}

/** Build the block for text the user added inside the popup before sending. */
export function buildSupplementsBlock(supplements, locale) {
  if (!Array.isArray(supplements)) return ''
  const texts = supplements
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim())
  if (texts.length === 0) return ''
  const zh = localeKind(locale) === 'zh'
  const header = zh
    ? '我在发送前补充了以下内容：'
    : 'I added the following context before sending:'
  const footer = zh
    ? '回答我的原问题时，请把这些补充内容一并考虑。'
    : 'Please use this additional context when responding to my original question.'
  return `\n\n---\n${header}\n\n${texts.join('\n\n')}\n\n${footer}`
}

export function appendClarificationToMessage(message, answers, locale) {
  const block = buildClarificationBlock(answers, locale)
  if (!block) return message
  const content = Array.isArray(message.content) ? message.content : []
  return { ...message, content: [...content, { type: 'text', text: block }] }
}

/**
 * Append the user's added context first, then answered follow-ups. The answers
 * are already flattened in tree order by the manager.
 */
export function appendUserClarificationsToMessage(message, outcome) {
  if (!outcome || typeof outcome !== 'object') return message
  let next = message
  const supplementsBlock = buildSupplementsBlock(outcome.supplements, outcome.locale)
  if (supplementsBlock) {
    const content = Array.isArray(next.content) ? next.content : []
    next = { ...next, content: [...content, { type: 'text', text: supplementsBlock }] }
  }
  const clarificationBlock = buildClarificationBlock(outcome.answers, outcome.locale)
  if (clarificationBlock) {
    const content = Array.isArray(next.content) ? next.content : []
    next = { ...next, content: [...content, { type: 'text', text: clarificationBlock }] }
  }
  return next
}

function staleRequest() {
  return { ok: false, code: 'stale_request', message: 'This question is no longer pending.' }
}

function invalidRequest(message) {
  return { ok: false, code: 'invalid_request', message }
}

function busyRequest() {
  return { ok: false, code: 'busy', message: 'A follow-up question is still being generated.' }
}

function supplementLimitRequest(message) {
  return { ok: false, code: 'supplement_limit', message }
}

function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Create the in-memory pending-request registry.
 *
 * @param {object} options - injected dependencies and tunables (tests use
 *   fake clocks, IDs, and generators).
 */
export function createClarifyManager(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  const makeId = typeof options.makeId === 'function' ? options.makeId : () => randomUUID()
  const generateFollowUps = typeof options.generateFollowUps === 'function'
    ? options.generateFollowUps
    : async () => { throw codedError('model_unavailable', 'No model service is available.') }
  const logger = options.logger
  const onPending = typeof options.onPending === 'function' ? options.onPending : null
  const onSettled = typeof options.onSettled === 'function' ? options.onSettled : null
  const onPaused = typeof options.onPaused === 'function' ? options.onPaused : null
  const onRestored = typeof options.onRestored === 'function' ? options.onRestored : null
  const baseMaxFollowUps = clampInteger(configValue(options.maxFollowUps), 1, 5, DEFAULT_CONFIG.maxFollowUps)
  const baseFollowUpTimeoutMs = clampInteger(
    configValue(options.followUpTimeoutMs), 1, 60000, DEFAULT_CONFIG.followUpTimeoutMs,
  )
  const getRuntimeConfig = typeof options.getRuntimeConfig === 'function' ? options.getRuntimeConfig : null
  function currentRuntimeConfig() {
    if (!getRuntimeConfig) return { maxFollowUps: baseMaxFollowUps, followUpTimeoutMs: baseFollowUpTimeoutMs }
    let live = null
    try {
      live = getRuntimeConfig()
    } catch {
      live = null
    }
    return {
      maxFollowUps: clampInteger(configValue(live?.maxFollowUps), 1, 5, baseMaxFollowUps),
      followUpTimeoutMs: clampInteger(configValue(live?.followUpTimeoutMs), 1, 60000, baseFollowUpTimeoutMs),
    }
  }
  const clientPresenceWindowMs = clampInteger(options.clientPresenceWindowMs, 1, 600000, CLIENT_PRESENCE_WINDOW_MS)
  const clientGraceMs = clampInteger(options.clientGraceMs, 1, 3600000, CLIENT_GRACE_MS)
  const ackTimeoutMs = clampInteger(options.ackTimeoutMs, 1, 300000, ACK_TIMEOUT_MS)
  const timerIntervalMs = clampInteger(options.timerIntervalMs, 1, 60000, 1000)
  const autoTimers = options.autoTimers !== false

  const pending = new Map()
  let lastClientSeenAt = 0
  let timer = null
  let disposed = false

  function noteClientSeen() {
    lastClientSeenAt = now()
  }

  function hasClient() {
    return !disposed
      && lastClientSeenAt > 0
      && now() - lastClientSeenAt <= clientPresenceWindowMs
  }

  function warn(message, error) {
    if (!logger || typeof logger.warn !== 'function') return
    const detail = error instanceof Error ? error.message : error === undefined ? '' : String(error)
    logger.warn(detail ? `ask-before-send: ${message}: ${detail}` : `ask-before-send: ${message}`)
  }

  // Lifecycle observers are optional and must never break the question flow.
  function runLifecycleHook(hook, label, ...args) {
    if (!hook) return
    try {
      const result = hook(...args)
      if (result && typeof result.catch === 'function') {
        result.catch((error) => warn(`${label} failed`, error))
      }
    } catch (error) {
      warn(`${label} failed`, error)
    }
  }

  function stopTimer() {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  function ensureTimer() {
    if (!autoTimers || disposed || timer !== null || pending.size === 0) return
    timer = setInterval(() => { tick() }, timerIntervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  function setLocale(entry, locale) {
    if (locale !== undefined) entry.locale = localeKind(locale)
    return entry.locale
  }

  function findRoot(entry, rootId) {
    return entry.roots.find((root) => root.id === rootId) ?? null
  }

  function findNode(entry, nodeId) {
    return entry.followUps.find((node) => node.id === nodeId) ?? null
  }

  function childrenOf(entry, parentId) {
    return entry.followUps.filter((node) => node.parentId === parentId)
  }

  function orderedNodes(entry) {
    const byParent = new Map()
    for (const node of entry.followUps) {
      const list = byParent.get(node.parentId)
      if (list) list.push(node)
      else byParent.set(node.parentId, [node])
    }
    const ordered = []
    const visit = (parentId) => {
      for (const node of byParent.get(parentId) ?? []) {
        ordered.push(node)
        visit(node.id)
      }
    }
    for (const root of entry.roots) visit(root.id)
    return ordered
  }

  function nextNodeId(entry) {
    return `f-${entry.nextNodeNumber++}`
  }

  function addNode(entry, parentId, text) {
    const node = { id: nextNodeId(entry), parentId, text }
    entry.followUps.push(node)
    return node
  }

  function removeDescendants(entry, parentId) {
    const remove = new Set()
    const pendingIds = [parentId]
    while (pendingIds.length > 0) {
      const current = pendingIds.pop()
      for (const node of entry.followUps) {
        if (node.parentId !== current || remove.has(node.id)) continue
        remove.add(node.id)
        pendingIds.push(node.id)
      }
    }
    entry.followUps = entry.followUps.filter((node) => !remove.has(node.id))
  }

  function branchInfo(entry, node) {
    const ancestors = []
    let current = node
    let root = null
    while (current) {
      const parentRoot = findRoot(entry, current.parentId)
      if (parentRoot) {
        root = parentRoot
        break
      }
      const parentNode = findNode(entry, current.parentId)
      if (!parentNode) break
      ancestors.unshift(parentNode)
      current = parentNode
    }
    return { root, ancestors }
  }

  function checkSupplement(entry, raw, { required = false } = {}) {
    if (raw === undefined || raw === null) {
      return required ? invalidRequest('text is required.') : { ok: true, text: '', duplicate: false }
    }
    if (typeof raw !== 'string') return invalidRequest('text must be a string.')
    const text = raw.trim()
    if (!text) return required ? invalidRequest('text is required.') : { ok: true, text: '', duplicate: false }
    if (entry.supplements.includes(text)) return { ok: true, text, duplicate: true }
    if (text.length > MAX_SUPPLEMENT_CHARS) return supplementLimitRequest('The added text is too long.')
    if (entry.supplements.length >= MAX_SUPPLEMENTS) return supplementLimitRequest('Too many added texts.')
    const total = entry.supplements.reduce((sum, item) => sum + item.length, 0) + text.length
    if (total > MAX_SUPPLEMENTS_TOTAL_CHARS) return supplementLimitRequest('The added text is too long in total.')
    return { ok: true, text, duplicate: false }
  }

  /** Lenient answer map for growth context; strict validation happens on submit. */
  function buildAnswerMap(entry, rawAnswers) {
    const map = new Map()
    if (!Array.isArray(rawAnswers)) return map
    const known = new Set(entry.followUps.map((node) => node.id))
    for (const item of rawAnswers) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      if (typeof item.questionId !== 'string' || typeof item.answer !== 'string') continue
      if (!known.has(item.questionId)) continue
      const answer = item.answer.trim()
      if (answer) map.set(item.questionId, clipText(answer, MAX_ANSWER_CHARS))
    }
    return map
  }

  function parseAnswerInput(entry, rawAnswers) {
    if (rawAnswers !== undefined && !Array.isArray(rawAnswers)) {
      return { ok: false, error: invalidRequest('answers must be an array.') }
    }
    const nodes = orderedNodes(entry)
    const input = rawAnswers ?? []
    if (input.length > nodes.length) {
      return { ok: false, error: invalidRequest('Too many answers.') }
    }
    const byQuestion = new Map()
    for (const item of input) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, error: invalidRequest('Invalid answer item.') }
      }
      if (typeof item.questionId !== 'string' || typeof item.answer !== 'string') {
        return { ok: false, error: invalidRequest('Each answer needs questionId and answer strings.') }
      }
      if (byQuestion.has(item.questionId)) {
        return { ok: false, error: invalidRequest('A question was answered twice.') }
      }
      byQuestion.set(item.questionId, item.answer)
    }
    const known = new Set(nodes.map((node) => node.id))
    for (const questionId of byQuestion.keys()) {
      if (!known.has(questionId)) {
        return { ok: false, error: invalidRequest('Unknown follow-up question.') }
      }
    }
    const answers = []
    for (const node of nodes) {
      const answer = byQuestion.get(node.id)
      if (typeof answer !== 'string') continue
      const trimmed = answer.trim()
      if (!trimmed) continue
      if (trimmed.length > MAX_ANSWER_CHARS) {
        return { ok: false, error: invalidRequest('An answer is too long.') }
      }
      answers.push({ id: node.id, question: node.text, answer: trimmed })
    }
    return { ok: true, answers }
  }

  function publicRequest(entry) {
    return {
      id: entry.id,
      sessionId: entry.sessionId,
      kind: entry.kind,
      mainQuestion: entry.mainQuestion,
      createdAt: entry.createdAt,
      roots: entry.roots.map((root) => ({ id: root.id, text: root.text })),
      followUps: entry.followUps.map((node) => ({
        id: node.id,
        parentId: node.parentId,
        text: node.text,
      })),
      supplements: [...entry.supplements],
      paused: entry.paused === true,
      revision: entry.revision,
      generatingParentId: entry.generation ? entry.generation.parentId : null,
      generationError: entry.generationError ? { ...entry.generationError } : null,
    }
  }

  function snapshot(entry) {
    return { ok: true, ...publicRequest(entry) }
  }

  function settle(entry, outcome) {
    if (entry.settled) return false
    entry.settled = true
    pending.delete(entry.id)
    try {
      entry.generation?.controller?.abort()
    } catch {
      // The generation's own rejection handling ignores a late abort.
    }
    const finalOutcome = outcome.action === 'submit' || outcome.action === 'skip'
      ? {
          ...outcome,
          supplements: [...entry.supplements],
          locale: outcome.locale ?? entry.locale ?? 'en',
        }
      : outcome
    runLifecycleHook(onSettled, 'settled hook', publicRequest(entry), finalOutcome)
    entry.resolve(finalOutcome)
    if (pending.size === 0) stopTimer()
    return true
  }

  function createRequest(input) {
    if (disposed) return null
    const id = makeId()
    const kind = input.kind === 'live' ? 'live' : 'pre-send'
    const mainQuestion = clipText(typeof input.mainQuestion === 'string' ? input.mainQuestion : '', MAX_MAIN_QUESTION_CHARS)
    const entry = {
      id,
      kind,
      sessionId: typeof input.sessionId === 'string' ? input.sessionId : 'unknown',
      mainQuestion,
      context: clipText(typeof input.context === 'string' ? input.context : '', MAX_CONTEXT_CHARS),
      modelSelection: sanitizeModelSelection(input.modelSelection),
      createdAt: now(),
      acknowledgedAt: null,
      locale: input.locale !== undefined ? localeKind(input.locale) : 'en',
      roots: [{ id: 'root', text: mainQuestion }],
      followUps: [],
      supplements: [],
      nextNodeNumber: 1,
      nextRootNumber: 1,
      generation: null,
      generationError: null,
      paused: false,
      revision: 1,
      settled: false,
      resolve: null,
    }

    // Live tool questions are children of the task anchor root. Pre-send and
    // appended roots start with no children; their arrows generate them.
    if (Array.isArray(input.questions)) {
      const seen = new Set()
      const maxFollowUps = currentRuntimeConfig().maxFollowUps
      for (const item of input.questions) {
        if (entry.followUps.length >= maxFollowUps) break
        const text = cleanQuestion(item)
        if (!text) continue
        const key = text.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        addNode(entry, 'root', text)
      }
    }

    const outcome = new Promise((resolve) => { entry.resolve = resolve })
    pending.set(id, entry)
    if (onPending) {
      try {
        const result = onPending(publicRequest(entry))
        if (result && typeof result.catch === 'function') {
          result.catch((error) => warn('pending notification failed', error))
        }
      } catch (error) {
        warn('pending notification failed', error)
      }
    }
    ensureTimer()
    return { id, outcome }
  }

  function ack(id, locale) {
    const entry = pending.get(id)
    if (!entry) return staleRequest()
    setLocale(entry, locale)
    if (entry.acknowledgedAt === null) entry.acknowledgedAt = now()
    return { ok: true }
  }

  function listPublic() {
    return [...pending.values()].map(publicRequest)
  }

  /**
   * Add appended content as a new root question. It deliberately does not call
   * the model; the user later clicks that root's arrow to generate children.
   */
  // 追加内容只作为新的根问题，不会立即触发 AI 生成。
  function append(id, rawText, locale) {
    const entry = pending.get(id)
    if (!entry) return staleRequest()
    setLocale(entry, locale)
    if (entry.acknowledgedAt === null) entry.acknowledgedAt = now()
    if (entry.generation) return busyRequest()
    const checked = checkSupplement(entry, rawText, { required: true })
    if (!checked.ok) return checked
    if (checked.duplicate) {
      return { ...snapshot(entry), duplicate: true, rootId: null }
    }
    const rootId = `root-${entry.nextRootNumber++}`
    entry.supplements.push(checked.text)
    entry.roots.push({ id: rootId, text: checked.text })
    entry.revision += 1
    return { ...snapshot(entry), duplicate: false, rootId }
  }

  /**
   * Generate children for a root or an answered follow-up node. Child
   * generation replaces the node's existing subtree only after the model
   * returns successfully; a failure leaves the old branch untouched.
   */
  // root 生成第一层问题；其它节点根据问题+答案生成下一层并替换旧分支。
  async function grow(id, parentId, rawAnswers, locale) {
    const entry = pending.get(id)
    if (!entry) return staleRequest()
    setLocale(entry, locale)
    if (entry.acknowledgedAt === null) entry.acknowledgedAt = now()
    if (entry.generation) return busyRequest()
    if (typeof parentId !== 'string' || !parentId) return invalidRequest('parentId is required.')

    const root = findRoot(entry, parentId)
    const node = root ? null : findNode(entry, parentId)
    if (!root && !node) return invalidRequest('Unknown parent question.')

    let mode = 'root'
    let rootText = root ? root.text : ''
    let parentQuestion = ''
    let parentAnswer = ''
    let branchAnswers = []
    let existingQuestions = []
    if (root) {
      if (childrenOf(entry, root.id).length > 0) {
        return invalidRequest('This root already has child questions.')
      }
      parentQuestion = root.text
    } else {
      mode = 'child'
      const answers = buildAnswerMap(entry, rawAnswers)
      parentAnswer = answers.get(node.id) ?? ''
      if (!parentAnswer) return invalidRequest('Answer this question before generating follow-up questions.')
      const info = branchInfo(entry, node)
      if (!info.root) return invalidRequest('The parent question is detached from its root.')
      rootText = info.root.text
      parentQuestion = node.text
      branchAnswers = info.ancestors.map((ancestor) => ({
        question: ancestor.text,
        answer: answers.get(ancestor.id) ?? '',
      }))
      existingQuestions = [...info.ancestors.map((ancestor) => ancestor.text), node.text]
    }

    // Capture one consistent config snapshot for this generation. A settings
    // change while requests are pending applies to the next generation.
    const runtimeConfig = currentRuntimeConfig()
    const controller = new AbortController()
    const generation = { parentId, mode, controller }
    entry.generation = generation
    entry.generationError = null
    entry.revision += 1
    let timeout
    let timeoutReject
    const timeoutPromise = new Promise((_, reject) => {
      timeoutReject = reject
      timeout = setTimeout(() => {
        const error = codedError('grow_failed', 'Follow-up generation timed out.')
        controller.abort(error)
        timeoutReject(error)
      }, runtimeConfig.followUpTimeoutMs)
      if (typeof timeout.unref === 'function') timeout.unref()
    })

    try {
      const raw = await Promise.race([
        Promise.resolve().then(() => generateFollowUps({
          mode,
          rootText,
          parentQuestion,
          parentAnswer,
          branchAnswers,
          existingQuestions,
          context: entry.context,
          modelSelection: entry.modelSelection,
          maxFollowUps: runtimeConfig.maxFollowUps,
          sessionId: entry.sessionId,
          signal: controller.signal,
        })),
        timeoutPromise,
      ])
      if (entry.settled || pending.get(entry.id) !== entry) return staleRequest()
      const questions = normalizeFollowUps(raw, runtimeConfig.maxFollowUps, {
        allowEmpty: false,
        existingQuestions,
      })
      if (mode === 'root') {
        // The root may only gain children once. This also protects against a
        // client that still sends grow for a root with existing children.
        if (childrenOf(entry, root.id).length > 0) {
          throw codedError('grow_failed', 'This root already has child questions.')
        }
      } else {
        removeDescendants(entry, parentId)
      }
      const created = questions.map((question) => addNode(entry, parentId, question.text))
      entry.generation = null
      entry.generationError = null
      entry.revision += 1
      return { ...snapshot(entry), parentId, count: created.length }
    } catch (error) {
      if (entry.settled || pending.get(entry.id) !== entry) return staleRequest()
      const code = error && error.code === 'model_unavailable' ? 'model_unavailable' : 'grow_failed'
      entry.generation = null
      entry.generationError = { parentId, code }
      entry.revision += 1
      if (code !== 'model_unavailable') warn('could not generate child questions', error)
      return {
        ok: false,
        code,
        message: code === 'model_unavailable'
          ? 'No model is available for follow-up questions.'
          : 'Could not generate child questions.',
      }
    } finally {
      clearTimeout(timeout)
      if (entry.generation === generation) entry.generation = null
    }
  }

  function submit(id, rawAnswers, locale, supplement) {
    const entry = pending.get(id)
    if (!entry) return staleRequest()
    setLocale(entry, locale)
    if (entry.acknowledgedAt === null) entry.acknowledgedAt = now()
    // Submitting while a branch is being generated would abort that generation
    // and lose the new subtree. A stale second tab can still try; reject it
    // here so only the enabled-button client can submit. Closing/skipping stays
    // available to the user while generation runs.
    if (entry.generation) return busyRequest()
    const supplementChecked = checkSupplement(entry, supplement)
    if (!supplementChecked.ok) return supplementChecked
    const answerCheck = parseAnswerInput(entry, rawAnswers)
    if (!answerCheck.ok) return answerCheck.error
    if (supplementChecked.text && !supplementChecked.duplicate) {
      entry.supplements.push(supplementChecked.text)
    }
    settle(entry, { action: 'submit', answers: answerCheck.answers, locale: entry.locale })
    return { ok: true, sentAnswers: answerCheck.answers.length }
  }

  function skip(id, locale, supplement, rawAnswers) {
    const entry = pending.get(id)
    if (!entry) return staleRequest()
    setLocale(entry, locale)
    if (entry.acknowledgedAt === null) entry.acknowledgedAt = now()
    const supplementChecked = checkSupplement(entry, supplement)
    if (!supplementChecked.ok) return supplementChecked
    // Pre-send closing sends no answers. Live closing keeps typed answers so
    // the running agent can continue with what the user already wrote.
    const includeAnswers = entry.kind === 'live' && rawAnswers !== undefined
    let answers = []
    if (includeAnswers) {
      const answerCheck = parseAnswerInput(entry, rawAnswers)
      if (!answerCheck.ok) return answerCheck.error
      answers = answerCheck.answers
    }
    if (supplementChecked.text && !supplementChecked.duplicate) {
      entry.supplements.push(supplementChecked.text)
    }
    settle(entry, { action: 'skip', ...(includeAnswers ? { answers } : {}) })
    return { ok: true }
  }

  function getPublic(id) {
    const entry = pending.get(id)
    return entry ? publicRequest(entry) : null
  }

  /**
   * Handle the popup's "temporarily close" action:
   * - keep: pause this request without resolving it; the browser hides it and
   *   offers Restore.
   * - discard: close the current question and let the waiting flow continue.
   * - abort: close it and let the listeners cancel the current step/tool call.
   */
  function temporaryClose(id, action, scope, locale) {
    const entry = pending.get(id)
    if (!entry) return staleRequest()
    setLocale(entry, locale)
    if (entry.acknowledgedAt === null) entry.acknowledgedAt = now()
    if (entry.generation) return busyRequest()
    if (!TEMPORARY_CLOSE_ACTIONS.includes(action)) return invalidRequest('Invalid temporary-close action.')
    if (entry.paused) return invalidRequest('This question is already paused. Restore it first.')
    if (action === 'keep') {
      entry.paused = true
      entry.revision += 1
      runLifecycleHook(onPaused, 'paused hook', publicRequest(entry))
      return { ...snapshot(entry), closeAction: 'keep', scope }
    }
    if (action === 'abort') {
      settle(entry, { action: 'abort', temporaryClose: true, scope, locale: entry.locale })
      return { ok: true, closeAction: 'abort', scope }
    }
    settle(entry, { action: 'skip', temporaryClose: true, scope, locale: entry.locale })
    return { ok: true, closeAction: 'discard', scope }
  }

  function restore(id, locale) {
    const entry = pending.get(id)
    if (!entry) return staleRequest()
    setLocale(entry, locale)
    if (entry.acknowledgedAt === null) entry.acknowledgedAt = now()
    let restored = false
    if (entry.paused) {
      entry.paused = false
      entry.revision += 1
      restored = true
    }
    if (restored) runLifecycleHook(onRestored, 'restored hook', publicRequest(entry))
    return snapshot(entry)
  }

  function tick() {
    if (disposed) return
    const at = now()
    for (const entry of [...pending.values()]) {
      if (entry.paused) continue
      if (entry.acknowledgedAt === null && at - entry.createdAt > ackTimeoutMs) {
        settle(entry, { action: 'skip', reason: 'unacknowledged', locale: entry.locale })
        continue
      }
      if (lastClientSeenAt === 0 || at - lastClientSeenAt > clientGraceMs) {
        settle(entry, { action: 'skip', reason: 'client-gone', locale: entry.locale })
      }
    }
    if (pending.size === 0) stopTimer()
  }

  function dispose() {
    if (disposed) return
    disposed = true
    stopTimer()
    for (const entry of [...pending.values()]) {
      settle(entry, { action: 'skip', reason: 'disposed', locale: entry.locale })
    }
  }

  return {
    createRequest,
    ack,
    listPublic,
    append,
    grow,
    getPublic,
    temporaryClose,
    restore,
    submit,
    skip,
    tick,
    noteClientSeen,
    hasClient,
    dispose,
    get pendingCount() { return pending.size },
    get maxFollowUps() { return currentRuntimeConfig().maxFollowUps },
  }
}
