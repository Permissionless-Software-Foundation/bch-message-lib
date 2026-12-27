/*
  REST relay transport for the message orchestrator (phase ②c-b).

  Same interface as lib/relay-client.js (the ②a default transport), but instead
  of talking to a Nostr websocket directly it calls the stateless
  bch-message-service REST API
  (github.com/Permissionless-Software-Foundation/bch-message-service):

    POST /nostr/event                      { event } -> { published: true }
    GET  /nostr/event/:id                             -> raw event | 404
    GET  /nostr/events/:pubkey?since&limit            -> [raw event]

  The service never sees keys: it only relays an already-signed event. Two
  publish() call shapes are supported:

    publish({ event })                       // pre-signed Nostr event object
    publish({ wif, msg, kind, tags })        // signed locally, then relayed

  The second form is the shape MsgOrchestrator uses (the ②a RelayClient
  interface). It signs locally with the established bch-nostr path (WIF ->
  Nostr key -> finalizeEvent), lazily loaded so bch-message-lib keeps its small
  CommonJS/browserify core, or with an injected `config.signEvent` function.

  Base URL resolution: config.baseUrl (or config.url) or the
  BCH_MESSAGE_SERVICE_URL environment variable. There is NO hardcoded default;
  constructing without a base URL throws a clear error.

  HTTP: uses the global fetch (Node 18+/browser) and can be injected via
  config.fetch for tests. No new dependencies.

  Error mapping:
    400        -> throw validation error (err.code === 'VALIDATION_ERROR')
    404        -> getEvent() returns null (list/publish still throw)
    429        -> throw (retryAfterSeconds exposed on the error when present)
    502 / 503  -> throw with the service message (502 relay failure,
                  503 NOSTR_RELAY_WS_UNSET)
    other !2xx -> throw with the service message

  Interface implemented here:
    publish({ event } | { wif, msg, kind, tags }) -> eventId (64-char hex)
    getEvent({ eventId }) -> raw event | null
    listEvents({ pubkey, since, limit }) -> [raw event]
*/

'use strict'

/* global fetch, AbortSignal */

const DEFAULT_TIMEOUT_MS = 15000

const PUBKEY_RE = /^[0-9a-f]{64}$/i

// Dynamic ESM import. The indirect form keeps CommonJS bundlers
// (browserify/tinyify's parser) from choking on `import()` syntax, while
// still loading ESM-only packages (bch-nostr) at runtime in Node.
const dynamicImport = new Function('specifier', 'return import(specifier)') // eslint-disable-line no-new-func

function normalizeBaseUrl (url) {
  if (typeof url !== 'string') return null
  const trimmed = url.trim().replace(/\/+$/, '')
  return trimmed || null
}

// Read a response body, tolerating both fetch Response objects and small test
// doubles that only implement json() or text().
async function readResponseBody (res) {
  if (res && typeof res.text === 'function') {
    let text = ''
    try {
      text = await res.text()
    } catch (err) {
      text = ''
    }
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch (err) {
      return text
    }
  }
  if (res && typeof res.json === 'function') {
    try {
      return await res.json()
    } catch (err) {
      return null
    }
  }
  return null
}

function serviceMessage (body) {
  if (body && typeof body === 'object') {
    if (typeof body.error === 'string' && body.error) return body.error
    if (typeof body.message === 'string' && body.message) return body.message
  }
  if (typeof body === 'string' && body) return body.slice(0, 300)
  return 'no error message returned by the service'
}

class RestRelayClient {
  constructor (config = {}) {
    const baseUrl = normalizeBaseUrl(
      config.baseUrl || config.url || process.env.BCH_MESSAGE_SERVICE_URL
    )
    if (!baseUrl) {
      throw new Error(
        'RestRelayClient requires the bch-message-service base URL. ' +
        'Pass config.baseUrl or set the BCH_MESSAGE_SERVICE_URL environment variable.'
      )
    }

    this.baseUrl = baseUrl
    this.timeoutMs = config.timeoutMs || DEFAULT_TIMEOUT_MS
    this.fetch = config.fetch || (typeof fetch === 'function' ? fetch : null)
    this.signEvent = typeof config.signEvent === 'function' ? config.signEvent : null
    this._bchNostr = null
  }

  // Lazily load bch-nostr (ESM) for local event signing. Mirrors
  // lib/relay-client.js.
  async _loadBchNostr () {
    if (this._bchNostr) return this._bchNostr

    let mod
    try {
      mod = await dynamicImport('bch-nostr')
    } catch (err) {
      throw new Error(`Could not load 'bch-nostr' to sign the Nostr event (${err.message}). Install bch-nostr in the host app, inject a signEvent() function, or pass a pre-signed { event } to publish().`)
    }

    const BchNostr = mod.default || mod
    this._bchNostr = new BchNostr()

    return this._bchNostr
  }

  // Sign a Nostr event locally from the wallet WIF (same derivation as
  // bch-nostr's uploadToNostr / psf-msg-wallet's msg-nostr-send), without
  // touching a relay websocket.
  async _signEvent (inObj = {}) {
    const { wif, msg, kind = 1, tags = [] } = inObj

    if (this.signEvent) {
      const signed = await this.signEvent({ wif, msg, kind, tags })
      if (!signed || typeof signed !== 'object' || typeof signed.id !== 'string' || !signed.id) {
        throw new Error('Injected signEvent() did not return a signed Nostr event object with an id.')
      }
      return signed
    }

    const bchNostr = await this._loadBchNostr()

    const finalizeEvent = bchNostr.post && bchNostr.post.finalizeEvent
    if (typeof finalizeEvent !== 'function') {
      throw new Error("The installed 'bch-nostr' does not expose post.finalizeEvent() for local signing. Install bch-nostr, inject a signEvent() function, or pass a pre-signed { event } to publish().")
    }

    const { privKeyBuf } = bchNostr.keys.createNostrPubKeyFromWif({ wif })
    const template = {
      kind,
      created_at: Math.floor(Date.now() / 1000),
      tags,
      content: msg
    }

    return finalizeEvent(template, privKeyBuf)
  }

  // Sign-and-publish (or relay a pre-signed event). Returns the event ID.
  async publish (inObj = {}) {
    let event

    if (inObj.event !== undefined) {
      event = inObj.event
      if (!event || typeof event !== 'object' || typeof event.id !== 'string' || !event.id) {
        throw new Error('RestRelayClient.publish() requires the event property to be a signed Nostr event object with an id.')
      }
    } else {
      const { wif, msg, kind = 1, tags = [] } = inObj

      if (!wif || typeof wif !== 'string') {
        throw new Error('RestRelayClient.publish() requires a WIF private key string as the wif property (or a pre-signed event as the event property).')
      }
      if (!msg || typeof msg !== 'string') {
        throw new Error('RestRelayClient.publish() requires a message string as the msg property.')
      }
      if (!Array.isArray(tags)) {
        throw new Error('RestRelayClient.publish() requires tags to be an array.')
      }

      event = await this._signEvent({ wif, msg, kind, tags })
    }

    const res = await this._request({
      method: 'POST',
      path: '/nostr/event',
      json: { event }
    })

    if (!res.ok) throw this._serviceError(res, 'publish event')

    return event.id
  }

  // Fetch a single raw event by ID. Returns the raw event, or null on 404.
  async getEvent (inObj = {}) {
    const { eventId } = inObj

    if (!eventId || typeof eventId !== 'string') {
      throw new Error('RestRelayClient.getEvent() requires an eventId string.')
    }

    const res = await this._request({
      method: 'GET',
      path: `/nostr/event/${encodeURIComponent(eventId)}`
    })

    if (res.status === 404) return null
    if (!res.ok) throw this._serviceError(res, 'getEvent ' + eventId)
    if (!res.body || typeof res.body !== 'object') {
      throw new Error(`bch-message-service returned an invalid event payload for ${eventId}.`)
    }

    return res.body
  }

  // List raw events tagged with the recipient pubkey (#p filter).
  async listEvents (inObj = {}) {
    const { pubkey, since, limit = 50 } = inObj

    if (!pubkey || typeof pubkey !== 'string' || !PUBKEY_RE.test(pubkey)) {
      throw new Error('RestRelayClient.listEvents() requires a 64-character hex pubkey.')
    }

    const params = []
    if (since !== undefined && since !== null) {
      if (typeof since !== 'number' || !Number.isFinite(since) || since < 0) {
        throw new Error('RestRelayClient.listEvents() requires since to be a non-negative unix timestamp in seconds.')
      }
      params.push(`since=${encodeURIComponent(Math.floor(since))}`)
    }
    if (limit !== undefined && limit !== null) {
      if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
        throw new Error('RestRelayClient.listEvents() requires limit to be a positive integer.')
      }
      params.push(`limit=${encodeURIComponent(Math.floor(limit))}`)
    }

    const query = params.length ? `?${params.join('&')}` : ''
    const res = await this._request({
      method: 'GET',
      path: `/nostr/events/${encodeURIComponent(pubkey)}${query}`
    })

    if (!res.ok) throw this._serviceError(res, 'listEvents ' + pubkey)
    if (!Array.isArray(res.body)) {
      throw new Error(`bch-message-service returned a non-array response for listEvents ${pubkey}.`)
    }

    return res.body
  }

  // ---- Internal helpers ---------------------------------------------------

  async _request (inObj = {}) {
    const { method = 'GET', path, json } = inObj

    if (typeof this.fetch !== 'function') {
      throw new Error('No fetch implementation available for RestRelayClient. Use Node 18+ or inject config.fetch.')
    }

    const url = `${this.baseUrl}${path}`
    const headers = { Accept: 'application/json' }
    const init = { method, headers }

    if (json !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(json)
    }

    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(this.timeoutMs)
    }

    let res
    try {
      res = await this.fetch(url, init)
    } catch (err) {
      const timeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError')
      const detail = timeout
        ? `timed out after ${this.timeoutMs} ms`
        : `failed: ${err && err.message ? err.message : err}`
      throw new Error(`bch-message-service request ${method} ${path} ${detail}`)
    }

    const body = await readResponseBody(res)

    return {
      status: res.status,
      ok: Boolean(res.ok),
      body,
      url
    }
  }

  // Map a non-2xx service response to a clear Error.
  _serviceError (res, context) {
    const status = res.status
    const detail = serviceMessage(res.body)

    let message
    if (status === 400) {
      message = `bch-message-service rejected ${context} (HTTP 400 validation error): ${detail}`
    } else {
      message = `bch-message-service ${context} failed (HTTP ${status}): ${detail}`
    }

    const err = new Error(message)
    err.status = status
    err.serviceMessage = detail
    if (status === 400) err.code = 'VALIDATION_ERROR'
    if (res.body && typeof res.body === 'object') {
      if (res.body.code) err.serviceCode = res.body.code
      if (res.body.hint) err.hint = res.body.hint
      if (res.body.retryAfterSeconds) err.retryAfterSeconds = res.body.retryAfterSeconds
    }

    return err
  }
}

module.exports = RestRelayClient
module.exports.DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MS
