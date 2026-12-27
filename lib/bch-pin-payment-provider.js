/*
  BCH-rail PSFFPP pin payment provider (phase ②c-b; default rail per Chris's
  12-27 direction). x402 (USDC on Base) is demoted to an opt-in alternative in
  lib/psffpp-pin-client.js.

  This provider pays for a pin in BCH satoshis using the INJECTED wallet (the
  same wallet the orchestrator already holds). It never holds keys: the wallet
  is caller-provided, exactly like MsgOrchestrator.

  VERIFIED ENDPOINT SEQUENCE (PS010 v2.0.0, BCH-only payment flow). Read from
  the reference implementations:
    - psf-msg-wallet/src/commands/file-pin.js + file-stage.js (pinFile/getQuote)
    - file-stage-cli/src/lib/pin-service-util.js + src/commands/pin-claim-file.js
      + src/commands/file-upload.js
    - ipfs-file-pin-service/src/controllers/rest-api/ipfs/controller.js (docs)

    1. POST {stageUrl}/ipfs/upload        multipart field "file" -> { cid }
       (ipfs-file-stager; staging is free and publishes the bytes)
    2. GET  {pinUrl}/ipfs/payment-address -> { address, satsPerMb }
       satsRequired = max(ceil(fileSizeBytes * satsPerMb / 1000000), 4000)
       (PS010 §3: decimal MB, flat 4,000-sat minimum payment)
    3. Payment TX: pay satsRequired to `address` from the injected wallet
       (wallet.send([{ address, amountSat }]) — the same call both reference
       CLIs use; override with config.sendPayment) -> paymentTxid
    4. Pin Claim TX: OP_RETURN | 00510000 | paymentTxid (32 raw bytes) | cid |
       filename, spending the wallet's biggest BCH UTXO and returning change to
       the wallet (mirrors psffpp createPinClaimBCH/_broadcastClaim; built with
       the injected wallet's own bchjs so no psffpp dependency is required;
       override with config.claimTxBuilder) -> claimTxid
    5. POST {pinUrl}/ipfs/pin-claim      { proofOfBurnTxid: paymentTxid, cid,
       claimTxid, filename, address } -> { success: true, ... }
       (the wire key is still `proofOfBurnTxid`; PS010 §5.2 freezes the name)
    6. Receipt: { cid, size, paymentTxid, claimTxid }

  The pin-service rejects a Pin Claim whose TX is still unconfirmed (F3), so
  step 5 can fail right after both TXs are broadcast. In that case the thrown
  error carries paymentTxid/claimTxid/cid/filename and says to re-submit the
  claim once the claim TX confirms — never to re-pay.

  HOSTS (verified live 2026-12-27):
    - The public BCH-rail pin-service REST API is served at
      https://free-bch.fullstack.cash (the canonical public deployment named in
      file-stage-cli config and request-error.js). GET /ipfs/payment-address
      there returns the live quote JSON.
    - https://pin.fullstack.cash (named in the handoff) is the FullStack.cash
      SPA: /ipfs/payment-address and /ipfs/pin-status/:cid return HTML, so it
      can not serve the BCH-rail API. It remains the human-facing pin status /
      view UI.
    - The public stager is https://file-stage.fullstack.cash
      (POST /ipfs/upload).
  Override with config.pinUrlBch / env PSFFPP_PIN_URL_BCH and
  config.stageUrl / env PSFFPP_STAGE_URL.

  HTTP uses global fetch (Node 18+/browser), injectable via config.fetch for
  tests. No new dependencies.
*/

'use strict'

/* global fetch, FormData, Blob, AbortSignal */

const DEFAULT_PIN_URL_BCH = 'https://free-bch.fullstack.cash'
const DEFAULT_STAGE_URL = 'https://file-stage.fullstack.cash'
const DEFAULT_TIMEOUT_MS = 60000

// PS010 §3 fee schedule constants (client-side copy of psffpp.requiredSatsBCH).
const BYTES_PER_MB = 1000000
const MIN_PAYMENT_SATS = 4000

// PS010 §5.1 claim OP_RETURN constants (client-side copy of psffpp).
const CLAIM_LOKAD = '00510000'
const CLAIM_FEE_SATS_PER_BYTE = 1
const CLAIM_FEE_FLOOR_SATS = 500
const CLAIM_FEE_SIG_SIZE_MARGIN_BYTES = 2
// BCH dust bound for the claim change output (sats).
const DUST_SATS = 546

const TXID_RE = /^[0-9a-fA-F]{64}$/

// Walk a pin-status response and return candidate claim record objects. Handles
// a flat record, an array of records, and common success-wrapper keys
// ({ success: true, data: {...} }, { result: {...} }, etc.).
function extractClaimRecords (body) {
  const records = []
  const seen = new Set()
  const wrapperKeys = ['data', 'result', 'record', 'pinStatus', 'claim', 'payload', 'records', 'items']

  const visit = (value, depth) => {
    if (!value || typeof value !== 'object' || depth > 4) return
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) visit(value[i], depth + 1)
      return
    }
    if (seen.has(value)) return
    seen.add(value)
    records.push(value)
    for (let i = 0; i < wrapperKeys.length; i++) {
      const key = wrapperKeys[i]
      if (value[key] !== undefined) visit(value[key], depth + 1)
    }
  }

  visit(body, 0)
  return records
}

function normalizeBaseUrl (url) {
  if (typeof url !== 'string') return null
  const trimmed = url.trim().replace(/\/+$/, '')
  return trimmed || null
}

function toBuffer (input) {
  if (Buffer.isBuffer(input)) return input
  if (input instanceof Uint8Array) return Buffer.from(input)
  if (typeof input === 'string') return Buffer.from(input, 'utf8')
  throw new Error('BchPinPaymentProvider.pin() requires the buffer to be a Buffer, Uint8Array, or string.')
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
    if (typeof body.details === 'string' && body.details) return body.details
    if (typeof body.error === 'string' && body.error) return body.error
    if (typeof body.message === 'string' && body.message) return body.message
  }
  if (typeof body === 'string' && body) return body.slice(0, 300)
  return 'no error message returned by the service'
}

// PS010 §3 fee schedule: max(ceil(fileSizeBytes * satsPerMb / 1e6), 4000).
// Integer multiplication first, to avoid floating point drift (mirrors
// psffpp's requiredSatsBCH).
function requiredSatsBCH (inObj = {}) {
  const { fileSizeBytes, satsPerMb, minPaymentSats = MIN_PAYMENT_SATS } = inObj

  if (typeof fileSizeBytes !== 'number' || !Number.isFinite(fileSizeBytes) || fileSizeBytes < 0) {
    throw new Error('requiredSatsBCH() fileSizeBytes must be a finite number >= 0')
  }
  if (typeof satsPerMb !== 'number' || !Number.isFinite(satsPerMb) || satsPerMb <= 0) {
    throw new Error('requiredSatsBCH() satsPerMb must be a finite number > 0')
  }
  if (typeof minPaymentSats !== 'number' || !Number.isFinite(minPaymentSats) || minPaymentSats < 0) {
    throw new Error('requiredSatsBCH() minPaymentSats must be a finite number >= 0')
  }

  const meteredSats = Math.ceil((fileSizeBytes * satsPerMb) / BYTES_PER_MB)
  return Math.max(meteredSats, minPaymentSats)
}

// Mining fee for the signed Pin Claim TX: size × rate, never under 500 sats.
function claimTxFee (txSizeBytes, rate = CLAIM_FEE_SATS_PER_BYTE) {
  if (typeof txSizeBytes !== 'number' || !Number.isFinite(txSizeBytes) || txSizeBytes < 0) {
    throw new Error('claimTxFee() txSizeBytes must be a finite number >= 0')
  }
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) {
    throw new Error('claimTxFee() rate must be a finite number >= 0')
  }
  return Math.max(Math.ceil(txSizeBytes * rate), CLAIM_FEE_FLOOR_SATS)
}

// OP_RETURN | 00510000 | paymentTxid (32 raw bytes) | cid | filename.
// PS010 §5.1-5.2, identical to psffpp's _buildClaimScript.
function buildClaimScript (bchjs, inObj = {}) {
  const { paymentTxid, cid, filename } = inObj

  if (!paymentTxid) {
    throw new Error('paymentTxid required to build a pin claim.')
  }
  if (typeof paymentTxid !== 'string' || !TXID_RE.test(paymentTxid)) {
    throw new Error(`paymentTxid must be a 32 byte (64 hex character) txid. Got: ${paymentTxid}`)
  }
  if (!cid) throw new Error('cid required to generate a pin claim.')
  if (!filename) throw new Error('filename required to generate a pin claim.')

  const script = [
    bchjs.Script.opcodes.OP_RETURN,
    Buffer.from(CLAIM_LOKAD, 'hex'),
    Buffer.from(paymentTxid, 'hex'),
    Buffer.from(cid),
    Buffer.from(filename)
  ]

  return bchjs.Script.encode(script)
}

function normalizeUtxos (result) {
  if (Array.isArray(result)) return result
  if (result && Array.isArray(result.bchUtxos)) return result.bchUtxos
  return null
}

// Biggest UTXO that can pay the claim fee floor and leave a non-dust change
// output. Mirrors bchjs.Utxo.findBiggestUtxo with a dust safety check.
function findSpendableUtxo (utxos) {
  let best = null
  for (let i = 0; i < utxos.length; i++) {
    const utxo = utxos[i]
    if (!utxo || typeof utxo.value !== 'number' || !Number.isFinite(utxo.value)) continue
    if (utxo.value <= CLAIM_FEE_FLOOR_SATS + DUST_SATS) continue
    if (!best || utxo.value > best.value) best = utxo
  }
  return best
}

class BchPinPaymentProvider {
  constructor (config = {}) {
    const wallet = config.wallet
    if (!wallet) {
      throw new Error(
        'BchPinPaymentProvider requires an injected wallet (config.wallet, e.g. a minimal-slp-wallet ' +
        'instance). No keys are held by this library.'
      )
    }

    this.wallet = wallet

    this.pinUrl = normalizeBaseUrl(
      config.pinUrlBch || process.env.PSFFPP_PIN_URL_BCH || DEFAULT_PIN_URL_BCH
    )
    if (!this.pinUrl) {
      throw new Error('BchPinPaymentProvider requires a pin-service base URL (config.pinUrlBch or env PSFFPP_PIN_URL_BCH).')
    }
    this.stageUrl = normalizeBaseUrl(
      config.stageUrl || process.env.PSFFPP_STAGE_URL || DEFAULT_STAGE_URL
    )

    this.fetch = config.fetch || (typeof fetch === 'function' ? fetch : null)
    this.timeoutMs = config.timeoutMs || DEFAULT_TIMEOUT_MS
    this.minPaymentSats = config.minPaymentSats === undefined
      ? MIN_PAYMENT_SATS
      : config.minPaymentSats
    this.feeRateSatPerByte = config.feeRateSatPerByte === undefined
      ? CLAIM_FEE_SATS_PER_BYTE
      : config.feeRateSatPerByte
    if (typeof this.feeRateSatPerByte !== 'number' || !Number.isFinite(this.feeRateSatPerByte) || this.feeRateSatPerByte < 0) {
      throw new Error('BchPinPaymentProvider: config.feeRateSatPerByte must be a finite number >= 0.')
    }

    this.sendPayment = typeof config.sendPayment === 'function' ? config.sendPayment : null
    this.claimTxBuilder = typeof config.claimTxBuilder === 'function' ? config.claimTxBuilder : null

    this.pin = this.pin.bind(this)
    this.quote = this.quote.bind(this)
    this._upload = this._upload.bind(this)
    this._pay = this._pay.bind(this)
    this._createClaimTx = this._createClaimTx.bind(this)
    this._submitClaim = this._submitClaim.bind(this)
    this._request = this._request.bind(this)
  }

  // Upload, pay, claim. Returns { cid, size, paymentTxid, claimTxid, ... }.
  async pin (buffer, name) {
    const buf = toBuffer(buffer)
    if (!buf.length) {
      throw new Error('BchPinPaymentProvider.pin() requires a non-empty buffer.')
    }
    if (typeof name !== 'string' || !name) {
      throw new Error('BchPinPaymentProvider.pin() requires a non-empty file name.')
    }

    // Fail closed BEFORE uploading: never publish bytes we can not pay to pin.
    this._validateCapabilities()

    // 1. Stage (upload) the file on the stager.
    const cid = await this._upload(buf, name)

    // Idempotency guard: if the pin-service already holds a claim for this
    // CID, do not pay twice. Fails open (any non-200/unknown shape proceeds).
    const existing = await this._findExistingClaim(cid, {
      size: buf.length,
      filename: name
    })
    if (existing) {
      return existing
    }

    // 2. Quote: payout address + sats/MB -> required sats.
    const quote = await this.quote(buf.length)

    // 3. Pay the sats to the pin-service payout address.
    const paymentTxid = await this._pay(quote)
    if (!paymentTxid || typeof paymentTxid !== 'string') {
      throw new Error('Failed to broadcast the BCH payment for the pin claim.')
    }

    // 4. Build, sign and broadcast the Pin Claim TX carrying the payment txid
    //    in OP_RETURN field 2.
    const claimTxid = await this._createClaimTx({ cid, filename: name, paymentTxid })

    // 5. Submit the claim to the pin-service.
    const claimResult = await this._submitClaim({
      cid,
      filename: name,
      paymentTxid,
      claimTxid
    })

    // 6. Receipt.
    const result = {
      cid,
      size: buf.length,
      paymentTxid,
      claimTxid,
      satsPaid: quote.satsRequired,
      payoutAddress: quote.address
    }
    if (claimResult && claimResult.dataPinned === true) result.dataPinned = true
    return result
  }

  // GET {pinUrl}/ipfs/payment-address -> { address, satsPerMb, satsRequired }.
  // Fails closed: a missing payout address or rate means the client must not pay.
  async quote (fileSizeBytes) {
    if (typeof fileSizeBytes !== 'number' || !Number.isFinite(fileSizeBytes) || fileSizeBytes <= 0) {
      throw new Error('BchPinPaymentProvider.quote() requires fileSizeBytes to be a finite number > 0.')
    }

    const url = `${this.pinUrl}/ipfs/payment-address`
    const res = await this._request({ url, context: 'payment-address quote' })
    if (!res.ok) throw this._httpError(res, 'payment-address quote')

    const { address, satsPerMb } = (res.body && typeof res.body === 'object') ? res.body : {}

    if (!address || typeof address !== 'string') {
      throw new Error(`The pin-service at ${url} did not return a payout address. Refusing to pay.`)
    }
    if (typeof satsPerMb !== 'number' || !Number.isFinite(satsPerMb) || satsPerMb <= 0) {
      throw new Error(`The pin-service at ${url} did not return a usable satsPerMb rate. Refusing to pay.`)
    }

    const satsRequired = requiredSatsBCH({
      fileSizeBytes,
      satsPerMb,
      minPaymentSats: this.minPaymentSats
    })

    return { address, satsPerMb, fileSizeBytes, satsRequired }
  }

  // ---- Internal helpers ---------------------------------------------------

  // Pre-upload capability check: refuse to stage bytes if the payment or the
  // Pin Claim TX can not be produced.
  _validateCapabilities () {
    if (!this.sendPayment && (!this.wallet || typeof this.wallet.send !== 'function')) {
      throw new Error(
        'BchPinPaymentProvider.pin() can not pay: the injected wallet has no send() method ' +
        'and no config.sendPayment was supplied.'
      )
    }

    const info = this.wallet.walletInfo || {}
    const addr = info.cashAddress || info.address || info.legacyAddress
    if (!addr) {
      throw new Error('BchPinPaymentProvider requires wallet.walletInfo.cashAddress (or address) to submit the pin claim and receive claim change.')
    }

    if (this.claimTxBuilder) return

    const bchjs = this.wallet.bchjs
    if (!bchjs || typeof bchjs.TransactionBuilder !== 'function' || !bchjs.Script || !bchjs.ECPair) {
      throw new Error(
        'BchPinPaymentProvider requires wallet.bchjs (TransactionBuilder, Script, ECPair) to build ' +
        'the Pin Claim TX, or an injected config.claimTxBuilder({ cid, filename, paymentTxid }) -> claimTxid.'
      )
    }
    if (!info.privateKey) {
      throw new Error('BchPinPaymentProvider requires wallet.walletInfo.privateKey (WIF) to sign the Pin Claim TX.')
    }
  }

  // 1) Stage the file: POST {stageUrl}/ipfs/upload multipart "file" -> { cid }.
  async _upload (buf, name) {
    if (!this.stageUrl) {
      throw new Error('BchPinPaymentProvider requires a stager base URL (config.stageUrl or env PSFFPP_STAGE_URL).')
    }

    const form = new FormData()
    form.append('file', new Blob([buf], { type: 'application/octet-stream' }), name)

    const url = `${this.stageUrl}/ipfs/upload`
    const res = await this._request({
      method: 'POST',
      url,
      formData: form,
      context: 'upload'
    })
    if (!res.ok) throw this._httpError(res, 'upload')

    const body = res.body
    if (body && typeof body === 'object' && body.success === false) {
      throw new Error(`PSFFPP upload failed at ${url}: ${serviceMessage(body)}`)
    }

    const cid = body && typeof body === 'object' ? body.cid : null
    if (typeof cid !== 'string' || !cid) {
      throw new Error(`BchPinPaymentProvider.pin(): upload to ${url} did not return a CID.`)
    }
    return cid
  }

  // Pre-payment idempotency check. A 200 with a claim record means the CID is
  // already claimed/paid for; skip the payment. Anything else proceeds.
  async _findExistingClaim (cid, inObj = {}) {
    const { size, filename } = inObj
    const url = `${this.pinUrl}/ipfs/pin-status/${encodeURIComponent(cid)}`
    let res
    try {
      res = await this._request({ url, context: 'pin status check' })
    } catch (err) {
      return null
    }
    if (!res.ok || !res.body || typeof res.body !== 'object') return null

    // The pin-service has returned the claim record both flat (with an outer
    // { success: true, ... } wrapper merged into the record) and nested under
    // { success: true, data: record } / { result: record }, and some builds
    // return an array of records. Walk the response defensively and accept the
    // first record carrying both a payment txid and a claim txid.
    const candidates = extractClaimRecords(res.body)
    for (let i = 0; i < candidates.length; i++) {
      const record = candidates[i]
      if (record.success === false) continue

      // If the record names a CID, it must be the one we asked about.
      if (typeof record.cid === 'string' && record.cid && record.cid !== cid) continue

      const paymentTxid = record.proofOfBurnTxid || record.paymentTxid
      const claimTxid = record.claimTxid
      const pinned = record.dataPinned === true || record.pinned === true

      // Only skip payment when the service shows a real claim backed by a
      // payment txid; a half-written or unrelated record must not suppress it.
      if (typeof paymentTxid !== 'string' || !TXID_RE.test(paymentTxid)) continue
      if (typeof claimTxid !== 'string' || !TXID_RE.test(claimTxid)) continue

      const receipt = {
        cid,
        size,
        filename: (typeof record.filename === 'string' && record.filename) || filename,
        paymentTxid,
        claimTxid,
        alreadyClaimed: true,
        dataPinned: pinned
      }
      if (typeof record.satsPaid === 'number' && Number.isFinite(record.satsPaid)) {
        receipt.satsPaid = record.satsPaid
      }
      if (typeof record.payoutAddress === 'string' && record.payoutAddress) {
        receipt.payoutAddress = record.payoutAddress
      }
      return receipt
    }

    return null
  }

  // 3) Broadcast the BCH payment: satsRequired to the quoted payout address.
  async _pay (quote) {
    const outputs = [{ address: quote.address, amountSat: quote.satsRequired }]

    let paymentTxid
    if (this.sendPayment) {
      paymentTxid = await this.sendPayment({
        address: quote.address,
        amountSat: quote.satsRequired,
        outputs,
        quote
      })
    } else {
      paymentTxid = await this.wallet.send(outputs)
    }

    if (paymentTxid && typeof paymentTxid === 'object' && typeof paymentTxid.txid === 'string') {
      paymentTxid = paymentTxid.txid
    }
    if (typeof paymentTxid !== 'string' || !TXID_RE.test(paymentTxid)) {
      throw new Error(
        'BchPinPaymentProvider: broadcasting the BCH payment did not return a transaction ID. ' +
        `Quoted ${quote.satsRequired} sats to ${quote.address}.`
      )
    }
    return paymentTxid
  }

  // 4) Build + broadcast the Pin Claim TX. Delegates to config.claimTxBuilder
  // when injected; otherwise mirrors psffpp.createPinClaimBCH in place.
  async _createClaimTx (inObj = {}) {
    const { cid, filename, paymentTxid } = inObj

    if (this.claimTxBuilder) {
      const built = await this.claimTxBuilder({
        cid,
        filename,
        paymentTxid,
        wallet: this.wallet
      })
      const claimTxid = built && typeof built === 'object' ? built.claimTxid : built
      if (typeof claimTxid !== 'string' || !TXID_RE.test(claimTxid)) {
        throw new Error('config.claimTxBuilder did not return a valid claim txid.')
      }
      return claimTxid
    }

    return this._buildAndBroadcastClaim({ cid, filename, paymentTxid })
  }

  // Inline BCH Pin Claim TX builder/broadcaster (mirror of psffpp's
  // _broadcastClaim: biggest UTXO in, OP_RETURN + change out, fee derived from
  // the signed TX size at feeRateSatPerByte, 500-sat floor).
  async _buildAndBroadcastClaim (inObj = {}) {
    const { cid, filename, paymentTxid } = inObj
    const wallet = this.wallet
    const bchjs = wallet.bchjs

    const data = buildClaimScript(bchjs, { paymentTxid, cid, filename })

    // Refresh the UTXO set before picking an input.
    let utxos = null
    if (typeof wallet.getUtxos === 'function') {
      utxos = normalizeUtxos(await wallet.getUtxos())
    }
    if (!utxos && wallet.utxos && wallet.utxos.utxoStore) {
      utxos = normalizeUtxos(wallet.utxos.utxoStore)
    }
    if (!utxos || !utxos.length) {
      throw new Error('The wallet has no BCH UTXOs available to pay for the Pin Claim transaction.')
    }

    const utxo = findSpendableUtxo(utxos)
    if (!utxo) {
      throw new Error(
        'The wallet has no BCH UTXO big enough to pay the Pin Claim fee ' +
        `(needs more than ${CLAIM_FEE_FLOOR_SATS + DUST_SATS} sats).`
      )
    }

    const info = wallet.walletInfo || {}
    const addr = info.cashAddress || info.address || info.legacyAddress
    const wif = info.privateKey
    if (!addr) throw new Error('wallet.walletInfo.cashAddress (or address) is required for the Pin Claim change output.')
    if (!wif) throw new Error('wallet.walletInfo.privateKey (WIF) is required to sign the Pin Claim TX.')

    let fee = CLAIM_FEE_FLOOR_SATS
    let tx
    for (let i = 0; i < 3; i++) {
      tx = this._buildAndSignClaimTx({ utxo, data, addr, wif, fee })
      const measuredFee = claimTxFee(tx.byteLength(), this.feeRateSatPerByte)
      if (measuredFee <= fee) break
      fee = i === 1
        ? claimTxFee(tx.byteLength() + CLAIM_FEE_SIG_SIZE_MARGIN_BYTES, this.feeRateSatPerByte)
        : measuredFee
    }

    if (claimTxFee(tx.byteLength(), this.feeRateSatPerByte) > fee) {
      throw new Error('Unable to converge on a claim TX fee that covers the configured fee rate.')
    }

    if (utxo.value - fee <= DUST_SATS) {
      throw new Error('The selected BCH UTXO can not cover the Pin Claim fee and a non-dust change output.')
    }

    // bitcore/bch-js toHex() returns a hex string; accept a Buffer of raw
    // bytes too (psffpp calls .toString() on it).
    const rawHex = tx.toHex()
    const hex = Buffer.isBuffer(rawHex) ? rawHex.toString('hex') : String(rawHex)
    return this._broadcast(hex)
  }

  _buildAndSignClaimTx (inObj = {}) {
    const { utxo, data, addr, wif, fee } = inObj
    const bchjs = this.wallet.bchjs

    const transactionBuilder = new bchjs.TransactionBuilder()
    transactionBuilder.addInput(utxo.tx_hash, utxo.tx_pos)
    transactionBuilder.addOutput(data, 0)
    transactionBuilder.addOutput(addr, utxo.value - fee)

    const ecPair = bchjs.ECPair.fromWIF(wif)
    transactionBuilder.sign(
      0,
      ecPair,
      undefined,
      transactionBuilder.hashTypes.SIGHASH_ALL,
      utxo.value
    )

    return transactionBuilder.build()
  }

  async _broadcast (hex) {
    const wallet = this.wallet
    let txid

    if (wallet.ar && typeof wallet.ar.sendTx === 'function') {
      txid = await wallet.ar.sendTx(hex)
    } else if (typeof wallet.broadcast === 'function') {
      txid = await wallet.broadcast(hex)
    } else {
      throw new Error('The injected wallet has no broadcast path (wallet.ar.sendTx or wallet.broadcast).')
    }

    if (txid && typeof txid === 'object' && typeof txid.txid === 'string') txid = txid.txid
    if (typeof txid !== 'string' || !TXID_RE.test(txid)) {
      throw new Error('Broadcasting the Pin Claim transaction did not return a transaction ID.')
    }
    return txid
  }

  // 5) POST {pinUrl}/ipfs/pin-claim. The wire key `proofOfBurnTxid` carries
  // the BCH payment txid (PS010 §5.2 freezes the field name).
  async _submitClaim (inObj = {}) {
    const { cid, filename, paymentTxid, claimTxid } = inObj
    const info = this.wallet.walletInfo || {}
    const address = info.cashAddress || info.address || info.legacyAddress

    const body = {
      proofOfBurnTxid: paymentTxid,
      cid,
      claimTxid,
      filename,
      address
    }

    const url = `${this.pinUrl}/ipfs/pin-claim`
    let res
    try {
      res = await this._request({ method: 'POST', url, json: body, context: 'pin-claim submit' })
    } catch (err) {
      throw this._claimSubmitError({
        message: err.message,
        paymentTxid,
        claimTxid,
        cid,
        filename,
        cause: err
      })
    }
    if (!res.ok) {
      const httpErr = this._httpError(res, 'pin-claim submit')
      throw this._claimSubmitError({
        message: httpErr.message,
        paymentTxid,
        claimTxid,
        cid,
        filename,
        cause: httpErr
      })
    }

    const data = res.body
    if (!data || typeof data !== 'object' || data.success !== true) {
      const detail = (data && typeof data === 'object')
        ? (data.details || data.message || data.error || 'The pin-service rejected the Pin Claim.')
        : 'The pin-service rejected the Pin Claim.'
      throw this._claimSubmitError({
        message: `PSFFPP pin-claim submit failed at ${url}: ${detail}`,
        paymentTxid,
        claimTxid,
        cid,
        filename
      })
    }

    return data
  }

  // The payment and claim TXs are already on-chain when submit fails, so the
  // error carries everything needed to finish the claim without re-paying.
  _claimSubmitError (inObj = {}) {
    const { message, paymentTxid, claimTxid, cid, filename, cause } = inObj
    const err = new Error(
      `${message} — the BCH payment (${paymentTxid}) and Pin Claim TX (${claimTxid}) were ` +
      `already broadcast for CID ${cid} (${filename}). Do NOT re-pay: re-submit the claim ` +
      'to POST /ipfs/pin-claim once the claim TX confirms.'
    )
    err.paymentTxid = paymentTxid
    err.claimTxid = claimTxid
    err.cid = cid
    err.filename = filename
    if (cause) err.cause = cause
    return err
  }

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
      throw new Error('No fetch implementation available for BchPinPaymentProvider. Use Node 18+ or inject config.fetch.')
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

module.exports = BchPinPaymentProvider
module.exports.DEFAULT_PIN_URL_BCH = DEFAULT_PIN_URL_BCH
module.exports.DEFAULT_STAGE_URL = DEFAULT_STAGE_URL
module.exports.MIN_PAYMENT_SATS = MIN_PAYMENT_SATS
module.exports.CLAIM_LOKAD = CLAIM_LOKAD
module.exports.requiredSatsBCH = requiredSatsBCH
module.exports.claimTxFee = claimTxFee
module.exports.buildClaimScript = buildClaimScript
