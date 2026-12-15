type EventHandler = (data: unknown) => void
const SESSION_STORAGE_KEY = '0x0.web.session'

class WsClient {
  private ws: WebSocket | null = null
  private handlers: Map<string, EventHandler[]> = new Map()
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private sessionToken: string | null
  private destroyed = false

  constructor() {
    const params = new URLSearchParams(location.hash.slice(1))
    this.sessionToken = params.get('session')
    try {
      if (this.sessionToken) sessionStorage.setItem(SESSION_STORAGE_KEY, this.sessionToken)
      else this.sessionToken = sessionStorage.getItem(SESSION_STORAGE_KEY)
    } catch {}
    if (params.has('session')) {
      history.replaceState(null, '', `${location.pathname}${location.search}`)
    }
  }

  connect() {
    if (this.destroyed) return
    if (!this.sessionToken) {
      console.error('[0x0] missing web session token; reopen the URL printed by c0x0 web')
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

    this.ws.onclose = () => {
      if (!this.destroyed) this.reconnectTimer = setTimeout(() => this.connect(), 2000)
    }

    this.ws.onerror = () => {
      this.ws?.close()
    }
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
