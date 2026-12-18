import fs from 'fs'
import path from 'path'
import { createNameStore } from '../core/peer-name.js'
import { DATA_DIR, ensurePrivateDir } from './home.js'

// The names peers gave themselves, per channel (peer-names.json; docs/adr/0017).
const store = createNameStore({
  fsImpl: { ...fs, mkdirSync: dir => ensurePrivateDir(dir) },
  pathImpl: path,
  baseDir: () => DATA_DIR
})

export const entry = (channel, key) => store.entry(channel, key)
export const get = (channel, key) => store.get(channel, key)
export const apply = (channel, key, name) => store.apply(channel, key, name)
export const dropPrefix = prefix => store.dropPrefix(prefix)
