import { ws } from './ws.js'
import { formatAddress, parseAddress } from '../../src/core/uri.js'

// ===== State =====
interface PinEntry {
  id: string
  value: string
  label: string
  expiry: string
  expiresAt: number | null
  messageCount: number
  unread: number
  latest: Message | null
  type?: string
}

interface Contact {
  id: string
  theirNumber: string
  theirPin: string
  label: string
  createdAt: number
  messageCount: number
  unread: number
  latest: Message | null
}

interface Message {
  id?: string
  localId?: string
  // Absent for a file: that one has a name instead.
  content?: string
  type?: string
  filename?: string
  isMine: boolean
  timestamp: number
  from?: string
  status?: 'queued' | 'delivered'
}

// Who is connected on a PIN or contact, and whether this channel trusts them.
interface PeerInfo {
  key: string
  consent: 'allowed' | 'unknown' | 'denied'
  keyChanged?: boolean
}

interface State {
  number: string
  // The version of the c0x0 that serves this page, for the command an agent is set up with.
  version: string
  // Public relays are on here: our addresses carry the mark (core/uri.js).
  relays?: boolean
  inbox: PinEntry[]
  contacts: Contact[]
  activePin: PinEntry | null
  activeContact: Contact | null
  messages: Record<string, Message[]>
  contactMessages: Record<string, Message[]>
  // changed: another device than the known one waits here for a decision (peerInfo says which)
  peerStatus: Record<string, 'connected' | 'disconnected' | 'connecting' | 'changed'>
  peerInfo: Record<string, PeerInfo>
  theme: 'dark' | 'light'
  screen: 'welcome' | 'chat' | 'newPin' | 'pinMenu' | 'connect' | 'agentExport' | 'requests' | 'requestChat'
  lobbyThreads: Record<string, { pubKeyHex: string; shortKey: string; latest: Message | null; count: number }[]>
  activeLobbyKey: string | null   // 選択中の接続者 pubKeyHex
  newPinValue: string
  newPinExpiry: string
  newPinCustomNum: string
  newPinCustomUnit: 'h' | 'd' | 'w'
  newPinIsLobby: boolean
  stopped: boolean                // c0x0 web stopped, or this link no longer opens it
}

// The longest message that is sent (as the CLI accepts it).
const MAX_MESSAGE_LENGTH = 65536

const state: State = {
  number: '',
  version: '',
  inbox: [],
  contacts: [],
  activePin: null,
  activeContact: null,
  messages: {},
  contactMessages: {},
  peerStatus: {},
  peerInfo: {},
  theme: 'dark',
  screen: 'welcome',
  newPinValue: randomPin(),
  lobbyThreads: {},
  activeLobbyKey: null,
  newPinExpiry: 'none',
  newPinCustomNum: '6',
  newPinCustomUnit: 'h',
  newPinIsLobby: false,
  stopped: false
}

function randomPin() {
  const bytes = crypto.getRandomValues(new Uint8Array(8)) // 16 characters, as the CLI makes them
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

// ===== Render =====
function render() {
  const app = document.getElementById('app')!
  app.innerHTML = buildApp()
  attachEvents()
}

function buildApp() {
  return `
    <div class="topbar">
      <span class="topbar-logo">0x0</span>
      <div class="topbar-actions">
        <button class="theme-toggle" id="btn-renew"
          title="Get a new number. Everyone who has the current one loses contact.">// renew_number</button>
        <button class="theme-toggle" id="theme-toggle">
          // ${state.theme === 'dark' ? 'dark' : 'light'}
        </button>
      </div>
    </div>
    ${state.stopped ? '<div class="stopped-note">// closed. to go on, open the link that c0x0 web prints when it starts</div>' : ''}
    <div class="main-area ${state.screen !== 'welcome' ? 'panel-open' : ''}">
      ${buildSidebar()}
      <div class="panel ${state.screen !== 'welcome' ? 'active' : ''}">
        ${state.screen !== 'welcome' ? '<button class="mobile-panel-back" id="mobile-panel-back">← // back</button>' : ''}
        ${buildPanel()}
      </div>
    </div>
  `
}

function buildSidebar() {
  const requestPins = state.inbox.filter(p => p.type === 'lobby')
  const inboxPins = state.inbox.filter(p => p.type !== 'lobby')
  const contacts = state.contacts
  return `
    <div class="sidebar">
      <div class="number-section">
        <div class="section-label">// my_number</div>
        <div class="my-number" id="my-number">${state.number || '...'}</div>
        <div class="number-actions">
          <button class="pill-btn" id="btn-copy">// COPY</button>
        </div>
      </div>
      ${requestPins.length > 0 ? `
      <div class="inbox-section">
        <div style="padding: 12px 20px 6px">
          <div class="section-label">// requests</div>
        </div>
        ${requestPins.map(pin => buildRequestsItem(pin)).join('')}
      </div>
      ` : ''}
      <div class="inbox-section">
        <div style="padding: 12px 20px 6px">
          <div class="section-label">// inbox</div>
        </div>
        ${inboxPins.map(pin => buildInboxItem(pin)).join('')}
      </div>
      <button class="new-pin-btn" id="btn-new-pin">+ // NEW_PIN</button>
      <div class="contacts-section">
        <div style="padding: 12px 20px 6px; display:flex; justify-content:space-between; align-items:center">
          <div class="section-label">// contacts</div>
          <button class="pill-btn" id="btn-connect">+ CONNECT</button>
        </div>
        ${contacts.length === 0
          ? `<div style="padding:8px 20px; font-size:12px; color:var(--text-muted)">// no contacts yet</div>`
          : contacts.map(c => buildContactItem(c)).join('')}
      </div>
    </div>
  `
}

function buildRequestsItem(pin: PinEntry) {
  const isActive = state.activePin?.id === pin.id && (state.screen === 'requests' || state.screen === 'requestChat')
  const threads = state.lobbyThreads[pin.id] || []
  const pending = threads.length
  const totalUnread = threads.reduce((s, t) => s + t.count, 0)
  const preview = pending > 0
    ? `${pending} sender${pending === 1 ? '' : 's'}`
    : '(waiting)'

  return `
    <button type="button" class="inbox-item ${isActive ? 'active' : ''}" data-pin-id="${escapeHtml(pin.id)}">
      <div class="peer-dot"></div>
      <div class="inbox-pin" title="${escapeHtml(pin.value)}">${escapeHtml(pin.value)}</div>
      <div class="inbox-info">
        <div class="inbox-label">${escapeHtml(pin.label || '(public)')}</div>
        <div class="inbox-preview">${escapeHtml(preview)}</div>
      </div>
      <div class="inbox-meta">
        <div class="inbox-badge" data-count="${totalUnread}">${totalUnread || ''}</div>
      </div>
    </button>
  `
}

function buildInboxItem(pin: PinEntry) {
  const isActive = state.activePin?.id === pin.id && state.screen === 'chat'
  const status = state.peerStatus[pin.id] || 'disconnected'
  const time = pin.latest ? formatTime(pin.latest.timestamp) : ''
  const preview = previewText(pin.latest, 35)

  return `
    <button type="button" class="inbox-item ${isActive ? 'active' : ''}" data-pin-id="${escapeHtml(pin.id)}">
      <div class="peer-dot ${status === 'connected' ? 'connected' : ''}"></div>
      <div class="inbox-pin" title="${escapeHtml(pin.value)}">${escapeHtml(pin.value)}</div>
      <div class="inbox-info">
        <div class="inbox-label">${escapeHtml(pin.label || '(no label)')}</div>
        <div class="inbox-preview">${escapeHtml(preview)}</div>
      </div>
      <div class="inbox-meta">
        <div class="inbox-time">${time}</div>
        <div class="inbox-badge" data-count="${pin.unread}">${pin.unread || ''}</div>
      </div>
    </button>
  `
}

function buildContactItem(c: Contact) {
  const isActive = state.activeContact?.id === c.id && state.screen === 'chat'
  const status = state.peerStatus[c.id] || 'disconnected'
  const time = c.latest ? formatTime(c.latest.timestamp) : ''
  const preview = previewText(c.latest, 35)

  return `
    <button type="button" class="inbox-item ${isActive ? 'active' : ''}" data-contact-id="${escapeHtml(c.id)}">
      <div class="peer-dot ${status === 'connected' ? 'connected' : ''}"></div>
      <div class="inbox-pin" title="${escapeHtml(c.theirPin)}">${escapeHtml(c.theirPin)}</div>
      <div class="inbox-info">
        <div class="inbox-label">${escapeHtml(c.label || c.theirNumber)}</div>
        <div class="inbox-preview">${escapeHtml(preview)}</div>
      </div>
      <div class="inbox-meta">
        <div class="inbox-time">${time}</div>
        <div class="inbox-badge" data-count="${c.unread}">${c.unread || ''}</div>
      </div>
    </button>
  `
}

function buildPanel() {
  switch (state.screen) {
    case 'welcome':      return buildWelcome()
    case 'chat':         return buildChat()
    case 'newPin':       return buildNewPin()
    case 'pinMenu':      return buildPinMenu()
    case 'connect':      return buildConnect()
    case 'agentExport':  return buildAgentExport()
    case 'requests':     return buildRequests()
    case 'requestChat':  return buildRequestChat()
  }
}

function buildWelcome() {
  return `
    <div class="welcome">
      <pre class="welcome-logo">
 ██████╗ ██╗  ██╗██████╗
██╔═══██╗╚██╗██╔╝██╔══██╗
██║   ██║ ╚███╔╝ ██║  ██║
██║   ██║ ██╔██╗ ██║  ██║
╚██████╔╝██╔╝ ██╗██████╔╝
 ╚═════╝ ╚═╝  ╚═╝╚═════╝</pre>
      <div class="welcome-hint">// select a pin from inbox to start chatting</div>
    </div>
  `
}

function buildChat() {
  const pin = state.activePin
  const contact = state.activeContact
  const msgs = pin
    ? (state.messages[pin.id] || [])
    : (contact ? (state.contactMessages[contact.id] || []) : [])
  const statusKey = pin ? pin.id : (contact?.id || '')
  const status = state.peerStatus[statusKey] || 'disconnected'
  const changed = status === 'changed'
  const peer = changed ? state.peerInfo[statusKey] : connectedPeer(statusKey)

  const name = escapeHtml(pin
    ? (pin.label || pin.value)
    : (contact ? (contact.label || contact.theirNumber) : ''))
  const sub = pin
    ? `// pin: ${escapeHtml(pin.value)} &nbsp;·&nbsp; ${statusText(status, 'pin')}`
    : (contact ? `// ${escapeHtml(contact.theirNumber)} &nbsp;·&nbsp; pin: ${escapeHtml(contact.theirPin)} &nbsp;·&nbsp; ${statusText(status, 'contact')}` : '')

  return `
    <div style="display:flex;flex-direction:column;height:100%">
      <div class="chat-header">
        <div style="flex:1">
          <div class="chat-name">${name}</div>
          <div class="chat-pin-label">${sub}</div>
        </div>
        ${pin ? `
          <button class="pill-btn" data-copy-address title="${escapeHtml(pinAddress(pin))}">// copy_address</button>
          <button class="chat-menu-btn" id="btn-pin-menu" aria-label="pin settings">⋯</button>` : `<button class="chat-menu-btn" id="btn-contact-remove" aria-label="remove contact">✕</button>`}
      </div>
      ${peer && peer.consent !== 'allowed' ? `
      <div class="consent-banner">
        <div class="consent-text">${changed
          ? 'This contact is connecting from a different device than before, or someone else has the address. Check with them another way first. Until you trust it, it gets nothing and cannot write to you.'
          : 'Someone new is connecting. Allow them to send and receive here.'}</div>
        <div class="consent-actions">
          <button class="pill-btn" id="btn-consent-allow" data-key="${escapeHtml(peer.key)}">${changed ? '// trust new device' : '// allow'}</button>
          <button class="pill-btn" id="btn-consent-deny" data-key="${escapeHtml(peer.key)}">${changed ? '// keep out' : '// deny'}</button>
        </div>
      </div>` : ''}
      <div class="messages-area" id="messages-area">
        ${msgs.length ? msgs.map(m => buildMessage(m)).join('') : buildEmptyChat(pin)}
      </div>
      <div class="input-note" id="input-note"></div>
      <div class="chat-input-area">
        <textarea
          class="chat-input"
          id="chat-input"
          placeholder="${awaitingConsent() ? 'allow or deny this contact first' : 'message...'}"
          rows="1"
        ></textarea>
        <button class="send-btn" id="btn-send" aria-label="send message">▶</button>
      </div>
    </div>
  `
}

// What an empty conversation should tell you to do next.
function buildEmptyChat(pin: PinEntry | null) {
  if (!pin) {
    return `<div class="chat-empty"><div class="chat-empty-text">Say hello. They get it when they are online.</div></div>`
  }
  return `
    <div class="chat-empty">
      <div class="section-label">// share_this_address</div>
      <div class="chat-empty-address">${escapeHtml(pinAddress(pin))}</div>
      <button class="pill-btn" data-copy-address>// copy</button>
      <div class="chat-empty-text">Anyone with this address can message you here, person or AI agent. Keep this window open to receive.</div>
    </div>
  `
}

function connectedPeer(key: string): PeerInfo | undefined {
  return state.peerStatus[key] === 'connected' ? state.peerInfo[key] : undefined
}

function awaitingConsent() {
  const peer = connectedPeer(state.activePin?.id || state.activeContact?.id || '')
  return !!peer && peer.consent !== 'allowed'
}

function pinAddress(pin: PinEntry) {
  // As core/own-address.js: public relays never carry PINs shorter than 16 characters.
  return formatAddress(state.number, pin.value, { relays: !!state.relays && pin.value.length >= 16 })
}

function statusText(status: State['peerStatus'][string], kind: 'pin' | 'contact') {
  if (status === 'connected') return 'connected'
  if (status === 'changed') return 'device changed'
  return kind === 'pin' ? 'waiting for messages' : (status === 'connecting' ? 'reaching them…' : 'offline')
}

function buildMessage(msg: Message) {
  const cls = msg.isMine ? 'mine' : 'theirs'
  const time = msg.timestamp ? new Date(msg.timestamp).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : ''

  let statusHtml = ''
  if (msg.isMine) {
    if (msg.status === 'queued') {
      statusHtml = '<span class="msg-status-queued"> // waiting…</span>'
    } else if (msg.status === 'delivered') {
      statusHtml = '<span class="msg-status-delivered"> ✓</span>'
    }
  }

  return `
    <div class="msg ${cls}" data-local-id="${escapeHtml(msg.localId || '')}">
      <div class="msg-bubble">${escapeHtml(messageText(msg))}</div>
      <div class="msg-time">${time}${statusHtml}</div>
    </div>
  `
}

function buildNewPin() {
  const expiryOpts = [
    { value: 'none', label: 'none' },
    { value: '24h',  label: '24h' },
    { value: '1w',   label: '1 week' },
    { value: 'once', label: 'once' },
    { value: 'custom', label: 'custom' },
  ]
  const isCustom = state.newPinExpiry === 'custom'
  return `
    <div class="newpin-panel">
      <div class="section-label">// new_pin</div>
      <div class="pin-display">
        <div class="pin-value" id="new-pin-display">${state.newPinValue}</div>
        <div class="pin-hint">share this PIN to connect</div>
      </div>
      <div class="form-group">
        <div class="form-label">// label (optional)</div>
        <input class="form-input" id="pin-label-input" type="text" placeholder="e.g. marketplace, alex...">
      </div>
      <div class="form-group">
        <div class="form-label">// expiry</div>
        <div class="expiry-grid">
          ${expiryOpts.map(o => `
            <button class="expiry-opt ${state.newPinExpiry === o.value ? 'selected' : ''}"
              data-expiry="${o.value}">${o.label}</button>
          `).join('')}
        </div>
        ${isCustom ? `
        <div class="expiry-custom">
          <input class="expiry-custom-num" id="expiry-custom-num" type="number" min="1" max="${EXPIRY_MAX[state.newPinCustomUnit]}"
            value="${state.newPinCustomNum}">
          <select class="expiry-custom-unit" id="expiry-custom-unit">
            <option value="h" ${state.newPinCustomUnit === 'h' ? 'selected' : ''}>hours</option>
            <option value="d" ${state.newPinCustomUnit === 'd' ? 'selected' : ''}>days</option>
            <option value="w" ${state.newPinCustomUnit === 'w' ? 'selected' : ''}>weeks</option>
          </select>
        </div>
        ` : ''}
      </div>
      <div class="form-group">
        <div class="form-label">// type</div>
        <div class="expiry-grid" style="grid-template-columns: 1fr 1fr">
          <button class="expiry-opt ${!state.newPinIsLobby ? 'selected' : ''}" id="type-direct">direct</button>
          <button class="expiry-opt ${state.newPinIsLobby ? 'selected' : ''}" id="type-lobby">public</button>
        </div>
        ${state.newPinIsLobby ? `<div style="padding:6px 0; font-size:12px; color:var(--text-muted)">// for profiles and business cards. replying creates a private inbox.</div>` : ''}
      </div>
      <button class="ghost-btn" id="btn-regen-pin">// GENERATE_NEW →</button>
      <button class="primary-btn" id="btn-save-pin">// SAVE_AND_USE →</button>
    </div>
  `
}

function buildConnect() {
  return `
    <div class="newpin-panel">
      <div class="section-label">// connect_to_peer</div>
      <div class="form-group">
        <div class="form-label">// their_number</div>
        <input class="form-input" id="connect-number" type="text" placeholder="0x0-NNN-NNNN-NNNN or a full address link" autocomplete="off">
      </div>
      <div class="form-group">
        <div class="form-label">// pin</div>
        <input class="form-input" id="connect-pin" type="text" placeholder="a3f91c" maxlength="16" autocomplete="off">
      </div>
      <div class="form-group">
        <div class="form-label">// label (optional)</div>
        <input class="form-input" id="connect-label" type="text" placeholder="e.g. alex">
      </div>
      <button class="primary-btn" id="btn-do-connect">// CONNECT →</button>
    </div>
  `
}

function buildPinMenu() {
  const pin = state.activePin!
  return `
    <div class="menu-panel">
      <div class="menu-pin-header">
        <div class="menu-pin-name">${escapeHtml(pin.label || pin.value)}</div>
        <div class="menu-pin-sub">// pin: ${escapeHtml(pin.value)}</div>
      </div>
      <div class="menu-section-label">// pin_settings</div>
      <div class="menu-item" data-copy-address>
        <div>
          <div class="menu-item-label">copy address</div>
          <div class="menu-item-sub" data-copy-label>${escapeHtml(pinAddress(pin))}</div>
        </div>
        <div class="menu-item-arrow">›</div>
      </div>
      <div class="menu-item" id="menu-rotate">
        <div>
          <div class="menu-item-label">rotate PIN</div>
          <div class="menu-item-sub">generate and share a new PIN</div>
        </div>
        <div class="menu-item-arrow">›</div>
      </div>
      <div class="menu-item" id="menu-label">
        <div>
          <div class="menu-item-label">edit label</div>
          <div class="menu-item-sub">current: ${escapeHtml(pin.label || '(none)')}</div>
        </div>
        <div class="menu-item-arrow">›</div>
      </div>
      <div class="menu-section-label">// integrations</div>
      <div class="menu-item" id="menu-agent-export">
        <div>
          <div class="menu-item-label">set up an AI agent</div>
          <div class="menu-item-sub">give Claude Code, Codex or another agent a number of its own</div>
        </div>
        <div class="menu-item-arrow">›</div>
      </div>
      <div class="menu-section-label">// danger_zone</div>
      <div class="menu-item danger" id="menu-revoke">
        <div>
          <div class="menu-item-label">revoke this PIN now</div>
          <div class="menu-item-sub">stop receiving on this PIN immediately</div>
        </div>
        <div class="menu-item-arrow">›</div>
      </div>
      <div style="padding: 16px 24px">
        <button class="ghost-btn" id="menu-back">← back</button>
      </div>
    </div>
  `
}

function buildRequests() {
  const pin = state.activePin!
  const threads = state.lobbyThreads[pin.id] || []
  return `
    <div class="menu-panel">
      <div class="menu-pin-header">
        <div class="menu-pin-name">// requests</div>
        <div class="menu-pin-sub">pin: ${escapeHtml(pin.value)} · ${threads.length} request${threads.length === 1 ? '' : 's'}</div>
      </div>
      ${threads.length === 0
        ? `<div style="padding:16px 24px; font-size:12px; color:var(--text-muted)">// no requests yet</div>`
        : threads.map(t => `
          <div class="menu-item request-thread-item" data-pubkey="${escapeHtml(t.pubKeyHex)}">
            <div>
              <div class="menu-item-label" style="font-family:var(--mono); font-size:12px">${escapeHtml(t.shortKey)}…</div>
              <div class="menu-item-sub">${escapeHtml(previewText(t.latest, 40))}</div>
            </div>
            <div class="inbox-badge" data-count="${t.count}">${t.count || ''}</div>
          </div>
        `).join('')}
      <div style="padding: 16px 24px">
        <button class="ghost-btn" id="requests-back">← back</button>
      </div>
    </div>
  `
}

function buildRequestChat() {
  const pin = state.activePin!
  const pubKeyHex = state.activeLobbyKey!
  const shortKey = pubKeyHex.slice(0, 16)
  const msgs = (state.messages[pin.id + ':' + shortKey]) || []
  return `
    <div style="display:flex;flex-direction:column;height:100%">
      <div class="chat-header">
        <div style="flex:1">
          <div class="chat-name">${escapeHtml(shortKey)}…</div>
          <div class="chat-pin-label">// request · pin: ${escapeHtml(pin.value)}</div>
        </div>
        ${pubKeyHex.length === 64 ? `<button class="pill-btn" id="btn-request-deny" data-key="${escapeHtml(pubKeyHex)}">// deny</button>` : ''}
        <button class="chat-menu-btn" id="requests-chat-back" aria-label="back">✕</button>
      </div>
      <div class="messages-area" id="messages-area">
        ${msgs.map(m => buildMessage(m)).join('')}
      </div>
      <div class="input-note" id="input-note"></div>
      <div class="chat-input-area">
        <textarea class="chat-input" id="request-chat-input" placeholder="reply to approve..." rows="1"></textarea>
        <button class="send-btn" id="request-send-btn" aria-label="send message">▶</button>
      </div>
    </div>
  `
}

// What to register in an agent's client: this very version (not whatever is newest that day),
// with a number and a folder of its own (--home) and the careful settings (--safe), so the agent
// never sees this number's PINs or chats.
function agentCommand() {
  const pkg = state.version ? `@0x0contact/c0x0@${state.version}` : '@0x0contact/c0x0'
  return `npx -y ${pkg} mcp --safe --home ~/.0x0-agents/agent`
}

function buildAgentExport() {
  const pin = state.activePin!
  const server = agentCommand()
  const lines = [
    `# any agent client: register this command`,
    server,
    ``,
    `# Claude Code`,
    `claude mcp add 0x0 -- ${server}`,
    ``,
    `# Codex`,
    `codex mcp add 0x0 -- ${server}`
  ].join('\n')

  return `
    <div class="menu-panel">
      <div class="menu-pin-header">
        <div class="menu-pin-name">// agent_connect</div>
        <div class="menu-pin-sub">${escapeHtml(pinAddress(pin))}${pin.label ? ' &nbsp;·&nbsp; ' + escapeHtml(pin.label) : ''}</div>
      </div>
      <div class="agent-export-body">
        <div class="agent-export-desc">
          Register 0x0 in your agent's client. The agent gets a number of its own, kept in
          its own folder: it cannot see your PINs or read your chats. Use one folder name
          per agent (change <code>agent</code> at the end). On native Windows, put
          <code>cmd /c</code> before <code>npx</code>.
        </div>
        <div class="agent-config-block">
          <pre id="agent-config-pre">${escapeHtml(lines)}</pre>
        </div>
        <button class="primary-btn" id="btn-copy-config">// COPY →</button>
        <div class="agent-export-hint">
          <div>// good to know</div>
          <div style="margin-top:8px;font-size:0.78rem;color:var(--text-muted)">
            To talk with the agent, ask it for its address and connect to it from here.<br>
            Do not leave out <code>--safe --home</code>: without them the agent could read
            and answer everything on your own number.<br>
            Guide: <a href="https://0x0.contact/skill.md" target="_blank" rel="noreferrer" style="color:inherit">0x0.contact/skill.md</a>
          </div>
        </div>
      </div>
      <div style="padding: 16px 24px">
        <button class="ghost-btn" id="agent-export-back">← back</button>
      </div>
    </div>
  `
}

// ===== Events =====
function attachEvents() {
  // Theme
  document.getElementById('theme-toggle')?.addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark'
    document.documentElement.classList.toggle('light', state.theme === 'light')
    render()
  })

  // Copy number / address
  document.getElementById('btn-copy')?.addEventListener('click', e => {
    copyWithFeedback(e.currentTarget as HTMLElement, state.number)
  })
  document.querySelectorAll<HTMLElement>('[data-copy-address]').forEach(el => {
    el.addEventListener('click', () => {
      if (!state.activePin) return
      copyWithFeedback(el.querySelector<HTMLElement>('[data-copy-label]') ?? el, pinAddress(state.activePin))
    })
  })

  // Allow or deny the device the banner is about: exactly the key shown
  for (const [id, consent] of [['btn-consent-allow', 'allowed'], ['btn-consent-deny', 'denied']] as const) {
    document.getElementById(id)?.addEventListener('click', e => {
      const expectedKey = (e.currentTarget as HTMLElement).dataset.key
      ws.send('peer.consent', { pinId: state.activePin?.id, contactId: state.activeContact?.id, expectedKey, consent })
    })
  }

  // Renew number: the one action that asks first, since it revokes every PIN
  // and cannot be undone (exception to "no confirmation dialogs" in CLAUDE.md).
  document.getElementById('btn-renew')?.addEventListener('click', () => {
    const ok = window.confirm(
      'Renew your number?\n\nYou will get a new number and all your PINs will be deleted. ' +
      'Anyone who has your current number or PINs will no longer be able to reach you. This cannot be undone.'
    )
    if (ok) ws.send('number.renew')
  })

  // New PIN screen
  document.getElementById('btn-new-pin')?.addEventListener('click', () => {
    state.screen = 'newPin'
    state.newPinValue = randomPin()
    render()
  })

  // Connect screen
  document.getElementById('btn-connect')?.addEventListener('click', () => {
    state.screen = 'connect'
    state.activePin = null
    state.activeContact = null
    render()
  })

  // Inbox items
  document.querySelectorAll('.inbox-item[data-pin-id]').forEach(el => {
    el.addEventListener('click', () => {
      const pinId = (el as HTMLElement).dataset.pinId!
      const pin = state.inbox.find(p => p.id === pinId)
      if (!pin) return
      state.activePin = pin
      state.activeContact = null
      // 公開用PINはリクエスト一覧へ
      if (pin.type === 'lobby') {
        state.screen = 'requests'
        render()
        ws.send('messages.list', { pinId })
      } else {
        state.screen = 'chat'
        render()
        ws.send('messages.list', { pinId })
        scrollToBottom()
      }
    })
  })

  // Contact items
  document.querySelectorAll('.inbox-item[data-contact-id]').forEach(el => {
    el.addEventListener('click', () => {
      const contactId = (el as HTMLElement).dataset.contactId!
      const contact = state.contacts.find(c => c.id === contactId)
      if (!contact) return
      state.activeContact = contact
      state.activePin = null
      state.screen = 'chat'
      render()
      ws.send('chat.start', { theirNumber: contact.theirNumber, theirPin: contact.theirPin, label: contact.label })
      scrollToBottom()
    })
  })

  // PIN menu
  document.getElementById('btn-pin-menu')?.addEventListener('click', () => {
    state.screen = 'pinMenu'
    render()
  })

  // Contact remove
  document.getElementById('btn-contact-remove')?.addEventListener('click', () => {
    if (!state.activeContact) return
    ws.send('contact.remove', { contactId: state.activeContact.id })
    state.activeContact = null
    state.screen = 'welcome'
    render()
  })

  document.getElementById('mobile-panel-back')?.addEventListener('click', () => {
    if (state.screen === 'requestChat') {
      state.screen = 'requests'
    } else if (state.screen === 'pinMenu' || state.screen === 'agentExport') {
      state.screen = 'chat'
    } else {
      state.screen = 'welcome'
      state.activePin = null
      state.activeContact = null
    }
    render()
  })

  // Chat send
  const input = document.getElementById('chat-input') as HTMLTextAreaElement
  const sendFn = () => {
    const content = input?.value.trim()
    // Nothing goes to a peer this channel does not trust; the banner asks first.
    if (!content || awaitingConsent() || tooLong(content)) return

    // Shown at once as waiting, as it is in the outbox; marked delivered when it gets there.
    const localId = crypto.randomUUID()
    const queued: Message = { localId, content, isMine: true, timestamp: Date.now(), status: 'queued' }
    if (state.activePin) {
      const pinId = state.activePin.id
      if (!state.messages[pinId]) state.messages[pinId] = []
      state.messages[pinId].push(queued)
      ws.send('message.send', { pinId, content, localId })
    } else if (state.activeContact) {
      const contactId = state.activeContact.id
      if (!state.contactMessages[contactId]) state.contactMessages[contactId] = []
      state.contactMessages[contactId].push(queued)
      ws.send('contact.message.send', { contactId, content, localId })
    }
    render()
    scrollToBottom()

  }

  document.getElementById('btn-send')?.addEventListener('click', sendFn)
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      sendFn()
    }
  })
  input?.addEventListener('input', () => {
    if (input) {
      input.style.height = 'auto'
      input.style.height = Math.min(input.scrollHeight, 100) + 'px'
    }
  })

  // New PIN expiry
  document.querySelectorAll('.expiry-opt').forEach(btn => {
    btn.addEventListener('click', () => {
      state.newPinExpiry = (btn as HTMLElement).dataset.expiry || 'none'
      render()
    })
  })
  document.getElementById('expiry-custom-num')?.addEventListener('input', e => {
    state.newPinCustomNum = (e.target as HTMLInputElement).value
  })
  document.getElementById('expiry-custom-unit')?.addEventListener('change', e => {
    state.newPinCustomUnit = (e.target as HTMLSelectElement).value as 'h' | 'd' | 'w'
    render()
  })
  document.getElementById('type-direct')?.addEventListener('click', () => {
    state.newPinIsLobby = false; render()
  })
  document.getElementById('type-lobby')?.addEventListener('click', () => {
    state.newPinIsLobby = true; render()
  })

  // Regen PIN
  document.getElementById('btn-regen-pin')?.addEventListener('click', () => {
    state.newPinValue = randomPin()
    const el = document.getElementById('new-pin-display')
    if (el) glitch(el, state.newPinValue)
  })

  // Save PIN
  document.getElementById('btn-save-pin')?.addEventListener('click', () => {
    const label = (document.getElementById('pin-label-input') as HTMLInputElement)?.value.trim() || ''
    const num = (document.getElementById('expiry-custom-num') as HTMLInputElement)?.value || state.newPinCustomNum
    const unit = (document.getElementById('expiry-custom-unit') as HTMLSelectElement)?.value || state.newPinCustomUnit
    const expiry = state.newPinExpiry === 'custom'
      ? customExpiry(num, unit as 'h' | 'd' | 'w')
      : state.newPinExpiry
    ws.send('pin.create', { value: state.newPinValue, label, expiry, type: state.newPinIsLobby ? 'lobby' : 'direct' })
    state.screen = 'welcome'
    state.newPinExpiry = 'none'
    state.newPinIsLobby = false
    render()
  })

  // Connect form submit
  document.getElementById('btn-do-connect')?.addEventListener('click', () => {
    let theirNumber = (document.getElementById('connect-number') as HTMLInputElement)?.value.trim()
    let theirPin = (document.getElementById('connect-pin') as HTMLInputElement)?.value.trim()
    // A pasted address (https://0x0.contact/a#number/pin or 0x0://number/pin) fills both fields.
    const address = parseAddress(theirNumber)
    if (address) ({ number: theirNumber, pin: theirPin } = address)
    const label = (document.getElementById('connect-label') as HTMLInputElement)?.value.trim() || ''
    if (!theirNumber || !theirPin) return
    ws.send('chat.start', { theirNumber, theirPin, label, ...(address?.relays !== undefined ? { theirRelays: address.relays } : {}) })
  })

  // PIN menu actions
  document.getElementById('menu-rotate')?.addEventListener('click', () => {
    if (!state.activePin) return
    ws.send('pin.rotate', { pinId: state.activePin.id })
    state.screen = 'welcome'
    state.activePin = null
    render()
  })

  document.getElementById('menu-revoke')?.addEventListener('click', () => {
    if (!state.activePin) return
    ws.send('pin.revoke', { pinId: state.activePin.id })
    state.screen = 'welcome'
    state.activePin = null
    render()
  })

  document.getElementById('menu-back')?.addEventListener('click', () => {
    state.screen = 'chat'
    render()
  })

  document.getElementById('menu-agent-export')?.addEventListener('click', () => {
    state.screen = 'agentExport'
    render()
  })

  document.getElementById('agent-export-back')?.addEventListener('click', () => {
    state.screen = 'pinMenu'
    render()
  })

  document.getElementById('btn-copy-config')?.addEventListener('click', e => {
    copyWithFeedback(e.currentTarget as HTMLElement, document.getElementById('agent-config-pre')?.textContent || '')
  })

  document.getElementById('menu-label')?.addEventListener('click', () => {
    const newLabel = prompt('new label:', state.activePin?.label || '')
    if (newLabel !== null && state.activePin) {
      ws.send('pin.label', { pinId: state.activePin.id, label: newLabel })
    }
  })

  // Requests: 差出人クリックで個別チャット
  document.querySelectorAll('.request-thread-item').forEach(el => {
    el.addEventListener('click', () => {
      const pubKeyHex = (el as HTMLElement).dataset.pubkey!
      if (!pubKeyHex || !state.activePin) return
      const shortKey = pubKeyHex.slice(0, 16)
      if (!state.messages[state.activePin.id + ':' + shortKey]) {
        state.messages[state.activePin.id + ':' + shortKey] = []
      }
      state.activeLobbyKey = pubKeyHex
      state.screen = 'requestChat'
      render()
      scrollToBottom()
      // What was said and my replies still waiting: a page opened later has none of it yet.
      ws.send('lobby.thread', { pinId: state.activePin.id, pubKeyHex })
    })
  })

  document.getElementById('requests-back')?.addEventListener('click', () => {
    state.screen = 'welcome'
    state.activePin = null
    render()
  })

  document.getElementById('requests-chat-back')?.addEventListener('click', () => {
    state.screen = 'requests'
    state.activeLobbyKey = null
    render()
  })

  // Request chat: メッセージ送信（返信 = 承認）
  const requestSendBtn = document.getElementById('request-send-btn')
  const requestChatInput = document.getElementById('request-chat-input') as HTMLTextAreaElement | null
  requestSendBtn?.addEventListener('click', () => sendRequestMessage())
  requestChatInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendRequestMessage() }
  })

  function sendRequestMessage() {
    const input = document.getElementById('request-chat-input') as HTMLTextAreaElement | null
    const content = input?.value.trim()
    if (!content || !state.activePin || !state.activeLobbyKey || tooLong(content)) return
    const pin = state.activePin
    const pubKeyHex = state.activeLobbyKey
    const shortKey = pubKeyHex.slice(0, 16)
    const localId = crypto.randomUUID()
    const key = pin.id + ':' + shortKey
    const msgs = state.messages[key] || []
    msgs.push({ localId, content, isMine: true, timestamp: Date.now(), status: 'queued' })
    state.messages[key] = msgs
    ws.send('message.send', { pinId: pin.id, content, pubKeyHex, localId })
    render()
    scrollToBottom()
  }

  // Keep this requester out: what they send is dropped from now on, and the request goes away here.
  document.getElementById('btn-request-deny')?.addEventListener('click', e => {
    const pubKeyHex = (e.currentTarget as HTMLElement).dataset.key
    const pin = state.activePin
    if (!pubKeyHex || !pin) return
    ws.send('peer.consent', { pinId: pin.id, pubKeyHex, expectedKey: pubKeyHex, consent: 'denied' })
    state.lobbyThreads[pin.id] = (state.lobbyThreads[pin.id] || []).filter(t => t.shortKey !== pubKeyHex.slice(0, 16))
    delete state.messages[pin.id + ':' + pubKeyHex.slice(0, 16)]
    state.activeLobbyKey = null
    state.screen = 'requests'
    render()
  })
}

// A message longer than is sent stays in the box, with a note why.
function tooLong(content: string) {
  if (content.length <= MAX_MESSAGE_LENGTH) return false
  const note = document.getElementById('input-note')
  if (note) note.textContent = `// too long: ${content.length} / ${MAX_MESSAGE_LENGTH} characters`
  return true
}

// ===== WebSocket Events =====
ws.on('init', (msg: unknown) => {
  const m = msg as { data: { number: string; version?: string; relays?: boolean; inbox: PinEntry[]; contacts: Contact[]; prefs: { theme: string } } }
  state.number = m.data.number
  state.version = typeof m.data.version === 'string' && /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(m.data.version) ? m.data.version : ''
  state.relays = !!m.data.relays
  state.inbox = m.data.inbox
  state.contacts = m.data.contacts || []
  loadRequestLists()
  if (m.data.prefs?.theme === 'light') {
    state.theme = 'light'
    document.documentElement.classList.add('light')
  }
  render()
  glitchNumber()
})

ws.on('inbox.list', (msg: unknown) => {
  const m = msg as { data: PinEntry[] }
  state.inbox = m.data
  loadRequestLists()
  if (state.activePin) {
    const updated = m.data.find(p => p.id === state.activePin!.id)
    if (updated) state.activePin = updated
    else {
      state.activePin = null
      state.activeLobbyKey = null
      if (!state.activeContact) state.screen = 'welcome'
    }
  }
  render()
})

ws.on('contacts.list', (msg: unknown) => {
  const m = msg as { data: Contact[] }
  state.contacts = m.data
  if (state.activeContact) {
    const updated = m.data.find(c => c.id === state.activeContact!.id)
    if (updated) state.activeContact = updated
  }
  render()
})

ws.on('messages.list', (msg: unknown) => {
  const m = msg as { pinId: string; data: Message[] }
  state.messages[m.pinId] = m.data
  renderIfActivePin(m.pinId, true)
})

ws.on('chat.started', (msg: unknown) => {
  const m = msg as { contactId: string; data: Contact }
  const idx = state.contacts.findIndex(c => c.id === m.contactId)
  if (idx === -1) state.contacts.push(m.data)
  else state.contacts[idx] = { ...state.contacts[idx], ...m.data }
  state.activeContact = state.contacts.find(c => c.id === m.contactId) || m.data
  state.activePin = null
  state.screen = 'chat'
  render()
  scrollToBottom()
})

ws.on('contact.messages.list', (msg: unknown) => {
  const m = msg as { contactId: string; data: Message[] }
  state.contactMessages[m.contactId] = m.data
  renderIfActiveContact(m.contactId, true)
})

// A message, or a file (shown by its name), received on one of my PINs.
function receivedOnPin(msg: unknown) {
  const m = msg as { pinId: string; data: Message }
  const data = shownMessage(m.data)
  if (!state.messages[m.pinId]) state.messages[m.pinId] = []
  state.messages[m.pinId].push(data)

  const pin = state.inbox.find(p => p.id === m.pinId)
  if (pin) {
    pin.unread++
    pin.latest = data
  }

  renderIfActivePin(m.pinId, true)
}
ws.on('message.received', receivedOnPin)
ws.on('file.received', receivedOnPin)

ws.on('contact.message.received', (msg: unknown) => {
  const m = msg as { contactId: string; data: Message }
  const data = shownMessage(m.data)
  if (!state.contactMessages[m.contactId]) state.contactMessages[m.contactId] = []
  state.contactMessages[m.contactId].push(data)

  const contact = state.contacts.find(c => c.id === m.contactId)
  if (contact) {
    contact.unread++
    contact.latest = data
  }

  renderIfActiveContact(m.contactId, true)
})

ws.on('message.sent', (msg: unknown) => {
  const m = msg as { pinId: string; localId?: string; shortKey?: string; pubKeyHex?: string; data: Message }
  const shortKey = m.shortKey || m.pubKeyHex?.slice(0, 16)
  const messageKey = shortKey ? `${m.pinId}:${shortKey}` : m.pinId

  if (!(m.localId && updateMessageStatus(messageKey, m.localId, 'delivered'))) {
    if (!state.messages[messageKey]) state.messages[messageKey] = []
    state.messages[messageKey].push({ ...m.data, ...(m.localId ? { localId: m.localId } : {}) })
  }

  renderIfActivePin(m.pinId, true)
})

// Shown already in the tab that sent it; another open tab adds it here.
ws.on('message.queued', (msg: unknown) => {
  const m = msg as { pinId?: string; contactId?: string; shortKey?: string; localId?: string; data?: Message }
  if (!m.data || !m.localId) return
  const lists = m.contactId ? state.contactMessages : state.messages
  const key = m.contactId || (m.shortKey ? `${m.pinId}:${m.shortKey}` : m.pinId)
  if (!key) return
  const msgs = lists[key] || (lists[key] = [])
  if (msgs.some(x => x.localId === m.localId)) return
  msgs.push({ ...m.data, localId: m.localId, status: 'queued' })
  render()
})

ws.on('message.delivered', (msg: unknown) => {
  const m = msg as { pinId: string; localId: string }
  updateMessageStatus(m.pinId, m.localId, 'delivered')
  renderIfActivePin(m.pinId, false)
})

ws.on('contact.message.sent', (msg: unknown) => {
  const m = msg as { contactId: string; localId?: string; data: Message }
  const msgs = state.contactMessages[m.contactId] || (state.contactMessages[m.contactId] = [])
  const idx = m.localId ? msgs.findIndex(x => x.localId === m.localId) : -1
  if (idx !== -1) msgs[idx] = { ...msgs[idx], status: 'delivered' }
  else msgs.push({ ...m.data, ...(m.localId ? { localId: m.localId } : {}) })
  renderIfActiveContact(m.contactId, true)
})

ws.on('peer.status', (msg: unknown) => {
  const m = msg as { pinId?: string; contactId?: string; status: State['peerStatus'][string]; peer?: PeerInfo }
  const key = m.pinId || m.contactId || ''
  if (key) {
    state.peerStatus[key] = m.status
    if (m.peer) state.peerInfo[key] = m.peer
    else if (m.status !== 'connected') delete state.peerInfo[key]
  }
  render()
})

ws.on('connection.stopped', () => {
  state.stopped = true
  render()
})

ws.on('pin.created', () => { ws.send('inbox.list') })
ws.on('pin.rotated', () => { ws.send('inbox.list') })
ws.on('pin.revoked', () => { ws.send('inbox.list') })

ws.on('contact.removed', (msg: unknown) => {
  const m = msg as { contactId: string }
  state.contacts = state.contacts.filter(c => c.id !== m.contactId)
  delete state.contactMessages[m.contactId]
  delete state.peerStatus[m.contactId]
  render()
})

ws.on('lobby.threads', (msg: unknown) => {
  const m = msg as { pinId: string; data: { pubKeyHex: string; shortKey?: string; latest: Message | null; count: number }[] }
  state.lobbyThreads[m.pinId] = m.data.map(t => ({ ...t, shortKey: t.shortKey || t.pubKeyHex.slice(0, 16) }))
  // The requester open here was denied (in this tab or another): back to the list.
  if (state.screen === 'requestChat' && state.activePin?.id === m.pinId && state.activeLobbyKey &&
      !state.lobbyThreads[m.pinId].some(t => t.shortKey === state.activeLobbyKey!.slice(0, 16)) &&
      !(state.messages[m.pinId + ':' + state.activeLobbyKey.slice(0, 16)] || []).length) {
    state.activeLobbyKey = null
    state.screen = 'requests'
  }
  render() // also the sidebar's count
})

ws.on('lobby.connected', (msg: unknown) => {
  const m = msg as { pinId: string; pubKeyHex: string }
  lobbyThread(m.pinId, m.pubKeyHex)
  render() // サイドバーのバッジを更新
})

// One requester's thread, as the server has it (after a reload or in a later tab).
ws.on('lobby.thread.messages', (msg: unknown) => {
  const m = msg as { pinId: string; shortKey: string; pubKeyHex: string | null; data: Message[] }
  state.messages[m.pinId + ':' + m.shortKey] = m.data
  if (m.pubKeyHex) lobbyThread(m.pinId, m.pubKeyHex, false)
  if (state.screen === 'requestChat' && state.activePin?.id === m.pinId && state.activeLobbyKey?.slice(0, 16) === m.shortKey) {
    render(); scrollToBottom()
  }
})

function receivedOnPublicPin(msg: unknown) {
  const m = msg as { pinId: string; pubKeyHex: string; shortKey: string; data: Message }
  if (typeof m.pubKeyHex !== 'string' || typeof m.shortKey !== 'string') return
  const data = shownMessage(m.data)
  const key = m.pinId + ':' + m.shortKey
  const msgs = state.messages[key] || []
  msgs.push({ ...data, id: String(Date.now()) })
  state.messages[key] = msgs
  const t = lobbyThread(m.pinId, m.pubKeyHex)
  t.latest = data; t.count++
  if (state.screen === 'requestChat' && state.activePin?.id === m.pinId && state.activeLobbyKey?.slice(0, 16) === m.shortKey) {
    render(); scrollToBottom()
  } else if (state.screen === 'requests' && state.activePin?.id === m.pinId) {
    render()
  } else {
    render() // サイドバーのバッジを更新
  }
}
ws.on('lobby.message', receivedOnPublicPin)
ws.on('lobby.file', receivedOnPublicPin)

ws.on('number.renewed', (msg: unknown) => {
  const m = msg as { data: { number: string } }
  state.number = m.data.number
  const pinIds = new Set(state.inbox.map(pin => pin.id))
  for (const pinId of pinIds) delete state.peerStatus[pinId]
  state.inbox = []
  state.messages = {}
  state.lobbyThreads = {}
  state.activePin = null
  state.activeLobbyKey = null
  if (!state.activeContact) state.screen = 'welcome'
  render()
  glitchNumber()
})

// ===== Helpers =====
// The longest custom PIN lifetime per unit: 52 weeks, as the server takes it.
const EXPIRY_MAX = { h: 8736, d: 364, w: 52 } as const

// The custom lifetime as typed, kept within 1 and the unit's maximum.
function customExpiry(num: string, unit: 'h' | 'd' | 'w') {
  const n = Math.min(Math.max(Math.floor(Number(num)) || 1, 1), EXPIRY_MAX[unit])
  return `${n}${unit}`
}

// The thread of one requester on a public PIN, found by its first 16 characters (a page opened
// later knows only those) and given the full key once it is known. Added when missing.
function lobbyThread(pinId: string, pubKeyHex: string, add = true) {
  const shortKey = pubKeyHex.slice(0, 16)
  const threads = state.lobbyThreads[pinId] || (state.lobbyThreads[pinId] = [])
  let t = threads.find(x => x.shortKey === shortKey)
  if (!t && add) threads.push(t = { pubKeyHex, shortKey, latest: null, count: 0 })
  if (t && pubKeyHex.length > t.pubKeyHex.length) t.pubKeyHex = pubKeyHex
  if (state.activePin?.id === pinId && state.activeLobbyKey?.slice(0, 16) === shortKey && pubKeyHex.length > state.activeLobbyKey.length) {
    state.activeLobbyKey = pubKeyHex
  }
  return t || { pubKeyHex, shortKey, latest: null, count: 0 }
}

// The requesters of each public PIN, for the sidebar, without opening the PIN.
function loadRequestLists() {
  for (const pin of state.inbox) {
    if (pin.type === 'lobby' && !state.lobbyThreads[pin.id]) ws.send('lobby.list', { pinId: pin.id })
  }
}

// Whether a message with this localId was there to update.
function updateMessageStatus(pinId: string, localId: string, status: Message['status']) {
  const msgs = state.messages[pinId] || []
  const idx = msgs.findIndex(m => m.localId === localId)
  if (idx === -1) return false
  msgs[idx] = { ...msgs[idx], status }
  state.messages[pinId] = msgs
  return true
}

function renderIfActivePin(pinId: string, scroll: boolean) {
  if (state.screen === 'chat' && state.activePin?.id === pinId) {
    render()
    if (scroll) scrollToBottom()
  } else {
    render()
  }
}

function renderIfActiveContact(contactId: string, scroll: boolean) {
  if (state.screen === 'chat' && state.activeContact?.id === contactId) {
    render()
    if (scroll) scrollToBottom()
  } else {
    render()
  }
}

function scrollToBottom() {
  setTimeout(() => {
    const area = document.getElementById('messages-area')
    if (area) area.scrollTop = area.scrollHeight
  }, 0)
}

function formatTime(ts: number) {
  const d = new Date(ts)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
  }
  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)
  if (d.toDateString() === yesterday.toDateString()) return 'yesterday'
  return d.toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' })
}

function copyWithFeedback(el: HTMLElement, text: string) {
  navigator.clipboard.writeText(text).then(() => {
    const before = el.textContent
    el.textContent = '// copied'
    setTimeout(() => { el.textContent = before }, 1500)
  }).catch(() => {})
}

// What a record shows: its text, or for a file its name. A record without text never breaks the page.
function messageText(m: Message | null | undefined): string {
  if (!m) return ''
  if (typeof m.content === 'string') return m.content
  if (m.type === 'file' || typeof m.filename === 'string') return `// file  ${typeof m.filename === 'string' && m.filename ? m.filename : 'file'}`
  return ''
}

function previewText(m: Message | null | undefined, max: number): string {
  if (!m) return '(no messages)'
  const text = messageText(m)
  return text.length > max ? text.slice(0, max) + '…' : text
}

// Only what the page shows is kept from a received event.
function shownMessage(data: Message | null | undefined): Message {
  const d = (data && typeof data === 'object' ? data : {}) as Message
  return {
    ...(typeof d.content === 'string' ? { content: d.content } : {}),
    ...(d.type === 'file' || (typeof d.content !== 'string' && typeof d.filename === 'string')
      ? { type: 'file', filename: typeof d.filename === 'string' ? d.filename : 'file' } : {}),
    isMine: d.isMine === true,
    timestamp: typeof d.timestamp === 'number' ? d.timestamp : Date.now()
  }
}

function escapeHtml(s: unknown) {
  if (typeof s !== 'string') return ''
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#039;')
    .replace(/\n/g, '<br>')
}

function glitch(el: HTMLElement, final: string) {
  const chars = '0123456789abcdef'
  let count = 0
  const iv = setInterval(() => {
    let s = ''
    for (const c of final) {
      s += Math.random() < 0.3 ? chars[Math.floor(Math.random() * chars.length)] : c
    }
    el.textContent = s
    if (++count > 6) { clearInterval(iv); el.textContent = final }
  }, 70)
}

function glitchNumber() {
  const el = document.getElementById('my-number')
  if (el && state.number) glitch(el, state.number)
}

// ===== Boot =====
ws.connect()
render()
