type EventHandler = (data: unknown) => void
const SESSION_STORAGE_KEY = '0x0.web.session'
// The server closes with this when it stops; a restart prints a new link, so this one is done.
const STOPPED_CLOSE_CODE = 4000
// Tries in a row that never open before giving up: the server is gone or has a new link.
const MAX_FAILED_TRIES = 5

class WsClient {
  private ws: WebSocket | null = null
  private handlers: Map<string, EventHandler[]> = new Map()
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private sessionToken: string | null
  // A one-time code from the link (the link the browser was opened with, or one for another
  // device): traded for the session before the first connection.
  private code: string | null
  private destroyed = false
  private failedTries = 0

  constructor() {
    const params = new URLSearchParams(location.hash.slice(1))
    this.sessionToken = params.get('session')
    try {
      if (this.sessionToken) sessionStorage.setItem(SESSION_STORAGE_KEY, this.sessionToken)
      else this.sessionToken = sessionStorage.getItem(SESSION_STORAGE_KEY)
    } catch {}
    this.code = params.get('code')
    // The link is used up: out of the address bar and the history.
    if (params.has('session') || params.has('code')) {
      history.replaceState(null, '', `${location.pathname}${location.search}`)
    }
  }

  connect() {
    if (this.destroyed) return
    if (this.code) {
      const code = this.code
      this.code = null
      void this.signIn(code).then(() => this.open())
      return
    }
    this.open()
  }

  // A code that no longer works leaves what this tab had before.
  private async signIn(code: string) {
    try {
      const response = await fetch('/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
        cache: 'no-store',
        referrerPolicy: 'no-referrer'
      })
      const body = response.ok ? await response.json() : null
      if (typeof body?.token === 'string' && body.token) {
        this.sessionToken = body.token
        try { sessionStorage.setItem(SESSION_STORAGE_KEY, body.token) } catch {}
      }
    } catch {}
  }

  private open() {
    if (this.destroyed) return
    if (!this.sessionToken) {
      console.error('[0x0] missing web session token; reopen the URL printed by c0x0 web')
      this.emit('connection.stopped')
      return
    }

    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
    this.ws = new WebSocket(`${scheme}//${location.host}`, [
      '0x0-v1',
      `0x0-session.${this.sessionToken}`
    ])

    this.ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data)
        const handlers = this.handlers.get(msg.event) || []
        handlers.forEach(h => h(msg))
      } catch {}
    }

    this.ws.onopen = () => { this.failedTries = 0 }

    this.ws.onclose = (e?: CloseEvent) => {
      if (this.destroyed) return
      if (e?.code === STOPPED_CLOSE_CODE || ++this.failedTries >= MAX_FAILED_TRIES) {
        this.emit('connection.stopped')
        return
      }
      this.reconnectTimer = setTimeout(() => this.open(), 2000)
    }

    this.ws.onerror = () => {
      this.ws?.close()
    }
  }

  private emit(event: string) {
    for (const handler of this.handlers.get(event) || []) handler({ event })
  }

  on(event: string, handler: EventHandler) {
    if (!this.handlers.has(event)) this.handlers.set(event, [])
    this.handlers.get(event)!.push(handler)
  }

  send(cmd: string, payload: Record<string, unknown> = {}) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ cmd, ...payload }))
    }
  }

  destroy() {
    this.destroyed = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.ws?.close()
  }
}

export const ws = new WsClient()
