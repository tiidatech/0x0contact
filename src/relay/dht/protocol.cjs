const EventEmitter = require('events')
const Protomux = require('protomux')

const m = require('./messages.cjs')

const VERSION = 1
const heartbeatFrequency = 15 * 1e3

class Protocol extends EventEmitter {
  constructor (stream) {
    super()

    const muxer = Protomux.from(stream)

    // Protomux throws a RangeError or TypeError from decoding out of the process (safety-catch).
    // Garbage from the other side may only end this session.
    muxer._safeDestroy = muxer._safeDestroyBound = err => {
      muxer._destroying = true
      muxer.stream.destroy(err)
    }

    this._stream = muxer.stream.setMaxListeners(0)

    this._heartbeat = null
    this._failsafe = null

    this._onStreamClose = onStreamClose.bind(this)

    this._stream
      .once('close', this._onStreamClose)

    const opening = new Promise((resolve, reject) => {
      const onOpen = () => {
        this._stream.off('error', onError)
        resolve()
      }

      const onError = (error) => {
        this._stream.off('open', onOpen)
        reject(error)
      }

      this._stream
        .once('open', onOpen)
        .once('error', onError)
    })

    opening.catch(() => {})

    this.ready = async function ready () {
      await opening
    }

    // safety-catch, which protomux uses, throws a TypeError out of the process. Whatever the other
    // side sends may only cost it this session.
    const on = name => message => {
      if (this._stream.destroying) return
      try {
        this.emit(name, message)
      } catch (err) {
        this._stream.destroy(err)
      }
    }

    const channel = muxer.createChannel({ protocol: '0x0/dht-relay' })

    this.handshake = channel.addMessage({
      encoding: m.handshake,
      onmessage: on('handshake')
    })

    this.ping = channel.addMessage({
      encoding: m.ping,
      onmessage: () => {
        this.pong.send()
        this.alive()
      }
    })

    this.pong = channel.addMessage({
      encoding: m.pong,
      onmessage: () => {
        this.alive()
      }
    })

    this.connect = channel.addMessage({
      encoding: m.connect,
      onmessage: on('connect')
    })

    this.connection = channel.addMessage({
      encoding: m.connection,
      onmessage: on('connection')
    })

    this.connected = channel.addMessage({
      encoding: m.connected,
      onmessage: on('connected')
    })

    this.destroy = channel.addMessage({
      encoding: m.destroy,
      onmessage: on('destroy')
    })

    this.listen = channel.addMessage({
      encoding: m.listen,
      onmessage: on('listen')
    })

    this.listening = channel.addMessage({
      encoding: m.listening,
      onmessage: on('listening')
    })

    this.close = channel.addMessage({
      encoding: m.close,
      onmessage: on('close')
    })

    this.closed = channel.addMessage({
      encoding: m.closed,
      onmessage: on('closed')
    })

    this.open = channel.addMessage({
      encoding: m.open,
      onmessage: on('open')
    })

    this.end = channel.addMessage({
      encoding: m.end,
      onmessage: on('end')
    })

    this.data = channel.addMessage({
      encoding: m.data,
      onmessage: on('data')
    })

    this.result = channel.addMessage({
      encoding: m.result,
      onmessage: on('result')
    })

    this.finished = channel.addMessage({
      encoding: m.finished,
      onmessage: on('finished')
    })

    this.lookup = channel.addMessage({
      encoding: m.lookup,
      onmessage: on('lookup')
    })

    this.announce = channel.addMessage({
      encoding: m.announce,
      onmessage: on('announce')
    })

    this.unannounce = channel.addMessage({
      encoding: m.unannounce,
      onmessage: on('unannounce')
    })

    this.signAnnounce = channel.addMessage({
      encoding: m.signAnnounce,
      onmessage: on('signAnnounce')
    })

    this.signUnannounce = channel.addMessage({
      encoding: m.signUnannounce,
      onmessage: on('signUnannounce')
    })

    this.signature = channel.addMessage({
      encoding: m.signature,
      onmessage: on('signature')
    })

    this.noiseSend = channel.addMessage({
      encoding: m.noiseSend,
      onmessage: on('noiseSend')
    })

    this.noiseReceive = channel.addMessage({
      encoding: m.noiseReceive,
      onmessage: on('noiseReceive')
    })

    this.noiseReply = channel.addMessage({
      encoding: m.noiseReply,
      onmessage: on('noiseReply')
    })

    channel.open()
  }

  heartbeat () {
    if (!this._heartbeat) {
      this._heartbeat = setInterval(() => this.ping.send(), heartbeatFrequency)
    }
    return this
  }

  alive () {
    if (this._failsafe) clearTimeout(this._failsafe)
    this._failsafe = setTimeout(() => this._stream.destroy(), heartbeatFrequency * 3)
    return this
  }
}

module.exports = {
  VERSION,
  Protocol
}

function onStreamClose () {
  clearInterval(this._heartbeat)

  if (this._failsafe) clearTimeout(this._failsafe)
}
