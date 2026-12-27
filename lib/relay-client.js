/*
  Default Nostr relay transport for the message orchestrator.

  This is a thin adapter around the existing stack plumbing:

  - Publishing and fetching a single event are delegated to `bch-nostr`, the
    same library used by psf-msg-wallet's `msg-nostr-send` / `msg-nostr-read`
    commands and by bch-message-web3-spa. The sender's Nostr key pair is
    derived from the BCH wallet WIF exactly the way msg-nostr-send does it.
  - Listing events addressed to a recipient uses `nostr`'s RelayPool with a
    `#p` (recipient pubkey) filter. That is the same RelayPool subscription
    pattern bch-nostr's read path uses.

  Both libraries are loaded lazily with a dynamic ESM `import()` so that
  bch-message-lib keeps a small CommonJS/browserify core and does not create a
  circular dependency with bch-nostr (which itself depends on bch-message-lib).
  If they are not installed in the host app, inject a `relayClient` into
  MsgOrchestrator instead (the orchestrator only needs the small interface
  documented in lib/msg-orchestrator.js).

  Interface implemented here:
    publish({ wif, msg, kind, tags }) -> eventId (string)
    getEvent({ eventId }) -> { id, content }
    listEvents({ pubkey, since, limit }) -> [{ id, content, created_at, ... }]
*/

'use strict'

const DEFAULT_RELAY_WS = 'wss://nostr-relay.cashstack.nl'
const DEFAULT_TIMEOUT_MS = 15000

// Dynamic ESM import. The indirect form keeps CommonJS bundlers
// (browserify/tinyify's parser) from choking on `import()` syntax, while
// still loading ESM-only packages (bch-nostr) at runtime in Node.
const dynamicImport = new Function('specifier', 'return import(specifier)') // eslint-disable-line no-new-func

// Reject a promise if it does not settle within `ms` milliseconds.
function withTimeout (promise, ms, message) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
    // Do not keep the node process alive because of this timer.
    if (timer.unref) timer.unref()
  })

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

class RelayClient {
  constructor (config = {}) {
    this.relayWs = config.relayWs || DEFAULT_RELAY_WS
    this.timeoutMs = config.timeoutMs || DEFAULT_TIMEOUT_MS
    this._bchNostr = null
  }

  // Lazily load bch-nostr (ESM) and return an instance of it.
  async _loadBchNostr () {
    if (this._bchNostr) return this._bchNostr

    let mod
    try {
      mod = await dynamicImport('bch-nostr')
    } catch (err) {
      throw new Error(`Could not load 'bch-nostr' for the default relay transport (${err.message}). Install bch-nostr in the host app, or inject a relayClient into MsgOrchestrator.`)
    }

    const BchNostr = mod.default || mod
    this._bchNostr = new BchNostr()

    return this._bchNostr
  }

  // Lazily load the nostr RelayPool library used by bch-nostr's read path.
  async _loadNostr () {
    let mod
    try {
      mod = await dynamicImport('nostr')
    } catch (err) {
      throw new Error(`Could not load 'nostr' for relay event listing (${err.message}). Install nostr in the host app, or inject a relayClient into MsgOrchestrator.`)
    }

    return mod.default || mod
  }

  // Sign and publish a Nostr event. Returns the 64-character hex event ID.
  // Mirrors bch-nostr/lib/post.js/uploadToNostr() and psf-msg-wallet's
  // msg-nostr-send uploadToNostr().
  async publish (inObj = {}) {
    const { wif, msg, kind = 1, tags = [] } = inObj

    if (!wif || typeof wif !== 'string') {
      throw new Error('RelayClient.publish() requires a WIF private key string as the wif property.')
    }
    if (!msg || typeof msg !== 'string') {
      throw new Error('RelayClient.publish() requires a message string as the msg property.')
    }
    if (!Array.isArray(tags)) {
      throw new Error('RelayClient.publish() requires tags to be an array.')
    }

    const bchNostr = await this._loadBchNostr()

    // Derive the Nostr key pair from the BCH wallet WIF, same as msg-nostr-send.
    const { privKeyBuf, nostrPubKey } = bchNostr.keys.createNostrPubKeyFromWif({ wif })

    const uploadObj = {
      privKeyBuf,
      nostrPubKey,
      relayWs: this.relayWs,
      msg,
      kind,
      tags
    }

    return bchNostr.post.uploadToNostr(uploadObj)
  }

  // Fetch a single event by ID. Returns { id, content }.
  async getEvent (inObj = {}) {
    const { eventId } = inObj

    if (!eventId || typeof eventId !== 'string') {
      throw new Error('RelayClient.getEvent() requires an eventId string.')
    }

    const bchNostr = await this._loadBchNostr()

    const readObj = { eventId, relayWs: this.relayWs }
    const result = await withTimeout(
      bchNostr.read.getNostrMsg(readObj),
      this.timeoutMs,
      `Timed out waiting for Nostr event ${eventId} from ${this.relayWs}`
    )

    return { id: eventId, content: result.message }
  }

  // List events tagged with the recipient pubkey (`#p` filter), using the
  // nostr RelayPool subscription pattern from bch-nostr/lib/read.js.
  // Resolves with the events received before EOSE, or the timeout.
  async listEvents (inObj = {}) {
    const { pubkey, since, limit = 50 } = inObj

    if (!pubkey || typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(pubkey)) {
      throw new Error('RelayClient.listEvents() requires a 64-character hex pubkey.')
    }

    const Nostr = await this._loadNostr()
    const RelayPool = Nostr.RelayPool

    const filter = {
      kinds: [1],
      '#p': [pubkey],
      limit
    }
    if (typeof since === 'number') filter.since = since

    const pool = new RelayPool([this.relayWs])
    const events = []

    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { pool.close() } catch (closeErr) { /* ignore close errors */ }
        if (err) return reject(err)
        resolve(events)
      }

      const timer = setTimeout(
        () => finish(),
        this.timeoutMs
      )

      pool.on('open', (relay) => {
        relay.subscribe('psf-msg-list', filter)
      })

      pool.on('event', (relay, subId, ev) => {
        if (ev && typeof ev.id === 'string' && typeof ev.content === 'string') {
          events.push(ev)
        }
      })

      pool.on('eose', () => finish())

      pool.on('error', (relay, err) => {
        finish(new Error(`Relay ${this.relayWs} error: ${err && err.message ? err.message : err}`))
      })
    })
  }
}

module.exports = RelayClient
module.exports.DEFAULT_RELAY_WS = DEFAULT_RELAY_WS
