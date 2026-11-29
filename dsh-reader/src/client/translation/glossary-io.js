import { normalizeGlossary, normalizeGlossaryTerm } from '../../../lib/glossary.js'

function parseCsv(text) {
  const rows = []
  let row = []
  let cell = ''
  let quoted = false
  const source = String(text || '')
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') {
        cell += '"'
        index += 1
      } else if (char === '"') {
        quoted = false
      } else {
        cell += char
      }
      continue
    }
    if (char === '"') {
      quoted = true
    } else if (char === ',') {
      row.push(cell)
      cell = ''
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[index + 1] === '\n') index += 1
      row.push(cell)
      if (row.some((value) => value.trim())) rows.push(row)
      row = []
      cell = ''
    } else {
      cell += char
    }
  }
  row.push(cell)
  if (row.some((value) => value.trim())) rows.push(row)
  return rows
}

/** Parse JSON or CSV glossary text into normalized terms plus row errors. */
export function parseGlossaryImport(text, { docKey = '' } = {}) {
  let raw = []
  const source = String(text || '').trim()
  if (!source) return { terms: [], errors: ['empty input'] }
  if (source.startsWith('[') || source.startsWith('{')) {
    let parsed
    try {
      parsed = JSON.parse(source)
    } catch (error) {
      return { terms: [], errors: [`JSON: ${error.message}`] }
    }
    raw = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.terms) ? parsed.terms : []
  } else {
    const rows = parseCsv(source)
    if (rows.length === 0) return { terms: [], errors: ['empty CSV'] }
    const header = rows[0].map((value) => value.trim().toLowerCase())
    const hasHeader = header.includes('term') && header.includes('translation')
    const columns = hasHeader ? header : ['term', 'translation', 'scope', 'casesensitive', 'note']
    const body = hasHeader ? rows.slice(1) : rows
    raw = body.map((row) =>
      Object.fromEntries(columns.map((column, index) => [column, row[index] ?? ''])),
    )
  }
  const errors = []
  const terms = []
  const seen = new Set()
  raw.forEach((item, index) => {
    const term = normalizeGlossaryTerm({
      term: item.term ?? item.source ?? '',
      translation: item.translation ?? item.target ?? '',
      scope: item.scope === docKey || item.scope === 'global' ? item.scope : item.scope === 'book' ? docKey : item.scope || 'global',
      caseSensitive: item.caseSensitive === true || item.caseSensitive === 'true' || item.casesensitive === 'true',
      note: item.note || '',
    })
    if (!term) {
      errors.push(`row ${index + 1}: term and translation are required`)
      return
    }
    const key = `${term.scope}\u0000${term.term.toLowerCase()}`
    if (seen.has(key)) {
      errors.push(`row ${index + 1}: duplicate ${term.term}`)
      return
    }
    seen.add(key)
    terms.push(term)
  })
  return { terms, errors }
}

export function glossaryToCsv(terms) {
  const escape = (value) => {
    const text = String(value ?? '')
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  const lines = [['term', 'translation', 'scope', 'caseSensitive', 'note'].join(',')]
  for (const term of terms || []) {
    lines.push([term.term, term.translation, term.scope, term.caseSensitive ? 'true' : 'false', term.note || ''].map(escape).join(','))
  }
  return lines.join('\n') + '\n'
}

export function mergeGlossary(existing, incoming, docKey = '') {
  const merged = normalizeGlossary(existing)
  const byKey = new Map(merged.terms.map((term) => [`${term.scope}\u0000${term.term.toLowerCase()}`, term]))
  for (const term of incoming || []) {
    byKey.set(`${term.scope}\u0000${term.term.toLowerCase()}`, term)
  }
  const terms = [...byKey.values()]
  if (terms.length > 500) terms.length = 500
  return normalizeGlossary({ terms })
}
