import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { isInside, resolveInWorkspace, toPosix } from './lib/paths.js'
import { createDeadline } from './lib/deadline.js'
import { readStore, writeStore, mutateStore, upsertDoc, listBackups, restoreLatestBackup, emptyTranslationStats } from './lib/store.js'
import { recordSent } from './lib/sent.js'
import { blockHash } from './lib/block-hash.js'
import { translateCacheKey, translationMeta, evictTranslationCache, TRANSLATE_PROMPT_VERSION } from './lib/translation-cache.js'
import { activeGlossary, glossaryHash, matchGlossary, normalizeGlossary, normalizeGlossaryTerm } from './lib/glossary.js'
import { buildJudgePrompt, parseJudgeReply } from './lib/judge.js'
import {
  buildTranslatePrompt,
  detectLanguage,
  parseTranslationReply,
  TRANSLATE_LANGUAGES,
  TRANSLATE_SOURCES,
} from './lib/translate.js'
import { docFingerprint } from './lib/fingerprint.js'
import { buildExplainPrompt, buildQuickExplainPrompt, parseExplanation, buildContextPrompt, parseContextNote, buildAskPrompt } from './lib/explain.js'
import { buildExtractPrompt, parseLatex } from './lib/extract.js'
import { sectionHash, buildSectionPrompt, buildOverviewPrompt, buildPartPrompt, parseSectionReply, parseOverviewReply, parsePartReply } from './lib/guide.js'
import {
  buildReaderContextPayload,
  buildReaderReadPayload,
  buildReadingReport,
  MAX_SESSION_ID_CHARS,
  pickReaderTarget,
  readReadingContext,
  sameReaderPosition,
  writeReadingSession,
} from './lib/reader-context.js'

export const inject = ['webServer', 'sessionPersistence', 'llm', 'agentDefaultModel', 'workingDirectory', 'tools']

const ROOT = '/dsh-reader-live'
const inflightExplains = new Map()
const isRecordObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const ASSET_DIR = fileURLToPath(new URL('./assets/', import.meta.url))
const MAX_FILE_BYTES = 200 * 1024 * 1024
const MAX_BODY_BYTES = 20 * 1024 * 1024

const MIME = {
  '.pdf': 'application/pdf',
  '.epub': 'application/epub+zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function httpError(status, message) {
  const error = new Error(message)
  error.status = status
  return error
}

const IGNORED_ENTRY = /^(~\$.*|desktop\.ini|Thumbs\.db|\$RECYCLE\.BIN|System Volume Information)$/i
const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** Map a fs error to a small JSON contract without leaking absolute paths. */
function fileError(error) {
  const code = error && error.code
  if (code === 'ENOENT') return { status: 404, error: 'file not found' }
  if (code === 'EACCES' || code === 'EPERM') return { status: 403, error: 'permission denied' }
  if (code === 'EBUSY' || code === 'ETXTBSY') return { status: 423, error: 'file busy' }
  return null
}

function normalizeTerm(term) {
  return String(term || '').trim().toLowerCase()
}

/**
 * 概念只属于它被解释时的那份文档：同一个词在别的书里可能完全是另一回事。
 * 用工作区相对路径定作用域（文件内容变了路径不变），`docKey` 只是内容指纹。
 * @param {unknown} value
 */
function docPathOf(value) {
  return typeof value === 'string' ? value.replace(/\\/g, '/').trim() : ''
}

function conceptDocPath(concept) {
  return concept && typeof concept === 'object' ? docPathOf(concept.docPath) : ''
}

/**
 * 解释请求的作用域：优先用客户端给的本文件路径，其次用 docKey 反查文档路径。
 * @param {object} store
 * @param {object} body
 */
function explainScope(store, body) {
  const explicit = docPathOf(body && body.docPath)
  if (explicit) return explicit
  const key = body && typeof body.docKey === 'string' ? body.docKey : ''
  const doc = key && store.docs ? store.docs[key] : null
  return doc && typeof doc.path === 'string' ? docPathOf(doc.path) : ''
}

function normalizeOccurrence(store, input) {
  if (!input || typeof input !== 'object') throw httpError(400, 'invalid occurrence')
  const docKey = typeof input.docKey === 'string' ? input.docKey : ''
  if (!docKey) throw httpError(400, 'invalid docKey')
  if (!store.docs || !store.docs[docKey]) throw httpError(400, 'unknown docKey')
  return {
    docKey,
    chapter: Number.isFinite(input.chapter) ? input.chapter : 0,
    page: Number.isFinite(input.page) ? input.page : undefined,
    quote: typeof input.quote === 'string' ? input.quote : '',
    occurrence: Number.isFinite(input.occurrence) ? input.occurrence : 0,
  }
}

function sameOccurrence(left, right) {
  return (
    left.docKey === right.docKey &&
    left.quote === right.quote &&
    left.chapter === right.chapter &&
    (left.page || 0) === (right.page || 0) &&
    (left.occurrence || 0) === (right.occurrence || 0)
  )
}

function addOccurrence(store, conceptId, input) {
  const concept = store.concepts[conceptId]
  if (!concept) throw httpError(400, 'unknown concept')
  const occurrence = normalizeOccurrence(store, input)
  if (!Array.isArray(concept.occurrences)) concept.occurrences = []
  if (!concept.occurrences.some((item) => sameOccurrence(item, occurrence))) {
    concept.occurrences.push(occurrence)
  }
  return concept
}

async function workspaceFor(ctx, sessionId) {
  if (sessionId) {
    // The slot may hand over a bare UUID or the stored `session-<uuid>` id.
    const candidates = [sessionId]
    candidates.push(sessionId.startsWith('session-') ? sessionId.slice(8) : `session-${sessionId}`)
    for (const candidate of candidates) {
      const snapshot = await ctx.sessionPersistence.stat(candidate).catch(() => undefined)
      const cwd = snapshot?.header?.cwd
      if (cwd) return cwd
    }
    throw httpError(400, 'session workspace unavailable')
  }
  throw httpError(400, 'sessionId required')
}

async function listDir(cwd, dir) {
  const target = resolveInWorkspace(cwd, dir || '.')
  if (!target.ok) return json({ error: target.code }, 403)
  let entries
  try {
    entries = await fs.readdir(target.abs, { withFileTypes: true })
  } catch {
    return json({ error: 'directory unavailable' }, 404)
  }
  const rows = entries
    .filter((entry) => !entry.name.startsWith('.') && !IGNORED_ENTRY.test(entry.name))
    .map((entry) => ({
      name: entry.name,
      type: entry.isDirectory() ? 'dir' : 'file',
      path: toPosix(path.relative(cwd, path.join(target.abs, entry.name))),
    }))
    .sort((a, b) => (a.type === b.type ? NAME_COLLATOR.compare(a.name, b.name) : a.type === 'dir' ? -1 : 1))
  return json({ cwd, dir: toPosix(path.relative(cwd, target.abs)) || '.', entries: rows })
}

async function readFile(cwd, rel) {
  const target = resolveInWorkspace(cwd, rel)
  if (!target.ok) return json({ error: target.code }, 403)
  let stat
  try {
    stat = await fs.stat(target.abs)
  } catch (error) {
    const mapped = fileError(error)
    return mapped ? json({ error: mapped.error }, mapped.status) : json({ error: 'file not found' }, 404)
  }
  if (!stat.isFile()) return json({ error: 'not a file' }, 400)
  if (stat.size > MAX_FILE_BYTES) return json({ error: 'file too large' }, 413)
  let root
  try {
    root = await fs.realpath(cwd)
  } catch {
    root = path.resolve(cwd)
  }
  let real
  try {
    real = await fs.realpath(target.abs)
  } catch {
    return json({ error: 'ESCAPE' }, 403)
  }
  if (!isInside(root, real)) return json({ error: 'ESCAPE' }, 403)
  let bytes
  try {
    bytes = await fs.readFile(target.abs)
  } catch (error) {
    const mapped = fileError(error)
    return mapped ? json({ error: mapped.error }, mapped.status) : json({ error: 'read failed' }, 500)
  }
  const type = MIME[path.extname(target.abs).toLowerCase()] || 'application/octet-stream'
  return new Response(bytes, {
    headers: {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-doc-fingerprint': docFingerprint(bytes),
    },
  })
}

const ASSET_MIME = {
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
}

async function serveAsset(name) {
  if (!/^[A-Za-z0-9._/-]+$/.test(name) || name.includes('..')) return json({ error: 'bad asset' }, 400)
  const root = path.resolve(ASSET_DIR)
  const abs = path.resolve(root, name)
  if (!abs.startsWith(root + path.sep)) return json({ error: 'bad asset' }, 400)
  try {
    const bytes = await fs.readFile(abs)
    return new Response(bytes, {
      headers: {
        'content-type': ASSET_MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'public, max-age=3600',
      },
    })
  } catch {
    return json({ error: 'asset not found' }, 404)
  }
}

function pluginModel(store, ctx) {
  const pref = store?.prefs?.model
  if (pref && pref.provider && pref.model) {
    const current = ctx.agentDefaultModel?.currentSelection?.()
    return { provider: pref.provider, model: pref.model, reasoningEffort: current?.reasoningEffort }
  }
  return ctx.agentDefaultModel?.currentSelection?.() || {}
}

const effortCache = new Map()

/**
 * How long one reader-initiated explanation may run before it is aborted.
 *
 * Nothing else bounds this call: it runs outside the agent loop, so a provider
 * stream that stalls without finishing or erroring would keep the request — and
 * the reader's pending card — alive indefinitely. Override for slow providers.
 */
const EXPLAIN_TIMEOUT_ENV = 'DSH_READER_EXPLAIN_TIMEOUT_MS'
const DEFAULT_EXPLAIN_TIMEOUT_MS = 90_000

function explainTimeoutMs() {
  const configured = Number(process.env[EXPLAIN_TIMEOUT_ENV])
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_EXPLAIN_TIMEOUT_MS
}

/**
 * Formula extraction is a one-shot transcription; give it a tighter deadline
 * than an explanation so a stalled provider fails the small panel quickly.
 */
const EXTRACT_TIMEOUT_ENV = 'DSH_READER_EXTRACT_TIMEOUT_MS'
const DEFAULT_EXTRACT_TIMEOUT_MS = 60_000

function extractTimeoutMs() {
  const configured = Number(process.env[EXTRACT_TIMEOUT_ENV])
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_EXTRACT_TIMEOUT_MS
}

async function effortsFor(ctx, provider, model) {
  const key = `${provider}|${model}`
  if (effortCache.has(key)) return effortCache.get(key)
  let efforts = []
  try {
    const info = await ctx.llm?.resolveModelInfo?.(provider, model)
    efforts = (info?.reasoning?.efforts || []).map((effort) => effort.id)
  } catch {
    efforts = []
  }
  effortCache.set(key, efforts)
  return efforts
}

async function pickEffort(ctx, provider, model, preferred) {
  const efforts = await effortsFor(ctx, provider, model)
  const order = [...new Set([preferred, 'low', 'minimal', 'medium', 'high', 'max'].filter(Boolean))]
  return order.find((id) => efforts.includes(id)) || null
}

async function complete(
  ctx,
  { system, user, maxTokens = 700, temperature = 0.2, signal: callerSignal, timeoutMs = 0, provider: providerOverride, model: modelOverride, reasoningEffort },
) {
  const selection = ctx.agentDefaultModel?.currentSelection?.()
  const provider = providerOverride || selection?.provider
  const model = modelOverride || selection?.model
  if (!provider || !model) throw httpError(503, 'no model configured')
  const deadline = createDeadline({ timeoutMs, signal: callerSignal })
  const timeoutError = () => httpError(504, `model did not answer within ${timeoutMs}ms`)
  let reply = ''
  try {
    const stream = ctx.llm.stream({
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      maxTokens,
      temperature,
      signal: deadline.signal,
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') reply += chunk.text
      if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
        throw httpError(502, chunk.reason.failure?.message || 'model error')
      }
    }
  } catch (error) {
    // The aborted stream usually surfaces as its own error; report our deadline
    // instead, because "the provider never answered" is the useful diagnosis.
    if (deadline.timedOut) throw timeoutError()
    throw error
  } finally {
    deadline.dispose()
  }
  if (deadline.timedOut) throw timeoutError()
  return reply
}

const MAX_ANCESTOR_DEPTH = 4

/**
 * The cards the reader came through, farthest ancestor first. Parents are only
 * ever set to an already-stored concept, but the walk keeps a visited set so a
 * hand-edited or migrated store can never spin here.
 */
function ancestorChain(concepts, startId) {
  const chain = []
  const seen = new Set()
  let current = typeof startId === 'string' && startId ? concepts?.[startId] : null
  while (current && chain.length < MAX_ANCESTOR_DEPTH) {
    const id = typeof current.id === 'string' && current.id ? current.id : null
    if (!id || seen.has(id)) break
    seen.add(id)
    chain.push(current)
    current = current.parentId ? concepts?.[current.parentId] : null
  }
  return chain.reverse()
}

async function explainConcept(ctx, cwd, body) {
  const term = String(body?.term || '').trim()
  if (!term) throw httpError(400, 'term required')
  const sentence = String(body?.sentence || '')
  const paragraph = String(body?.paragraph || '')
  const store = await readStore(cwd)
  const key = normalizeTerm(term)
  const scope = explainScope(store, body)
  const hitInScope = (concept) => {
    if (!concept || typeof concept !== 'object') return false
    if (conceptDocPath(concept) !== scope) return false
    if (normalizeTerm(concept.term) === key) return true
    return Array.isArray(concept.aliases) && concept.aliases.some((alias) => normalizeTerm(alias) === key)
  }
  const existing = Object.values(store.concepts).find(hitInScope)
  const model = pluginModel(store, ctx)
  const ancestors = ancestorChain(store.concepts, body?.parentId)
  const depth = body?.depth === 'full' ? 'full' : 'quick'
  if (existing) {
    // Asking about a concept that is already on the path the reader came down
    // would hand back the very card that raised the question. Reuse it as a
    // step back up instead of re-explaining it against itself.
    if (ancestors.some((item) => item.id === existing.id)) {
      return {
        concept: existing,
        reused: true,
        ancestor: true,
        route: 'ancestor',
        chain: ancestors.map((item) => ({ id: item.id, term: item.term })),
      }
    }
    if (depth === 'full' && existing.depth !== 'full' && existing.source !== 'user') {
      const { system, user } = buildExplainPrompt({
        term: existing.term,
        sentence,
        paragraph,
        docTitle: body?.docTitle,
        ancestors,
      })
      const parsed = parseExplanation(
        await complete(ctx, {
          system,
          user,
          maxTokens: 1600,
          timeoutMs: explainTimeoutMs(),
          provider: model.provider,
          model: model.model,
        }),
      )
      const stored = await mutateStore(cwd, (current) => {
        const target = current.concepts[existing.id]
        if (target && target.source !== 'user') {
          target.definition = parsed.definition || target.definition
          target.intuition = parsed.intuition || target.intuition
          target.context = parsed.context || target.context
          target.examples = parsed.examples && parsed.examples.length ? parsed.examples : target.examples
          target.depth = 'full'
          target.updatedAt = Date.now()
        }
        recordSent(current, {
          kind: 'explain',
          preview: term,
          chars: String(body?.sentence || '').length + String(body?.paragraph || '').length,
        })
        if (body?.docKey) addOccurrence(current, existing.id, body)
        return current
      })
      return { concept: stored.concepts[existing.id], reused: false, upgraded: true, route: 'full', store: stored }
    }
    if (body?.docKey) {
      const contexts = Array.isArray(existing.contexts) ? existing.contexts : []
      const needsContext =
        depth === 'full' &&
        Boolean(body.sentence) &&
        Boolean(existing.evidence?.docKey) &&
        existing.evidence.docKey !== body.docKey &&
        !contexts.some((entry) => entry.docKey === body.docKey)
      let note = ''
      if (needsContext) {
        const prompt = buildContextPrompt({
          term: existing.term,
          sentence: body.sentence,
          docTitle: body.docTitle,
        })
        note = parseContextNote(
          await complete(ctx, {
            ...prompt,
            maxTokens: 400,
            timeoutMs: explainTimeoutMs(),
            provider: model.provider,
            model: model.model,
          }),
        ).note
      }
      const stored = await mutateStore(cwd, (current) => {
        recordSent(current, {
          kind: 'explain',
          preview: term,
          chars: String(body.sentence || '').length + String(body.paragraph || '').length,
        })
        const concept = addOccurrence(current, existing.id, body)
        if (needsContext && note) {
          if (!Array.isArray(concept.contexts)) concept.contexts = []
          if (!concept.contexts.some((entry) => entry.docKey === body.docKey)) {
            concept.contexts.push({
              docKey: body.docKey,
              note,
              quote: String(body.quote || '').slice(0, 200),
              at: Date.now(),
            })
            if (concept.contexts.length > 5) concept.contexts = concept.contexts.slice(-5)
          }
        }
        return current
      })
      return { concept: stored.concepts[existing.id], reused: true, route: 'cached', store: stored }
    }
    return { concept: existing, reused: true, route: 'cached' }
  }

  const quick = depth === 'quick'
  const { system, user } = quick
    ? buildQuickExplainPrompt({ term, sentence, docTitle: body?.docTitle, ancestors })
    : buildExplainPrompt({ term, sentence, paragraph, docTitle: body?.docTitle, ancestors })
  const quickEffort = quick ? await pickEffort(ctx, model.provider, model.model, 'low') : null
  // Single-flight: two readers explaining the same term share one model call.
  const inflightKey = `${cwd}|${scope}|${key}|${depth}`
  let pending = inflightExplains.get(inflightKey)
  if (!pending) {
    pending = complete(ctx, {
      system,
      user,
      // The whole budget, not just the JSON: a reasoning model spends tokens
      // before it emits anything. 260 truncated the quick explanation and hid
      // the real failure behind an unusable reply; the guide path uses 900 for
      // a comparable single call.
      maxTokens: quick ? 900 : 1600,
      timeoutMs: explainTimeoutMs(),
      provider: model.provider,
      model: model.model,
      ...(quickEffort ? { reasoningEffort: quickEffort } : {}),
    }).then((reply) => parseExplanation(reply))
    inflightExplains.set(inflightKey, pending)
    pending.finally(() => inflightExplains.delete(inflightKey)).catch(() => {})
  }
  const parsed = await pending
  const concept = {
    id: randomUUID(),
    term,
    aliases: [],
    ...parsed,
    parentId: typeof body?.parentId === 'string' && body.parentId ? body.parentId : null,
    evidence: {
      docKey: typeof body?.docKey === 'string' ? body.docKey : null,
      quote: String(body?.quote || '').slice(0, 300),
      sentence: String(body?.sentence || '').slice(0, 500),
    },
    docPath: scope || null,
    depth,
    qa: [],
    status: 'ready',
    source: 'agent',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  // Merge against the latest store under the per-workspace write queue: two
  // explanations finishing together must not overwrite each other.
  const stored = await mutateStore(cwd, (current) => {
    recordSent(current, {
      kind: 'explain',
      preview: term,
      chars: String(body?.sentence || '').length + String(body?.paragraph || '').length,
    })
    const found = Object.values(current.concepts).find(
      (item) => conceptDocPath(item) === scope && normalizeTerm(item.term) === key,
    )
    if (found) {
      if (body?.docKey) addOccurrence(current, found.id, body)
      return current
    }
    current.concepts[concept.id] = { ...concept, occurrences: [] }
    if (body?.docKey) addOccurrence(current, concept.id, body)
    return current
  })
  const finalConcept =
    stored.concepts[concept.id] ||
    Object.values(stored.concepts).find(
      (item) => conceptDocPath(item) === scope && normalizeTerm(item.term) === key,
    ) ||
    concept
  return { concept: finalConcept, route: depth, store: stored }
}

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

function handleRouteError(res, error) {
  const status = typeof error?.status === 'number' ? error.status : 400
  send(res, status, { error: String(error?.message || error) })
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw httpError(413, 'body too large')
    chunks.push(chunk)
  }
  return size > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
}

async function storeRoute(ctx, req, res) {
  try {
    const url = new URL(req.url, 'http://local')
    const cwd = await workspaceFor(ctx, url.searchParams.get('sessionId'))
    if (req.method !== 'GET') {
      send(res, 405, { error: 'method not allowed' })
      return
    }
    send(res, 200, { store: await readStore(cwd) })
  } catch (error) {
    handleRouteError(res, error)
  }
}

function docOf(store, docKey) {
  if (!store.docs || typeof store.docs !== 'object') store.docs = {}
  if (!store.docs[docKey]) {
    store.docs[docKey] = { path: '', size: 0, mtime: 0, annotations: [], positions: {} }
  }
  const doc = store.docs[docKey]
  if (!Array.isArray(doc.annotations)) doc.annotations = []
  if (!doc.positions || typeof doc.positions !== 'object') doc.positions = {}
  return doc
}

function applyPrefs(store, patch) {
  if (!patch || typeof patch !== 'object') throw httpError(400, 'invalid prefs')
  const next = { ...(store.prefs || {}) }
  if ('fontSize' in patch) {
    const value = Number(patch.fontSize)
    if (!Number.isFinite(value) || value < 14 || value > 26) throw httpError(400, 'invalid fontSize')
    next.fontSize = value
  }
  if ('lineHeight' in patch) {
    const value = Number(patch.lineHeight)
    if (!Number.isFinite(value) || value < 1.2 || value > 2.4) throw httpError(400, 'invalid lineHeight')
    next.lineHeight = value
  }
  if ('hoverDelay' in patch) {
    const value = Number(patch.hoverDelay)
    if (!Number.isFinite(value) || value < 80 || value > 600) throw httpError(400, 'invalid hoverDelay')
    next.hoverDelay = value
  }
  if ('chatWidth' in patch) {
    const value = Number(patch.chatWidth)
    if (!Number.isFinite(value) || value < 320 || value > 720) throw httpError(400, 'invalid chatWidth')
    next.chatWidth = value
  }
  if ('cardTrigger' in patch) {
    if (!['hover', 'click', 'off'].includes(patch.cardTrigger)) throw httpError(400, 'invalid cardTrigger')
    next.cardTrigger = patch.cardTrigger
  }
  if ('model' in patch) {
    if (patch.model === null || patch.model === undefined) {
      next.model = null
    } else if (
      typeof patch.model === 'object' &&
      typeof patch.model.provider === 'string' &&
      patch.model.provider &&
      typeof patch.model.model === 'string' &&
      patch.model.model
    ) {
      next.model = { provider: patch.model.provider.slice(0, 120), model: patch.model.model.slice(0, 120) }
    } else {
      throw httpError(400, 'invalid model')
    }
  }
  if ('guideDepth' in patch) {
    if (!['quick', 'standard'].includes(patch.guideDepth)) throw httpError(400, 'invalid guideDepth')
    next.guideDepth = patch.guideDepth
  }
  if ('translateFrom' in patch) {
    if (!TRANSLATE_SOURCES.includes(patch.translateFrom)) throw httpError(400, 'invalid translateFrom')
    next.translateFrom = patch.translateFrom
    // Remember that this was a deliberate choice; without it an `en` value is
    // indistinguishable from the old hard-coded default and gets migrated back
    // to `auto` on the next read.
    next.translateFromExplicit = true
  }
  if ('translateTo' in patch) {
    if (!TRANSLATE_LANGUAGES.includes(patch.translateTo)) throw httpError(400, 'invalid translateTo')
    next.translateTo = patch.translateTo
  }
  if ('pageKeys' in patch) {
    if (!['arrows', 'jk'].includes(patch.pageKeys)) throw httpError(400, 'invalid pageKeys')
    next.pageKeys = patch.pageKeys
  }
  if ('pdfSpread' in patch) {
    next.pdfSpread = Boolean(patch.pdfSpread)
  }
  if ('theme' in patch) {
    if (!['system', 'light', 'dark', 'sepia'].includes(patch.theme)) throw httpError(400, 'invalid theme')
    next.theme = patch.theme
  }
  if ('motion' in patch) {
    if (!['system', 'full', 'off'].includes(patch.motion)) throw httpError(400, 'invalid motion')
    next.motion = patch.motion
  }
  store.prefs = next
  return store
}

function applyMutation(store, body) {
  const op = body?.op
  if (op === 'concept/upsert') {
    const concept = body.concept
    if (!concept || typeof concept !== 'object' || typeof concept.id !== 'string' || typeof concept.term !== 'string') {
      throw httpError(400, 'invalid concept')
    }
    const previous = store.concepts[concept.id] || {}
    // Editing a card must not move it to another document: only an explicit
    // docPath on the payload changes the scope, otherwise keep the original.
    const docPath = 'docPath' in concept ? docPathOf(concept.docPath) || null : previous.docPath || null
    store.concepts[concept.id] = { ...previous, ...concept, docPath }
    return store
  }
  if (op === 'concept/delete') {
    if (typeof body.id !== 'string') throw httpError(400, 'invalid id')
    const removed = store.concepts[body.id]
    delete store.concepts[body.id]
    if (removed) {
      // Cards explained inside this one were drawn from its context. Promoting
      // them keeps a single chain instead of leaving a parentId that resolves
      // to nothing.
      const parentId =
        typeof removed.parentId === 'string' && store.concepts[removed.parentId] ? removed.parentId : null
      for (const concept of Object.values(store.concepts)) {
        if (concept && concept.parentId === body.id) concept.parentId = parentId
      }
    }
    return store
  }
  if (op === 'prefs/set') {
    return applyPrefs(store, body.prefs)
  }
  if (op === 'concept/merge') {
    const { fromId, toId } = body
    if (typeof fromId !== 'string' || typeof toId !== 'string' || fromId === toId) {
      throw httpError(400, 'invalid merge')
    }
    const source = store.concepts[fromId]
    const target = store.concepts[toId]
    if (!source || !target) throw httpError(400, 'unknown concept')
    const sourcePath = conceptDocPath(source)
    const targetPath = conceptDocPath(target)
    // Merging two documents' cards would move one book's meaning into another;
    // the reader has to explain the term in the second book instead.
    if (sourcePath && targetPath && sourcePath !== targetPath) {
      throw httpError(400, 'concepts of different documents cannot be merged')
    }
    const unique = (list) => [...new Set(list.filter(Boolean))]
    target.aliases = unique([...(target.aliases || []), source.term, ...(source.aliases || [])]).filter(
      (alias) => alias !== target.term,
    )
    target.related = unique([...(target.related || []), ...(source.related || [])])
    const occKey = (item) => `${item.docKey}|${item.quote}|${item.chapter || 0}|${item.page || 0}|${item.occurrence || 0}`
    const occurrences = new Map()
    for (const item of [...(target.occurrences || []), ...(source.occurrences || [])]) occurrences.set(occKey(item), item)
    target.occurrences = [...occurrences.values()]
    const contexts = new Map()
    for (const item of [...(target.contexts || []), ...(source.contexts || [])]) contexts.set(item.docKey, item)
    target.contexts = [...contexts.values()].slice(-5)
    target.qa = [...(target.qa || []), ...(source.qa || [])].slice(-20)
    if (!targetPath && sourcePath) target.docPath = sourcePath
    target.updatedAt = Date.now()
    delete store.concepts[fromId]
    return store
  }
  if (op === 'doc/relink') {
    const { toKey } = body
    if (typeof toKey !== 'string') throw httpError(400, 'invalid relink')
    // A document edited several times leaves one entry per fingerprint. Migrate
    // every stale version in one step, newest annotation first, so annotations
    // are not stranded on an older copy that the next relink would never reach.
    const fromKeys = Array.isArray(body.fromKeys)
      ? body.fromKeys.filter((key) => typeof key === 'string' && key !== toKey)
      : typeof body.fromKey === 'string' && body.fromKey !== toKey
        ? [body.fromKey]
        : []
    const sources = [...new Set(fromKeys)].filter((key) => store.docs && store.docs[key])
    if (sources.length === 0) throw httpError(400, 'unknown doc')
    const target = docOf(store, toKey)
    const seen = new Set(target.annotations.map((item) => item && item.id).filter(Boolean))
    for (const fromKey of sources) {
      const source = store.docs[fromKey]
      if (!target.path && source.path) target.path = source.path
      for (const annotation of source.annotations || []) {
        if (annotation && annotation.id && seen.has(annotation.id)) continue
        if (annotation && annotation.id) seen.add(annotation.id)
        target.annotations.push(annotation)
      }
      if (!target.guide && source.guide) target.guide = source.guide
      if (!target.positions || Object.keys(target.positions).length === 0) target.positions = source.positions || {}
      delete store.docs[fromKey]
    }
    // Drop the empty shells the old versions left behind, but keep anything the
    // reader may still need (a generated guide) — only the migrations above make
    // it safe to believe those entries are dead weight.
    if (target.path) {
      for (const [docKey, doc] of Object.entries(store.docs)) {
        if (docKey === toKey || !doc || doc.path !== target.path) continue
        if ((doc.annotations || []).length > 0) continue
        if (doc.guide) continue
        delete store.docs[docKey]
      }
    }
    return store
  }
  if (op === 'occurrence/add') {
    if (typeof body.conceptId !== 'string') throw httpError(400, 'invalid concept')
    addOccurrence(store, body.conceptId, body.occurrence)
    return store
  }
  if (op === 'glossary/upsert') {
    const term = normalizeGlossaryTerm(body.term)
    if (!term) throw httpError(400, 'invalid glossary term')
    const current = normalizeGlossary(store.glossary)
    const index = current.terms.findIndex(
      (item) => item.id === term.id || (item.scope === term.scope && item.term.toLowerCase() === term.term.toLowerCase()),
    )
    term.updatedAt = Date.now()
    if (index >= 0) current.terms[index] = term
    else current.terms.push(term)
    store.glossary = normalizeGlossary(current)
    return store
  }
  if (op === 'glossary/remove') {
    if (typeof body.id !== 'string' || !body.id) throw httpError(400, 'invalid glossary id')
    const current = normalizeGlossary(store.glossary)
    current.terms = current.terms.filter((item) => item.id !== body.id)
    store.glossary = current
    return store
  }
  if (op === 'glossary/import') {
    if (!Array.isArray(body.terms)) throw httpError(400, 'invalid glossary terms')
    const current = normalizeGlossary(store.glossary)
    const byKey = new Map(current.terms.map((term) => [`${term.scope}\u0000${term.term.toLowerCase()}`, term]))
    for (const raw of body.terms.slice(0, 500)) {
      const term = normalizeGlossaryTerm(raw)
      if (!term) continue
      term.updatedAt = Date.now()
      byKey.set(`${term.scope}\u0000${term.term.toLowerCase()}`, term)
    }
    store.glossary = normalizeGlossary({ terms: [...byKey.values()] })
    return store
  }
  if (op === 'translation/clear') {
    const { docKey, lang, clearOverrides } = body
    const docs = docKey
      ? [store.docs?.[docKey]].filter(Boolean)
      : Object.values(store.docs || {}).filter((doc) => isRecordObject(doc))
    for (const doc of docs) {
      if (typeof lang === 'string' && lang) {
        if (doc.translations) delete doc.translations[lang]
        if (doc.translationMeta) delete doc.translationMeta[lang]
        if (clearOverrides === true && doc.translationOverrides) delete doc.translationOverrides[lang]
      } else {
        doc.translations = {}
        doc.translationMeta = {}
        if (clearOverrides === true) doc.translationOverrides = {}
      }
    }
    return store
  }
  if (op === 'translation/stats/reset') {
    store.translationStats = emptyTranslationStats()
    return store
  }
  if (op === 'translation/feedback') {
    const { docKey, lang, contentHash, category, note } = body
    if (typeof contentHash !== 'string' || !contentHash) throw httpError(400, 'invalid contentHash')
    if (!['term', 'omission', 'addition', 'format', 'tone', 'other'].includes(category)) {
      throw httpError(400, 'invalid feedback category')
    }
    const feedback = Array.isArray(store.translationFeedback) ? store.translationFeedback : []
    feedback.push({
      id: randomUUID(),
      docKey: typeof docKey === 'string' ? docKey : '',
      lang: typeof lang === 'string' ? lang : 'zh',
      contentHash: contentHash.slice(0, 300),
      category,
      note: typeof note === 'string' ? note.slice(0, 500) : '',
      at: Date.now(),
    })
    store.translationFeedback = feedback.slice(-100)
    return store
  }
  if (op === 'translation/override') {
    const { docKey, lang, contentHash, text } = body
    if (typeof docKey !== 'string' || !docKey || typeof lang !== 'string' || typeof contentHash !== 'string') {
      throw httpError(400, 'invalid translation override')
    }
    if (typeof text !== 'string' || !text.trim()) throw httpError(400, 'invalid translation text')
    const doc = docOf(store, docKey)
    if (!isRecordObject(doc.translationOverrides)) doc.translationOverrides = {}
    if (!isRecordObject(doc.translationOverrides[lang])) doc.translationOverrides[lang] = {}
    doc.translationOverrides[lang][contentHash] = { text: text.trim(), at: Date.now() }
    return store
  }
  if (op === 'doc/upsert') {
    const { docKey, path, size, mtime } = body
    if (typeof docKey !== 'string' || !docKey) throw httpError(400, 'invalid docKey')
    upsertDoc(store, { docKey, path, size, mtime })
    return store
  }
  if (op === 'annotation/add' || op === 'annotation/update') {
    const { docKey, annotation } = body
    if (typeof docKey !== 'string' || !annotation || typeof annotation.id !== 'string') {
      throw httpError(400, 'invalid annotation')
    }
    const doc = docOf(store, docKey)
    const index = doc.annotations.findIndex((item) => item && item.id === annotation.id)
    if (index >= 0) doc.annotations[index] = { ...doc.annotations[index], ...annotation }
    else doc.annotations.push(annotation)
    return store
  }
  if (op === 'annotation/remove') {
    const { docKey } = body
    if (typeof docKey !== 'string' || typeof body.id !== 'string') throw httpError(400, 'invalid annotation')
    const doc = docOf(store, docKey)
    doc.annotations = doc.annotations.filter((item) => item && item.id !== body.id)
    return store
  }
  if (op === 'position/set') {
    const { docKey, position } = body
    if (typeof docKey !== 'string' || !position || typeof position !== 'object') throw httpError(400, 'invalid position')
    docOf(store, docKey).positions = position
    return store
  }
  throw httpError(400, 'unknown op')
}

async function mutateRoute(ctx, req, res) {
  try {
    const url = new URL(req.url, 'http://local')
    const cwd = await workspaceFor(ctx, url.searchParams.get('sessionId'))
    const body = await readBody(req)
    const store = await mutateStore(cwd, (current) => applyMutation(current, body))
    send(res, 200, { store })
  } catch (error) {
    handleRouteError(res, error)
  }
}

/**
 * Leave a breadcrumb when an explanation fails.
 *
 * A failed explain used to leave no trace at all — no store write, no log — so
 * the only symptom was a card that never stopped spinning. Recording the last
 * few failures makes the next report diagnosable.
 */
async function recordExplainFailure(cwd, body, error) {
  if (!cwd) return
  const entry = {
    at: Date.now(),
    route: 'explain',
    term: String(body?.term || '').slice(0, 80),
    depth: body?.depth === 'full' ? 'full' : 'quick',
    status: typeof error?.status === 'number' ? error.status : 0,
    message: String(error?.message || error).slice(0, 300),
  }
  try {
    await mutateStore(cwd, (current) => {
      current.debug.lastError = entry
      const failures = Array.isArray(current.debug.errors) ? current.debug.errors : []
      current.debug.errors = [...failures, entry].slice(-5)
      return current
    })
  } catch {
    // Diagnostics must never mask the failure the caller asked about.
  }
}

async function explainRoute(ctx, req, res) {
  let cwd = ''
  let body = null
  try {
    const url = new URL(req.url, 'http://local')
    cwd = await workspaceFor(ctx, url.searchParams.get('sessionId'))
    body = await readBody(req)
    send(res, 200, await explainConcept(ctx, cwd, body))
  } catch (error) {
    await recordExplainFailure(cwd, body, error)
    handleRouteError(res, error)
  }
}

/**
 * Transcribe one PDF selection into a bare LaTeX formula.
 *
 * The client expands the selection with the page text around it, because PDF
 * selections regularly stop mid-formula; the prompt then lets the model
 * complete the missing part from that context. Reasoning stays off: this is a
 * transcription, not a derivation.
 */
async function extractRoute(ctx, req, res) {
  try {
    const url = new URL(req.url, 'http://local')
    const cwd = await workspaceFor(ctx, url.searchParams.get('sessionId'))
    const body = await readBody(req)
    const text = String(body?.text || '').trim()
    if (!text) throw httpError(400, 'text required')
    if (text.length > 2000) throw httpError(400, 'selection too long')
    const line = String(body?.line || '').slice(0, 800)
    const before = String(body?.before || '').slice(0, 800)
    const after = String(body?.after || '').slice(0, 800)
    const docTitle = String(body?.docTitle || '').slice(0, 200)
    const store = await readStore(cwd)
    const model = pluginModel(store, ctx)
    const effort = await pickEffort(ctx, model.provider, model.model, 'off')
    const prompt = buildExtractPrompt({ text, line, before, after, docTitle })
    const reply = await complete(ctx, {
      system: prompt.system,
      user: prompt.user,
      maxTokens: 800,
      temperature: 0,
      timeoutMs: extractTimeoutMs(),
      provider: model.provider,
      model: model.model,
      ...(effort ? { reasoningEffort: effort } : {}),
    })
    const latex = parseLatex(reply)
    if (!latex) throw httpError(502, 'empty formula')
    try {
      await mutateStore(cwd, (current) => {
        recordSent(current, { kind: 'extract', preview: text.slice(0, 60), chars: text.length })
        return current
      })
    } catch {
      // Diagnostics must never mask a usable transcription.
    }
    send(res, 200, { latex, effort: effort || null })
  } catch (error) {
    handleRouteError(res, error)
  }
}

async function guideRoute(ctx, req, res) {
  const url = new URL(req.url, 'http://local')
  const streaming = url.searchParams.get('stream') === '1'
  let finished = false
  const controller = new AbortController()
  const writeEvent = (event) => {
    if (!streaming) return
    try {
      res.write(`${JSON.stringify(event)}\n`)
    } catch {
      /* client went away */
    }
  }
  try {
    if (typeof res.on === 'function') {
      res.on('close', () => {
        if (!finished) controller.abort()
      })
    }
    const cwd = await workspaceFor(ctx, url.searchParams.get('sessionId'))
    const body = await readBody(req)
    const docKey = String(body?.docKey || '')
    const inputSections = Array.isArray(body?.sections) ? body.sections : []
    const inputParts = Array.isArray(body?.parts) && body.parts.length > 0 ? body.parts : null
    if (!docKey || inputSections.length === 0) throw httpError(400, 'docKey and sections required')
    if (inputSections.length > 96) throw httpError(400, 'too many sections')
    if (inputParts) {
      if (inputParts.length > 32) throw httpError(400, 'too many parts')
      const sectionIds = new Set(inputSections.map((section) => String(section?.id || '')))
      for (const part of inputParts) {
        if (!part || typeof part.id !== 'string' || !part.id) throw httpError(400, 'part id required')
        if (!Array.isArray(part.sectionIds) || part.sectionIds.length === 0) throw httpError(400, 'part sections required')
        for (const id of part.sectionIds) {
          if (!sectionIds.has(String(id))) throw httpError(400, 'part references an unknown section')
        }
      }
    }
    let totalChars = 0
    for (const input of inputSections) {
      const length = String(input?.text || '').length
      if (length > 8000) throw httpError(400, 'section too large')
      totalChars += length
    }
    if (totalChars > 400000) throw httpError(400, 'document too large')

    const store = await readStore(cwd)
    if (!store.docs || !store.docs[docKey]) throw httpError(400, 'unknown docKey')
    const previous = store.docs[docKey].guide
    const previousById = new Map(((previous && previous.sections) || []).map((section) => [section.id, section]))
    const previousParts = new Map(((previous && previous.parts) || []).map((part) => [part.id, part]))

    if (streaming) {
      res.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store',
      })
    }

    const model = pluginModel(store, ctx)
    const sectionEffort = await pickEffort(ctx, model.provider, model.model, 'low')
    const overviewEffort = await pickEffort(ctx, model.provider, model.model, 'medium')
    const summaries = []
    let generated = 0
    let reused = 0
    for (const input of inputSections) {
      const id = String(input?.id || '')
      if (!id) throw httpError(400, 'section id required')
      const text = String(input.text || '')
      const hash = sectionHash(text)
      const cached = previousById.get(id)
      if (cached && cached.hash === hash && cached.summary) {
        summaries.push({
          id,
          title: String(input.title || cached.title || ''),
          level: Number.isFinite(input.level) ? input.level : cached.level || 1,
          ...(Number.isFinite(input.page) ? { page: input.page } : Number.isFinite(cached.page) ? { page: cached.page } : {}),
          ...(Number.isFinite(input.chapter) ? { chapter: input.chapter } : Number.isFinite(cached.chapter) ? { chapter: cached.chapter } : {}),
          hash,
          summary: cached.summary,
          keyPoints: cached.keyPoints || [],
        })
        reused += 1
      } else {
        const prompt = buildSectionPrompt({ title: input.title, text })
        let parsed = parseSectionReply(
          await complete(ctx, {
            ...prompt,
            maxTokens: 900,
            signal: controller.signal,
            provider: model.provider,
            model: model.model,
            reasoningEffort: sectionEffort,
          }),
        )
        if (!parsed.summary) {
          parsed = parseSectionReply(
            await complete(ctx, {
            ...prompt,
            maxTokens: 900,
            signal: controller.signal,
            provider: model.provider,
            model: model.model,
            reasoningEffort: sectionEffort,
          }),
          )
        }
        if (!parsed.summary) throw httpError(502, 'empty guide section')
        summaries.push({
          id,
          title: String(input.title || ''),
          level: Number.isFinite(input.level) ? input.level : 1,
          ...(Number.isFinite(input.page) ? { page: input.page } : {}),
          ...(Number.isFinite(input.chapter) ? { chapter: input.chapter } : {}),
          hash,
          ...parsed,
        })
        generated += 1
      }
      writeEvent({
        type: 'progress',
        phase: 'section',
        done: summaries.length,
        total: inputSections.length,
        title: String(input.title || ''),
      })
    }

    const summaryById = new Map(summaries.map((section) => [section.id, section]))
    let partSummaries = []
    let partsGenerated = 0
    if (inputParts) {
      for (const [index, part] of inputParts.entries()) {
        const members = part.sectionIds.map((id) => summaryById.get(String(id))).filter(Boolean)
        if (members.length === 0) continue
        const hash = sectionHash(members.map((member) => `${member.title}:${member.hash}`).join('|'))
        if (members.length === 1) {
          const member = members[0]
          partSummaries.push({
            id: part.id,
            title: String(part.title || member.title || ''),
            sectionIds: part.sectionIds.map(String),
            hash,
            summary: member.summary,
            keyPoints: member.keyPoints || [],
            reuseSection: true,
          })
          writeEvent({ type: 'progress', phase: 'part', done: index + 1, total: inputParts.length, title: String(part.title || '') })
          continue
        }
        const cached = previousParts.get(part.id)
        if (cached && cached.hash === hash && cached.summary) {
          partSummaries.push({
            id: part.id,
            title: String(part.title || cached.title || ''),
            sectionIds: part.sectionIds.map(String),
            hash,
            summary: cached.summary,
            keyPoints: cached.keyPoints || [],
          })
        } else {
          const prompt = buildPartPrompt({ title: part.title, sections: members })
          let parsed = parsePartReply(
            await complete(ctx, {
            ...prompt,
            maxTokens: 800,
            signal: controller.signal,
            provider: model.provider,
            model: model.model,
            reasoningEffort: sectionEffort,
          }),
          )
          if (!parsed.summary) {
            parsed = parsePartReply(
              await complete(ctx, {
            ...prompt,
            maxTokens: 800,
            signal: controller.signal,
            provider: model.provider,
            model: model.model,
            reasoningEffort: sectionEffort,
          }),
            )
          }
          if (!parsed.summary) throw httpError(502, 'empty guide part')
          partSummaries.push({
            id: part.id,
            title: String(part.title || ''),
            sectionIds: part.sectionIds.map(String),
            hash,
            ...parsed,
          })
          partsGenerated += 1
        }
        writeEvent({
          type: 'progress',
          phase: 'part',
          done: index + 1,
          total: inputParts.length,
          title: String(part.title || ''),
        })
      }
    }

    let synopsis = (previous && previous.synopsis) || ''
    let questions = (previous && previous.questions) || []
    const overviewInput = partSummaries.length > 0 ? partSummaries : summaries
    if (generated > 0 || partsGenerated > 0 || !synopsis) {
      const reply = await complete(ctx, {
        ...buildOverviewPrompt(overviewInput),
        maxTokens: 900,
        signal: controller.signal,
        provider: model.provider,
        model: model.model,
        reasoningEffort: overviewEffort,
      })
      const parsed = parseOverviewReply(reply)
      synopsis = parsed.synopsis
      questions = parsed.questions
    }

    const guide = {
      generatedAt: Date.now(),
      synopsis,
      questions,
      ...(partSummaries.length > 0 ? { parts: partSummaries } : {}),
      sections: summaries,
    }
    const stored = await mutateStore(cwd, (current) => {
      docOf(current, docKey).guide = guide
      recordSent(current, { kind: 'guide', preview: String(body?.title || docKey), chars: totalChars })
      return current
    })
    if (streaming) {
      res.write(`${JSON.stringify({ type: 'done', guide, reused, generated, partsGenerated, store: stored })}\n`)
      finished = true
      res.end()
    } else {
      finished = true
      send(res, 200, { guide, reused, generated, partsGenerated, store: stored })
    }
  } catch (error) {
    if (streaming) {
      try {
        res.write(`${JSON.stringify({ type: 'error', error: String(error?.message || error) })}\n`)
        res.end()
      } catch {
        /* socket already closed */
      }
      return
    }
    handleRouteError(res, error)
  }
}

async function searchForAsk(ctx, query, provider) {
  const web = typeof ctx.get === 'function' ? ctx.get('web') : null
  if (!web || typeof web.search !== 'function') return { used: false, error: 'web search unavailable' }
  try {
    if (typeof web.searchReady === 'function') {
      const ready = await web.searchReady(provider)
      if (!ready) return { used: false, error: 'web search not configured' }
    }
    const result = await web.search({ query: String(query).slice(0, 200), maxResults: 5, llmProvider: provider })
    const sources = (result.sources || []).slice(0, 5).map((source) => ({
      title: source.title || source.url,
      url: source.url,
      snippet: String(source.snippet || source.summary || '').slice(0, 200),
    }))
    return { used: true, content: String(result.content || '').slice(0, 1500), sources }
  } catch (error) {
    return { used: false, error: String(error?.message || error) }
  }
}

async function askRoute(ctx, req, res) {
  try {
    const url = new URL(req.url, 'http://local')
    const cwd = await workspaceFor(ctx, url.searchParams.get('sessionId'))
    const body = await readBody(req)
    const conceptId = String(body?.conceptId || '')
    const question = String(body?.question || '').trim()
    if (!conceptId) throw httpError(400, 'conceptId required')
    if (!question) throw httpError(400, 'question required')
    if (question.length > 500) throw httpError(400, 'question too long')
    const store = await readStore(cwd)
    const concept = store.concepts[conceptId]
    if (!concept) throw httpError(400, 'unknown concept')

    // “Related” is a hint from this card's definition, so only resolve it against
    // cards of the same document. A same-named card in another book is a
    // different meaning and would feed the follow-up prompt the wrong definition.
    const scope = conceptDocPath(concept)
    const related = (Array.isArray(concept.related) ? concept.related : [])
      .map((term) =>
        Object.values(store.concepts).find(
          (item) =>
            item.id !== concept.id &&
            conceptDocPath(item) === scope &&
            normalizeTerm(item.term) === normalizeTerm(term),
        ),
      )
      .filter(Boolean)
      .slice(0, 3)
    const model = pluginModel(store, ctx)
    const wantsWeb = body?.web === true
    const web = wantsWeb ? await searchForAsk(ctx, `${concept.term || ''} ${question}`, model.provider) : null
    const prompt = buildAskPrompt({ concept, question, related, web })
    const answer = (await complete(ctx, { ...prompt, maxTokens: 420, provider: model.provider, model: model.model })).trim().slice(0, 800)
    const webInfo = web
      ? { used: Boolean(web.used), error: web.error || null, sources: web.used ? web.sources || [] : [] }
      : null

    const stored = await mutateStore(cwd, (current) => {
      recordSent(current, { kind: 'ask', preview: question, chars: question.length })
      const target = current.concepts[conceptId]
      if (!target) throw httpError(400, 'unknown concept')
      if (!Array.isArray(target.qa)) target.qa = []
      target.qa.push({ q: question, a: answer, at: Date.now(), ...(webInfo ? { web: webInfo } : {}) })
      if (target.qa.length > 20) target.qa = target.qa.slice(-20)
      return current
    })
    send(res, 200, { answer, web: webInfo, store: stored })
  } catch (error) {
    handleRouteError(res, error)
  }
}

async function exportRoute(ctx, req, res) {
  try {
    const url = new URL(req.url, 'http://local')
    const cwd = await workspaceFor(ctx, url.searchParams.get('sessionId'))
    const store = await readStore(cwd)
    const payload = JSON.stringify({ version: 2, exportedAt: Date.now(), store }, null, 2)
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': 'attachment; filename="dsh-reader-export.json"',
      'cache-control': 'no-store',
    })
    res.end(payload)
  } catch (error) {
    handleRouteError(res, error)
  }
}

async function importRoute(ctx, req, res) {
  try {
    const url = new URL(req.url, 'http://local')
    const cwd = await workspaceFor(ctx, url.searchParams.get('sessionId'))
    const body = await readBody(req)
    const incoming = body?.store || body
    if (
      !incoming ||
      typeof incoming !== 'object' ||
      incoming.version !== 2 ||
      typeof incoming.concepts !== 'object' ||
      typeof incoming.docs !== 'object'
    ) {
      throw httpError(400, 'invalid store')
    }
    const stored = await mutateStore(cwd, () => incoming)
    send(res, 200, { store: stored })
  } catch (error) {
    handleRouteError(res, error)
  }
}

async function translateRoute(ctx, req, res) {
  const startedAt = Date.now()
  try {
    const url = new URL(req.url, 'http://local')
    const cwd = await workspaceFor(ctx, url.searchParams.get('sessionId'))
    const body = await readBody(req)
    const target = String(body?.target || 'zh')
    const from = String(body?.from || 'auto')
    if (!TRANSLATE_LANGUAGES.includes(target)) throw httpError(400, 'invalid target language')
    if (!TRANSLATE_SOURCES.includes(from)) throw httpError(400, 'invalid source language')
    const docKey = typeof body?.docKey === 'string' ? body.docKey : ''
    const segments = Array.isArray(body?.segments) ? body.segments : []
    if (segments.length === 0) throw httpError(400, 'segments required')
    if (segments.length > 40) throw httpError(400, 'too many segments')
    let total = 0
    for (const segment of segments) {
      if (!segment || typeof segment.id !== 'string' || !segment.id) throw httpError(400, 'segment id required')
      const text = String(segment.text || '')
      if (text.length > 4000) throw httpError(400, 'segment too large')
      total += text.length
    }
    if (total > 20000) throw httpError(400, 'translation request too large')

    // Detect once per batch for two purposes: tell the reader what the source
    // looks like, and skip the model call when it is already the target
    // language. `force` is the reader overriding that skip.
    const sample = segments.map((segment) => String(segment.text || '')).join('\n').slice(0, 4000)
    const detection = from === 'auto' ? detectLanguage(sample) : { language: from, confidence: 1 }
    const detected = detection.language === 'auto' ? null : detection.language
    // A weak guess must not hide a page: only skip on a confident match.
    const confident = detection.confidence >= 0.6
    if (body?.force !== true && detected && detected === target && confident) {
      send(res, 200, { translations: {}, cached: 0, generated: 0, target, detected, skipped: true })
      return
    }

    const store = await readStore(cwd)
    const doc = docKey ? store.docs?.[docKey] : null
    const existing = doc?.translations?.[target] || {}
    const overrides = doc?.translationOverrides?.[target] || {}
    const promptVersion = Number.isInteger(body?.promptVersion) ? body.promptVersion : TRANSLATE_PROMPT_VERSION
    const terms = Array.isArray(body?.glossary)
      ? activeGlossary({ terms: body.glossary }, docKey)
      : activeGlossary(store.glossary, docKey)
    const context = body?.context && typeof body.context === 'object' ? body.context : {}
    const model = pluginModel(store, ctx)
    const result = {}
    const failed = []
    const stale = []
    const pending = []
    let cached = 0
    for (const segment of segments) {
      const contentHash = blockHash(segment.text)
      const matchedGlossary = matchGlossary(segment.text, terms)
      const segmentGlossaryHash = glossaryHash(matchedGlossary)
      const cacheKey = translateCacheKey({ target, from, promptVersion, glossaryHash: segmentGlossaryHash, contentHash })
      const override = overrides[contentHash]
      const overrideText = typeof override === 'string' ? override : override?.text
      if (overrideText) {
        result[segment.id] = overrideText
        cached += 1
        continue
      }
      if (existing[cacheKey]) {
        result[segment.id] = existing[cacheKey]
        cached += 1
        continue
      }
      // Legacy 0.15 keys are still displayed, but marked stale so a later
      // prompt/glossary refresh can replace them without a blank page.
      if (existing[contentHash]) {
        result[segment.id] = existing[contentHash]
        stale.push(segment.id)
        cached += 1
        continue
      }
      pending.push({
        id: segment.id,
        cacheKey,
        contentHash,
        text: String(segment.text),
        glossary: matchedGlossary,
        glossaryHash: segmentGlossaryHash,
      })
    }

    let generated = 0
    const persisted = {}
    const persistedMeta = {}
    const batches = []
    let batch = []
    let batchChars = 0
    for (const segment of pending) {
      if (batch.length >= 8 || batchChars + segment.text.length > 3500) {
        if (batch.length > 0) batches.push(batch)
        batch = []
        batchChars = 0
      }
      batch.push(segment)
      batchChars += segment.text.length
    }
    if (batch.length > 0) batches.push(batch)

    const effort = pending.length > 0 ? await pickEffort(ctx, model.provider, model.model, 'low') : null
    for (const group of batches) {
      const groupGlossary = []
      const seenTerms = new Set()
      for (const segment of group) {
        for (const term of segment.glossary || []) {
          if (seenTerms.has(term.id)) continue
          seenTerms.add(term.id)
          groupGlossary.push(term)
        }
      }
      const prompt = buildTranslatePrompt({
        target,
        from,
        glossary: groupGlossary,
        context,
        segments: group.map((segment) => ({ id: segment.id, text: segment.text })),
      })
      const chars = group.reduce((sum, segment) => sum + segment.text.length, 0)
      const reply = await complete(ctx, {
        ...prompt,
        maxTokens: Math.min(2400, Math.max(400, chars * 2)),
        provider: model.provider,
        model: model.model,
        ...(effort ? { reasoningEffort: effort } : {}),
      })
      const parsed = parseTranslationReply(reply, group.map((segment) => segment.id))
      for (const segment of group) {
        if (!parsed[segment.id]) {
          failed.push({ id: segment.id, code: 'missing', message: 'model omitted this id' })
          continue
        }
        result[segment.id] = parsed[segment.id]
        persisted[segment.cacheKey] = parsed[segment.id]
        persistedMeta[segment.cacheKey] = translationMeta({
          from,
          model: `${model.provider}/${model.model}`,
          promptVersion,
          glossaryHash: segment.glossaryHash,
          chars: segment.text.length,
        })
        generated += 1
      }
    }

    let stored = null
    if (docKey) {
      stored = await mutateStore(cwd, (current) => {
        const doc = docOf(current, docKey)
        if (Object.keys(persisted).length > 0) {
          if (!isRecordObject(doc.translations)) doc.translations = {}
          if (!isRecordObject(doc.translations[target])) doc.translations[target] = {}
          if (!isRecordObject(doc.translationMeta)) doc.translationMeta = {}
          if (!isRecordObject(doc.translationMeta[target])) doc.translationMeta[target] = {}
          Object.assign(doc.translations[target], persisted)
          Object.assign(doc.translationMeta[target], persistedMeta)
          evictTranslationCache(doc)
          recordSent(current, {
            kind: 'translate',
            preview: `${target} ${String(segments[0].text || '').slice(0, 60)}`,
            chars: total,
          })
        }
        const stats = isRecordObject(current.translationStats)
          ? current.translationStats
          : emptyTranslationStats()
        stats.requests += 1
        stats.blocks += Object.keys(result).length
        stats.chars += Object.values(result).reduce((sum, text) => sum + String(text || '').length, 0)
        stats.cacheHits += cached
        stats.generated += generated
        stats.failed += failed.length
        stats.totalMs += Date.now() - startedAt
        stats.updatedAt = Date.now()
        current.translationStats = stats
        return current
      })
    }

    send(res, 200, { translations: result, cached, stale, generated, failed, target, detected, model: `${model.provider}/${model.model}`, ...(stored ? { store: stored } : {}) })
  } catch (error) {
    handleRouteError(res, error)
  }
}

async function judgeRoute(ctx, req, res) {
  try {
    if (process.env.DSH_READER_EVAL !== '1') throw httpError(404, 'not found')
    const expectedToken = process.env.DSH_READER_EVAL_TOKEN || ''
    if (expectedToken && req.headers['x-eval-token'] !== expectedToken) throw httpError(403, 'invalid eval token')
    const url = new URL(req.url, 'http://local')
    const cwd = await workspaceFor(ctx, url.searchParams.get('sessionId'))
    const body = await readBody(req)
    const items = Array.isArray(body?.items) ? body.items : []
    if (items.length === 0 || items.length > 20) throw httpError(400, '1-20 judge items required')
    const store = await readStore(cwd)
    const model = pluginModel(store, ctx)
    const scores = []
    const failed = []
    for (const item of items) {
      if (!item || typeof item.id !== 'string' || typeof item.source !== 'string' || typeof item.candidate !== 'string') {
        failed.push({ id: item?.id || '', code: 'invalid' })
        continue
      }
      try {
        const prompt = buildJudgePrompt({
          source: item.source,
          reference: typeof item.reference === 'string' ? item.reference : '',
          candidate: item.candidate,
          target: typeof item.target === 'string' ? item.target : 'zh',
          glossary: Array.isArray(item.glossary) ? item.glossary : [],
        })
        const reply = await complete(ctx, {
          ...prompt,
          maxTokens: 600,
          temperature: 0,
          timeoutMs: 60_000,
          provider: model.provider,
          model: model.model,
        })
        let parsed = parseJudgeReply(reply)
        if (!parsed) {
          // One strict retry: judge replies occasionally wrap the JSON in prose.
          const retry = await complete(ctx, {
            ...prompt,
            user: `${prompt.user}\n\nReturn ONLY the JSON object.`,
            maxTokens: 600,
            temperature: 0,
            timeoutMs: 60_000,
            provider: model.provider,
            model: model.model,
          })
          parsed = parseJudgeReply(retry)
        }
        if (!parsed) failed.push({ id: item.id, code: 'invalid_reply' })
        else scores.push({ id: item.id, ...parsed })
      } catch (error) {
        failed.push({ id: item.id, code: 'judge_error', message: String(error?.message || error) })
      }
    }
    send(res, 200, { scores, failed, model: `${model.provider}/${model.model}` })
  } catch (error) {
    handleRouteError(res, error)
  }
}

async function modelsRoute(ctx, req, res) {
  try {
    const listProviders = ctx.llm?.listProviders
    const providers = typeof listProviders === 'function' ? await listProviders.call(ctx.llm) : []
    const catalog = []
    for (const provider of providers.slice(0, 12)) {
      let models = []
      try {
        models = await ctx.llm.listModels(provider.id)
      } catch {
        models = []
      }
      catalog.push({
        id: provider.id,
        name: provider.name || provider.id,
        models: models
          .filter((model) => model && model.id)
          .map((model) => ({ id: model.id, name: model.name || model.id })),
      })
    }
    send(res, 200, { current: ctx.agentDefaultModel?.currentSelection?.() || null, providers: catalog })
  } catch (error) {
    handleRouteError(res, error)
  }
}

async function backupsRoute(ctx, req, res) {
  try {
    const url = new URL(req.url, 'http://local')
    const cwd = await workspaceFor(ctx, url.searchParams.get('sessionId'))
    if (req.method !== 'GET') {
      send(res, 405, { error: 'method not allowed' })
      return
    }
    send(res, 200, { backups: await listBackups(cwd) })
  } catch (error) {
    handleRouteError(res, error)
  }
}

async function restoreRoute(ctx, req, res) {
  try {
    const url = new URL(req.url, 'http://local')
    const cwd = await workspaceFor(ctx, url.searchParams.get('sessionId'))
    const restored = await restoreLatestBackup(cwd)
    if (!restored) throw httpError(404, 'no readable backup')
    send(res, 200, restored)
  } catch (error) {
    handleRouteError(res, error)
  }
}

function storedReadingEntry(store, sessionId) {
  if (!isRecordObject(store.reading)) return undefined
  const entry = store.reading[sessionId]
  return isRecordObject(entry) ? entry : undefined
}

async function persistReadingPosition(cwd, sessionId, storeEntry) {
  const current = storedReadingEntry(await readStore(cwd), sessionId)
  // The reader reports the same spot repeatedly while only the window slides;
  // skipping the unchanged case keeps the store backup rotation quiet.
  if (current && sameReaderPosition(current, storeEntry)) return
  await mutateStore(cwd, (store) => {
    if (!isRecordObject(store.reading)) store.reading = {}
    store.reading[sessionId] = storeEntry
    return store
  })
}

async function contextRoute(ctx, req, res) {
  try {
    if (req.method !== 'POST') {
      send(res, 405, { error: 'method not allowed' })
      return
    }
    const body = await readBody(req)
    if (!isRecordObject(body) || typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
      throw httpError(400, 'sessionId required')
    }
    const sessionId = body.sessionId.trim().slice(0, MAX_SESSION_ID_CHARS)
    const cwd = await workspaceFor(ctx, sessionId)
    const report = buildReadingReport({ sessionId, position: body.position, window: body.window })
    if (!report) throw httpError(400, 'sessionId required')
    // context.json carries the window that reader_read projects; store.reading
    // carries the book position only, so older consumers see a small record.
    await writeReadingSession(cwd, sessionId, report.entry)
    await persistReadingPosition(cwd, sessionId, report.storeEntry)
    send(res, 200, { ok: true })
  } catch (error) {
    handleRouteError(res, error)
  }
}

function readerToolScope(ctx, toolName, exec) {
  const agent = exec && exec.agent
  if (!agent) throw new Error(`${toolName} 需要在一个会话中调用：当前工具调用没有关联会话。`)
  try {
    return { agent, cwd: ctx.workingDirectory.get(agent.session) }
  } catch (error) {
    throw new Error(`无法确定阅读位置所在工作区：${String(error?.message || error)}`)
  }
}

function readerFailurePayload(error) {
  return `读取阅读位置失败：${String(error?.message || error)}`
}

/**
 * Reader tools are authored once in the `defineTool` dialect and prefer the
 * runtime-provided `@deepseek-ai/dsh-tools` implementation. A bundle linked from
 * outside the profile cannot resolve that shipped peer unless its package.json
 * declares the peer (the profile runtime routes linked importers through their
 * own peer declarations), so a plain registry definition compiled from the same
 * author spec is used as a fallback instead of silently dropping the tools.
 */
function compileValueSchema(node) {
  if (!isRecordObject(node)) return { type: 'json' }
  if (node.type === 'object') {
    const properties = {}
    const required = []
    for (const [key, child] of Object.entries(isRecordObject(node.properties) ? node.properties : {})) {
      properties[key] = compileValueSchema(child)
      if (isRecordObject(child) && child.required === true) required.push(key)
    }
    return {
      type: 'object',
      additionalProperties: node.additionalProperties === true,
      properties,
      ...(required.length ? { required } : {}),
    }
  }
  if (node.type === 'array') {
    return { type: 'array', ...(isRecordObject(node.items) ? { items: compileValueSchema(node.items) } : {}) }
  }
  const out = { type: node.type }
  if (typeof node.description === 'string') out.description = node.description
  if (Array.isArray(node.enum)) out.enum = [...node.enum]
  return out
}

function compileParameterSchema(parameters) {
  return compileValueSchema({ type: 'object', properties: parameters, additionalProperties: false })
}

function fallbackToolDefinition(spec) {
  return {
    name: spec.name,
    description: spec.description,
    parameters: compileParameterSchema(spec.parameters),
    output: {
      schema: compileValueSchema(spec.output.schema),
      render: spec.output.render,
      ...(typeof spec.output.presentationMeta === 'function' ? { presentationMeta: spec.output.presentationMeta } : {}),
    },
    execute: spec.execute,
    ...(typeof spec.presentCall === 'function' ? { presentCall: spec.presentCall } : {}),
    ...(typeof spec.presentResult === 'function' ? { presentResult: spec.presentResult } : {}),
    ...(typeof spec.isConcurrencySafe === 'function' ? { isConcurrencySafe: spec.isConcurrencySafe } : {}),
  }
}

function readerToolSpecs(ctx) {
  return [
    {
      name: 'reader_context',
      description:
        '读取用户当前正在阅读的电子书、章节与阅读位置。当前会话的阅读位置由 dsh-reader 插件从阅读器客户端上报；用户说“这段”“上文”“接着往下”时先调用它。',
      parameters: {},
      presentCall: () => ({ card: 'generic', title: '读取阅读位置', kind: 'read' }),
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            found: { type: 'boolean', required: true, description: '是否已收到当前会话的阅读位置。' },
            summary: { type: 'string', required: true, description: '可直接展示给模型的阅读位置摘要。' },
            book: { type: 'string', required: true },
            path: { type: 'string', required: true, description: '相对工作区的书籍路径。' },
            chapterTitle: { type: 'string', required: true },
            page: { type: 'integer', required: true },
            total: { type: 'integer', required: true },
            percent: { type: 'integer', required: true },
            hasWindow: { type: 'boolean', required: true, description: '是否已收到当前阅读窗口文本。' },
            windowTitle: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.summary }],
      },
      async execute(_args, exec) {
        const { agent, cwd } = readerToolScope(ctx, 'reader_context', exec)
        try {
          const context = await readReadingContext(cwd)
          return buildReaderContextPayload(pickReaderTarget(context, agent.id))
        } catch (error) {
          return { ...buildReaderContextPayload(undefined), summary: readerFailurePayload(error) }
        }
      },
    },
    {
      name: 'reader_read',
      description:
        '读取用户最近一次上报的阅读窗口正文。窗口由阅读器客户端上报：PDF 是当前页前后几页，文本类书是当前滚动位置附近的片段，单次最多返回 8000 字；宿主不解析 PDF/EPUB 源文件，无法跨章或检索全书。',
      parameters: {
        mode: {
          type: 'string',
          enum: ['around', 'chapter', 'toc', 'search'],
          description: '读取方式：around=窗口正文（默认）；chapter=窗口正文并在前面标出当前章节标题；toc=只返回当前章节标题（不是全书目录）；search=只在窗口内查找关键词。窗口不包含用户要看的内容时，请让用户翻页或滚动后再读。',
        },
        query: { type: 'string', description: 'search 模式下在窗口内查找的关键词。' },
        limit: { type: 'integer', description: '返回文本的最大字数，默认 8000，上限 8000。' },
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `读取阅读窗口（${args?.mode || 'around'}）`,
        kind: 'read',
        ...(args?.query ? { rawInput: { query: args.query } } : {}),
      }),
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            found: { type: 'boolean', required: true },
            mode: { type: 'string', required: true },
            title: { type: 'string', required: true, description: '书名或窗口标题。' },
            text: { type: 'string', required: true },
            truncated: { type: 'boolean', required: true },
            chapters: { type: 'array', required: true, items: { type: 'string' } },
            matches: { type: 'array', required: true, items: { type: 'string' } },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.title ? `《${value.title}》\n\n${value.text}` : value.text }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const { agent, cwd } = readerToolScope(ctx, 'reader_read', exec)
        try {
          const context = await readReadingContext(cwd)
          return buildReaderReadPayload(pickReaderTarget(context, agent.id), args || {})
        } catch (error) {
          return { ...buildReaderReadPayload(undefined, args || {}), text: readerFailurePayload(error) }
        }
      },
    },
  ]
}

async function registerReaderTools(ctx, disposers, isReleased) {
  let defineTool = null
  try {
    const tools = await import('@deepseek-ai/dsh-tools')
    if (typeof tools.defineTool === 'function') defineTool = tools.defineTool
  } catch {
    // The linked-bundle fallback below registers the same tools without the peer.
  }
  const specs = readerToolSpecs(ctx)
  const registerAll = (build) => {
    const registered = []
    try {
      for (const spec of specs) {
        const dispose = ctx.tools.register(build(spec))
        if (isReleased()) dispose()
        else registered.push(dispose)
      }
      return registered
    } catch (error) {
      for (const dispose of registered) {
        try {
          dispose()
        } catch {
          /* half-registered set is already gone */
        }
      }
      throw error
    }
  }
  try {
    const registered = registerAll(defineTool ? (spec) => defineTool(spec) : fallbackToolDefinition)
    for (const dispose of registered) disposers.push(dispose)
    return
  } catch (error) {
    if (!defineTool) throw error
    // A shipped implementation rejected the spec; keep the capability through
    // the plain definitions instead of leaving the tools missing.
  }
  const registered = registerAll(fallbackToolDefinition)
  for (const dispose of registered) disposers.push(dispose)
}

async function handleGet(ctx, request) {
  const url = new URL(request.url, 'http://local')
  const pathname = url.pathname
  try {
    const cwd = await workspaceFor(ctx, url.searchParams.get('sessionId'))
    if (pathname === `${ROOT}/api/session`) return json({ cwd })
    if (pathname === `${ROOT}/api/list`) return await listDir(cwd, url.searchParams.get('dir'))
    if (pathname === `${ROOT}/api/file`) return await readFile(cwd, url.searchParams.get('path'))
    return json({ error: 'not found' }, 404)
  } catch (error) {
    const status = typeof error?.status === 'number' ? error.status : 500
    return json({ error: String(error?.message || error) }, status)
  }
}

function assetRoute(request) {
  const pathname = new URL(request.url, 'http://local').pathname
  return serveAsset(pathname.slice(`${ROOT}/assets/`.length))
}

export function apply(ctx) {
  const disposers = []
  const add = (route) => disposers.push(ctx.webServer.register(route))
  add({ kind: 'prefix', path: `${ROOT}/assets`, resource: (request) => assetRoute(request) })
  for (const name of ['session', 'list', 'file']) {
    add({ kind: 'exact', path: `${ROOT}/api/${name}`, resource: (request) => handleGet(ctx, request) })
  }
  add({ kind: 'exact', path: `${ROOT}/api/store`, handler: (req, res) => storeRoute(ctx, req, res) })
  add({ kind: 'exact', path: `${ROOT}/api/mutate`, handler: (req, res) => mutateRoute(ctx, req, res) })
  add({ kind: 'exact', path: `${ROOT}/api/explain`, handler: (req, res) => explainRoute(ctx, req, res) })
  add({ kind: 'exact', path: `${ROOT}/api/extract`, handler: (req, res) => extractRoute(ctx, req, res) })
  add({ kind: 'exact', path: `${ROOT}/api/guide`, handler: (req, res) => guideRoute(ctx, req, res) })
  add({ kind: 'exact', path: `${ROOT}/api/concept/ask`, handler: (req, res) => askRoute(ctx, req, res) })
  add({ kind: 'exact', path: `${ROOT}/api/export`, handler: (req, res) => exportRoute(ctx, req, res) })
  add({ kind: 'exact', path: `${ROOT}/api/import`, handler: (req, res) => importRoute(ctx, req, res) })
  add({ kind: 'exact', path: `${ROOT}/api/models`, handler: (req, res) => modelsRoute(ctx, req, res) })
  add({ kind: 'exact', path: `${ROOT}/api/translate`, handler: (req, res) => translateRoute(ctx, req, res) })
  add({ kind: 'exact', path: `${ROOT}/api/eval/judge`, handler: (req, res) => judgeRoute(ctx, req, res) })
  add({ kind: 'exact', path: `${ROOT}/api/backups`, handler: (req, res) => backupsRoute(ctx, req, res) })
  add({ kind: 'exact', path: `${ROOT}/api/restore`, handler: (req, res) => restoreRoute(ctx, req, res) })
  add({ kind: 'exact', path: `${ROOT}/api/context`, handler: (req, res) => contextRoute(ctx, req, res) })
  let released = false
  const release = () => {
    if (released) return
    released = true
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* already released */
      }
    }
  }
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    // Importing the shipped tool package and registering are both best-effort:
    // a failure must keep every reader route above alive, and the linked-bundle
    // fallback inside registerReaderTools still registers both tools.
    registerReaderTools(ctx, disposers, () => released).catch((error) => {
      if (typeof ctx.logger?.warn === 'function') {
        ctx.logger.warn(`dsh-reader: reader_context/reader_read 注册失败：${String(error?.message || error)}`)
      }
    })
  }
  // Own the registrations on this plugin's fiber as well as on unload.
  ctx.effect(() => release)
  return release
}
