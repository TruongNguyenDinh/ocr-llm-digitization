import { useEffect, useRef, useState } from 'react'
import { ChatPanel } from '../components/ChatPanel'
import { DocumentViewer } from '../components/DocumentViewer'
import type { OcrPage } from '../services/ocrApi'
import { hasAICommand, parseAICommand, suggestsAICommand } from '../services/searchCommands'
import { AICommandSuggestion } from '../components/AICommandSuggestion'
import { searchLibraryAI, type LibrarySearchHit } from '../services/llmApi'

const base = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, '') + '/api/library'
type Item = { document_id: string; name: string; label_name: string; page_count: number; created_at: string }
type Document = Item & { pages: OcrPage[] }
type GlobalMessage = { role: 'user' | 'assistant'; content: string; results?: LibrarySearchHit[]; total?: number; page?: number; pageSize?: number; question?: string }

export function DashboardPage({ active = true, selectedDocumentId = null, onDocumentOpened }: {
  active?: boolean
  selectedDocumentId?: string | null
  onDocumentOpened?: (documentId: string) => void
}) {
  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [suggestionDismissed, setSuggestionDismissed] = useState(false)
  const searchSection = useRef<HTMLElement>(null)
  const [offset, setOffset] = useState(0)
  const [items, setItems] = useState<Item[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [document, setDocument] = useState<Document | null>(null)
  const [documentError, setDocumentError] = useState<string | null>(null)
  const [opening, setOpening] = useState(false)
  const [globalMessages, setGlobalMessages] = useState<GlobalMessage[]>([])
  const [globalBusy, setGlobalBusy] = useState(false)
  const [globalError, setGlobalError] = useState<string | null>(null)
  const [targetPage, setTargetPage] = useState<number | undefined>()
  const aiCommandActive = hasAICommand(query)
  const searchText = aiCommandActive ? query.trimStart().replace(/^@ai\s*:\s*/i, '') : query
  const showAIOption = searchOpen && !suggestionDismissed && suggestsAICommand(query)
  function selectAICommand() {
    setQuery('@AI: ')
    setSuggestionDismissed(true)
    setSearchOpen(true)
  }

  /** Search the whole library with AI. The question is shown again only for the first page. */
  async function askLibrary(question: string, page = 0, includeQuestion = page === 0) {
    if (globalBusy) return
    if (includeQuestion) {
      setGlobalMessages(messages => [...messages, { role: 'user', content: question }])
    }
    setGlobalBusy(true)
    setGlobalError(null)
    try {
      const result = await searchLibraryAI(question, page)
      const answer: GlobalMessage = {
        role: 'assistant',
        content: result.answer,
        results: result.results,
        total: result.total,
        page: result.page,
        pageSize: result.page_size,
        question,
      }
      setGlobalMessages(messages => [...messages, answer])
    } catch (cause) {
      if (cause instanceof Error) {
        setGlobalError(cause.message)
      } else {
        setGlobalError('Không thể tìm kiếm thư viện.')
      }
    } finally {
      setGlobalBusy(false)
    }
  }
  function openCitation(hit: LibrarySearchHit) {
    setTargetPage(hit.page_number)
    setSelected(hit.document_id)
    onDocumentOpened?.(hit.document_id)
    setSearchOpen(false)
  }
  useEffect(() => {
    if (selectedDocumentId) setSelected(selectedDocumentId)
  }, [selectedDocumentId])
  // Normal (non-AI) search: wait 300 ms after typing, then ask the library API.
  useEffect(() => {
    if (!active || hasAICommand(query) || suggestsAICommand(query)) return
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(`${base}?q=${encodeURIComponent(query)}&offset=${offset}`, { signal: controller.signal })
        if (!response.ok) throw new Error('Không tải được thư viện tài liệu.')
        const data = await response.json()
        if (!controller.signal.aborted) {
          setItems(data.items)
          setTotal(data.total)
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          if (e instanceof Error) {
            setError(e.message)
          } else {
            setError('Lỗi tìm kiếm')
          }
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }, 300)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [query, offset, active])

  function submitSearch(event: React.FormEvent) {
    event.preventDefault()
    const aiQuery = parseAICommand(query)
    if (aiQuery) {
      void askLibrary(aiQuery)
      setSearchOpen(false)
    }
  }

  // Close the search results when the user clicks somewhere else.
  useEffect(() => {
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Node && !searchSection.current?.contains(event.target)) setSearchOpen(false)
    }
    window.document.addEventListener('pointerdown', closeOutside)
    return () => window.document.removeEventListener('pointerdown', closeOutside)
  }, [])

  // Load the selected document.
  useEffect(() => {
    if (!selected) return
    const controller = new AbortController()
    setOpening(true)
    setDocument(null)
    setDocumentError(null)
    fetch(`${base}/${encodeURIComponent(selected)}`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('Không mở được tài liệu.')
        return response.json()
      })
      .then(data => {
        if (!controller.signal.aborted) setDocument(data)
      })
      .catch(e => {
        if (!controller.signal.aborted) setDocumentError(String(e.message))
      })
      .finally(() => {
        if (!controller.signal.aborted) setOpening(false)
      })
    return () => controller.abort()
  }, [selected])

  function handleSearchChange(value: string) {
    setSuggestionDismissed(false)
    // While "@AI:" is active, the input shows only the text after it,
    // so put the prefix back before saving the query.
    if (!aiCommandActive) {
      setQuery(value)
    } else if (value) {
      setQuery(`@AI: ${value}`)
    } else {
      setQuery('@AI:')
    }
    setOffset(0)
    setSearchOpen(true)
    if (parseAICommand(value) || aiCommandActive) setLoading(false)
  }

  function handleSearchKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // Ignore keys while an input method (e.g. Vietnamese Telex) is composing a character.
    if (e.nativeEvent.isComposing) return
    if (showAIOption && ['Enter', 'Tab', 'ArrowDown'].includes(e.key)) {
      e.preventDefault()
      selectAICommand()
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      setSuggestionDismissed(true)
      setSearchOpen(false)
      return
    }
    // Backspace in an empty "@AI:" field removes the command.
    if (aiCommandActive && !searchText && e.key === 'Backspace') {
      e.preventDefault()
      setQuery('')
    }
  }

  function openItem(documentId: string) {
    setSelected(documentId)
    onDocumentOpened?.(documentId)
    setSearchOpen(false)
  }

  /** Content of the search popover: a hint, loading, an error, or the results. */
  function renderPopoverContent() {
    if (aiCommandActive) return <p>Nhập nội dung rồi nhấn Enter để tìm tài liệu.</p>
    if (loading) return <p role="status">Đang tìm kiếm…</p>
    if (error) return <p role="alert">{error}</p>
    return <>
      {!items.length && <p>{query ? 'Không tìm thấy tài liệu phù hợp.' : 'Chưa có tài liệu đã lưu. Hoàn tất duyệt và bấm Save để thêm vào thư viện.'}</p>}
      <div className="library-results">{items.map(item => <button type="button" key={item.document_id}
        className={selected === item.document_id ? 'library-result active' : 'library-result'}
        onClick={() => openItem(item.document_id)}>
        <strong>{item.name}</strong><span>{item.label_name} · {item.page_count} trang</span>
        <span>{new Date(item.created_at).toLocaleString('vi-VN')}</span>
      </button>)}</div>
      {/* 20 documents per page */}
      {total > 20 && <div className="library-pagination">
        <button disabled={offset === 0} onClick={() => setOffset(n => Math.max(0, n - 20))}>Trước</button>
        <span>{offset + 1}–{Math.min(offset + 20, total)} / {total}</span>
        <button disabled={offset + 20 >= total} onClick={() => setOffset(n => n + 20)}>Sau</button>
      </div>}
    </>
  }

  // Chat about the document only once it has finished loading.
  let chatDocument: { id: string; name: string } | null = null
  if (document?.document_id === selected && !opening && active) {
    chatDocument = { id: document.document_id, name: document.name }
  }

  let viewerStatus: 'running' | 'failed' | 'completed' | 'idle'
  if (opening) {
    viewerStatus = 'running'
  } else if (documentError) {
    viewerStatus = 'failed'
  } else if (document) {
    viewerStatus = 'completed'
  } else {
    viewerStatus = 'idle'
  }

  let storedDocument
  if (document) {
    storedDocument = {
      documentId: document.document_id,
      name: document.name,
      originalUrl: `${base}/${document.document_id}/original`,
      assetUrl: `${base}/${document.document_id}/assets/`,
    }
  }
  return <main className={`dashboard-layout${document ? ' dashboard-document-open' : ''}`}>
    <aside className="left-column">
      <section className="search-section" ref={searchSection}>
        <form className="search-box" onSubmit={submitSearch}><span className="search-icon" aria-hidden="true" />
          {aiCommandActive && <span className="ai-command-chip" aria-label="Tìm toàn thư viện bằng AI">@AI</span>}
          <input type="search" placeholder={aiCommandActive ? 'Nhập nội dung cần tìm…' : 'Tên, danh mục… hoặc @AI: câu hỏi'} aria-label="Tìm kiếm tài liệu" value={searchText}
            aria-controls={showAIOption ? 'search-ai-options' : undefined}
            onFocus={() => setSearchOpen(true)} onChange={e => handleSearchChange(e.target.value)}
            onKeyDown={handleSearchKeyDown} />
          {parseAICommand(query) && <button type="submit" aria-label="Tìm bằng Trợ Lý">AI</button>}
        </form>
        {showAIOption && <AICommandSuggestion id="search-ai-options" onSelect={selectAICommand} />}
        {searchOpen && !showAIOption && !suggestsAICommand(query) && <div className="library-popover" role="region" aria-label="Kết quả tài liệu">
          {renderPopoverContent()}
        </div>}
      </section>
      <ChatPanel document={chatDocument}
        globalMessages={globalMessages} globalBusy={globalBusy} globalError={globalError}
        onGlobalSearch={askLibrary} onGlobalPage={(question, page) => askLibrary(question, page, false)} onOpenCitation={openCitation} />
    </aside>
    <DocumentViewer key={selected} file={null} status={viewerStatus}
      pages={document?.pages ?? []} totalPages={document?.page_count ?? null} documentName={null} error={documentError}
      showViewTabs={false}
      storedDocument={storedDocument}
      targetPage={targetPage} />
  </main>
}
