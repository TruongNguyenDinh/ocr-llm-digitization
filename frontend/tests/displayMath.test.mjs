import assert from 'node:assert/strict'
import { createServer } from 'vite'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize from 'rehype-sanitize'

const server = await createServer({ server: { middlewareMode: true }, appType: 'custom' })
try {
  const { remarkDollarDisplayMath } = await server.ssrLoadModule('/src/services/displayMath.ts')

  // Same rehype pipeline as the document view and the review modal: raw HTML,
  // sanitize (which strips the "math-display" class), then KaTeX.
  function render(markdown, plugins) {
    return renderToStaticMarkup(React.createElement(ReactMarkdown, {
      remarkPlugins: plugins, rehypePlugins: [rehypeRaw, rehypeSanitize, rehypeKatex],
    }, markdown))
  }

  // Chat panel pipeline: KaTeX only.
  function renderChat(markdown) {
    return renderToStaticMarkup(React.createElement(ReactMarkdown, {
      remarkPlugins: [remarkGfm, remarkMath, remarkDollarDisplayMath], rehypePlugins: [rehypeKatex],
    }, markdown))
  }

  // The exact line produced by the OCR for page 1 of 2002.05202v1.
  const ocrLine = 'and attribute to [Mnih and Hinton, 2007].\n\n'
    + ' $$ \\begin{align*}GLU(x,W,V,b,c)&=\\sigma(xW+b)\\otimes(xV+c)\\\\ Bilinear(x,W,V,b,c)&=(xW+b)\\otimes(xV+c)\\end{align*} $$ \n\n'
    + 'We can also define GLU variants.'

  // Without the plugin, "$$ ... $$" on one line is inline math and align* fails.
  assert.match(render(ocrLine, [remarkGfm, remarkMath]), /katex-error/)

  // With the plugin it is rendered in display mode, like the formula editor.
  const fixed = render(ocrLine, [remarkGfm, remarkMath, remarkDollarDisplayMath])
  assert.doesNotMatch(fixed, /katex-error/)
  assert.match(fixed, /katex-display/)
  assert.match(fixed, /We can also define GLU variants/)

  const chat = renderChat(ocrLine)
  assert.doesNotMatch(chat, /katex-error/)
  assert.match(chat, /katex-display/)

  // Single-dollar formulas stay inline.
  const inline = render('Value $x=2$ here', [remarkGfm, remarkMath, remarkDollarDisplayMath])
  assert.doesNotMatch(inline, /katex-display/)
  assert.match(inline, /class="katex"/)

  // Block formulas on their own lines keep working.
  const block = render('$$\n\\begin{align*}a&=b\\end{align*}\n$$', [remarkGfm, remarkMath, remarkDollarDisplayMath])
  assert.doesNotMatch(block, /katex-error/)
  console.log('displayMath tests passed')
} finally {
  await server.close()
}
