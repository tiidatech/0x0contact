import fs from 'fs'
import path from 'path'
import { createCapStore } from '../core/push-cap.js'
import { DATA_DIR, ensurePrivateDir } from './home.js'

// Notification capabilities peers sent me, per channel (push-caps.json; docs/adr/0011).
const store = createCapStore({
  fsImpl: { ...fs, mkdirSync: dir => ensurePrivateDir(dir) },
  pathImpl: path,
  baseDir: () => DATA_DIR
})

export const get = channel => store.get(channel)
export const entry = channel => store.entry(channel)
export const apply = (channel, parsed) => store.apply(channel, parsed)
export const dropPrefix = prefix => store.dropPrefix(prefix)
