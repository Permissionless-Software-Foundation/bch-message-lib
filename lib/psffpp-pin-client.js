/*
  PSFFPP pin client for the message orchestrator (phase ②c-b).

  Implements the pinClient interface from ②a (lib/msg-orchestrator.js):

    pin(buffer, name) -> { cid, size, paymentTxid?, claimTxid?, settlement? }
    download(cid) -> Buffer

  Pinning (pin) uses the PUBLIC PSFFPP x402 endpoint (USDC on Base, x402 v2,
  EIP-3009 `exact` scheme). The flow mirrors the established reference client
  in PSF's ipfs-file-stager repo (examples/x402-pin-client.mjs and
  mcp/src/server.mjs):

    1. POST {pinUrl}/ipfs/upload            multipart field "file" -> { cid }
       (staging publishes the bytes: uploads are PUBLIC the moment a CID is
       returned; payment buys pinning/replication/the on-chain claim)
    2. POST {pinUrl}/ipfs/generatePinClaim  { cid, filename }
       - unpaid -> HTTP 402 with the x402 PaymentRequired payload in the
         PAYMENT-REQUIRED header (base64 JSON; body.accepts is also accepted)
       - hand the decoded PaymentRequired payload to the injected payment
         provider, retry with the returned PAYMENT-SIGNATURE header(s)
       - HTTP 200/202 -> claim receipt { paymentTxid, claimTxid, settlement }
         (an already-pinned CID returns 200 with the existing claim and no
         charge)

  Default pin endpoint: https://file-hosting.cashstack.nl — the live public
  PSFFPP x402 stager (see psffpp.com/docs/for-devs-and-agents/
  x402-base-pinning.md). Override with config.pinUrl or env PSFFPP_PIN_URL.
  (The handoff named pin.fullstack.cash, which serves the older BCH rail, not
  the x402 flow; see the deviation note in the PR report.)

  Download (download) is free and signer-free: GET {downloadUrl}/ipfs/download/
  <cid> against the public consumer gateway (default
  https://free-bch.fullstack.cash, override with config.downloadUrl or env
  PSFFPP_DOWNLOAD_URL).

  PAYMENT KEYS ARE NEVER HELD HERE. pin() requires an injected payment
  provider: either

    config.paymentProvider = { createPaymentHeaders(paymentRequired) -> headers }
      (you implement the x402 signing however you like)

  or

    config.signer = { address: '0x...', signTypedData(typedData) -> hex }
      (an EVM signer, e.g. a viem LocalAccount; PsffppPinClient wires it into
      the established @x402 v2 client libs via lib/x402-payment-provider.js,
      which lazily loads host-installed @x402/core + @x402/evm)

  Without either, pin() throws a clear "not configured to pay" error BEFORE
  uploading anything (so we never publish bytes we cannot pin). download()
  works with no signer at all.

  HTTP uses global fetch (Node 18+/browser), injectable via config.fetch for
  tests. No new dependencies.

  Interface implemented here:
    pin(buffer, name) -> { cid, size, ... }
    download(cid) -> Buffer
*/

'use strict'

/* global fetch, FormData, Blob, AbortSignal */

const X402PaymentProvider = require('./x402-payment-provider')

const DEFAULT_PIN_URL = 'https://file-hosting.cashstack.nl'
const DEFAULT_DOWNLOAD_URL = 'https://free-bch.fullstack.cash'
const DEFAULT_TIMEOUT_MS = 60000
const DEFAULT_PAY_TIMEOUT_MS = 120000

function normalizeBaseUrl (url) {
  if (typeof url !== 'string') return null
  const trimmed = url.trim().replace(/\/+$/, '')
  return trimmed || null
}

// Collapse a header value (fetch Headers.get, array, or plain object entry) to
// a single string. x402 payload headers are base64, which never contains a
// comma, so taking the first value is safe for PAYMENT-REQUIRED/RESPONSE.
function firstHeaderValue (value) {
  if (Array.isArray(value)) return value.length ? String(value[0]) : null
  if (value === undefined || value === null) return null
  const str = String(value)
  const comma = str.indexOf(',')
  return comma === -1 ? str : str.slice(0, comma).trim()
}

function getHeaderValue (headers, name) {
  if (!headers) return null
  if (typeof headers.get === 'function') {
    return firstHeaderValue(headers.get(name))
  }
  const lower = String(name).toLowerCase()
  const keys = Object.keys(headers)
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === lower) return firstHeaderValue(headers[keys[i]])
  }
  return null
}

function decodeBase64Json (value, label) {
  try {
    return JSON.parse(Buffer.from(String(value).trim(), 'base64').toString('utf8'))
  } catch (err) {
    throw new Error(`Could not decode ${label}: ${err.message}`)
  }
}

// Decode the PaymentRequired payload from a 402 response. x402 v2 carries it
// base64-encoded in PAYMENT-REQUIRED; some deployments echo a v1-style
// { accepts: [...] } body instead. Both are accepted.
function decodePaymentRequired ({ headers, body } = {}) {
  const headerValue =
    getHeaderValue(headers, 'PAYMENT-REQUIRED') ||
    getHeaderValue(headers, 'X-PAYMENT-REQUIRED')

  if (headerValue) {
    return decodeBase64Json(headerValue, 'PAYMENT-REQUIRED header')
  }

  if (body && typeof body === 'object' && Array.isArray(body.accepts) && body.accepts.length > 0) {
    return Object.assign({ x402Version: 2 }, body)
  }

  throw new Error(
    '402 response did not carry a PaymentRequired payload ' +
    '(no PAYMENT-REQUIRED header and no body.accepts array).'
  )
}

function decodeSettlement (headers) {
  const value =
    getHeaderValue(headers, 'PAYMENT-RESPONSE') ||
    getHeaderValue(headers, 'X-PAYMENT-RESPONSE')
  if (!value) return null
  try {
    return decodeBase64Json(value, 'PAYMENT-RESPONSE header')
  } catch (err) {
    return null
  }
}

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

function toBuffer (input) {
  if (Buffer.isBuffer(input)) return input
  if (input instanceof Uint8Array) return Buffer.from(input)
  if (typeof input === 'string') return Buffer.from(input, 'utf8')
  throw new Error('PsffppPinClient.pin() requires the buffer to be a Buffer, Uint8Array, or string.')
}

class PsffppPinClient {
  constructor (config = {}) {
    const pinUrl = normalizeBaseUrl(
      config.pinUrl || process.env.PSFFPP_PIN_URL || DEFAULT_PIN_URL
    )
    if (!pinUrl) {
      throw new Error('PsffppPinClient requires a pin endpoint base URL (config.pinUrl or env PSFFPP_PIN_URL).')
    }

    this.pinUrl = pinUrl
    this.downloadUrl = normalizeBaseUrl(
      config.downloadUrl || process.env.PSFFPP_DOWNLOAD_URL || DEFAULT_DOWNLOAD_URL
    )
    this.fetch = config.fetch || (typeof fetch === 'function' ? fetch : null)
    this.timeoutMs = config.timeoutMs || DEFAULT_TIMEOUT_MS
    this.payTimeoutMs = config.payTimeoutMs || DEFAULT_PAY_TIMEOUT_MS

    // Payment provider resolution. Never holds keys: either an injected
    // provider object, or wiring an injected signer into the @x402 client libs.
    if (config.paymentProvider) {
      this.paymentProvider = config.paymentProvider
    } else if (config.signer) {
      this.paymentProvider = new X402PaymentProvider({
        signer: config.signer,
        network: config.network
      })
    } else {
      this.paymentProvider = null
    }
  }

  // Upload + pay for a pin claim. Returns { cid, size, ... }.
  async pin (buffer, name) {
    const buf = toBuffer(buffer)
    if (!buf.length) {
      throw new Error('PsffppPinClient.pin() requires a non-empty buffer.')
    }
    if (typeof name !== 'string' || !name) {
      throw new Error('PsffppPinClient.pin() requires a non-empty file name.')
    }

    // Fail before uploading: never publish bytes we cannot pay to pin.
    if (!this.paymentProvider || typeof this.paymentProvider.createPaymentHeaders !== 'function') {
      throw new Error(
        'PsffppPinClient.pin() is not configured to pay: pinning against the public PSFFPP ' +
        'x402 endpoint requires an injected x402 payment provider. Pass config.signer (an EVM ' +
        'signer with 0x address + signTypedData, e.g. a viem account) or config.paymentProvider ' +
        '({ createPaymentHeaders(paymentRequired) -> headers }). No payment keys are held by ' +
        'this library. download() works without a signer.'
      )
    }

    // 1) Stage (upload) the file. Public the moment the CID is returned.
    const form = new FormData()
    form.append('file', new Blob([buf], { type: 'application/octet-stream' }), name)

    const uploadRes = await this._request({
      method: 'POST',
      url: `${this.pinUrl}/ipfs/upload`,
      formData: form,
      timeoutMs: this.timeoutMs,
      context: 'upload'
    })
    if (!uploadRes.ok) throw this._httpError(uploadRes, 'upload')

    const uploadBody = uploadRes.body
    if (!uploadBody || typeof uploadBody !== 'object' || typeof uploadBody.cid !== 'string' || !uploadBody.cid) {
      throw new Error(`PsffppPinClient.pin(): upload to ${this.pinUrl}/ipfs/upload did not return a CID.`)
    }
    const cid = uploadBody.cid

    // 2) Ask for the pin claim. Unpaid -> 402 with the x402 PaymentRequired quote.
    const claimUrl = `${this.pinUrl}/ipfs/generatePinClaim`
    const claimRequest = { cid, filename: name }
    const first = await this._request({
      method: 'POST',
      url: claimUrl,
      json: claimRequest,
      timeoutMs: this.timeoutMs,
      context: 'pin claim quote'
    })

    let paid = null
    let receipt = null

    if (first.status === 402) {
      const paymentRequired = decodePaymentRequired({ headers: first.headers, body: first.body })
      const paymentHeaders = await this.paymentProvider.createPaymentHeaders(paymentRequired)
      if (!paymentHeaders || typeof paymentHeaders !== 'object') {
        throw new Error('The injected x402 payment provider did not return payment headers for the 402 PaymentRequired payload.')
      }

      paid = await this._request({
        method: 'POST',
        url: claimUrl,
        json: claimRequest,
        headers: paymentHeaders,
        timeoutMs: this.payTimeoutMs,
        context: 'paid pin claim'
      })
      if (!paid.ok) throw this._httpError(paid, 'paid pin claim')
      receipt = paid.body || {}
    } else if (first.ok) {
      // Already pinned / pending: the stager returns the existing claim with no charge.
      receipt = first.body || {}
    } else {
      throw this._httpError(first, 'pin claim')
    }

    const result = { cid, size: buf.length }

    if (receipt && typeof receipt === 'object') {
      if (typeof receipt.paymentTxid === 'string') result.paymentTxid = receipt.paymentTxid
      if (typeof receipt.claimTxid === 'string') result.claimTxid = receipt.claimTxid
      if (receipt.claimPending === true) result.claimPending = true
      if (receipt.alreadyPinned === true) result.alreadyPinned = true
    }

    if (paid) {
      const settlement = decodeSettlement(paid.headers)
      if (settlement) result.settlement = settlement
    }

    return result
  }

  // Free, signer-free retrieval from the public consumer gateway.
  async download (cid) {
    if (typeof cid !== 'string' || !cid) {
      throw new Error('PsffppPinClient.download() requires a CID string.')
    }
    if (typeof this.fetch !== 'function') {
      throw new Error('No fetch implementation available for PsffppPinClient. Use Node 18+ or inject config.fetch.')
    }

    const url = `${this.downloadUrl}/ipfs/download/${encodeURIComponent(cid)}`
    const init = { method: 'GET', headers: { Accept: '*/*' } }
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
      throw new Error(`PSFFPP download for CID ${cid} ${detail}`)
    }

    if (res.status === 404) {
      const err = new Error(`PSFFPP download: CID ${cid} was not found at ${this.downloadUrl} (HTTP 404). The file may not be staged/pinned yet, or this gateway may not have it.`)
      err.status = 404
      throw err
    }

    if (!res.ok) {
      let detail = ''
      try {
        if (typeof res.text === 'function') detail = await res.text()
      } catch (err) {
        detail = ''
      }
      const err = new Error(`PSFFPP download for CID ${cid} failed at ${this.downloadUrl} (HTTP ${res.status}): ${detail ? detail.slice(0, 300) : 'no error message'}`)
      err.status = res.status
      throw err
    }

    if (typeof res.arrayBuffer === 'function') {
      const ab = await res.arrayBuffer()
      return Buffer.from(ab)
    }
    if (typeof res.buffer === 'function') {
      return Buffer.from(await res.buffer())
    }

    throw new Error('PSFFPP download response did not provide binary content (arrayBuffer/buffer).')
  }

  // ---- Internal helpers ---------------------------------------------------

  async _request (inObj = {}) {
    const {
      method = 'GET',
      url,
      json,
      formData,
      headers: extraHeaders,
      timeoutMs = this.timeoutMs,
      context = 'request'
    } = inObj

    if (typeof this.fetch !== 'function') {
      throw new Error('No fetch implementation available for PsffppPinClient. Use Node 18+ or inject config.fetch.')
    }

    const headers = Object.assign({ Accept: 'application/json' }, extraHeaders || {})
    const init = { method, headers }

    if (json !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(json)
    }
    if (formData !== undefined) {
      init.body = formData
    }

    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(timeoutMs)
    }

    let res
    try {
      res = await this.fetch(url, init)
    } catch (err) {
      const timeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError')
      const detail = timeout
        ? `timed out after ${timeoutMs} ms`
        : `failed: ${err && err.message ? err.message : err}`
      throw new Error(`PSFFPP ${context} request to ${url} ${detail}`)
    }

    const body = await readResponseBody(res)

    return {
      status: res.status,
      ok: Boolean(res.ok),
      headers: res.headers || null,
      body,
      url
    }
  }

  _httpError (res, context) {
    const detail = serviceMessage(res.body)
    const err = new Error(`PSFFPP ${context} failed at ${res.url} (HTTP ${res.status}): ${detail}`)
    err.status = res.status
    if (res.body && typeof res.body === 'object' && res.body.error) err.serviceMessage = res.body.error
    return err
  }
}

module.exports = PsffppPinClient
module.exports.DEFAULT_PIN_URL = DEFAULT_PIN_URL
module.exports.DEFAULT_DOWNLOAD_URL = DEFAULT_DOWNLOAD_URL
module.exports.decodePaymentRequired = decodePaymentRequired
module.exports.decodeSettlement = decodeSettlement
