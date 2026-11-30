import type { MarkdownChange } from './llmApi'

type TreeNode = {
  type: string
  tagName?: string
  value?: string
  children?: TreeNode[]
  position?: { start?: { offset?: number }; end?: { offset?: number } }
  properties?: Record<string, unknown>
}

type Mark = MarkdownChange & { kind: 'llm' | 'manual' }

/** True when a change overlaps the range [start, end). */
function overlaps(change: MarkdownChange, start: number, end: number): boolean {
  return change.end > start && change.start < end
}

function isMathClass(name: unknown): boolean {
  return name === 'language-math' || name === 'math-inline' || name === 'math-display'
}

/** Sort marks by start; when two start together, the manual one comes first. */
function compareMarks(a: Mark, b: Mark): number {
  if (a.start !== b.start) return a.start - b.start
  if (a.kind === 'manual') return -1
  return 1
}

/**
 * A rehype plugin that highlights changed text in the rendered Markdown.
 * LLM changes and manual (user) changes get different CSS classes.
 */
export function rehypeHighlights(changes: MarkdownChange[], manualChanges: MarkdownChange[] = []) {
  return () => (tree: TreeNode) => {
    function visit(node: TreeNode) {
      // Formulas cannot be split into pieces, so a changed formula is
      // wrapped as a whole. Display math is a <pre> with the math inside.
      let mathNode: TreeNode | undefined = node
      if (node.tagName === 'pre') mathNode = node.children?.[0]
      const classes = mathNode?.properties?.className
      if (Array.isArray(classes) && classes.some(isMathClass)) {
        const start = node.position?.start?.offset
        const end = node.position?.end?.offset
        if (start !== undefined && end !== undefined && manualChanges.some((change) => overlaps(change, start, end))) {
          const original = { ...node }
          const firstChange = manualChanges.find(change => overlaps(change, start, end))
          Object.assign(node, {
            type: 'element',
            tagName: node.tagName === 'pre' ? 'div' : 'span',
            properties: { className: ['review-manual-highlight'], title: firstChange?.title },
            children: [original],
          })
        }
        return
      }

      // Plain text: split it into normal pieces and highlighted <mark> pieces.
      if (node.type === 'text' && typeof node.value === 'string') {
        const nodeStart = node.position?.start?.offset
        const nodeEnd = node.position?.end?.offset
        if (nodeStart === undefined || nodeEnd === undefined) return

        const allMarks: Mark[] = []
        for (const change of changes) allMarks.push({ ...change, kind: 'llm' })
        for (const change of manualChanges) allMarks.push({ ...change, kind: 'manual' })
        const marks = allMarks.filter((change) => overlaps(change, nodeStart, nodeEnd))
        if (!marks.length) return

        const pieces: TreeNode[] = []
        let offset = 0  // how much of node.value is already in `pieces`
        const sorted = marks.sort(compareMarks)
        for (const mark of sorted) {
          const from = Math.max(0, mark.start - nodeStart)
          const to = Math.min(node.value.length, mark.end - nodeStart)
          if (to <= offset || from >= node.value.length) continue
          if (from > offset) pieces.push({ type: 'text', value: node.value.slice(offset, from) })
          const markStart = Math.max(from, offset)
          pieces.push({
            type: 'element',
            tagName: 'mark',
            properties: { className: [mark.kind === 'manual' ? 'review-manual-highlight' : 'review-llm-highlight'], title: mark.title },
            children: [{ type: 'text', value: node.value.slice(markStart, to) }],
          })
          offset = to
        }
        if (offset < node.value.length) pieces.push({ type: 'text', value: node.value.slice(offset) })
        Object.assign(node, { type: 'element', tagName: 'span', properties: {}, children: pieces })
        delete node.value
        return
      }
      node.children?.forEach(visit)
    }
    visit(tree)
  }
}
