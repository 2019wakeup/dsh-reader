import fs from 'node:fs/promises'
import path from 'node:path'
import { migrateV1 } from './migrate.js'
import { defaultPrefs } from './prefs.js'
import { normalizeGlossary } from './glossary.js'
import { MAX_READING_SESSIONS, MAX_SESSION_ID_CHARS, normalizeReaderPosition } from './reader-context.js'
import { toPosix } from './paths.js'
import { TRANSLATE_LANGUAGES, TRANSLATE_SOURCES } from './translate.js'
import { writeFileAtomic } from './atomic-write.js'

const DATA_DIR = '.dsh-reader'
const STORE_FILE = 'store.json'
const BACKUP_DIR = 'backups'
const BACKUP_KEEP = 5

let backupSequence = 0

export function emptyStore() {
  return {
    version: 2,
    revision: 0,
    prefs: defaultPrefs(),
    glossary: { version: 1, terms: [] },
    translationStats: emptyTranslationStats(),
    translationFeedback: [],
    concepts: {},
    docs: {},
    reading: {},
    debug: { lastSent: [], lastError: null, errors: [] },
  }
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizePrefs(raw) {
  const base = defaultPrefs()
  if (!isRecord(raw)) return base
  const number = (value, fallback, min, max) => {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback
  }
  return {
    fontSize: number(raw.fontSize, base.fontSize, 14, 26),
    lineHeight: number(raw.lineHeight, base.lineHeight, 1.2, 2.4),
    theme: ['system', 'light', 'dark', 'sepia'].includes(raw.theme) ? raw.theme : base.theme,
    hoverDelay: number(raw.hoverDelay, base.hoverDelay, 80, 600),
    cardTrigger: ['hover', 'click', 'off'].includes(raw.cardTrigger) ? raw.cardTrigger : base.cardTrigger,
    pdfSpread: typeof raw.pdfSpread === 'boolean' ? raw.pdfSpread : base.pdfSpread,
    pageKeys: ['arrows', 'jk'].includes(raw.pageKeys) ? raw.pageKeys : base.pageKeys,
    model:
      raw.model && typeof raw.model === 'object' && typeof raw.model.provider === 'string' && typeof raw.model.model === 'string'
        ? { provider: raw.model.provider.slice(0, 120), model: raw.model.model.slice(0, 120) }
        : null,
    drawerWidth: number(raw.drawerWidth, base.drawerWidth, 240, 1100),
    mapWidth: number(raw.mapWidth, base.mapWidth, 320, 1200),
    chatWidth: number(raw.chatWidth, base.chatWidth, 320, 720),
    translateFrom: normalizeTranslateFrom(raw, base),
    translateFromExplicit: normalizeTranslateFromExplicit(raw, base),
    translateTo: TRANSLATE_LANGUAGES.includes(raw.translateTo) ? raw.translateTo : base.translateTo,
    guideDepth: ['quick', 'standard'].includes(raw.guideDepth) ? raw.guideDepth : base.guideDepth,
    motion: ['system', 'full', 'off'].includes(raw.motion) ? raw.motion : base.motion,
    pdfPrefetch: typeof raw.pdfPrefetch === 'boolean' ? raw.pdfPrefetch : base.pdfPrefetch,
    staleBadge: typeof raw.staleBadge === 'boolean' ? raw.staleBadge : base.staleBadge,
  }
}

/**
 * 0.15 shipped `translateFrom: 'en'` as the default and `applyPrefs` had no
 * branch for it, so every store ever written holds `en` whether or not the
 * reader chose it. Without the explicit marker, treat `en` as "never set" and
 * fall back to detection; a value the user really picked carries the marker.
 */
function normalizeTranslateFrom(raw, base) {
  if (!TRANSLATE_SOURCES.includes(raw.translateFrom)) return base.translateFrom
  if (raw.translateFromExplicit === true) return raw.translateFrom
  return raw.translateFrom === 'en' ? 'auto' : raw.translateFrom
}

function normalizeTranslateFromExplicit(raw, base) {
  if (raw.translateFromExplicit === true && TRANSLATE_SOURCES.includes(raw.translateFrom)) return true
  if (!TRANSLATE_SOURCES.includes(raw.translateFrom)) return base.translateFromExplicit
  // A legacy `en` is indistinguishable from the old default; `auto` needs no
  // marker. Any other value proves the reader picked it.
  return raw.translateFrom !== 'en' && raw.translateFrom !== 'auto'
}

function normalizeTranslations(raw) {
  const out = {}
  for (const language of TRANSLATE_LANGUAGES) {
    const map = raw[language]
    if (!isRecord(map)) continue
    const entries = Object.entries(map)
      .filter(([, value]) => typeof value === 'string' && value.trim())
      .slice(-2000)
    if (entries.length > 0) out[language] = Object.fromEntries(entries)
  }
  return out
}

function normalizeTranslationMeta(raw) {
  if (!isRecord(raw)) return {}
  const out = {}
  for (const [language, entries] of Object.entries(raw)) {
    if (!isRecord(entries)) continue
    const map = {}
    for (const [key, entry] of Object.entries(entries)) {
      if (typeof key !== 'string' || key.length > 300 || !isRecord(entry)) continue
      map[key] = {
        at: Number.isFinite(entry.at) ? entry.at : 0,
        model: typeof entry.model === 'string' ? entry.model.slice(0, 160) : '',
        prompt: Number.isFinite(entry.prompt) ? entry.prompt : 0,
        glossary: typeof entry.glossary === 'string' ? entry.glossary.slice(0, 64) : 'none',
        from: typeof entry.from === 'string' ? entry.from.slice(0, 16) : 'auto',
        chars: Number.isFinite(entry.chars) ? entry.chars : 0,
      }
    }
    if (Object.keys(map).length > 0) out[language] = map
  }
  return out
}

function normalizeTranslationOverrides(raw) {
  if (!isRecord(raw)) return {}
  const out = {}
  for (const [language, entries] of Object.entries(raw)) {
    if (!isRecord(entries)) continue
    const map = {}
    for (const [key, entry] of Object.entries(entries)) {
      if (typeof key !== 'string' || key.length > 300) continue
      const text = typeof entry === 'string' ? entry : isRecord(entry) ? entry.text : ''
      if (typeof text !== 'string' || !text.trim()) continue
      map[key] = { text: text.trim(), at: isRecord(entry) && Number.isFinite(entry.at) ? entry.at : 0 }
    }
    if (Object.keys(map).length > 0) out[language] = map
  }
  return out
}

function normalizeDocs(raw) {
  if (!isRecord(raw)) return {}
  const docs = {}
  for (const [key, doc] of Object.entries(raw)) {
    if (!isRecord(doc)) continue
    docs[key] = {
      path: typeof doc.path === 'string' ? toPosix(doc.path) : '',
      size: Number.isFinite(doc.size) ? doc.size : 0,
      mtime: Number.isFinite(doc.mtime) ? doc.mtime : 0,
      annotations: Array.isArray(doc.annotations)
        ? doc.annotations.filter((item) => isRecord(item))
        : [],
      positions: isRecord(doc.positions) ? doc.positions : {},
      ...(isRecord(doc.translations) && Object.keys(doc.translations).length
        ? { translations: normalizeTranslations(doc.translations) }
        : {}),
      ...(isRecord(doc.translationMeta) && Object.keys(doc.translationMeta).length
        ? { translationMeta: normalizeTranslationMeta(doc.translationMeta) }
        : {}),
      ...(isRecord(doc.translationOverrides) && Object.keys(doc.translationOverrides).length
        ? { translationOverrides: normalizeTranslationOverrides(doc.translationOverrides) }
        : {}),
      // Guides are generated as `parts` (one entry per 篇章) while older builds
      // wrote `sections`. Normalizing only the older shape silently dropped every
      // generated guide on the next read+write, so accept both.
      ...(isRecord(doc.guide) && (Array.isArray(doc.guide.sections) || Array.isArray(doc.guide.parts))
        ? {
            guide: {
              ...doc.guide,
              ...(Array.isArray(doc.guide.sections)
                ? { sections: doc.guide.sections.filter((section) => isRecord(section)) }
                : {}),
              ...(Array.isArray(doc.guide.parts)
                ? { parts: doc.guide.parts.filter((part) => isRecord(part)) }
                : {}),
              questions: Array.isArray(doc.guide.questions) ? doc.guide.questions : [],
            },
          }
        : {}),
    }
  }
  return docs
}

function normalizeFailure(raw) {
  if (!isRecord(raw)) return null
  return {
    at: Number.isFinite(raw.at) ? raw.at : 0,
    route: typeof raw.route === 'string' ? raw.route.slice(0, 40) : 'explain',
    term: typeof raw.term === 'string' ? raw.term.slice(0, 80) : '',
    depth: raw.depth === 'full' ? 'full' : 'quick',
    status: Number.isFinite(raw.status) ? raw.status : 0,
    message: typeof raw.message === 'string' ? raw.message.slice(0, 300) : '',
  }
}

function normalizeDebug(raw) {
  const lastSent = raw && Array.isArray(raw.lastSent)
    ? raw.lastSent
        .filter((item) => isRecord(item) && typeof item.preview === 'string')
        .slice(-10)
        .map((item) => ({
          at: Number.isFinite(item.at) ? item.at : 0,
          kind: typeof item.kind === 'string' ? item.kind : 'explain',
          preview: item.preview.slice(0, 120),
          chars: Number.isFinite(item.chars) ? item.chars : 0,
        }))
    : []
  const errors = raw && Array.isArray(raw.errors)
    ? raw.errors.map(normalizeFailure).filter(Boolean).slice(-5)
    : []
  const lastError = (raw && normalizeFailure(raw.lastError)) || errors[errors.length - 1] || null
  return { lastSent, lastError, errors }
}

function normalizeReading(raw) {
  if (!isRecord(raw)) return {}
  const entries = []
  for (const [sessionId, entry] of Object.entries(raw)) {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > MAX_SESSION_ID_CHARS) continue
    if (!isRecord(entry)) continue
    entries.push([
      sessionId,
      {
        ...normalizeReaderPosition(entry),
        updatedAt:
          typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) && entry.updatedAt >= 0 ? entry.updatedAt : 0,
      },
    ])
  }
  entries.sort((left, right) => right[1].updatedAt - left[1].updatedAt)
  return Object.fromEntries(entries.slice(0, MAX_READING_SESSIONS))
}

export function emptyTranslationStats() {
  return { requests: 0, blocks: 0, chars: 0, cacheHits: 0, generated: 0, failed: 0, totalMs: 0, updatedAt: 0 }
}

function normalizeTranslationStats(raw) {
  const base = emptyTranslationStats()
  if (!isRecord(raw)) return base
  const number = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0)
  return {
    requests: number(raw.requests),
    blocks: number(raw.blocks),
    chars: number(raw.chars),
    cacheHits: number(raw.cacheHits),
    generated: number(raw.generated),
    failed: number(raw.failed),
    totalMs: number(raw.totalMs),
    updatedAt: number(raw.updatedAt),
  }
}

function normalizeTranslationFeedback(raw) {
  if (!Array.isArray(raw)) return []
  const categories = new Set(['term', 'omission', 'addition', 'format', 'tone', 'other'])
  return raw
    .filter((item) => isRecord(item))
    .slice(-100)
    .map((item, index) => ({
      id: typeof item.id === 'string' && item.id ? item.id.slice(0, 120) : `fb-${index}`,
      docKey: typeof item.docKey === 'string' ? item.docKey.slice(0, 200) : '',
      lang: typeof item.lang === 'string' ? item.lang.slice(0, 16) : 'zh',
      contentHash: typeof item.contentHash === 'string' ? item.contentHash.slice(0, 300) : '',
      category: categories.has(item.category) ? item.category : 'other',
      note: typeof item.note === 'string' ? item.note.slice(0, 500) : '',
      at: Number.isFinite(item.at) ? item.at : 0,
    }))
}

/**
 * 一个词只属于它被解释时的那份文档。同一个词在另一本书里往往是另一个意思，
 * 因此概念不能只按词面去重。`docPath` 存工作区相对路径（文件改了内容路径不变），
 * 而 `docKey` 是内容指纹，每次修改都会变，所以只能用来回溯归属。
 */
function normalizeConcepts(raw, docs) {
  if (!isRecord(raw)) return {}
  const pathFor = (docKey) => {
    if (typeof docKey !== 'string' || !docKey) return ''
    const doc = docs[docKey]
    return doc && typeof doc.path === 'string' ? toPosix(doc.path) : ''
  }
  const concepts = {}
  for (const [id, concept] of Object.entries(raw)) {
    if (!isRecord(concept)) continue
    const explicit = typeof concept.docPath === 'string' ? toPosix(concept.docPath) : ''
    const evidence = pathFor(concept.evidence && concept.evidence.docKey)
    const occurrence = Array.isArray(concept.occurrences)
      ? concept.occurrences.map((item) => pathFor(item && item.docKey)).find(Boolean) || ''
      : ''
    // null 表示无法归属（从工具栏发起、或该文档已从书架删除），它们留在「未归属」里，
    // 而不会出现在每一份文档的词库中。
    concepts[id] = { ...concept, docPath: explicit || evidence || occurrence || null }
  }
  return concepts
}

function normalizeV2(raw) {
  const base = emptyStore()
  const docs = normalizeDocs(raw.docs)
  return {
    version: 2,
    revision: Number.isFinite(raw.revision) ? raw.revision : 0,
    prefs: normalizePrefs(raw.prefs),
    glossary: normalizeGlossary(raw.glossary),
    translationStats: normalizeTranslationStats(raw.translationStats),
    translationFeedback: normalizeTranslationFeedback(raw.translationFeedback),
    concepts: normalizeConcepts(raw.concepts, docs),
    docs,
    reading: normalizeReading(raw.reading),
    debug: normalizeDebug(raw.debug),
  }
}

export function storePath(cwd) {
  return path.join(cwd, DATA_DIR, STORE_FILE)
}

export function backupDir(cwd) {
  return path.join(cwd, DATA_DIR, BACKUP_DIR)
}

/**
 * Keep the previous store on disk before a write or migration.
 * The newest five snapshots are retained.
 */
export async function backupStore(cwd) {
  let raw
  try {
    raw = await fs.readFile(storePath(cwd))
  } catch {
    return null
  }
  const dir = backupDir(cwd)
  await fs.mkdir(dir, { recursive: true })
  backupSequence += 1
  const name = `store-${Date.now()}-${backupSequence}.json`
  await fs.writeFile(path.join(dir, name), raw)
  const entries = (await fs.readdir(dir)).filter((entry) => /^store-.*\.json$/.test(entry)).sort()
  for (const stale of entries.slice(0, Math.max(0, entries.length - BACKUP_KEEP))) {
    await fs.rm(path.join(dir, stale), { force: true }).catch(() => {})
  }
  return name
}

export async function listBackups(cwd) {
  let entries
  try {
    entries = await fs.readdir(backupDir(cwd))
  } catch {
    return []
  }
  const files = entries.filter((entry) => /^store-.*\.json$/.test(entry)).sort()
  const out = []
  for (const name of files) {
    try {
      const stat = await fs.stat(path.join(backupDir(cwd), name))
      out.push({ name, size: stat.size, at: stat.mtimeMs })
    } catch {
      /* skip unreadable snapshot */
    }
  }
  return out
}

async function newestReadableBackup(cwd) {
  const backups = await listBackups(cwd)
  for (const backup of backups.reverse()) {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(backupDir(cwd), backup.name), 'utf8'))
      if (!raw || typeof raw !== 'object') continue
      if (raw.version === 2) return normalizeV2(raw)
      if (raw.version === 1) return await migrateV1(cwd, raw)
    } catch {
      /* try the next snapshot */
    }
  }
  return null
}

/**
 * Read the workspace store. A corrupt file falls back to the newest readable
 * backup instead of looking like an empty library.
 * @param {string} cwd workspace directory
 */
export async function readStore(cwd) {
  let raw
  try {
    raw = JSON.parse(await fs.readFile(storePath(cwd), 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyStore()
    return (await newestReadableBackup(cwd)) || emptyStore()
  }
  if (!raw || typeof raw !== 'object') return (await newestReadableBackup(cwd)) || emptyStore()
  if (raw.version === 2) return normalizeV2(raw)
  if (raw.version === 1) {
    const migrated = await migrateV1(cwd, raw)
    await backupStore(cwd)
    await writeStore(cwd, migrated, { backup: false })
    return migrated
  }
  return normalizeV2(raw)
}

export async function writeStore(cwd, store, options = {}) {
  if (options.backup !== false) await backupStore(cwd)
  const dir = path.join(cwd, DATA_DIR)
  await fs.mkdir(dir, { recursive: true })
  const file = storePath(cwd)
  await writeFileAtomic(file, JSON.stringify(normalizeV2(store), null, 2))
}

const writeQueues = new Map()

/**
 * Serialize one read-modify-write per workspace so concurrent edits merge
 * instead of overwriting each other.
 * @param {string} cwd workspace directory
 * @param {(store: object) => object | Promise<object>} mutate applied to the latest store
 */
export function mutateStore(cwd, mutate) {
  const key = path.resolve(cwd)
  const previous = writeQueues.get(key) || Promise.resolve()
  const run = previous.then(async () => {
    const store = await readStore(cwd)
    const next = (await mutate(store)) || store
    next.revision = (Number(store.revision) || 0) + 1
    await writeStore(cwd, next)
    return next
  })
  writeQueues.set(key, run.then(() => undefined, () => undefined))
  return run
}

/** Restore the newest readable backup into the live store. */
export async function restoreLatestBackup(cwd) {
  const backups = await listBackups(cwd)
  for (const backup of backups.reverse()) {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(backupDir(cwd), backup.name), 'utf8'))
      let store
      if (raw && raw.version === 2) store = normalizeV2(raw)
      else if (raw && raw.version === 1) store = await migrateV1(cwd, raw)
      else continue
      await writeStore(cwd, store)
      return { store, name: backup.name }
    } catch {
      /* try the next snapshot */
    }
  }
  return null
}

/** Create or refresh one document entry without touching its annotations. */
export function upsertDoc(store, input) {
  if (!isRecord(store.docs)) store.docs = {}
  const docKey = input.docKey
  const current = store.docs[docKey] || {
    path: '',
    size: 0,
    mtime: 0,
    annotations: [],
    positions: {},
  }
  store.docs[docKey] = {
    ...current,
    path: toPosix(input.path || current.path),
    size: Number.isFinite(input.size) ? input.size : current.size,
    mtime: Number.isFinite(input.mtime) ? input.mtime : current.mtime,
    annotations: Array.isArray(input.annotations) ? input.annotations : current.annotations,
    positions: isRecord(input.positions) ? input.positions : current.positions,
  }
  return store.docs[docKey]
}
