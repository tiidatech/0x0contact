import fs from 'fs'
import path from 'path'
import { createSeenIds } from '../core/legacy-ack.js'
import { DATA_DIR, ensurePrivateDir } from './home.js'

// Incoming legacy message ids already stored, per channel (seen-legacy.json; ADR 0010).
const seen = createSeenIds({
  fsImpl: { ...fs, mkdirSync: dir => ensurePrivateDir(dir) },
  pathImpl: path,
  baseDir: () => DATA_DIR
})

export const has = (channel, id) => seen.has(channel, id)
export const add = (channel, id) => seen.add(channel, id)
export const dropPrefix = prefix => seen.dropPrefix(prefix)
