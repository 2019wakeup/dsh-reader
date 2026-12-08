const MAX_SELECTION = 2000
const MAX_CONTEXT = 800

/** Collapse PDF text-extraction whitespace into single spaces. */
export function normalizeSnippetText(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Split a page's text around the selected text so the model sees what the
 * selection cut off. PDF selections often stop mid-formula or start mid-word;
 * the caller passes the page text in reading order.
 * @param {string} text - whole page (or paragraph) text.
 * @param {string} selection - the selected text.
 * @param {number} [radius] - characters of context per side.
 * @returns {{before: string, after: string}} context, empty when not found.
 */
export function snippetAround(text, selection, radius = 400) {
  const page = normalizeSnippetText(text)
  const needle = normalizeSnippetText(selection)
  if (!page || !needle || page.length <= needle.length) return { before: '', after: '' }
  const at = page.indexOf(needle)
  if (at < 0) return { before: '', after: '' }
  const span = Math.max(0, Math.floor(radius))
  return {
    before: page.slice(Math.max(0, at - span), at).trim(),
    after: page.slice(at + needle.length, at + needle.length + span).trim(),
  }
}

/**
 * Build the one-shot formula transcription prompt.
 *
 * The system half keeps the reply to the formula body only (no delimiters or
 * outer environments) and tells the model how to use the plugin-provided
 * context when a PDF selection is incomplete. The user half carries the
 * selection, its visual line and the text on both sides.
 * @param {{text: string, line?: string, before?: string, after?: string, docTitle?: string}} input
 * @returns {{system: string, user: string}}
 */
export function buildExtractPrompt({ text, line = '', before = '', after = '', docTitle = '' }) {
  const selection = normalizeSnippetText(text).slice(0, MAX_SELECTION)
  const system = [
    '你是学术论文的 LaTeX 公式转录器。',
    '用户从 PDF 里划选了一段文字，选区可能不完整（只截到公式的一部分，或混入正文、行号、断词空格），同时给出它所在的整行、前后文和书名。',
    '任务：把选区中的公式还原成一条可以直接粘贴的 LaTeX 数学表达式。',
    '规则：',
    '1. 只输出公式本体：不要 $、$$、\\( \\)、\\[ \\] 定界符，不要 equation / align / displaymath / gather 等外层环境，不要公式编号，不要 Markdown 代码块，不要任何解释或前后缀。',
    '2. 矩阵、分段函数等公式内部需要的 matrix / cases / array 环境可以保留。',
    '3. 保留原公式的符号、上下标、希腊字母、运算符、分式、根号、求和与积分上下限等结构，使用标准 LaTeX 命令。',
    '4. 选区可能因 PDF 划选不全：结合整行和前后文补全缺失部分；只做忠实补全，不要发明原文没有的符号或公式。',
    '5. 忽略 PDF 提取带来的多余空格、换行和断词，例如把断开的 "Effi cient" 还原成完整的单词或对应数学符号。',
    '6. 选区包含多个公式时，输出最完整、最独立的那一个。',
    '7. 选区不是公式时，输出最接近的 LaTeX 表达式，仍然不要解释。',
  ].join('\n')
  const user = [
    `书名：${normalizeSnippetText(docTitle) || '未知'}`,
    '选区（可能不完整）：',
    selection,
    '',
    '选区所在整行（PDF 提取，可能夹带正文）：',
    normalizeSnippetText(line).slice(0, MAX_CONTEXT) || '（无）',
    '',
    '选区前文：',
    normalizeSnippetText(before).slice(0, MAX_CONTEXT) || '（无）',
    '',
    '选区后文：',
    normalizeSnippetText(after).slice(0, MAX_CONTEXT) || '（无）',
    '',
    '请只输出 LaTeX 公式本体。',
  ].join('\n')
  return { system, user }
}

const FENCE = /^```(?:latex|tex|math)?\s*([\s\S]*?)```$/i
const DOLLAR_BLOCK = /^\$\$([\s\S]*?)\$\$$/
const DOLLAR_INLINE = /^\$([^$]*)\$$/
const BRACKET_BLOCK = /^\\\[([\s\S]*?)\\\]$/
const PAREN_INLINE = /^\\\(([\s\S]*?)\\\)$/
const OUTER_ENV =
  /^\\begin\{(equation|align|gather|displaymath|math|eqnarray)(\*?)\}([\s\S]*)\\end\{\1\2\}$/
const PREFIX = /^(?:latex|公式|answer|输出)\s*[:：]\s*/i

/**
 * Reduce one model reply to the formula body the reader copies.
 *
 * Models sometimes wrap the expression in a fence, dollar signs or an outer
 * equation environment even when told not to; strip those without touching
 * environments that belong to the formula itself (matrix, cases, array).
 * @param {string} reply - raw model text.
 * @returns {string} the bare LaTeX body, or '' when nothing usable remains.
 */
export function parseLatex(reply) {
  let value = String(reply ?? '').trim()
  if (!value) return ''
  const fenced = FENCE.exec(value)
  if (fenced) value = fenced[1].trim()
  const dollarBlock = DOLLAR_BLOCK.exec(value)
  if (dollarBlock) value = dollarBlock[1].trim()
  const dollarInline = DOLLAR_INLINE.exec(value)
  if (dollarInline) value = dollarInline[1].trim()
  const bracket = BRACKET_BLOCK.exec(value)
  if (bracket) value = bracket[1].trim()
  const paren = PAREN_INLINE.exec(value)
  if (paren) value = paren[1].trim()
  const env = OUTER_ENV.exec(value)
  if (env) value = env[3].trim()
  value = value.replace(PREFIX, '').trim()
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith('“') && value.endsWith('”'))
  ) {
    value = value.slice(1, -1).trim()
  }
  return value
}
