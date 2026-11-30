// remark-math treats "$$ ... $$" written on one line as inline math, so KaTeX renders it
// in inline mode. Environments such as align* only work in display mode and then show
// an error, while the formula editor (always display mode for "$$") renders them fine.
// This plugin marks every formula written with "$$" as display math, like the editor.

type MarkdownNode = {
  type: string
  children?: MarkdownNode[]
  position?: { start: { offset?: number } }
  data?: { hProperties?: { className?: string[] } }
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
      node.data = node.data ?? {}
      node.data.hProperties = { ...node.data.hProperties, className: ['language-math', 'math-display'] }
    }
    return
  }
  for (const child of node.children ?? []) {
    markDisplayMath(child, source)
  }
}
