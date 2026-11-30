import { wordChange } from '../services/editContext'
import { rehypeHighlights } from '../services/reviewHighlights'
import { Component, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize from 'rehype-sanitize'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { remarkDollarDisplayMath } from '../services/displayMath'
import 'katex/dist/katex.min.css'
import { FormulaEditor } from './FormulaEditor'
import { findFormulas } from '../services/formulas'
import { getOcrAssetUrl } from '../services/ocrApi'
import { getReviewLabels, getReviewOriginalPageUrl, previewReview, type ReviewDraft, type ReviewEditLogEntry, type ReviewPreviewPage, type ReviewSource } from '../services/llmApi'

type ReviewModalProps = {
  open: boolean
  review: ReviewDraft
  documentName: string
  isSaving: boolean
  externalError: string | null
  onCancel: () => void
  onFinalize: (source: ReviewSource, approvedPages: Record<string, string>, editLog: ReviewEditLogEntry[], labelCode: string | undefined, displayName: string) => void
}

type PageTextState = { ocr: string; llm: string }
type TextRange = { start: number; end: number }
type HighlightRange = TextRange
type MarkdownPreviewBoundaryProps = { children: ReactNode; markdown: string; pageId: string }
type ReviewRenderBoundaryProps = { children: ReactNode; review: ReviewDraft; open: boolean }

class MarkdownPreviewBoundary extends Component<MarkdownPreviewBoundaryProps, { error: Error | null; lastMarkdown: string }> {
  state = { error: null as Error | null, lastMarkdown: this.props.markdown }

  // When the Markdown changes, clear the old error and try to render again.
  static getDerivedStateFromProps(props: Readonly<MarkdownPreviewBoundaryProps>, state: { error: Error | null; lastMarkdown: string }) {
    if (props.markdown !== state.lastMarkdown) {
      return { error: null, lastMarkdown: props.markdown }
    }
    return null
  }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`Could not render LLM Markdown for ${this.props.pageId}`, error, info.componentStack)
  }

  render() {
    if (this.state.error) {
      return <div className="markdown-render-fallback" role="alert">
        <p>Không thể hiển thị định dạng của trang này. Nội dung LLM vẫn được giữ bên dưới.</p>
        <pre>{this.props.markdown}</pre>
      </div>
    }
    return this.props.children
  }
}

class ReviewRenderBoundary extends Component<ReviewRenderBoundaryProps, { error: Error | null }> {
  state = { error: null as Error | null }

  componentDidUpdate(previousProps: Readonly<ReviewRenderBoundaryProps>) {
    if (!previousProps.open && this.props.open && this.state.error) {
      this.setState({ error: null })
    }
  }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Could not render LLM review; showing the returned Markdown as text', error, info.componentStack)
  }

  render() {
    if (this.state.error) {
      if (!this.props.open) return null

      let pages: ReviewDraft['markdown_pages'] = []
      if (Array.isArray(this.props.review.markdown_pages)) {
        pages = this.props.review.markdown_pages
      }

      // Show the LLM Markdown as plain text, or the corrected plain text if
      // there is no Markdown.
      let pageArticles: ReactNode[]
      if (pages.length) {
        pageArticles = pages.map(page => <article key={page.page_id}>
          <h3>{page.page_id.toUpperCase()}</h3>
          <pre>{page.llm_markdown ?? ''}</pre>
        </article>)
      } else {
        pageArticles = this.props.review.pages.map(page => <article key={page.page_id}>
          <h3>{page.page_id.toUpperCase()}</h3>
          <pre>{page.corrected_text ?? ''}</pre>
        </article>)
      }

      return <section className="review-render-fallback" role="alert">
        <h2>LLM đã hiệu đính xong, nhưng không thể dựng bản xem trước.</h2>
        <p>Nội dung LLM vẫn còn nguyên bên dưới; tải lại trang hoặc mở lại đối chiếu sau.</p>
        {pageArticles}
      </section>
    }
    return this.props.children
  }
}

function createInitialPreview(review: ReviewDraft): ReviewPreviewPage[] {
  return review.markdown_pages.map((page) => ({
    ...page,
    ocr_manual_changes: [],
    llm_manual_changes: [],
  }))
}

/** Join ranges that overlap or touch, e.g. [0-3] and [2-5] become [0-5]. */
function mergeRanges(ranges: TextRange[]): TextRange[] {
  const nonEmpty = ranges.filter(range => range.end > range.start)
  const sorted = nonEmpty.sort((a, b) => a.start - b.start)
  const merged: TextRange[] = []
  for (const range of sorted) {
    const previous = merged[merged.length - 1]
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end)
    } else {
      merged.push({ ...range })
    }
  }
  return merged
}

/** Line and column (both starting at 1) of a character offset in the text. */
function lineAndColumn(text: string, offset: number) {
  const linesBefore = text.slice(0, offset).split('\n')
  const lastLine = linesBefore[linesBefore.length - 1]
  // Array.from counts characters such as emoji as one column.
  return { line: linesBefore.length, column: Array.from(lastLine).length + 1 }
}

function position(text: string, start: number, end: number) {
  const startPoint = lineAndColumn(text, start)
  const endPoint = lineAndColumn(text, end)
  return {
    start_offset: start,
    end_offset: end,
    start_line: startPoint.line,
    start_column: startPoint.column,
    end_line: endPoint.line,
    end_column: endPoint.column,
  }
}

function operation(before: string, after: string): 'insert' | 'delete' | 'replace' {
  if (!before) return 'insert'
  if (!after) return 'delete'
  return 'replace'
}

function describePosition(p?: ReturnType<typeof position>) {
  if (!p) return 'Không có dữ liệu vị trí'
  return `Dòng ${p.start_line}, cột ${p.start_column} → dòng ${p.end_line}, cột ${p.end_column} (offset ${p.start_offset}–${p.end_offset})`
}

/** Vietnamese label of an edit operation, shown in the edit history. */
function operationLabel(value: ReviewEditLogEntry['operation']): string {
  if (value === 'insert') return 'Thêm'
  if (value === 'delete') return 'Xóa'
  return 'Thay thế'
}

/** When the edit was made; LLM edits happened before the review and have no time. */
function entryTime(entry: ReviewEditLogEntry): string {
  if (entry.timestamp) return new Date(entry.timestamp).toLocaleString('vi-VN')
  return 'LLM xử lý trước phiên duyệt (không có thời gian chi tiết)'
}

/** Compare two texts and find the one changed part between them. */
function findSingleEdit(before: string, after: string): { start: number; end: number; inserted: string } {
  // Skip the characters that are the same at the start...
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1
  // ...and the characters that are the same at the end.
  let beforeEnd = before.length
  let afterEnd = after.length
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1
    afterEnd -= 1
  }
  return { start, end: beforeEnd, inserted: after.slice(start, afterEnd) }
}

function resolveMarkdownUrl(url: string, documentName: string): string {
  if (/^(https?:|data:|blob:|mailto:)/i.test(url)) return url
  return getOcrAssetUrl(documentName, url.replace(/^\.\//, ''))
}

function HighlightedEditor({ value, label, onChange, disabled = false }: {
  value: string; ranges: HighlightRange[]; label: string
  onChange: (value: string) => void; onScroll: () => void
  compact?: boolean; disabled?: boolean
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const element = input.current
    if (!element) return
    const column = element.closest('.review-column-scroll')
    const scrollTop = column?.scrollTop ?? 0
    element.style.height = '0px'
    element.style.height = `${Math.max(100, element.scrollHeight + 2)}px`
    if (column) column.scrollTop = scrollTop
  }, [value])
  return <textarea ref={input} className="review-editor-textarea" aria-label={label}
    value={value} disabled={disabled} onChange={event => onChange(event.target.value)}
    spellCheck={false} />
}

/**
 * Update highlight ranges after the text between `start` and `end` was
 * replaced by `insertedLength` new characters.
 */
function moveRanges(ranges: TextRange[], start: number, end: number, insertedLength: number): TextRange[] {
  // How much later text moves: positive when text was added, negative when removed.
  const delta = insertedLength - (end - start)
  const isInsertion = start === end
  return ranges.map((range) => {
    // Range is before the edit: unchanged.
    if (range.end <= start) return range
    // Range is after the edit: shift it.
    if (range.start >= end && !isInsertion) return { start: range.start + delta, end: range.end + delta }
    if (range.start >= start && isInsertion) return { start: range.start + delta, end: range.end + delta }
    // Range overlaps the edit: grow it to cover the new text.
    if (range.start < end && range.end > start) {
      return { start: Math.min(range.start, start), end: Math.max(start + insertedLength, range.end + delta) }
    }
    return range
  })
}

/** The part of each range inside [start, end), measured from `start`. */
function rangesInside(ranges: TextRange[], start: number, end: number): TextRange[] {
  const overlapping = ranges.filter((range) => range.end > start && range.start < end)
  return overlapping.map((range) => ({
    start: Math.max(0, range.start - start),
    end: Math.min(end, range.end) - start,
  }))
}


const PageEditor = memo(function PageEditor({ pageId, side, value, ranges, pendingFormula, updateText, onPending, onScroll }: {
  pageId: string; side: ReviewSource; value: string; ranges: TextRange[]; pendingFormula: string | null
  updateText: (pageId: string, side: ReviewSource, value: string, formulaIndex?: number) => boolean
  onPending: (id: string, pending: boolean, commit?: () => boolean) => void
  onScroll: (side: ReviewSource) => void
}) {
    const [fullMarkdown, setFullMarkdown] = useState(false)
    const formulas = useMemo(() => findFormulas(value), [value])

    // The page is shown as: text editor, formula editor, text editor, formula editor, ...
    const elements: ReactNode[] = []
    let cursor = 0
    function textEditor(start: number, end: number, key: string) {
      if (start === end && formulas.length) return
      elements.push(<HighlightedEditor key={key} value={value.slice(start, end)}
        compact={formulas.length > 0} disabled={pendingFormula !== null}
        ranges={rangesInside(ranges, start, end)}
        label={`Sửa văn bản ${side.toUpperCase()} ${pageId} ${key}`}
        onChange={(text) => { updateText(pageId, side, value.slice(0, start) + text + value.slice(end)) }}
        onScroll={() => onScroll(side)} />)
    }
    formulas.forEach((formula, index) => {
      textEditor(cursor, formula.start, `text-${index}`)
      const id = `${pageId}-${side}-${index}`
      elements.push(<FormulaEditor key={`${id}-${formula.text}`} formula={formula}
        label={`Công thức ${index + 1} · ${pageId} · ${side.toUpperCase()}`}
        disabled={pendingFormula !== null && pendingFormula !== id}
        changed={ranges.some((range) => range.end > formula.start && range.start < formula.end)}
        onPending={(pending, commit) => onPending(id, pending, commit)}
        onApply={(body) => updateText(pageId, side, body, index)} />)
      cursor = formula.end
    })
    textEditor(cursor, value.length, 'text-last')
    return <>
      <label className="review-edit-mode"><input type="checkbox" checked={fullMarkdown} disabled={pendingFormula !== null}
        onChange={event => setFullMarkdown(event.target.checked)} /> Sửa toàn bộ Markdown (gồm cấu trúc, liên kết và công thức)</label>
      {fullMarkdown ? <HighlightedEditor value={value} ranges={ranges} label={`Sửa toàn bộ ${pageId}`}
        onChange={text => { updateText(pageId, side, text) }} onScroll={() => onScroll(side)} /> : elements}
    </>
  })

function OriginalPage({ reviewId, pageId }: { reviewId: string; pageId: string }) {
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  function retry() {
    setFailed(false)
    // A new "attempt" value changes the URL, so the browser loads the image again.
    setAttempt(value => value + 1)
  }

  if (failed) {
    return <div role="alert">Không tải được trang gốc. <button type="button" onClick={retry}>Thử lại</button></div>
  }
  const imageUrl = `${getReviewOriginalPageUrl(reviewId, pageId)}?attempt=${attempt}`
  return <img className="review-original-image" src={imageUrl} alt={`Tài liệu gốc ${pageId}`} onError={() => setFailed(true)} />
}

// Display names for the label codes returned by the backend.
const LABEL_DISPLAY_NAMES: Record<string, string> = {
  letter: 'Thư',
  document: 'Tài liệu',
  official_letter: 'Công văn',
  meeting_minutes: 'Biên bản',
  book: 'Sách',
  unclassified: 'Chưa phân loại',
}

/** Build the list of labels for the dropdown from the labels returned by the API. */
function buildLabelOptions(value: Record<string, string>, currentCode: string, currentName: string): Record<string, string> {
  const options: Record<string, string> = {}
  for (const [code, name] of Object.entries(value)) {
    if (code === '0') continue
    options[code] = LABEL_DISPLAY_NAMES[name] ?? name
  }
  // Code "0" (unclassified) is only shown when the LLM chose it.
  if (currentCode === '0') {
    options['0'] = LABEL_DISPLAY_NAMES.unclassified
  } else if (!options[currentCode]) {
    options[currentCode] = currentName
  }
  return options
}

function createInitialTexts(review: ReviewDraft): Record<string, PageTextState> {
  const texts: Record<string, PageTextState> = {}
  for (const page of review.markdown_pages) {
    texts[page.page_id] = { ocr: page.ocr_markdown, llm: page.llm_markdown }
  }
  return texts
}

type ManualHighlight = PageTextState & { ocrRanges: TextRange[]; llmRanges: TextRange[] }

function createInitialHighlights(review: ReviewDraft): Record<string, ManualHighlight> {
  const highlights: Record<string, ManualHighlight> = {}
  for (const page of review.markdown_pages) {
    highlights[page.page_id] = { ocr: page.ocr_markdown, llm: page.llm_markdown, ocrRanges: [], llmRanges: [] }
  }
  return highlights
}

/** One edit-log entry for every change the LLM made, so it appears in the history. */
function buildLlmLog(review: ReviewDraft): ReviewEditLogEntry[] {
  const log: ReviewEditLogEntry[] = []
  for (const page of review.markdown_pages) {
    for (const change of page.llm_changes) {
      // The backend counts characters (code points); JavaScript strings count
      // UTF-16 units. Convert the "before" offsets to JavaScript offsets.
      const start = Array.from(page.ocr_markdown).slice(0, change.before_start ?? 0).join('').length
      const end = Array.from(page.ocr_markdown).slice(0, change.before_end ?? 0).join('').length
      const context = wordChange(page.ocr_markdown, page.llm_markdown, start, end, change.start, change.end)
      log.push({
        actor: 'llm',
        actor_name: `${review.provider} / ${review.model}`,
        content_type: 'text',
        page_id: page.page_id,
        source_side: 'llm',
        timestamp: '',
        before: context.before,
        after: context.after,
        mirrored_before: '',
        mirrored_after: '',
        operation: operation(change.before, change.after),
        position_basis: 'Markdown OCR trước sửa / Markdown LLM sau sửa',
        before_position: position(page.ocr_markdown, context.start, context.end),
        after_position: position(page.llm_markdown, context.afterStart, context.afterEnd),
        context_before: page.ocr_markdown.slice(Math.max(0, start - 40), end + 40),
        context_after: page.llm_markdown.slice(Math.max(0, change.start - 40), change.end + 40),
      })
    }
  }
  return log
}

/** Distance from the top of the scroll container's content to the element. */
function offsetTop(element: HTMLElement, container: HTMLElement): number {
  return element.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
}

function pageElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-page-id]'))
}

function ReviewModalContent({ open, review, documentName, isSaving, externalError, onCancel, onFinalize }: ReviewModalProps) {
  const [labelCode, setLabelCode] = useState(review.metadata.label_code)
  const [labels, setLabels] = useState<Record<string, string>>({ [review.metadata.label_code]: review.metadata.label_name })
  const [labelsError, setLabelsError] = useState<string | null>(null)
  const [labelsLoading, setLabelsLoading] = useState(false)
  const labelsRequest = useRef(0)
  const reloadLabels = useCallback(async () => {
    const request = ++labelsRequest.current
    setLabelsLoading(true)
    setLabelsError(null)
    try {
      const value = await getReviewLabels()
      if (!value || typeof value !== 'object' || Object.keys(value).length < 2) throw new Error('Empty labels')
      // Ignore the answer if a newer request was started in the meantime.
      if (request === labelsRequest.current) {
        setLabels(buildLabelOptions(value, review.metadata.label_code, review.metadata.label_name))
      }
    } catch {
      if (request === labelsRequest.current) setLabelsError('Không tải được danh sách phân loại. Bấm Tải lại danh sách để thử lại.')
    } finally {
      if (request === labelsRequest.current) setLabelsLoading(false)
    }
  }, [review.metadata.label_code, review.metadata.label_name])
  useEffect(() => {
    if (open) void reloadLabels()
    return () => { labelsRequest.current += 1 }
  }, [open, reloadLabels])
  const classificationChanged = labelCode !== review.metadata.label_code
  const [pageTexts, setPageTexts] = useState<Record<string, PageTextState>>(() => createInitialTexts(review))
  const pageTextsRef = useRef(pageTexts)
  const editLogRef = useRef<ReviewEditLogEntry[]>([])
  const auditGroup = useRef<{ key: string; source: string; target: string; logIndex: number } | null>(null)
  const pendingCommit = useRef<(() => boolean) | null>(null)
  const [previewPages, setPreviewPages] = useState<ReviewPreviewPage[]>(() => createInitialPreview(review))
  const [editLog, setEditLog] = useState<ReviewEditLogEntry[]>([])
  const [manualHighlights, setManualHighlights] = useState<Record<string, ManualHighlight>>(() => createInitialHighlights(review))
  const llmLog = useMemo<ReviewEditLogEntry[]>(() => buildLlmLog(review), [review])
  const [showLog, setShowLog] = useState(false)
  const [editing, setEditing] = useState(false)
  const [saveDialogOpen, setSaveDialogOpen] = useState(false)
  const [saveName, setSaveName] = useState(documentName)
  const [saveTimestamp, setSaveTimestamp] = useState(new Date())
  const [saveNameError, setSaveNameError] = useState<string | null>(null)
  useEffect(() => {
    if (!saveDialogOpen || isSaving) return
    const timer = window.setInterval(() => setSaveTimestamp(new Date()), 1000)
    return () => window.clearInterval(timer)
  }, [saveDialogOpen, isSaving])
  const [pendingFormula, setPendingFormula] = useState<string | null>(null)
  const [isRefreshingPreview, setIsRefreshingPreview] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mirroredScroll = useRef(new WeakMap<HTMLElement, number>())

  const previewById: Record<string, ReviewPreviewPage> = {}
  for (const page of previewPages) {
    previewById[page.page_id] = page
  }

  function logByPage(pageId: string, side: ReviewSource) {
    const highlight = manualHighlights[pageId]
    if (side === 'ocr') return highlight.ocrRanges
    return highlight.llmRanges
  }

  /** Scroll `target` so it shows the same page, at the same relative position, as `source`. */
  function syncScroll(source: HTMLElement, target: HTMLElement | null) {
    if (!target) return
    // Ignore the scroll event caused by our own previous sync of this column.
    const expected = mirroredScroll.current.get(source)
    mirroredScroll.current.delete(source)
    if (expected !== undefined && Math.abs(source.scrollTop - expected) < 1) return

    const sourceMax = source.scrollHeight - source.clientHeight
    if (sourceMax <= 0) return
    const targetMax = Math.max(0, target.scrollHeight - target.clientHeight)

    // Default: scroll to the same percentage of the whole column.
    let next = source.scrollTop / sourceMax * targetMax

    // Better: find the page at the top of the source column...
    const pages = pageElements(source)
    const lastVisibleIndex = pages.findLastIndex(page => offsetTop(page, source) <= source.scrollTop + 1)
    const index = Math.max(0, lastVisibleIndex)
    const page = pages[index]
    let targetPage: HTMLElement | undefined
    if (page) {
      targetPage = pageElements(target).find(item => item.dataset.pageId === page.dataset.pageId)
    }

    // ...and scroll to the same place inside the same page of the target column.
    if (page && targetPage) {
      const pageTop = offsetTop(page, source)
      let pageEnd = source.scrollHeight
      if (pages[index + 1]) pageEnd = offsetTop(pages[index + 1], source)

      const targetPages = pageElements(target)
      const targetIndex = targetPages.indexOf(targetPage)
      const targetTop = offsetTop(targetPage, target)
      let targetEnd = target.scrollHeight
      if (targetPages[targetIndex + 1]) targetEnd = offsetTop(targetPages[targetIndex + 1], target)

      // How far into the page we are, from 0 (top) to 1 (bottom).
      const progress = Math.max(0, Math.min(1, (source.scrollTop - pageTop) / Math.max(1, pageEnd - pageTop)))
      next = targetTop + progress * (targetEnd - targetTop)
      if (source.scrollTop >= sourceMax - 1) next = targetMax
      next = Math.min(targetMax, next)
    }

    if (Math.abs(target.scrollTop - next) < 1) return
    target.scrollTop = next
    mirroredScroll.current.set(target, target.scrollTop)
  }

  const leftColumn = useRef<HTMLDivElement>(null)
  const rightColumn = useRef<HTMLDivElement>(null)

  const updateText = useCallback((pageId: string, side: ReviewSource, nextValue: string, formulaIndex?: number): boolean => {
    setError(null)
    const current = pageTextsRef.current[pageId]
    const sourceBefore = side === 'ocr' ? current.ocr : current.llm
    const targetBefore = side === 'ocr' ? current.llm : current.ocr
    if (formulaIndex !== undefined) {
      const formula = findFormulas(sourceBefore)[formulaIndex]
      if (!formula) return false
      nextValue = sourceBefore.slice(0, formula.start) + formula.delimiter + nextValue + formula.delimiter + sourceBefore.slice(formula.end)
    }
    if (sourceBefore === nextValue) return true
    const edit = findSingleEdit(sourceBefore, nextValue)
    // The original and OCR baseline are immutable. Human edits never need to
    // match a second version, including when overriding an LLM correction.
    const mirrorAfter = targetBefore
    const next = { ...current, [side]: nextValue }
    pageTextsRef.current = { ...pageTextsRef.current, [pageId]: next }
    setPageTexts(pageTextsRef.current)
    // Highlight the newly typed text and move the existing highlights.
    setManualHighlights((existing) => {
      const page = existing[pageId]
      let sourceRanges = page.llmRanges
      if (side === 'ocr') sourceRanges = page.ocrRanges
      const nextSourceRanges = moveRanges(sourceRanges, edit.start, edit.end, edit.inserted.length)
      nextSourceRanges.push({ start: edit.start, end: edit.start + edit.inserted.length })

      let updatedPage: ManualHighlight
      if (side === 'ocr') {
        updatedPage = { ...page, ocr: next.ocr, llm: next.llm, ocrRanges: mergeRanges(nextSourceRanges), llmRanges: page.llmRanges }
      } else {
        updatedPage = { ...page, ocr: next.ocr, llm: next.llm, ocrRanges: page.ocrRanges, llmRanges: mergeRanges(nextSourceRanges) }
      }
      return { ...existing, [pageId]: updatedPage }
    })

    // Consecutive keystrokes in the same field are grouped into one log entry.
    // The group remembers the text before the first keystroke.
    const groupKey = `${pageId}:${side}:${formulaIndex ?? 'text'}`
    if (auditGroup.current?.key !== groupKey) {
      auditGroup.current = { key: groupKey, source: sourceBefore, target: targetBefore, logIndex: editLogRef.current.length }
    }
    const group = auditGroup.current
    const auditEdit = findSingleEdit(group.source, nextValue)
    const context = wordChange(group.source, nextValue, auditEdit.start, auditEdit.end, auditEdit.start, auditEdit.start + auditEdit.inserted.length)
    const auditMirror = findSingleEdit(group.target, mirrorAfter)
    const priorLog = editLogRef.current.slice(0, group.logIndex)

    // If the user typed the text back to how it was, drop the entry.
    const backToOriginal = group.source === nextValue && group.target === mirrorAfter
    if (backToOriginal) {
      editLogRef.current = priorLog
    } else {
      const newEntry: ReviewEditLogEntry = {
        actor: 'user',
        actor_name: 'Người dùng trong phiên duyệt',
        operation: operation(group.source.slice(auditEdit.start, auditEdit.end), auditEdit.inserted),
        position_basis: 'Markdown trang tại thời điểm chỉnh sửa; offset UTF-16, bắt đầu từ 0; dòng/cột từ 1; điểm cuối không bao gồm',
        before_position: position(group.source, context.start, context.end),
        after_position: position(nextValue, context.afterStart, context.afterEnd),
        mirrored_before_position: position(group.target, auditMirror.start, auditMirror.end),
        mirrored_after_position: position(mirrorAfter, auditMirror.start, auditMirror.start + auditMirror.inserted.length),
        context_before: group.source.slice(Math.max(0, auditEdit.start - 40), auditEdit.end + 40),
        context_after: nextValue.slice(Math.max(0, auditEdit.start - 40), auditEdit.start + auditEdit.inserted.length + 40),
        content_type: formulaIndex === undefined ? 'text' : 'formula',
        page_id: pageId,
        source_side: side,
        timestamp: new Date().toISOString(),
        before: context.before,
        after: context.after,
        mirrored_before: group.target.slice(auditMirror.start, auditMirror.end),
        mirrored_after: auditMirror.inserted,
      }
      editLogRef.current = [...priorLog, newEntry]
    }
    setEditLog(editLogRef.current)
    return true
  }, [])

  // A formula editor reports here when it has unsaved changes.
  const onPending = useCallback((id: string, pending: boolean, commit?: () => boolean) => {
    if (pending) {
      pendingCommit.current = commit ?? null
      setPendingFormula(id)
    } else {
      pendingCommit.current = null
      setPendingFormula(null)
    }
  }, [])
  const editorScroll = useCallback((side: ReviewSource) => {
    let source = rightColumn.current
    let target = leftColumn.current
    if (side === 'ocr') {
      source = leftColumn.current
      target = rightColumn.current
    }
    if (source && target) syncScroll(source, target)
  }, [])
  function commitPendingFormula() {
    if (pendingCommit.current && !pendingCommit.current()) return false
    pendingCommit.current = null
    setPendingFormula(null)
    return true
  }

  async function toggleEdit() {
    if (!commitPendingFormula()) return
    if (editing) {
      setIsRefreshingPreview(true)
      setError(null)
      try {
        const pages: Record<string, { ocr_text: string; llm_text: string }> = {}
        for (const [pageId, value] of Object.entries(pageTextsRef.current)) {
          pages[pageId] = { ocr_text: value.ocr, llm_text: value.llm }
        }
        setPreviewPages(await previewReview(review.review_id, pages))
        setEditing(false)
      } catch (previewError) {
        if (previewError instanceof Error) {
          setError(previewError.message)
        } else {
          setError('Không tạo được bản xem trước Markdown.')
        }
      } finally {
        setIsRefreshingPreview(false)
      }
    } else {
      setEditing(true)
    }
  }

  function openSaveDialog() {
    if (!commitPendingFormula()) return
    setSaveName(documentName)
    setSaveTimestamp(new Date())
    setSaveNameError(null)
    setSaveDialogOpen(true)
  }

  function confirmSave() {
    const name = saveName.trim()
    if (!name || name.length > 200) {
      setSaveNameError('Nhập tên lưu từ 1 đến 200 ký tự.')
      return
    }
    // The final version is the LLM column, including the user's edits.
    const approvedPages: Record<string, string> = {}
    for (const [pageId, value] of Object.entries(pageTextsRef.current)) {
      approvedPages[pageId] = value.llm
    }
    const fullLog = [...llmLog, ...editLogRef.current]
    onFinalize('llm', approvedPages, fullLog, labelCode, name)
  }

  // Newest user edits first, then the LLM changes.
  const historyEntries = [...editLog].reverse().concat(llmLog)

  return (
    <div className="review-modal-backdrop" role="presentation" style={{ display: open ? 'flex' : 'none' }} aria-hidden={!open}>
      <section className="review-modal" role="dialog" aria-modal="true" aria-labelledby="review-title">
        <header className="review-modal-header">
          <div>
            <span className="eyebrow">KIỂM TRA CUỐI · {review.provider.toUpperCase()} / {review.model}</span>
            <h2 id="review-title">Đối chiếu tài liệu gốc và nội dung đã sửa</h2>
            <p>{review.document_name} · {review.page_count} trang · {labels[labelCode] || labelCode}</p>
          </div>
        </header>

        <div className="review-legend">
          <span><i className="review-legend-llm" /> LLM đã sửa</span>
          <span><i className="review-legend-manual" /> Người dùng đã sửa</span>
          {editLog.length > 0 && <span>{editLog.length} thay đổi đã ghi log</span>}
        </div>

        <div className="review-audit">
          <button type="button" onClick={() => setShowLog(!showLog)}>{showLog ? 'Ẩn' : 'Xem'} lịch sử chỉnh sửa ({editLog.length} người dùng · {llmLog.length} LLM)</button>
          {showLog && <div style={{ maxHeight: 220, overflow: 'auto' }}>
            {classificationChanged && <p><strong>Người dùng · Sửa phân loại toàn tài liệu:</strong> {review.metadata.label_name} ({review.metadata.label_code}) → {labels[labelCode]} ({labelCode}). Sẽ ghi log khi Save.</p>}
            <p>Dòng/cột tính từ 1; offset UTF-16 tính từ 0, điểm cuối không bao gồm. Vị trí thuộc bản văn tại thời điểm sửa.</p>
            {historyEntries.map((entry, index) => <details key={index}>
              <summary><strong>{entry.actor === 'llm' ? 'LLM' : 'Người dùng'}</strong> · {entry.page_id} · {operationLabel(entry.operation)} {entry.content_type === 'formula' ? 'công thức' : 'văn bản'} · dòng {entry.before_position?.start_line ?? '?'}, cột {entry.before_position?.start_column ?? '?'} · {entryTime(entry)}</summary>
              <div>Người/model: {entry.actor_name} · Bên thao tác: {entry.source_side.toUpperCase()}</div>
              <div>Cơ sở vị trí: {entry.position_basis}</div>
              <div>Trước: {describePosition(entry.before_position)}</div><pre>{entry.before || '(trống)'}</pre>
              <div>Sau: {describePosition(entry.after_position)}</div><pre>{entry.after || '(đã xóa)'}</pre>
              <div>Ngữ cảnh trước:</div><pre>{entry.context_before}</pre>
              <div>Ngữ cảnh sau:</div><pre>{entry.context_after}</pre>

            </details>)}
          </div>}
        </div>
        <div className="review-columns">
          <div className="review-column">
            <div className="review-column-heading">Tài liệu gốc</div>
            <div className="review-column-scroll" ref={leftColumn} onScroll={event => syncScroll(event.currentTarget, rightColumn.current)}>
              {review.pages.map(page => <article className="review-page review-source-page" data-page-id={page.page_id} key={page.page_id}>
                <div className="review-page-label">{page.page_id.toUpperCase()}</div>
                <OriginalPage reviewId={review.review_id} pageId={page.page_id} />
              </article>)}
            </div>
          </div>
          <div className="review-column">
            <div className="review-column-heading">Bản cuối · LLM đề xuất, người dùng quyết định</div>
            <div className="review-column-scroll" ref={rightColumn} onScroll={event => syncScroll(event.currentTarget, leftColumn.current)}>
              {review.pages.map((page) => {
                const preview = previewById[page.page_id]
                return <article className="review-page" data-page-id={page.page_id} key={page.page_id}>
                  <div className="review-page-label">{page.page_id.toUpperCase()}</div>
                  {editing ? (
                    <PageEditor pageId={page.page_id} side="llm" value={pageTexts[page.page_id].llm} ranges={logByPage(page.page_id, 'llm')} pendingFormula={pendingFormula} updateText={updateText} onPending={onPending} onScroll={editorScroll} />
                  ) : <MarkdownPreviewBoundary key={page.page_id}
                    pageId={page.page_id} markdown={preview?.llm_markdown ?? ''}>
                    <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath, remarkDollarDisplayMath]} rehypePlugins={[rehypeRaw, rehypeSanitize, rehypeHighlights(preview?.llm_changes ?? [], preview?.llm_manual_changes ?? []), rehypeKatex]}
                      urlTransform={(url) => resolveMarkdownUrl(url, documentName)}>{preview?.llm_markdown ?? ''}</ReactMarkdown>
                  </MarkdownPreviewBoundary>}
                </article>
              })}
            </div>
          </div>
        </div>

        <div className="review-metadata">
          <strong>Thông tin trích xuất</strong>
          <label>Phân loại: <select aria-label="Phân loại tài liệu" onFocus={() => { if (Object.keys(labels).length < 2 && !labelsLoading) void reloadLabels() }} value={labelCode} disabled={isSaving || isRefreshingPreview} onChange={event => setLabelCode(event.target.value)}>
            {Object.entries(labels).map(([code, name]) => <option key={code} value={code}>{code} · {name}</option>)}
          </select></label>
          {(labelsError || Object.keys(labels).length < 2) && <button type="button" disabled={labelsLoading} onClick={() => void reloadLabels()}>{labelsLoading ? 'Đang tải phân loại…' : 'Tải lại danh sách'}</button>}
          {labelsError && <span role="alert">{labelsError}</span>}
          <span>Nơi gửi: {review.metadata.sender ?? '—'}</span>
          <span>Nơi nhận: {review.metadata.recipient ?? '—'}</span>
          <span>Ngày: {review.metadata.date_time ?? '—'}</span>
          <span>Loại: {classificationChanged ? labels[labelCode] : review.metadata.document_type}</span>
        </div>
        {(error || externalError) && <p className="review-error" role="alert">{error ?? externalError}</p>}
        {pendingFormula !== null && <p className="review-progress" role="status">Bấm Save hoặc Xem trước để áp dụng công thức vào bản cuối.</p>}
        {isRefreshingPreview && <p className="review-progress" role="status">Đang cập nhật bản xem trước…</p>}
        <footer className="review-modal-actions">
          <button type="button" className="review-save-llm" disabled={isSaving || isRefreshingPreview} onClick={openSaveDialog}>Save</button>
          <button type="button" className="review-edit" disabled={isSaving || isRefreshingPreview} onClick={() => void toggleEdit()}>
            {editing ? 'Xem trước' : 'Edit'}
          </button>
          <button type="button" className="review-cancel" disabled={isSaving} onClick={onCancel}>Cancel</button>
        </footer>
        {isSaving && <p className="review-progress" role="status">Đang lưu tài liệu cuối…</p>}
        {saveDialogOpen && <div className="save-confirm-backdrop">
          <section className="save-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="save-confirm-title">
            <h3 id="save-confirm-title">Lưu tài liệu</h3>
            <label htmlFor="saved-document-name">Tên lưu</label>
            <input id="saved-document-name" autoFocus maxLength={200} value={saveName}
              disabled={isSaving} onChange={event => { setSaveName(event.target.value); setSaveNameError(null) }} />
            <p>Ngày giờ lưu: {saveTimestamp.toLocaleString('vi-VN')}</p>
            {saveNameError && <p className="save-name-error" role="alert">{saveNameError}</p>}
            {(error || externalError) && <p className="save-name-error" role="alert">{error ?? externalError}</p>}
            <div className="save-confirm-actions">
              <button type="button" disabled={isSaving} onClick={() => setSaveDialogOpen(false)}>Hủy</button>
              <button type="button" disabled={isSaving} onClick={confirmSave}>{isSaving ? 'Đang lưu…' : 'Save'}</button>
            </div>
          </section>
        </div>}
      </section>
    </div>
  )
}

export function ReviewModal(props: ReviewModalProps) {
  return <ReviewRenderBoundary key={props.review.review_id} review={props.review} open={props.open}>
    <ReviewModalContent {...props} />
  </ReviewRenderBoundary>
}
