/*
  High-level PSF message orchestrator (phase ②a).

  One interface that composes the three layers of the messaging stack:

  - Transport: an E2EE message event published to a Nostr relay. Encryption
    reuses bch-encrypt-lib (the established ECIES crypto: recipient BCH
    pubkey -> AES-256-CBC + HMAC-SHA256). Relay publish/read reuses bch-nostr
    through the default RelayClient (or an injected relayClient).
  - Notification / receipt: an optional BCH signal transaction (~1,000 sats)
    carrying an OP_RETURN signal (see lib/signal-encoding.js) plus a minimal
    dust output to the recipient, so the transaction shows up in the
    recipient's address history: the chain is the inbox bell and the receipt.
  - Payload: attachments are encrypted first (same E2EE crypto) and then
    pinned via an injected pinClient (PSFFPP). The CID, name and size of each
    attachment ride INSIDE the encrypted Nostr payload.

  The library holds NO keys and NO pin credentials:
  - BCH/Nostr signing and decryption keys come from the injected
    minimal-slp-wallet instance (same contract as the rest of this library).
  - Pinning credentials live in the injected pinClient.

  Public API:

    send({ recipientAddr, text, attachments, signal })
      -> { eventId, signalTxid?, pinCids }

    read({ addr, since })
      -> [{ eventId, text, attachments: [{ cid, name, size }], signalTxid?, verified }]

  Injected interfaces:

    pinClient: {
      pin(buffer, name) -> { cid, size }   // required for attachments
      download(cid) -> Buffer              // optional, for attachment retrieval
    }

    relayClient: {
      publish({ wif, msg, kind, tags }) -> eventId (64-char hex)
      getEvent({ eventId }) -> { id, content }
      listEvents({ pubkey, since, limit })? -> [{ id, content, created_at }]
    }
    Defaults to lib/relay-client.js (bch-nostr + nostr RelayPool).

    encryptLib: instance of bch-encrypt-lib. Defaults to a new instance built
    from wallet.bchjs.

  send() details:
  - text is limited to MAX_TEXT_BYTES of UTF-8 so the encrypted event stays
    under the common 64 KB relay event size limit. Larger content (and binary
    content) belongs in attachments.
  - attachments support two forms, and the two forms may be mixed in one call:
      * { name, buffer }: buffer is a Buffer/Uint8Array/string. Each buffered
        attachment is encrypted, then pinned (pinClient.pin). Buffered
        attachments require an injected pinClient; send() throws otherwise.
      * { cid, name, size? }: a PRE-PINNED attachment. The caller has already
        encrypted AND pinned the ciphertext themselves (e.g. it was encrypted
        and paid for earlier and its claim is pending confirmation, so a retry
        of send() references the same CID with zero additional payment). The
        CID is embedded as-is in the encrypted payload WITHOUT calling
        pinClient.pin, and is returned in pinCids like any other attachment.
    An attachment entry must provide EITHER buffer OR cid, never both and
    never neither; send() throws a clear validation error otherwise.
  - signal: boolean (default false). When true, a signal tx is built and
    broadcast after the Nostr publish, and its txid is returned as signalTxid.

  read() details:
  - addr is the recipient address; the injected wallet must control it (read
    decrypts with the wallet's private key).
  - since: optional unix timestamp (seconds) cursor.
  - discovery merges two sources: (1) a chain scan of signal transactions for
    addr (deterministic inbox bell), and (2) a relay query for events tagged
    with the recipient's Nostr pubkey (`#p` tag). Messages without a signal
    transaction are returned with verified: false.
  - verified is a light verification only: a signal transaction was found in
    addr's history whose OP_RETURN decodes to the same event ID and address
    hash, and which pays an output to addr. No attachment is downloaded by
    default; use decryptAttachment() with an injected pinClient.download().
  - Messages that cannot be decrypted by the injected wallet (other people's
    relay events, malformed payloads) are skipped.
*/

'use strict'

const EncryptLib = require('bch-encrypt-lib')

const MemoLib = require('./memo')
const SignalEncoding = require('./signal-encoding')
const RelayClient = require('./relay-client')
const PqCrypto = require('./pq-crypto')

const DEFAULT_RELAY_WS = RelayClient.DEFAULT_RELAY_WS

// Practical UTF-8 text limit. The encrypted payload is ~2x the plaintext size
// in hex, so 16 KB keeps the Nostr event comfortably under the common 64 KB
// relay event limit. Larger content belongs in attachments.
const MAX_TEXT_BYTES = 16 * 1024

// Dust output to the recipient address in a signal transaction. Mirrors the
// dust output used by the existing PS001 signal builders (bch-nostr signal.js
// and memo.writeMsgSignal*).
const SIGNAL_DUST_SAT = 550

// Attachment payload version.
const PAYLOAD_VERSION = 1

// Convert a BCH public key (hex) into the x-only secp256k1 public key used by
// Nostr. Both chains use secp256k1 keys, so the Nostr pubkey is simply the
// x-coordinate of the BCH public key.
function pubKeyToNostrPubKey (pubKeyHex) {
  if (typeof pubKeyHex !== 'string') {
    throw new Error('A BCH public key hex string is required to derive the Nostr pubkey.')
  }

  const hex = pubKeyHex.toLowerCase()

  // Compressed public key: 02/03 + 32-byte x coordinate.
  if (hex.length === 66 && (hex.startsWith('02') || hex.startsWith('03'))) {
    return hex.slice(2)
  }

  // Uncompressed public key: 04 + 32-byte x + 32-byte y.
  if (hex.length === 130 && hex.startsWith('04')) {
    return hex.slice(2, 66)
  }

  throw new Error('Invalid BCH public key format. Expected a compressed (02/03) or uncompressed (04) hex public key.')
}

class MsgOrchestrator {
  constructor (config = {}) {
    if (!config.wallet) {
      throw new Error(
        'Instance of minimal-slp-wallet must be passed in the config object when instantiating MsgOrchestrator.'
      )
    }

    this.wallet = config.wallet

    // Optional. Required when sending attachments.
    this.pinClient = config.pinClient

    // Optional. Defaults to the bch-nostr / nostr RelayPool adapter.
    this.relayClient = config.relayClient || new RelayClient({
      relayWs: config.relayWs || DEFAULT_RELAY_WS,
      timeoutMs: config.relayTimeoutMs
    })

    // Optional. Defaults to a bch-encrypt-lib instance built from wallet.bchjs.
    this.encryptLib = config.encryptLib

    // Optional, opt-in post-quantum hybrid encryption (phase ②e).
    // Contract: { getPqPubkeyFor: async (recipientCashAddr) => ekUint8Array | null }
    // When absent or when it returns null, send() keeps the exact v1 ECIES path.
    this.pq = config.pq || null

    // Signal transaction tuning. The dust output and miner fee mirror the
    // existing PS001 signal tx path (minimal-slp-wallet opReturn.createTransaction).
    this.signalDustSat = config.signalDustSat || SIGNAL_DUST_SAT
    this.signalSatsPerByte = config.signalSatsPerByte || 1.0

    // Lazily instantiated in read().
    this._memo = null

    this.send = this.send.bind(this)
    this.read = this.read.bind(this)
    this.buildSignalTx = this.buildSignalTx.bind(this)
    this.sendSignalTx = this.sendSignalTx.bind(this)
    this.decryptAttachment = this.decryptAttachment.bind(this)
  }

  // Primary orchestration function.
  // send({ recipientAddr, text, attachments, signal })
  //   -> { eventId, signalTxid?, pinCids }
  async send (inObj = {}) {
    const {
      recipientAddr,
      text = '',
      attachments = [],
      signal = false
    } = inObj

    // Input validation.
    this._validateAddress(recipientAddr)

    if (typeof text !== 'string') {
      throw new Error('text must be a string.')
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
      throw new Error(`text exceeds the ${MAX_TEXT_BYTES}-byte practical limit for a Nostr message. Put larger content in an attachment.`)
    }

    if (!Array.isArray(attachments)) {
      throw new Error('attachments must be an array of { name, buffer } or { cid, name, size? } objects.')
    }

    if (typeof signal !== 'boolean') {
      throw new Error('signal must be a boolean.')
    }

    if (attachments.length > 0) {
      let needsPinning = false
      for (let i = 0; i < attachments.length; i++) {
        const form = this._validateAttachment(attachments[i], i)
        if (form === 'buffer') needsPinning = true
      }
      // Only buffered attachments are encrypted+pinned here. Pre-pinned
      // attachments already have a CID and need no pinClient.
      if (needsPinning && (!this.pinClient || typeof this.pinClient.pin !== 'function')) {
        throw new Error('attachments require an injected pinClient with a pin(buffer, name) method.')
      }
    }

    // Look up the recipient's public key on chain. Encryption needs it.
    const pubKey = await this.wallet.getPubKey(recipientAddr)
    if (!pubKey || typeof pubKey !== 'string') {
      throw new Error(`Could not retrieve the public key for ${recipientAddr}. The recipient address must have at least one confirmed transaction on chain before it can receive an encrypted message.`)
    }
    const recipientNostrPubKey = pubKeyToNostrPubKey(pubKey)

    // Opt-in hybrid PQ encryption: only when a pq provider is injected AND it
    // returns an ML-KEM-768 encapsulation key for this recipient. Otherwise the
    // legacy v1 ECIES path is used byte-for-byte as before.
    const recipientPqEk = await this._getRecipientPqEk(recipientAddr)
    const useHybrid = Boolean(recipientPqEk)

    let senderPqEkB64
    if (useHybrid) {
      const senderKeypair = await PqCrypto.getPqKeypair(this.wallet)
      senderPqEkB64 = Buffer.from(senderKeypair.ek).toString('base64')
    }

    // Encrypt-then-pin buffered attachments, or embed pre-pinned CIDs as-is.
    // Record each CID + name + size for the encrypted payload, preserving
    // attachment order in both attachmentMeta and pinCids.
    const pinCids = []
    const attachmentMeta = []
    for (let i = 0; i < attachments.length; i++) {
      const attachment = attachments[i]
      const name = attachment.name

      // Pre-pinned attachment: ciphertext was pinned by the caller. Embed the
      // CID without calling pinClient.pin() (no new pin, no new payment).
      if (this._isPrePinnedAttachment(attachment)) {
        pinCids.push(attachment.cid)
        attachmentMeta.push({
          cid: attachment.cid,
          name,
          size: typeof attachment.size === 'number' ? attachment.size : null
        })
        continue
      }

      const plainBuf = this._toBuffer(attachment.buffer)

      let encryptedHex
      if (useHybrid) {
        encryptedHex = PqCrypto.encryptHybrid({
          recipientEcPubKey: pubKey,
          recipientPqEk,
          plaintext: plainBuf
        })
      } else {
        encryptedHex = await this._encryptHex(pubKey, plainBuf.toString('hex'))
      }
      const encryptedBuf = Buffer.from(encryptedHex, 'hex')

      const pinResult = await this.pinClient.pin(encryptedBuf, name)
      if (!pinResult || typeof pinResult.cid !== 'string' || !pinResult.cid) {
        throw new Error(`pinClient.pin() did not return a CID for attachment "${name}".`)
      }

      pinCids.push(pinResult.cid)
      attachmentMeta.push({
        cid: pinResult.cid,
        name,
        size: plainBuf.length
      })
    }

    // Build and encrypt the message payload. Attachment CIDs ride inside it.
    const payload = {
      v: PAYLOAD_VERSION,
      text,
      attachments: attachmentMeta
    }
    if (useHybrid) {
      // Embedded inside the encrypted payload only. Older readers ignore the
      // unknown field; hybrid-aware readers can use it when replying.
      payload.senderPqEk = senderPqEkB64
    }
    const payloadBuf = Buffer.from(JSON.stringify(payload), 'utf8')
    let encryptedStr
    if (useHybrid) {
      encryptedStr = PqCrypto.encryptHybrid({
        recipientEcPubKey: pubKey,
        recipientPqEk,
        plaintext: payloadBuf
      })
    } else {
      const payloadHex = payloadBuf.toString('hex')
      encryptedStr = await this._encryptHex(pubKey, payloadHex)
    }

    // Publish to the Nostr relay. Sign with the wallet's key (same derivation
    // as psf-msg-wallet's msg-nostr-send).
    const wif = this.wallet.walletInfo && this.wallet.walletInfo.privateKey
    if (!wif || typeof wif !== 'string') {
      throw new Error('wallet.walletInfo.privateKey (WIF) is required to sign the Nostr event.')
    }

    const tags = [['p', recipientNostrPubKey]]
    const publishObj = {
      wif,
      msg: encryptedStr,
      kind: 1,
      tags
    }
    const eventId = SignalEncoding.validateEventId(await this.relayClient.publish(publishObj))

    const result = { eventId, pinCids }

    // Optionally broadcast the on-chain signal transaction.
    if (signal) {
      try {
        const signalResult = await this.sendSignalTx({
          recipientAddr,
          eventId,
          hasAttachments: attachmentMeta.length > 0
        })
        result.signalTxid = signalResult.txid
      } catch (err) {
        // The message is already published to the relay. Surface the event ID
        // (and pinned CIDs) so callers can still tell the recipient to read it.
        const signalErr = new Error(`Message was published to Nostr (event ${eventId}) but the signal transaction failed: ${err.message}`)
        signalErr.eventId = eventId
        signalErr.pinCids = pinCids
        throw signalErr
      }
    }

    return result
  }

  // Read and decrypt messages addressed to `addr`.
  // read({ addr, since }) -> [{ eventId, text, attachments, signalTxid?, verified }]
  async read (inObj = {}) {
    const { addr, since } = inObj

    // Input validation.
    this._validateAddress(addr)

    if (since !== undefined && since !== null) {
      if (typeof since !== 'number' || !Number.isFinite(since) || since < 0) {
        throw new Error('since must be a unix timestamp in seconds.')
      }
    }

    const addrHashHex = this._addrHashHex(addr)
    this._assertWalletControlsAddress(addr, addrHashHex)

    // The recipient's Nostr pubkey is used to query the relay for `#p` tagged
    // events. Prefer the wallet's own public key (no network call), fall back
    // to a chain lookup.
    let ownPubKey = this.wallet.walletInfo && this.wallet.walletInfo.publicKey
    if (!ownPubKey) ownPubKey = await this.wallet.getPubKey(addr)
    if (!ownPubKey) {
      throw new Error(`Could not determine the public key for ${addr}.`)
    }
    const nostrPubKey = pubKeyToNostrPubKey(ownPubKey)

    // 1) Chain scan for signal transactions. This is the deterministic inbox bell.
    const signalMap = await this._scanSignalTxs({ addr, addrHashHex, since })

    // 2) Relay query for events tagged with the recipient's Nostr pubkey.
    let relayEvents = []
    if (typeof this.relayClient.listEvents === 'function') {
      try {
        const listObj = { pubkey: nostrPubKey, limit: 50 }
        if (typeof since === 'number') listObj.since = since
        relayEvents = await this.relayClient.listEvents(listObj)
      } catch (err) {
        // The relay list is best-effort; the chain scan above still provides
        // every message that has a signal transaction.
        relayEvents = []
      }
    }
    if (!Array.isArray(relayEvents)) relayEvents = []

    // 3) Merge relay events with event IDs discovered on chain.
    const eventsById = new Map()
    for (let i = 0; i < relayEvents.length; i++) {
      const ev = relayEvents[i]
      if (!ev || typeof ev.id !== 'string' || typeof ev.content !== 'string') continue
      if (typeof since === 'number' && typeof ev.created_at === 'number' && ev.created_at < since) continue
      eventsById.set(ev.id, ev)
    }

    if (typeof this.relayClient.getEvent === 'function') {
      for (const eventId of signalMap.keys()) {
        if (eventsById.has(eventId)) continue
        try {
          const ev = await this.relayClient.getEvent({ eventId })
          if (ev && typeof ev.content === 'string') {
            eventsById.set(eventId, {
              id: eventId,
              content: ev.content,
              created_at: ev.created_at
            })
          }
        } catch (err) {
          // Event could not be fetched from the relay; skip it.
        }
      }
    }

    // 4) Decrypt each event and assemble the result.
    const messages = []
    for (const [eventId, ev] of eventsById) {
      let payload
      try {
        const payloadHex = await this._decryptHex(ev.content)
        payload = JSON.parse(Buffer.from(payloadHex, 'hex').toString('utf8'))
      } catch (err) {
        // Not encrypted for this wallet, or a malformed payload. Skip it.
        continue
      }

      if (!payload || typeof payload !== 'object') continue

      const attachments = []
      if (Array.isArray(payload.attachments)) {
        for (let i = 0; i < payload.attachments.length; i++) {
          const a = payload.attachments[i]
          if (!a || typeof a.cid !== 'string' || typeof a.name !== 'string') continue
          attachments.push({
            cid: a.cid,
            name: a.name,
            size: typeof a.size === 'number' ? a.size : null
          })
        }
      }

      const signalRecord = signalMap.get(eventId)

      const message = {
        eventId,
        text: typeof payload.text === 'string' ? payload.text : '',
        attachments,
        signalTxid: signalRecord ? signalRecord.txid : undefined,
        verified: Boolean(signalRecord && signalRecord.verified)
      }

      if (signalRecord && signalRecord.sender) message.sender = signalRecord.sender
      if (typeof payload.senderPqEk === 'string') message.senderPqEk = payload.senderPqEk
      if (typeof ev.created_at === 'number') message.created_at = ev.created_at

      messages.push(message)
    }

    // Chronological order (oldest first). Events without a timestamp sort first.
    messages.sort((a, b) => (a.created_at || 0) - (b.created_at || 0))

    return messages
  }

  // Build (but do not broadcast) the signal transaction for a message.
  // Returns { hex, txid, flags, signalData }.
  // The transaction has:
  // - an OP_RETURN output carrying the v1 signal (lib/signal-encoding.js)
  // - a minimal dust output to the recipient address (chain-as-inbox-bell)
  // It is built with the stack's existing OP_RETURN builder
  // (minimal-slp-wallet opReturn.createTransaction), the same builder used by
  // memo.writeMsgSignalNostr() and bch-nostr's signal.sendMsgSignal().
  async buildSignalTx (inObj = {}) {
    const { recipientAddr, eventId, hasAttachments = false } = inObj

    this._validateAddress(recipientAddr)
    const eventIdHex = SignalEncoding.validateEventId(eventId)
    const addrHash = this._addrHashHex(recipientAddr)

    let flags = SignalEncoding.FLAG_SIGNAL_REQUESTED
    if (hasAttachments) flags |= SignalEncoding.FLAG_HAS_ATTACHMENTS

    const encoded = SignalEncoding.encodeSignal({
      addrHash,
      eventId: eventIdHex,
      flags
    })

    // Refresh the UTXO set before building, mirroring bch-nostr's
    // signal.sendMsgSignal() flow.
    if (typeof this.wallet.getUtxos === 'function') {
      await this.wallet.getUtxos()
    }

    const utxos = this.wallet.utxos &&
      this.wallet.utxos.utxoStore &&
      this.wallet.utxos.utxoStore.bchUtxos
    if (!utxos || !utxos.length) {
      throw new Error('The wallet has no BCH UTXOs available to pay for the signal transaction.')
    }

    const outputs = [{
      address: recipientAddr,
      amountSat: this.signalDustSat
    }]

    const { hex, txid } = await this.wallet.opReturn.createTransaction(
      this.wallet.walletInfo,
      utxos,
      encoded.payload,
      encoded.prefix,
      outputs,
      this.signalSatsPerByte
    )

    return {
      hex,
      txid,
      flags,
      signalData: encoded.data
    }
  }

  // Build and broadcast the signal transaction. Returns { txid, hex, flags }.
  async sendSignalTx (inObj = {}) {
    const built = await this.buildSignalTx(inObj)

    const txid = await this.wallet.ar.sendTx(built.hex)
    if (!txid || typeof txid !== 'string') {
      throw new Error('Broadcasting the signal transaction did not return a transaction ID.')
    }

    return {
      txid,
      hex: built.hex,
      flags: built.flags
    }
  }

  // Download (via pinClient.download) and decrypt an attachment returned by
  // read(). Attachments are encrypted with the same E2EE crypto as the message
  // body, so only the recipient wallet can decrypt them.
  async decryptAttachment (inObj = {}) {
    const { attachment, pinClient = this.pinClient } = inObj

    if (!attachment || typeof attachment.cid !== 'string') {
      throw new Error('attachment with a cid property is required.')
    }
    if (!pinClient || typeof pinClient.download !== 'function') {
      throw new Error('An injected pinClient with a download(cid) method is required to retrieve attachments.')
    }

    const downloaded = await pinClient.download(attachment.cid)
    if (!Buffer.isBuffer(downloaded) && !(downloaded instanceof Uint8Array)) {
      throw new Error(`pinClient.download() did not return a Buffer for CID ${attachment.cid}.`)
    }

    const encryptedHex = Buffer.from(downloaded).toString('hex')
    const decryptedHex = await this._decryptHex(encryptedHex)

    return Buffer.from(decryptedHex, 'hex')
  }

  // ---- Internal helpers ---------------------------------------------------

  // Return (lazily instantiate) the bch-encrypt-lib instance.
  _getEncryptLib () {
    if (this.encryptLib) return this.encryptLib
    if (!this.wallet.bchjs) {
      throw new Error('wallet.bchjs is required to instantiate the encryption library.')
    }
    this.encryptLib = new EncryptLib({ bchjs: this.wallet.bchjs })
    return this.encryptLib
  }

  // Encrypt a hex string with the recipient's BCH public key.
  async _encryptHex (pubKeyHex, hexData) {
    const encryptLib = this._getEncryptLib()
    return encryptLib.encryption.encryptFile(pubKeyHex, hexData)
  }

  // Decrypt an encrypted hex string with the wallet's WIF private key.
  // Hybrid v2 payloads use the wallet's mnemonic-derived PQ keypair; legacy v1
  // payloads delegate to the existing bch-encrypt-lib decryptFile path.
  async _decryptHex (encryptedHex) {
    if (typeof encryptedHex !== 'string' || !encryptedHex) {
      throw new Error('An encrypted hex string is required.')
    }
    const wif = this.wallet.walletInfo && this.wallet.walletInfo.privateKey
    if (!wif || typeof wif !== 'string') {
      throw new Error('wallet.walletInfo.privateKey (WIF) is required to decrypt messages.')
    }

    let recipientPqDk
    if (PqCrypto.isHybridPayload(encryptedHex)) {
      const keypair = await PqCrypto.getPqKeypair(this.wallet)
      recipientPqDk = keypair.dk
    }

    const encryptLib = this._getEncryptLib()
    return PqCrypto.decryptAny({
      payloadHex: encryptedHex,
      privKey: wif,
      recipientPqDk,
      encryptLib
    })
  }

  // Resolve the recipient's opt-in ML-KEM-768 encapsulation key, or null when
  // hybrid encryption is not configured/enabled for this recipient.
  async _getRecipientPqEk (recipientAddr) {
    if (!this.pq || typeof this.pq.getPqPubkeyFor !== 'function') return null

    const raw = await this.pq.getPqPubkeyFor(recipientAddr)
    if (raw === null || raw === undefined) return null

    let ek
    if (raw instanceof Uint8Array) {
      ek = raw
    } else if (typeof raw === 'string') {
      ek = Buffer.from(raw, 'base64')
    } else {
      throw new Error('pq.getPqPubkeyFor() must return a Uint8Array/Buffer or null.')
    }

    if (ek.length !== PqCrypto.MLKEM_EK_BYTES) {
      throw new Error(`pq.getPqPubkeyFor() returned a ${ek.length}-byte key; expected ${PqCrypto.MLKEM_EK_BYTES} bytes (ML-KEM-768 encapsulation key).`)
    }

    return new Uint8Array(ek)
  }

  // Compute the 20-byte HASH160 of an address as a hex string. Format
  // independent across cashaddr and legacy encodings.
  _addrHashHex (addr) {
    const bchjs = this.wallet.bchjs
    if (!bchjs || !bchjs.Address || typeof bchjs.Address.toHash160 !== 'function') {
      throw new Error('wallet.bchjs.Address is required to derive the address hash.')
    }

    let hash160
    try {
      hash160 = bchjs.Address.toHash160(addr)
    } catch (err) {
      throw new Error(`Invalid BCH address: ${addr}`)
    }

    if (typeof hash160 !== 'string' || !/^[0-9a-f]{40}$/i.test(hash160)) {
      throw new Error(`Could not derive a 20-byte address hash from ${addr}.`)
    }
    return hash160.toLowerCase()
  }

  // Validate that a string is a usable BCH address (cashaddr or legacy).
  _validateAddress (addr) {
    if (typeof addr !== 'string' || !addr) {
      throw new Error('A BCH address string is required.')
    }
    // toHash160() throws on unsupported address formats.
    this._addrHashHex(addr)
    return true
  }

  // For read(): the injected wallet must control the address, otherwise
  // decryption can never succeed.
  _assertWalletControlsAddress (addr, addrHashHex) {
    const info = this.wallet.walletInfo
    if (!info) return
    const walletAddr = info.cashAddress || info.address || info.legacyAddress
    if (!walletAddr) return

    let walletHashHex
    try {
      walletHashHex = this._addrHashHex(walletAddr)
    } catch (err) {
      return
    }

    if (walletHashHex !== addrHashHex) {
      throw new Error(`The injected wallet does not control address ${addr}. read() decrypts with the wallet's private key and requires the matching wallet.`)
    }
  }

  // Does this attachment use the pre-pinned { cid, name, size? } form?
  _isPrePinnedAttachment (attachment) {
    const hasBuffer = attachment.buffer !== undefined && attachment.buffer !== null
    const hasCid = attachment.cid !== undefined && attachment.cid !== null
    return hasCid && !hasBuffer
  }

  // Validate a single attachment input object. Accepts either the buffered
  // { name, buffer } form or the pre-pinned { cid, name, size? } form.
  // Returns 'buffer' or 'prepinned'.
  _validateAttachment (attachment, index) {
    if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) {
      throw new Error(`attachments[${index}] must be an object with either name+buffer or cid+name properties.`)
    }
    if (typeof attachment.name !== 'string' || !attachment.name) {
      throw new Error(`attachments[${index}].name must be a non-empty string.`)
    }

    const hasBuffer = attachment.buffer !== undefined && attachment.buffer !== null
    const hasCid = attachment.cid !== undefined && attachment.cid !== null

    if (hasBuffer && hasCid) {
      throw new Error(`attachments[${index}] ("${attachment.name}") must have either buffer or cid, not both.`)
    }
    if (!hasBuffer && !hasCid) {
      throw new Error(`attachments[${index}] ("${attachment.name}") must have either buffer or cid.`)
    }

    if (hasCid) {
      if (typeof attachment.cid !== 'string' || !attachment.cid) {
        throw new Error(`attachments[${index}].cid must be a non-empty string.`)
      }
      return 'prepinned'
    }

    const buf = this._toBuffer(attachment.buffer)
    if (!buf.length) {
      throw new Error(`attachments[${index}] ("${attachment.name}") is empty.`)
    }
    return 'buffer'
  }

  // Coerce an attachment buffer input to a Buffer.
  _toBuffer (input) {
    if (Buffer.isBuffer(input)) return input
    if (input instanceof Uint8Array) return Buffer.from(input)
    if (typeof input === 'string') return Buffer.from(input, 'utf8')
    throw new Error('attachment buffer must be a Buffer, Uint8Array, or string.')
  }

  // Scan the transaction history of `addr` for v1 signal transactions.
  // Returns a Map: eventId -> { txid, sender, time, flags, verified }.
  async _scanSignalTxs (inObj = {}) {
    const { addr, addrHashHex, since } = inObj

    if (!this._memo) this._memo = new MemoLib({ wallet: this.wallet })

    // Mirrors memo.js: this scans at most MAX_TXIDS (40) of the most recent
    // transactions for the address, in chunks of 20.
    const txData = await this._memo.getTransactions(addr)
    const signalMap = new Map()

    for (let i = 0; i < txData.length; i++) {
      const tx = txData[i]
      if (!tx || !Array.isArray(tx.vout)) continue

      let signal = null
      let paysRecipient = false

      for (let j = 0; j < tx.vout.length; j++) {
        const spk = tx.vout[j] && tx.vout[j].scriptPubKey
        if (!spk) continue

        const decoded = SignalEncoding.decodeSignalScript(spk)
        if (decoded && !signal) signal = decoded

        if (this._outputPaysToAddr(spk, addrHashHex)) paysRecipient = true
      }

      if (!signal) continue

      // The signal must be addressed to this recipient.
      if (signal.addrHashHex !== addrHashHex) continue

      const time = tx.time || tx.blocktime
      if (typeof since === 'number' && typeof time === 'number' && time < since) continue

      const txid = tx.txid || tx.hash

      signalMap.set(signal.eventId, {
        txid,
        sender: tx.vin && tx.vin[0] && tx.vin[0].address,
        time,
        flags: signal.flags,
        hasAttachments: signal.hasAttachments,
        signalRequested: signal.signalRequested,
        // Light verification: OP_RETURN decoded to this event ID and address
        // hash, and the transaction pays an output to the recipient.
        verified: Boolean(txid && paysRecipient)
      })
    }

    return signalMap
  }

  // Does this scriptPubKey pay to the address with the given HASH160?
  _outputPaysToAddr (spk, addrHashHex) {
    if (Array.isArray(spk.addresses) && spk.addresses.length) {
      for (let i = 0; i < spk.addresses.length; i++) {
        try {
          if (this._addrHashHex(spk.addresses[i]) === addrHashHex) return true
        } catch (err) {
          // Ignore unparseable addresses.
        }
      }
      return false
    }

    const hex = typeof spk.hex === 'string' ? spk.hex.toLowerCase() : null
    if (!hex) return false

    // P2PKH: OP_DUP OP_HASH160 <20 bytes> OP_EQUALVERIFY OP_CHECKSIG
    if (hex.startsWith('76a914') && hex.endsWith('88ac') && hex.length === 50) {
      return hex.slice(6, 46) === addrHashHex
    }
    // P2SH: OP_HASH160 <20 bytes> OP_EQUAL
    if (hex.startsWith('a914') && hex.endsWith('87') && hex.length === 46) {
      return hex.slice(4, 44) === addrHashHex
    }

    return false
  }
}

module.exports = MsgOrchestrator
module.exports.MAX_TEXT_BYTES = MAX_TEXT_BYTES
module.exports.SIGNAL_DUST_SAT = SIGNAL_DUST_SAT
module.exports.pubKeyToNostrPubKey = pubKeyToNostrPubKey
