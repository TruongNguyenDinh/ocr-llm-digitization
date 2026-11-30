import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import ReactMarkdown from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { remarkDollarDisplayMath } from '../services/displayMath'
import 'katex/dist/katex.min.css'
import type { LibrarySearchHit } from '../services/llmApi'
import { hasAICommand, parseAICommand, suggestsAICommand } from '../services/searchCommands'
import { AICommandSuggestion } from './AICommandSuggestion'

type Message = { role: 'user' | 'assistant'; content: string }
type GlobalMessage = Message & { results?: LibrarySearchHit[]; total?: number; page?: number; pageSize?: number; question?: string }
const base = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, '')
// Matches MAX_QUESTION_BYTES in backend/llm/document_chat.py. Older turns are summarised
// server-side, so the question length is the only limit a conversation can reach.
const defaultQuestionLimit = 2000

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length
}

function formatBytes(value: number): string {
  return `${Math.max(0, value).toLocaleString('vi-VN')} byte`
}

/** "Previous / Next" buttons for library search results. `page` starts at 0. */
function SearchPager({ question, page, pageSize, total, busy, onPage }: {
  question: string
  page: number
  pageSize: number
  total: number
  busy: boolean
  onPage?: (question: string, page: number) => void | Promise<void>
}) {
  const pageCount = Math.ceil(total / pageSize)
  const isFirstPage = page === 0
  const isLastPage = (page + 1) * pageSize >= total
  return <div className="global-search-pages">
    <span>{page + 1}/{pageCount}</span>
    <button type="button" disabled={busy || isFirstPage} onClick={() => onPage?.(question, page - 1)}>Trước</button>
    <button type="button" disabled={busy || isLastPage} onClick={() => onPage?.(question, page + 1)}>Tiếp</button>
  </div>
}

export function ChatPanel({ document, globalMessages = [], globalBusy = false, globalError, onGlobalSearch, onGlobalPage, onOpenCitation }: {
  document: { id: string; name: string } | null
  globalMessages?: GlobalMessage[]
  globalBusy?: boolean
  globalError?: string | null
  onGlobalSearch?: (question: string) => void | Promise<void>
  onGlobalPage?: (question: string, page: number) => void | Promise<void>
  onOpenCitation?: (hit: LibrarySearchHit) => void
}) {
  const [enabled, setEnabled] = useState(false)
  const [busy, setBusy] = useState(false)
  const [messages, setMessages] = useState<Message[]>([])
  const [draft, setDraft] = useState('')
  const [inputFocused, setInputFocused] = useState(false)
  const [suggestionDismissed, setSuggestionDismissed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [greeting, setGreeting] = useState('')
  const [hasAsked, setHasAsked] = useState(false)
  const [questionLimit, setQuestionLimit] = useState(defaultQuestionLimit)
  const request = useRef<AbortController | null>(null)
  const messagesContainer = useRef<HTMLDivElement>(null)
  const documentId = document?.id
  const aiCommandActive = hasAICommand(draft)
  const questionBytes = aiCommandActive ? 0 : byteLength(draft.trim())
  const questionTooLong = questionBytes > questionLimit
  const showQuestionLength = questionBytes > questionLimit * 0.8
  const composerText = aiCommandActive ? draft.trimStart().replace(/^@ai\s*:\s*/i, '') : draft
  const showAIOption = inputFocused && !suggestionDismissed && suggestsAICommand(draft)
  function selectAICommand() { setDraft('@AI: '); setSuggestionDismissed(true) }

  useEffect(() => {
    setEnabled(false)
    setMessages([])
    setGreeting('')
    setError(null)
    setDraft('')
    setHasAsked(false)
    setBusy(false)
    return () => { request.current?.abort() }
  }, [documentId])
  useEffect(() => {
    const container = messagesContainer.current
    if (container) container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' })
  }, [messages, greeting, busy, globalMessages, globalBusy])

  async function send(text?: string) {
    const input = text?.trim()
    if (!input) return
    const globalQuery = parseAICommand(input)
    if (hasAICommand(input) && !globalQuery) return
    if (globalQuery) {
      if (!globalBusy) { setDraft(''); onGlobalSearch?.(globalQuery) }
      return
    }
    if (!document || busy || !enabled) return
    // Send at most the last 40 messages (the API limit).
    const history: Message[] = [...messages, { role: 'user' as const, content: input }].slice(-40)
    if (input) {
      setHasAsked(true)
      setMessages(history)
      setDraft('')
    }
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError(null)
    try {
      const response = await fetch(`${base}/api/library/${encodeURIComponent(document.id)}/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: history }), signal: controller.signal,
      })
      const data = await response.json()
      if (!response.ok) {
        if (typeof data.detail === 'string') throw new Error(data.detail)
        throw new Error('Không gọi được trợ lý AI.')
      }
      // The conversation was reset while waiting: ignore this answer.
      if (controller.signal.aborted) return
      if (typeof data.question_limit_bytes === 'number') setQuestionLimit(data.question_limit_bytes)
      setEnabled(true)
      if (input) {
        setMessages([...history, { role: 'assistant', content: data.answer }])
      } else {
        setGreeting(data.answer)
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (cause instanceof Error) {
          setError(cause.message)
        } else {
          setError('Không kết nối được AI.')
        }
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  // Links open inside the app, unless a modifier key asks for a new tab or window.
  function handleCitationClick(event: ReactMouseEvent<HTMLAnchorElement>, hit: LibrarySearchHit) {
    if (onOpenCitation && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
      event.preventDefault()
      onOpenCitation(hit)
    }
  }

  function handleDraftChange(value: string) {
    setSuggestionDismissed(false)
    // While "@AI:" is active, the textarea shows only the text after it,
    // so put the prefix back before saving the draft.
    if (!aiCommandActive) {
      setDraft(value)
    } else if (value) {
      setDraft(`@AI: ${value}`)
    } else {
      setDraft('@AI:')
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    // Ignore keys while an input method (e.g. Vietnamese Telex) is composing a character.
    if (event.nativeEvent.isComposing) return
    if (showAIOption && ['Enter', 'Tab', 'ArrowDown'].includes(event.key)) {
      event.preventDefault()
      selectAICommand()
      return
    }
    if (showAIOption && event.key === 'Escape') {
      event.preventDefault()
      setSuggestionDismissed(true)
      return
    }
    // Backspace in an empty "@AI:" field removes the command.
    if (aiCommandActive && !composerText && event.key === 'Backspace') {
      event.preventDefault()
      setDraft('')
      return
    }
    // Enter sends; Shift+Enter adds a new line.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void send(draft)
    }
  }

  // Decide whether the send button is disabled.
  let sendDisabled = busy || globalBusy || !draft.trim()
  if (!sendDisabled) {
    if (aiCommandActive) {
      sendDisabled = !parseAICommand(draft)
    } else {
      sendDisabled = !document || !enabled || questionTooLong
    }
  }

  function startNewConversation() {
    setEnabled(false)
    setMessages([])
    setGreeting('')
    setError(null)
    setDraft('')
    setHasAsked(false)
  }

  function enableConversation() {
    setEnabled(true)
    setGreeting('Tôi đã sẵn sàng trả lời về tài liệu này.')
  }

  return <section className="chat-panel panel">
    {document && <div className="chat-document-row">
      <span className="chat-document">{document.name}</span>
      {enabled && <button type="button" className="chat-new" disabled={busy} onClick={startNewConversation}>Cuộc trò chuyện mới</button>}
    </div>}
    {!enabled && <button className="chat-enable" type="button" disabled={!document || busy} onClick={enableConversation}>
      Bật trò chuyện
    </button>}
    <div className="chat-messages" ref={messagesContainer} role="log" aria-live="polite">
      {greeting && <article className="chat-message chat-assistant"><strong>Trợ Lý</strong><ReactMarkdown remarkPlugins={[remarkGfm, remarkMath, remarkDollarDisplayMath]} rehypePlugins={[rehypeKatex]}>{greeting}</ReactMarkdown></article>}
      {globalMessages.map((message, index) => <article key={`global-${index}`} className={`chat-message chat-${message.role}`}>
        <strong>{message.role === 'user' ? 'Bạn' : 'Trợ Lý'}</strong>
        <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath, remarkDollarDisplayMath]} rehypePlugins={[rehypeKatex]}>{message.content}</ReactMarkdown>
        {message.results?.length ? <div className="global-search-results" aria-label="Tài liệu tìm được">
          {message.results.map(hit => <a key={hit.document_id} href={`?document=${encodeURIComponent(hit.document_id)}`} className="global-document-link" onClick={event => handleCitationClick(event, hit)}>
            <span aria-hidden="true">▤</span><span>{hit.document_name}</span><span aria-hidden="true">↗</span>
          </a>)}
          {message.pageSize && message.total && message.total > message.pageSize && message.question && <SearchPager
            question={message.question} page={message.page ?? 0} pageSize={message.pageSize} total={message.total}
            busy={globalBusy} onPage={onGlobalPage} />}
        </div> : null}
      </article>)}
      {messages.map((message, index) => <article key={index} className={`chat-message chat-${message.role}`}>
        <strong>{message.role === 'user' ? 'Bạn' : 'Trợ Lý'}</strong>
        <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath, remarkDollarDisplayMath]} rehypePlugins={[rehypeKatex]}>{message.content}</ReactMarkdown>
      </article>)}
      {(busy && enabled || globalBusy) && <article className="chat-message chat-assistant chat-typing" role="status"><strong>Trợ Lý</strong><span>Đang tìm trong thư viện…</span></article>}
    </div>
    {(error || globalError) && <p role="alert" className="chat-error">{error || globalError}</p>}
    {document && !hasAsked && <div className="chat-suggestions" aria-label="Gợi ý câu hỏi">
      {['Tóm tắt nội dung tài liệu', 'Tìm thông tin quan trọng'].map(text =>
        <button type="button" className="suggestion" key={text} disabled={!document || !enabled || busy} onClick={() => void send(text)}>{text} <span aria-hidden="true">↗</span></button>)}
    </div>}
    <form className="chat-composer" onSubmit={event => { event.preventDefault(); void send(draft) }}>
      {showAIOption && <AICommandSuggestion id="chat-ai-options" onSelect={selectAICommand} />}
      <div className="chat-input-row">
        {aiCommandActive && <span className="ai-command-chip" aria-label="Tìm toàn thư viện bằng AI">@AI</span>}
        <textarea aria-label="Tin nhắn cho trợ lý" placeholder={document ? 'Hỏi về tài liệu… hoặc nhập @AI: để tìm toàn thư viện' : 'Nhập @AI: để tìm trong thư viện…'} rows={2} value={composerText}
          aria-controls={showAIOption ? 'chat-ai-options' : undefined}
          onFocus={() => setInputFocused(true)} onBlur={() => setInputFocused(false)}
          disabled={busy || globalBusy} onChange={event => handleDraftChange(event.target.value)}
          onKeyDown={handleKeyDown} />
      </div>
      {showQuestionLength && <p className={`chat-question-length${questionTooLong ? ' too-long' : ''}`} aria-live="polite">
        {questionTooLong ? 'Câu hỏi quá dài, hãy rút gọn' : 'Câu hỏi gần đạt giới hạn'} · {formatBytes(questionBytes)}/{formatBytes(questionLimit)}
      </p>}
      <div className="composer-footer"><span>Trợ Lý</span>
        <button type="submit" className="send-button" aria-label="Gửi tin nhắn" disabled={sendDisabled}>↑</button>
      </div>
      <p className="chat-note">AI có thể mắc lỗi. Vui lòng kiểm tra lại thông tin.</p>
    </form>
  </section>
}
