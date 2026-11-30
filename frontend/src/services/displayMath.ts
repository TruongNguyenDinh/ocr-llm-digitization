// remark-math treats "$$ ... $$" written on one line as inline math, so KaTeX renders it
// in inline mode. Environments such as align* only work in display mode and then show
// an error, while the formula editor (always display mode for "$$") renders them fine.
//
// This plugin turns every formula written with "$$" into the same HTML that remark-math
// produces for block math: <pre><code class="language-math math-display">.
// rehype-katex renders a <pre><code class="language-math"> in display mode, and this
// shape survives rehype-sanitize (which removes the "math-display" class but keeps
// "language-*" classes and <pre>).

type HtmlNode = {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  value?: string
  children?: HtmlNode[]
}

type MarkdownNode = {
  type: string
  value?: string
  children?: MarkdownNode[]
  position?: { start: { offset?: number } }
  data?: { hName?: string; hProperties?: Record<string, unknown>; hChildren?: HtmlNode[] }
}

export function remarkDollarDisplayMath() {
  return (tree: MarkdownNode, file: { value: unknown }) => {
    const source = String(file.value)
    markDisplayMath(tree, source)
  }
}

function markDisplayMath(node: MarkdownNode, source: string) {
  if (node.type === 'inlineMath') {
    const offset = node.position?.start.offset
    if (offset !== undefined && source.startsWith('$$', offset)) {
      node.data = {
        hName: 'pre',
        hProperties: {},
        hChildren: [{
          type: 'element',
          tagName: 'code',
          properties: { className: ['language-math', 'math-display'] },
          children: [{ type: 'text', value: node.value ?? '' }],
        }],
      }
    }
    return
  }
  for (const child of node.children ?? []) {
    markDisplayMath(child, source)
  }
}
