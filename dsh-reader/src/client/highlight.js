/**
 * Dependency-free syntax highlighting for fenced code blocks.
 *
 * The reader ships as one concatenated browser bundle, so pulling a
 * highlighter runtime would mean vendoring another ~100KB asset and loading it
 * on demand. Reading code blocks only need a stable, readable color pass, so
 * this module keeps a small tokenizer and a table of language hints instead.
 *
 * Every branch escapes the source itself; the only markup added is
 * `<span class="rd-tk-*">`, which the sanitizer keeps out of untrusted HTML.
 */

const HL_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

export function hlEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HL_ESCAPES[ch])
}

function hlSpan(kind, value) {
  return `<span class="rd-tk-${kind}">${hlEscape(value)}</span>`
}

const WORDS = (value) => new Set(String(value || '').split(/\s+/).filter(Boolean))

const C_KEYWORDS = WORDS(
  'abstract as async await break case catch class const continue debugger default defer delete do else enum export extends false final finally fn for from function get goto if impl implements import in instanceof interface is let loop match mod move mut namespace new of package private protected pub public readonly ref return self set static struct super switch this throw trait true try type typeof unsafe use var void where while with yield',
)
const C_TYPES = WORDS(
  'any bigint bool boolean byte char complex double dynamic error float int long number object rune short signed size_t string symbol uint unsigned unknown usize',
)
const C_LITERALS = WORDS('true false null undefined None nil None Some Ok Err iota')

const PY_KEYWORDS = WORDS(
  'and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield',
)
const PY_TYPES = WORDS('bool bytes dict float frozenset int list object set str tuple type')
const PY_LITERALS = WORDS('None True False self cls NotImplemented Ellipsis')

const SH_KEYWORDS = WORDS(
  'alias break case continue do done elif else esac eval exec exit export fi for function if in local printf read readonly return select set shift source then time trap typeset unset until wait while echo cd pwd test',
)
const GO_KEYWORDS = WORDS(
  'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var',
)
const GO_TYPES = WORDS('bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr uintptr')
const GO_LITERALS = WORDS('true false nil iota')

const RS_KEYWORDS = WORDS(
  'as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self static struct super trait type unsafe use where while',
)
const RS_TYPES = WORDS('bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize')
const RS_LITERALS = WORDS('true false None Some Ok Err')

const RB_KEYWORDS = WORDS(
  'alias and begin break case class def defined do else elsif end ensure for if in module next not or redo rescue retry return self super then true undef unless until when while yield',
)
const RB_LITERALS = WORDS('true false nil')

const PHP_KEYWORDS = WORDS(
  'abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile eval exit extends final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface isset list match namespace new or print private protected public readonly require require_once return static switch throw trait try unset use var while xor yield',
)

const SQL_KEYWORDS = WORDS(
  'all alter and as asc avg between by case count create default delete desc distinct drop else end exists foreign from group having in index inner insert into is join key left like limit max min not null offset on or order outer primary references right select set sum table then union unique update values view when where with',
)

const HL_LANGUAGES = {
  js: { line: ['//'], block: [['/*', '*/']], quotes: [['"', false], ["'", false], ['`', true]], keywords: C_KEYWORDS, types: C_TYPES, literals: C_LITERALS, classAfter: WORDS('class extends new'), vars: true },
  ts: { line: ['//'], block: [['/*', '*/']], quotes: [['"', false], ["'", false], ['`', true]], keywords: C_KEYWORDS, types: C_TYPES, literals: C_LITERALS, classAfter: WORDS('class extends new interface implements'), vars: true },
  py: { line: ['#'], block: [], quotes: [['"""', true], ["'''", true], ['"', false], ["'", false]], keywords: PY_KEYWORDS, types: PY_TYPES, literals: PY_LITERALS, decorators: true },
  sh: { line: ['#'], block: [], quotes: [['"', true], ["'", false]], keywords: SH_KEYWORDS, literals: C_LITERALS, vars: true },
  go: { line: ['//'], block: [['/*', '*/']], quotes: [['`', true], ['"', false], ["'", false]], keywords: GO_KEYWORDS, types: GO_TYPES, literals: GO_LITERALS },
  rs: { line: ['//'], block: [['/*', '*/']], quotes: [['"', false], ["'", false]], keywords: RS_KEYWORDS, types: RS_TYPES, literals: RS_LITERALS, classAfter: WORDS('struct enum trait') },
  rb: { line: ['#'], block: [], quotes: [['"', true], ["'", false]], keywords: RB_KEYWORDS, literals: RB_LITERALS, vars: true },
  php: { line: ['//', '#'], block: [['/*', '*/']], quotes: [['"', true], ["'", false]], keywords: PHP_KEYWORDS, literals: C_LITERALS, vars: true },
  c: { line: ['//'], block: [['/*', '*/']], quotes: [['"', false], ["'", false]], keywords: C_KEYWORDS, types: C_TYPES, literals: C_LITERALS, classAfter: WORDS('class struct enum union namespace new') },
  java: { line: ['//'], block: [['/*', '*/']], quotes: [['"', true], ["'", false]], keywords: C_KEYWORDS, types: C_TYPES, literals: C_LITERALS, classAfter: WORDS('class interface enum extends implements new') },
  cs: { line: ['//'], block: [['/*', '*/']], quotes: [['"', true], ["'", false]], keywords: C_KEYWORDS, types: C_TYPES, literals: C_LITERALS, classAfter: WORDS('class interface enum record struct new namespace') },
  kt: { line: ['//'], block: [['/*', '*/']], quotes: [['"""', true], ['"', false], ["'", false]], keywords: C_KEYWORDS, types: C_TYPES, literals: C_LITERALS, classAfter: WORDS('class interface object enum new') },
  swift: { line: ['//'], block: [['/*', '*/']], quotes: [['"""', true], ['"', false]], keywords: C_KEYWORDS, types: C_TYPES, literals: C_LITERALS, classAfter: WORDS('class struct enum protocol extension new') },
  sql: { line: ['--'], block: [['/*', '*/']], quotes: [["'", true], ['"', false]], keywords: SQL_KEYWORDS, literals: C_LITERALS, ci: true },
  json: { line: [], block: [], quotes: [['"', true]], keywords: WORDS(''), literals: WORDS('true false null'), keyColon: true },
  yaml: { line: ['#'], block: [], quotes: [['"', false], ["'", false]], keywords: WORDS(''), literals: WORDS('true false null yes no on off'), keyColon: true },
  toml: { line: ['#'], block: [], quotes: [['"""', true], ["'''", true], ['"', false], ["'", false]], keywords: WORDS(''), literals: WORDS('true false'), keyColon: true },
  ini: { line: [';', '#'], block: [], quotes: [['"', false], ["'", false]], keywords: WORDS(''), literals: WORDS('true false'), keyColon: true },
  docker: { line: ['#'], block: [], quotes: [['"', true], ["'", false]], keywords: WORDS('from run cmd entrypoint copy add env expose volume workdir user arg label onbuild shell healthcheck maintainer'), literals: WORDS(''), vars: true },
  make: { line: ['#'], block: [], quotes: [['"', false], ["'", false]], keywords: WORDS('ifeq ifneq ifdef ifndef else endif include define endef export override'), literals: WORDS(''), vars: true },
}

const HL_ALIASES = new Map(
  Object.entries({
    javascript: 'js',
    jsx: 'js',
    mjs: 'js',
    cjs: 'js',
    node: 'js',
    typescript: 'ts',
    tsx: 'ts',
    python: 'py',
    python3: 'py',
    py3: 'py',
    bash: 'sh',
    zsh: 'sh',
    shell: 'sh',
    console: 'sh',
    'shell-session': 'sh',
    sh: 'sh',
    golang: 'go',
    rust: 'rs',
    ruby: 'rb',
    csharp: 'cs',
    'c#': 'cs',
    kotlin: 'kt',
    'c++': 'c',
    cpp: 'c',
    cxx: 'c',
    cc: 'c',
    h: 'c',
    hpp: 'c',
    objc: 'c',
    objectivec: 'c',
    postgres: 'sql',
    postgresql: 'sql',
    mysql: 'sql',
    sqlite: 'sql',
    yml: 'yaml',
    jsonc: 'json',
    json5: 'json',
    dockerfile: 'docker',
    makefile: 'make',
    mk: 'make',
    htm: 'markup',
    html: 'markup',
    xml: 'markup',
    svg: 'markup',
    xhtml: 'markup',
    vue: 'markup',
    svelte: 'markup',
    css: 'css',
    scss: 'css',
    less: 'css',
    diff: 'diff',
    patch: 'diff',
  }),
)

function hlConfig(language) {
  const key = String(language || '').toLowerCase().trim()
  if (!key) return null
  const id = HL_ALIASES.get(key) || key
  if (id === 'markup') return { kind: 'markup' }
  if (id === 'css') return { kind: 'css' }
  if (id === 'diff') return { kind: 'diff' }
  if (id === 'markdown' || id === 'md' || id === 'mdx' || id === 'text' || id === 'txt' || id === 'plaintext') return null
  const config = HL_LANGUAGES[id]
  return config ? { ...config, kind: 'code' } : null
}

const HL_NUMBER = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)/
const HL_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*/
const HL_SPACE = /^\s+/

function hlLineStart(code, index) {
  let cursor = index - 1
  while (cursor >= 0) {
    if (code[cursor] === '\n') return true
    if (code[cursor] !== ' ' && code[cursor] !== '\t') return false
    cursor -= 1
  }
  return true
}

function hlReadString(code, index, quote, multiline) {
  let cursor = index + quote.length
  while (cursor < code.length) {
    const ch = code[cursor]
    if (ch === '\\') {
      cursor += 2
      continue
    }
    if (code.startsWith(quote, cursor)) return cursor + quote.length
    if (!multiline && ch === '\n') return cursor
    cursor += 1
  }
  return code.length
}

function hlNextNonSpace(code, index) {
  let cursor = index
  while (cursor < code.length && (code[cursor] === ' ' || code[cursor] === '\t')) cursor += 1
  return code[cursor] || ''
}

function hlClassify(word, config, code, end) {
  const lower = word.toLowerCase()
  if (config.literals && (config.literals.has(word) || config.literals.has(lower))) return 'lit'
  if (config.keywords && (config.keywords.has(word) || config.keywords.has(lower))) return 'key'
  if (config.types && (config.types.has(word) || config.types.has(lower))) return 'type'
  if (config.classAfter && config.lastWord && config.classAfter.has(config.lastWord.toLowerCase())) return 'type'
  if (hlNextNonSpace(code, end) === '(') return 'fn'
  return ''
}

function hlScanGeneric(code, config) {
  const out = []
  let index = 0
  let lastWord = ''
  while (index < code.length) {
    const rest = code.slice(index)
    const space = rest.match(HL_SPACE)
    if (space) {
      out.push(space[0])
      index += space[0].length
      continue
    }

    const ch = code[index]

    // Line comments. `#` must start a word so `${#arr}` and `a#b` stay code.
    const lineMarker = (config.line || []).find(
      (marker) => code.startsWith(marker, index) && (marker[0] !== '#' || hlLineStart(code, index) || /\s/.test(code[index - 1] || '')),
    )
    if (lineMarker) {
      const stop = code.indexOf('\n', index)
      const end = stop < 0 ? code.length : stop
      out.push(hlSpan('com', code.slice(index, end)))
      index = end
      continue
    }

    const blockMarker = (config.block || []).find(([open]) => code.startsWith(open, index))
    if (blockMarker) {
      const stop = code.indexOf(blockMarker[1], index + blockMarker[0].length)
      const end = stop < 0 ? code.length : stop + blockMarker[1].length
      out.push(hlSpan('com', code.slice(index, end)))
      index = end
      continue
    }

    const quote = (config.quotes || []).find(([mark]) => code.startsWith(mark, index))
    if (quote) {
      const end = hlReadString(code, index, quote[0], quote[1])
      const body = code.slice(index, end)
      const isKey = config.keyColon && /^\s*:/.test(code.slice(end)) && body.length > 1
      out.push(hlSpan(isKey ? 'attr' : 'str', body))
      index = end
      continue
    }

    if (config.decorators && ch === '@') {
      const match = rest.match(/^@[A-Za-z_][A-Za-z0-9_.]*/)
      if (match) {
        out.push(hlSpan('attr', match[0]))
        index += match[0].length
        continue
      }
    }

    if (config.vars && ch === '$') {
      const match = rest.match(/^\$\{[^}\n]*\}|^\$[A-Za-z_][A-Za-z0-9_]*|^\$[0-9@#?*!$-]/)
      if (match) {
        out.push(hlSpan('type', match[0]))
        index += match[0].length
        continue
      }
    }

    if (/[0-9]/.test(ch)) {
      const number = rest.match(HL_NUMBER)
      if (number) {
        out.push(hlSpan('num', number[0]))
        index += number[0].length
        continue
      }
    }

    const ident = rest.match(HL_IDENT)
    if (ident) {
      const word = ident[0]
      const end = index + word.length
      const isKey = config.keyColon && /^\s*:/.test(code.slice(end)) && hlLineStart(code, index)
      const kind = isKey ? 'attr' : hlClassify(word, { ...config, lastWord }, code, end)
      out.push(kind ? hlSpan(kind, word) : hlEscape(word))
      lastWord = word
      index = end
      continue
    }

    out.push(hlEscape(ch))
    index += 1
  }
  return out.join('')
}

function hlScanMarkupTag(tag) {
  const match = tag.match(/^(<\/?)([A-Za-z][\w:.-]*)?([\s\S]*?)(\/?>)$/)
  if (!match) return hlSpan('com', tag)
  const [, open, name, attributes, close] = match
  const out = [`&lt;${open === '</' ? '/' : ''}${name ? hlSpan('tag', name) : ''}`]
  let index = 0
  while (index < attributes.length) {
    const rest = attributes.slice(index)
    const space = rest.match(HL_SPACE)
    if (space) {
      out.push(space[0])
      index += space[0].length
      continue
    }
    const attr = rest.match(/^[A-Za-z_:@#[\].-][\w:.\-@#[\]]*/)
    if (attr) {
      const end = index + attr[0].length
      out.push(/^\s*=/.test(attributes.slice(end)) ? hlSpan('attr', attr[0]) : hlEscape(attr[0]))
      index = end
      continue
    }
    const quote = rest.match(/^("[^"]*"|'[^']*')/)
    if (quote) {
      out.push(hlSpan('str', quote[0]))
      index += quote[0].length
      continue
    }
    out.push(hlEscape(attributes[index]))
    index += 1
  }
  out.push(close === '/>' ? '/&gt;' : '&gt;')
  return out.join('')
}

function hlScanMarkup(code) {
  const out = []
  let index = 0
  while (index < code.length) {
    if (code.startsWith('<!--', index)) {
      const stop = code.indexOf('-->', index + 4)
      const end = stop < 0 ? code.length : stop + 3
      out.push(hlSpan('com', code.slice(index, end)))
      index = end
      continue
    }
    if (code[index] === '<' && /[A-Za-z/!?]/.test(code[index + 1] || '')) {
      let cursor = index + 1
      let quote = ''
      while (cursor < code.length) {
        const ch = code[cursor]
        if (quote) {
          if (ch === quote) quote = ''
        } else if (ch === '"' || ch === "'") {
          quote = ch
        } else if (ch === '>') {
          break
        }
        cursor += 1
      }
      out.push(hlScanMarkupTag(code.slice(index, Math.min(cursor + 1, code.length))))
      index = Math.min(cursor + 1, code.length)
      continue
    }
    const stop = code.indexOf('<', index)
    const end = stop < 0 ? code.length : stop
    out.push(hlEscape(code.slice(index, end)))
    index = end
  }
  return out.join('')
}

function hlScanCss(code) {
  const out = []
  let index = 0
  while (index < code.length) {
    const rest = code.slice(index)
    const space = rest.match(HL_SPACE)
    if (space) {
      out.push(space[0])
      index += space[0].length
      continue
    }
    if (code.startsWith('/*', index)) {
      const stop = code.indexOf('*/', index + 2)
      const end = stop < 0 ? code.length : stop + 2
      out.push(hlSpan('com', code.slice(index, end)))
      index = end
      continue
    }
    const ch = code[index]
    if (ch === '"' || ch === "'") {
      const end = hlReadString(code, index, ch, false)
      out.push(hlSpan('str', code.slice(index, end)))
      index = end
      continue
    }
    if (ch === '@') {
      const at = rest.match(/^@[A-Za-z-]+/)
      if (at) {
        out.push(hlSpan('key', at[0]))
        index += at[0].length
        continue
      }
    }
    if (ch === '#') {
      const color = rest.match(/^#[0-9a-fA-F]{3,8}\b/)
      if (color) {
        out.push(hlSpan('num', color[0]))
        index += color[0].length
        continue
      }
    }
    if (/[0-9]/.test(ch)) {
      const number = rest.match(/^(?:\d*\.?\d+)(?:%|[A-Za-z]+)?/)
      if (number) {
        out.push(hlSpan('num', number[0]))
        index += number[0].length
        continue
      }
    }
    const ident = rest.match(/^-?[A-Za-z_][\w-]*/)
    if (ident) {
      const end = index + ident[0].length
      out.push(/^\s*:/.test(code.slice(end)) ? hlSpan('attr', ident[0]) : hlEscape(ident[0]))
      index = end
      continue
    }
    out.push(hlEscape(ch))
    index += 1
  }
  return out.join('')
}

function hlScanDiff(code) {
  return code
    .split('\n')
    .map((line) => {
      if (/^\+\+\+|^---|^@@/.test(line)) return hlSpan('meta', line)
      if (line.startsWith('+')) return hlSpan('add', line)
      if (line.startsWith('-')) return hlSpan('del', line)
      return hlEscape(line)
    })
    .join('\n')
}

/**
 * Highlight one fenced code block.
 * @param {string} code raw code (plain text)
 * @param {string} [language] fence info string, e.g. `js` or `{.python}`
 * @returns {string} escaped HTML with `.rd-tk-*` spans; unknown languages get plain escaped text
 */
export function highlightCode(code, language) {
  const source = String(code ?? '')
  const info = String(language || '')
    .replace(/^\{\.?/, '')
    .replace(/\}$/, '')
    .split(/[\s,]/)[0]
  const config = hlConfig(info)
  if (!config) return hlEscape(source)
  if (config.kind === 'markup') return hlScanMarkup(source)
  if (config.kind === 'css') return hlScanCss(source)
  if (config.kind === 'diff') return hlScanDiff(source)
  return hlScanGeneric(source, config)
}
