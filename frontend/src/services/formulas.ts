import katex from 'katex'

export type Formula = { start: number; end: number; body: string; delimiter: string; text: string }

// Links, images, code and HTML tags. A "$" inside these is not a formula.
const PROTECTED_PATTERN = /!?\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)|```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`|<[^>]+>/g
// Display math ($$...$$) or inline math ($...$). Escaped dollar signs are ignored.
const FORMULA_PATTERN = /(?<!\\)\$\$[\s\S]*?(?<!\\)\$\$|(?<![\\$])\$(?!\$)(?:\\.|[^$\n\\])+(?<!\\)\$(?!\$)/g

export function findFormulas(text: string): Formula[] {
  const protectedRanges: { start: number; end: number }[] = []
  for (const match of text.matchAll(PROTECTED_PATTERN)) {
    protectedRanges.push({ start: match.index, end: match.index + match[0].length })
  }

  const formulas: Formula[] = []
  for (const match of text.matchAll(FORMULA_PATTERN)) {
    const start = match.index
    const end = match.index + match[0].length
    const insideProtected = protectedRanges.some((range) => start < range.end && end > range.start)
    if (insideProtected) continue

    const delimiter = match[0].startsWith('$$') ? '$$' : '$'
    formulas.push({
      start,
      end,
      body: match[0].slice(delimiter.length, -delimiter.length),
      delimiter,
      text: match[0],
    })
  }
  return formulas
}

export function renderFormula(body: string, displayMode: boolean): { html: string; error: string | null } {
  try {
    if (!body.trim()) throw new Error('Công thức không được để trống.')
    if (/(?<!\\)\$/.test(body)) throw new Error('Chỉ nhập nội dung LaTeX, không thêm dấu $ bao quanh.')
    if (!displayMode && /[\r\n]/.test(body)) throw new Error('Công thức trong dòng không được xuống dòng.')
    const html = katex.renderToString(body, { displayMode, throwOnError: true, trust: false, maxExpand: 1000 })
    return { html, error: null }
  } catch (error) {
    if (error instanceof Error) return { html: '', error: error.message }
    return { html: '', error: 'Công thức LaTeX chưa hợp lệ.' }
  }
}

export function mirrorFormulaEdit(source: string, target: string, index: number, body: string) {
  const originals = findFormulas(source)
  const mirrors = findFormulas(target)
  const original = originals[index]
  const mirror = mirrors[index]
  if (!original || !mirror || originals.length !== mirrors.length || original.text !== mirror.text) {
    throw new Error('Công thức hai bên chưa khớp; không thể đồng bộ an toàn.')
  }
  const validation = renderFormula(body, original.delimiter === '$$')
  if (validation.error) throw new Error(validation.error)
  const inserted = original.delimiter + body + original.delimiter
  return {
    source: source.slice(0, original.start) + inserted + source.slice(original.end),
    target: target.slice(0, mirror.start) + inserted + target.slice(mirror.end),
    edit: { start: original.start, end: original.end, inserted },
    mirrorRange: { start: mirror.start, end: mirror.end },
  }
}
