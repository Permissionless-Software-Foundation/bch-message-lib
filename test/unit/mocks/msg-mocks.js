/*
  Mocks and helpers for the message orchestrator unit / mock-E2E tests.
*/

const crypto = require('crypto')

// In-memory mock of the Nostr relay client interface.
// Interface: publish({ wif, msg, kind, tags }) -> eventId
//            getEvent({ eventId }) -> { id, content, created_at } | null
//            listEvents({ pubkey, since, limit }) -> [event]
class MockRelayClient {
  constructor () {
    this.events = new Map()
    this.publishCalls = []
    this.getEventCalls = []
    this.listEventsCalls = []
    this.listEventsError = null
    this.publishError = null
    this.getEventError = null
    this.throwOnListEvents = false
  }

  async publish (inObj = {}) {
    if (this.publishError) throw this.publishError
    this.publishCalls.push(inObj)

    const { msg, kind = 1, tags = [] } = inObj
    const id = crypto
      .createHash('sha256')
      .update(`${msg}|${kind}|${JSON.stringify(tags)}|${this.events.size}`)
      .digest('hex')

    const event = {
      id,
      content: msg,
      kind,
      tags,
      created_at: Math.floor(Date.now() / 1000)
    }
    this.events.set(id, event)

    return id
  }

  async getEvent (inObj = {}) {
    if (this.getEventError) throw this.getEventError
    this.getEventCalls.push(inObj)

    const ev = this.events.get(inObj.eventId)
    if (!ev) return null
    return { id: ev.id, content: ev.content, created_at: ev.created_at }
  }

  async listEvents (inObj = {}) {
    this.listEventsCalls.push(inObj)
    if (this.listEventsError) throw this.listEventsError

    const { pubkey, since, limit = 50 } = inObj
    const results = []
    for (const ev of this.events.values()) {
      const tagged = Array.isArray(ev.tags) &&
        ev.tags.some(tag => tag[0] === 'p' && tag[1] === pubkey)
      if (!tagged) continue
      if (typeof since === 'number' && ev.created_at < since) continue
      results.push({ id: ev.id, content: ev.content, created_at: ev.created_at })
      if (results.length >= limit) break
    }
    return results
  }
}

// In-memory mock of the PSFFPP pinClient interface.
// Interface: pin(buffer, name) -> { cid, size }, download(cid) -> Buffer
class MockPinClient {
  constructor () {
    this.files = new Map()
    this.pinCalls = []
    this.downloadCalls = []
    this.pinError = null
    this.badPinResult = false
  }

  async pin (buffer, name) {
    if (this.pinError) throw this.pinError
    this.pinCalls.push({ buffer, name })

    if (this.badPinResult) return { size: 0 }

    const cid = 'bafy' + crypto
      .createHash('sha256')
      .update(buffer)
      .digest('hex')
      .slice(0, 50)

    this.files.set(cid, Buffer.from(buffer))

    return { cid, size: buffer.length }
  }

  async download (cid) {
    this.downloadCalls.push(cid)
    const buf = this.files.get(cid)
    if (!buf) throw new Error(`MockPinClient: CID not found: ${cid}`)
    return Buffer.from(buf)
  }
}

// Minimal raw-transaction output parser. Returns [{ valueSat, scriptHex }].
// Only handles the standard transactions built by minimal-slp-wallet (and
// throws on anything it does not understand) so tests exercise real tx hex.
function parseTxOutputs (txHex) {
  const buf = Buffer.from(txHex, 'hex')

  const readVarInt = (offset) => {
    const first = buf[offset]
    if (first < 0xfd) return { value: first, length: 1 }
    if (first === 0xfd) return { value: buf.readUInt16LE(offset + 1), length: 3 }
    if (first === 0xfe) return { value: buf.readUInt32LE(offset + 1), length: 5 }
    throw new Error('parseTxOutputs(): unsupported varint')
  }

  let offset = 4 // version

  let vi = readVarInt(offset)
  offset += vi.length
  const numInputs = vi.value
  for (let i = 0; i < numInputs; i++) {
    offset += 36 // txid + vout index
    const scriptLen = readVarInt(offset)
    offset += scriptLen.length + scriptLen.value + 4 // script + sequence
  }

  vi = readVarInt(offset)
  offset += vi.length
  const numOutputs = vi.value

  const outputs = []
  for (let i = 0; i < numOutputs; i++) {
    const valueSat = Number(buf.readBigUInt64LE(offset))
    offset += 8
    const scriptLen = readVarInt(offset)
    offset += scriptLen.length
    const scriptHex = buf.slice(offset, offset + scriptLen.value).toString('hex')
    offset += scriptLen.value
    outputs.push({ valueSat, scriptHex })
  }

  return outputs
}

// Build a txData-shaped object (as returned by wallet.getTxData()) from a raw
// transaction hex, plus sender/recipient address context.
function makeTxDataFromHex (inObj = {}) {
  const { txHex, txid, sender, recipient, time } = inObj

  const outputs = parseTxOutputs(txHex)

  const vout = outputs.map((out, n) => {
    const scriptPubKey = {
      hex: out.scriptHex,
      asm: ''
    }

    if (recipient && out.scriptHex.startsWith('76a914') && out.scriptHex.endsWith('88ac')) {
      scriptPubKey.addresses = [recipient]
      scriptPubKey.type = 'pubkeyhash'
    }

    return {
      value: out.valueSat / 1e8,
      n,
      scriptPubKey
    }
  })

  return {
    txid,
    vin: [{ address: sender }],
    vout,
    time: time || Math.floor(Date.now() / 1000)
  }
}

module.exports = {
  MockRelayClient,
  MockPinClient,
  parseTxOutputs,
  makeTxDataFromHex
}
