import { normalizeRelPath } from './util.js'

/** Newest annotation timestamp in a doc entry, 0 when it has none. */
function newestAnnotationAt(doc) {
  let newest = 0
  for (const annotation of Array.isArray(doc.annotations) ? doc.annotations : []) {
    const at = Number(annotation && (annotation.createdAt ?? annotation.at))
    if (Number.isFinite(at) && at > newest) newest = at
  }
  return newest
}

/**
 * Every stale document entry that shares the current path, still carries
 * annotations and belongs to a different fingerprint. A document that was
 * edited several times leaves one entry per version, so callers must migrate
 * all of them instead of only the first one found.
 * Ordered by most recently annotated first, which is the version the reader
 * is most likely to recognise.
 * @param {Record<string, {path?: string, annotations?: unknown[]}>} docs
 * @param {string} path current document path
 * @param {string} key current fingerprint
 * @returns {Array<{fromKey: string, count: number, at: number}>}
 */
export function staleDocsFor(docs, path, key) {
  const found = []
  for (const [docKey, doc] of Object.entries(docs || {})) {
    if (docKey === key) continue
    if (!doc || normalizeRelPath(doc.path) !== normalizeRelPath(path)) continue
    const annotations = Array.isArray(doc.annotations) ? doc.annotations : []
    if (annotations.length === 0) continue
    found.push({ fromKey: docKey, count: annotations.length, at: newestAnnotationAt(doc) })
  }
  return found.sort((a, b) => b.at - a.at || b.count - a.count)
}

/**
 * The relink offer shown above the document, or null when nothing is stale.
 * `count` is the total number of annotations waiting to be merged.
 * @param {Record<string, {path?: string, annotations?: unknown[]}>} docs
 * @param {string} path current document path
 * @param {string} key current fingerprint
 */
export function relinkPlan(docs, path, key) {
  const entries = staleDocsFor(docs, path, key)
  if (entries.length === 0) return null
  return { entries, count: entries.reduce((sum, entry) => sum + entry.count, 0) }
}

/**
 * Find one stale document entry that shares the current path but has a
 * different fingerprint and still carries annotations to migrate.
 * @param {Record<string, {path?: string, annotations?: unknown[]}>} docs
 * @param {string} path current document path
 * @param {string} key current fingerprint
 */
export function staleDocFor(docs, path, key) {
  const [first] = staleDocsFor(docs, path, key)
  return first ? { fromKey: first.fromKey, count: first.count } : null
}
