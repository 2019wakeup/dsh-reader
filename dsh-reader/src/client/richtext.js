import React from 'react'
import { markdownRender } from './markdown.js'
import { sanitizeHtml } from './sanitize.js'
import { ensureKatex, hasMath, loadedKatex, renderMathInHtml } from './math.js'

/** Markdown + KaTeX -> sanitized HTML for cards, side panels and translations. */
export function richTextHtml(text) {
  const source = String(text || '')
  if (!source.trim()) return ''
  try {
    const clean = sanitizeHtml(markdownRender(source), () => null)
    return loadedKatex() ? renderMathInHtml(clean) : clean
  } catch {
    return ''
  }
}

/**
 * Shared rich-text container. Markdown is rendered immediately; if the text
 * contains TeX and KaTeX is not loaded yet, load it and re-render once.
 */
export function RichText({ text, className = '', as = 'div', ...rest }) {
  const source = String(text || '')
  const [html, setHtml] = React.useState(() => richTextHtml(source))
  React.useEffect(() => {
    let alive = true
    setHtml(richTextHtml(source))
    if (source && hasMath(source) && !loadedKatex()) {
      ensureKatex()
        .then(() => {
          if (alive) setHtml(richTextHtml(source))
        })
        .catch(() => {})
    }
    return () => {
      alive = false
    }
  }, [source])
  if (!source.trim()) return null
  return React.createElement(as, {
    ...rest,
    className: `rd-rich ${className}`.trim(),
    dangerouslySetInnerHTML: { __html: html },
  })
}
