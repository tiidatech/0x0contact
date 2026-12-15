import fs from 'fs'
import path from 'path'
import { dataPath } from './home.js'

// Local state of v2 routes (docs/adr/0005). Keys are never stored: they are
// re-derived from the root secret and the index. Indexes are never reused, so a
// revoked route can never come back as a new one.
const FILE = dataPath('routes-v2.json')

const empty = () => ({ schemaVersion: 1, nextRouteIndex: 0, routes: [], nextContactIndex: 0, contacts: {} })

function read() {
  if (!fs.existsSync(FILE)) return empty()
  const state = JSON.parse(fs.readFileSync(FILE, 'utf8'))
  if (!state || state.schemaVersion !== 1 || !Array.isArray(state.routes) || typeof state.contacts !== 'object' ||
      !Number.isSafeInteger(state.nextRouteIndex) || !Number.isSafeInteger(state.nextContactIndex)) {
    throw new Error(`invalid route state: ${FILE}`)
  }
  return state
}

function write(state) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 })
  const temp = `${FILE}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(temp, FILE)
}

const isOpen = (route, nowSeconds) => route.status === 'open' && (route.exp === null || route.exp > nowSeconds)

export function list() {
  return read().routes
}

export function open(nowSeconds = Math.floor(Date.now() / 1000)) {
  return read().routes.filter(route => isOpen(route, nowSeconds))
}

export function find(index) {
  return read().routes.find(route => route.index === index) ?? null
}

// Reserves the next route index and records it as open.
export function create({ kind, exp = null, label = '' }) {
  const state = read()
  const route = {
    index: state.nextRouteIndex,
    kind,
    exp,
    label: String(label).replace(/[\n\r]/g, '').slice(0, 32),
    status: 'open',
    createdAt: Date.now(),
  }
  state.nextRouteIndex += 1
  state.routes.push(route)
  write(state)
  return route
}

// Returns false if there is no open route with this index.
export function revoke(index) {
  const state = read()
  const route = state.routes.find(r => r.index === index)
  if (!route || route.status !== 'open') return false
  route.status = 'revoked'
  route.revokedAt = Date.now()
  write(state)
  return true
}

// The contact-key index this device uses towards a route, assigned on first use
// so the same receiver always sees the same sender key.
export function contactIndexFor(routePublicKeyHex) {
  const state = read()
  if (Object.hasOwn(state.contacts, routePublicKeyHex)) return state.contacts[routePublicKeyHex]
  const index = state.nextContactIndex
  state.contacts[routePublicKeyHex] = index
  state.nextContactIndex += 1
  write(state)
  return index
}
