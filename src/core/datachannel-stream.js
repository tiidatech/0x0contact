import { Duplex } from 'streamx'
import b4a from 'b4a'

// Data channels cap message size; Noise frames carry their own lengths, so a
// large write can be split freely.
const CHUNK = 16 * 1024

// A byte stream over an RTCDataChannel, the raw transport NoiseSecretStream runs
// on. Shared by the CLI (node-datachannel) and the web chat page (browser).
export function dataChannelStream (channel) {
  channel.binaryType = 'arraybuffer'
  const stream = new Duplex({
    write (data, cb) {
      try {
        for (let i = 0; i < data.byteLength; i += CHUNK) channel.send(data.subarray(i, i + CHUNK))
        cb(null)
      } catch (err) {
        cb(err)
      }
    },
    destroy (cb) {
      try { channel.close() } catch {}
      cb(null)
    }
  })
  channel.onmessage = (event) => {
    if (typeof event.data !== 'string') stream.push(b4a.from(event.data))
  }
  channel.onclose = () => stream.destroy()
  channel.onerror = () => stream.destroy()
  return stream
}
