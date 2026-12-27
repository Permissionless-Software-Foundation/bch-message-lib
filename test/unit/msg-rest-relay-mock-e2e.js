/*
  Mocked integration tests: the ②a MsgOrchestrator send()/read() flow driven
  THROUGH the ②c-b RestRelayClient adapter, with a fake bch-message-service
  behind the injected fetch.

  Proves the REST adapter plugs into the orchestrator's injectable relayClient
  interface (publish({ wif, msg, kind, tags }), getEvent({ eventId }),
  listEvents({ pubkey, since, limit })) and that the service's shape
  validation / 404 / 503 semantics compose with the orchestrator:

  - a real minimal-slp-wallet instance builds and signs real signal txs
    (offline),
  - the fake service validates Nostr event shape like bch-message-service does
    (400 on malformed events) and serves POST /nostr/event, GET /nostr/event/:id
    and GET /nostr/events/:pubkey?since&limit,
  - signing of the Nostr event is done by an injected deterministic signEvent()
    so no bch-nostr install or network is needed,
  - the pinClient is the existing MockPinClient (in-memory).
*/

// npm libraries
const chai = require('chai')
const assert = chai.assert
const sinon = require('sinon')
const crypto = require('crypto')
const BchWallet = require('minimal-slp-wallet')

// Local libraries
const { MockPinClient, parseTxOutputs, makeTxDataFromHex } = require('./mocks/msg-mocks')
const RestRelayClient = require('../../lib/rest-relay-client')

// Unit under test
const MsgOrchestrator = require('../../lib/msg-orchestrator')

const SENDER_WIF = 'L2rVamh4TxbTaTZ7oX9pJyNNS2E9ZbkbKs8rjNxZGuq57J2caxY2'
const RECIP_WIF = 'KwTZ3nCkprAVfhv9ixsFJw3sExcWdjKFuUaFdJsfUFbeGsZdBGnP'

const MOCK_UTXOS = [{
  tx_hash: 'a'.repeat(64),
  tx_pos: 0,
  value: 100000,
  height: 850000
}]

const SERVICE_URL = 'https://msg-service.example'

const HEX64_RE = /^[0-9a-fA-F]{64}$/
const HEX128_RE = /^[0-9a-fA-F]{128}$/

function makeResponse (status, body) {
  const text = body === undefined ? '' : JSON.stringify(body)
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {},
    text: async () => text,
    json: async () => body
  }
}

// Validate a Nostr event shape the way bch-message-service does (README:
// POST /nostr/event shape validation). Returns an error string or null.
function validateNostrEvent (event) {
  if (!event || typeof event !== 'object') return 'event object is required'
  const required = ['id', 'pubkey', 'sig', 'content']
  for (let i = 0; i < required.length; i++) {
    if (typeof event[required[i]] !== 'string') return `missing or non-string field: ${required[i]}`
  }
  if (!HEX64_RE.test(event.id)) return 'id must be 64-char hex'
  if (!HEX64_RE.test(event.pubkey)) return 'pubkey must be 64-char hex'
  if (!HEX128_RE.test(event.sig)) return 'sig must be 128-char hex'
  if (typeof event.created_at !== 'number' || !Number.isInteger(event.created_at) || event.created_at < 0) return 'created_at must be a non-negative integer'
  if (typeof event.kind !== 'number' || !Number.isInteger(event.kind) || event.kind < 0) return 'kind must be a non-negative integer'
  if (event.tags !== undefined) {
    if (!Array.isArray(event.tags)) return 'tags must be an array'
    for (let i = 0; i < event.tags.length; i++) {
      const tag = event.tags[i]
      if (!Array.isArray(tag) || !tag.every(t => typeof t === 'string')) return 'tags must be an array of arrays of strings'
    }
  }
  return null
}

// In-memory fake of the bch-message-service Nostr REST endpoints. Injected as
// the RestRelayClient's fetch, so the adapter's real HTTP mapping is exercised.
class MockMessageService {
  constructor () {
    this.events = new Map()
    this.calls = []
    this.relayDown = false
    this.fetchImpl = this.fetchImpl.bind(this)
  }

  async fetchImpl (url, init = {}) {
    const method = init.method || 'GET'
    const parsed = new URL(url)
    this.calls.push({ method, path: parsed.pathname, search: parsed.search, url })

    if (this.relayDown) {
      return makeResponse(503, {
        success: false,
        error: 'NOSTR_RELAY_WS is not configured',
        code: 'NOSTR_RELAY_WS_UNSET'
      })
    }

    // POST /nostr/event
    if (parsed.pathname === '/nostr/event' && method === 'POST') {
      let body
      try {
        body = JSON.parse(init.body)
      } catch (err) {
        return makeResponse(400, { success: false, error: 'Invalid nostr event: body is not JSON' })
      }
      const event = body && body.event
      const invalid = validateNostrEvent(event)
      if (invalid) {
        return makeResponse(400, { success: false, error: `Invalid nostr event: ${invalid}` })
      }
      this.events.set(event.id, event)
      return makeResponse(200, { published: true })
    }

    // GET /nostr/event/:id
    const singleMatch = parsed.pathname.match(/^\/nostr\/event\/([^/]+)$/)
    if (singleMatch && method === 'GET') {
      const id = decodeURIComponent(singleMatch[1])
      if (!HEX64_RE.test(id)) {
        return makeResponse(400, { success: false, error: 'Invalid event id' })
      }
      const event = this.events.get(id.toLowerCase())
      if (!event) {
        return makeResponse(404, { success: false, error: 'Not found' })
      }
      return makeResponse(200, event)
    }

    // GET /nostr/events/:pubkey?since&limit
    const listMatch = parsed.pathname.match(/^\/nostr\/events\/([^/]+)$/)
    if (listMatch && method === 'GET') {
      const pubkey = decodeURIComponent(listMatch[1]).toLowerCase()
      if (!HEX64_RE.test(pubkey)) {
        return makeResponse(400, { success: false, error: 'Invalid pubkey' })
      }
      const sinceRaw = parsed.searchParams.get('since')
      const limitRaw = parsed.searchParams.get('limit')
      const since = sinceRaw === null ? null : Number(sinceRaw)
      const limit = limitRaw === null ? 50 : Math.min(Number(limitRaw), 500)

      const result = []
      for (const event of this.events.values()) {
        const tagged = Array.isArray(event.tags) &&
          event.tags.some(tag => tag[0] === 'p' && tag[1] === pubkey)
        if (!tagged) continue
        if (since !== null && event.created_at < since) continue
        result.push(event)
        if (result.length >= limit) break
      }
      return makeResponse(200, result)
    }

    return makeResponse(404, { success: false, error: 'Not found' })
  }
}

// Deterministic fake Nostr signer: produces a shape-valid signed event whose
// id is derived from the content/tags (so it is stable and 64-char hex).
function makeFakeSignEvent () {
  return async ({ msg, kind = 1, tags = [] }) => {
    const createdAt = Math.floor(Date.now() / 1000)
    const id = crypto
      .createHash('sha256')
      .update(`${msg}|${kind}|${JSON.stringify(tags)}|${createdAt}|${Math.random()}`)
      .digest('hex')
    return {
      id,
      pubkey: 'f'.repeat(64),
      created_at: createdAt,
      kind,
      tags,
      content: msg,
      sig: 'a'.repeat(128)
    }
  }
}

describe('#msg-orchestrator through RestRelayClient (mocked service)', () => {
  let sandbox, senderWallet, recipWallet, pinClient, service, broadcasts
  let senderRelay, recipRelay, senderUut, recipUut

  before(async () => {
    senderWallet = new BchWallet(SENDER_WIF, { noUpdate: true })
    await senderWallet.walletInfoPromise

    recipWallet = new BchWallet(RECIP_WIF, { noUpdate: true })
    await recipWallet.walletInfoPromise
  })

  beforeEach(() => {
    sandbox = sinon.createSandbox()
    broadcasts = []
    service = new MockMessageService()
    pinClient = new MockPinClient()

    // Sender wallet stubs: recipient pubkey lookup, UTXO refresh, broadcast capture.
    sandbox.stub(senderWallet, 'getPubKey').resolves(recipWallet.walletInfo.publicKey)
    sandbox.stub(senderWallet, 'getUtxos').callsFake(async () => {
      senderWallet.utxos.utxoStore = { bchUtxos: MOCK_UTXOS }
    })
    sandbox.stub(senderWallet.ar, 'sendTx').callsFake(async (hex) => {
      broadcasts.push(hex)
      return crypto.createHash('sha256').update(hex).digest('hex')
    })

    senderRelay = new RestRelayClient({
      baseUrl: SERVICE_URL,
      fetch: service.fetchImpl,
      signEvent: makeFakeSignEvent()
    })
    recipRelay = new RestRelayClient({
      baseUrl: SERVICE_URL,
      fetch: service.fetchImpl,
      signEvent: makeFakeSignEvent()
    })

    senderUut = new MsgOrchestrator({
      wallet: senderWallet,
      relayClient: senderRelay,
      pinClient
    })
    recipUut = new MsgOrchestrator({
      wallet: recipWallet,
      relayClient: recipRelay,
      pinClient
    })
  })

  afterEach(() => sandbox.restore())

  function stubEmptyChain () {
    sandbox.stub(recipWallet, 'getTransactions').resolves([])
    sandbox.stub(recipWallet, 'getTxData').resolves([])
  }

  function stubChain (txHexes) {
    const txData = txHexes.map((txHex, i) => {
      const txid = crypto.createHash('sha256').update(txHex).digest('hex')
      return makeTxDataFromHex({
        txHex,
        txid,
        sender: senderWallet.walletInfo.cashAddress,
        recipient: recipWallet.walletInfo.cashAddress,
        time: 1700000000 + (i * 100)
      })
    })

    sandbox.stub(recipWallet, 'getTransactions').resolves(
      txData.map(tx => ({ tx_hash: tx.txid }))
    )
    sandbox.stub(recipWallet, 'getTxData').resolves(txData)

    return txData
  }

  it('should send and read an E2EE text + attachment message through the REST adapter', async () => {
    stubEmptyChain()

    const plain = Buffer.from('attachment through the REST relay')
    const addr = recipWallet.walletInfo.cashAddress

    const sendResult = await senderUut.send({
      recipientAddr: addr,
      text: 'hello over REST',
      attachments: [{ name: 'rest.txt', buffer: plain }]
    })

    // The event was published via POST /nostr/event as a signed shape.
    assert.isTrue(HEX64_RE.test(sendResult.eventId))
    assert.equal(sendResult.pinCids.length, 1)
    assert.equal(service.events.size, 1)

    const stored = service.events.get(sendResult.eventId)
    assert.equal(validateNostrEvent(stored), null)
    assert.equal(
      stored.tags[0][1],
      MsgOrchestrator.pubKeyToNostrPubKey(recipWallet.walletInfo.publicKey)
    )
    assert.isTrue(service.calls.some(call =>
      call.method === 'POST' && call.path === '/nostr/event'
    ))

    const messages = await recipUut.read({ addr })

    assert.equal(messages.length, 1)
    const msg = messages[0]
    assert.equal(msg.eventId, sendResult.eventId)
    assert.equal(msg.text, 'hello over REST')
    assert.equal(msg.attachments.length, 1)
    assert.equal(msg.attachments[0].cid, sendResult.pinCids[0])
    assert.equal(msg.attachments[0].name, 'rest.txt')
    assert.equal(msg.attachments[0].size, plain.length)
    assert.equal(msg.verified, false)

    // listEvents() hit GET /nostr/events/:pubkey with the recipient pubkey + limit.
    const listCall = service.calls.find(call => call.path.startsWith('/nostr/events/'))
    assert.isObject(listCall)
    assert.equal(
      listCall.path,
      `/nostr/events/${MsgOrchestrator.pubKeyToNostrPubKey(recipWallet.walletInfo.publicKey)}`
    )
    assert.equal(listCall.search, '?limit=50')

    // Attachment retrieval still flows through the pinClient.
    const downloaded = await recipUut.decryptAttachment({ attachment: msg.attachments[0] })
    assert.isTrue(downloaded.equals(plain))
  })

  it('should read a signal-tx message via GET /nostr/event/:id when listEvents misses it', async () => {
    const addr = recipWallet.walletInfo.cashAddress

    const sendResult = await senderUut.send({
      recipientAddr: addr,
      text: 'signal delivered via REST getEvent',
      signal: true
    })

    assert.isString(sendResult.signalTxid)
    assert.equal(broadcasts.length, 1)
    assert.isObject(parseTxOutputs(broadcasts[0]).find(out => out.scriptHex.startsWith('6a')))

    // Chain history carries the real signal tx; pretend the relay #p list is
    // empty so the orchestrator has to fall back to getEvent(eventId).
    stubChain([broadcasts[0]])
    recipRelay.fetch = async (url, init) => {
      if (String(url).includes('/nostr/events/')) return makeResponse(200, [])
      return service.fetchImpl(url, init)
    }

    const messages = await recipUut.read({ addr })

    assert.equal(messages.length, 1)
    const msg = messages[0]
    assert.equal(msg.eventId, sendResult.eventId)
    assert.equal(msg.text, 'signal delivered via REST getEvent')
    assert.equal(msg.signalTxid, sendResult.signalTxid)
    assert.equal(msg.verified, true)

    const getCall = service.calls.find(call =>
      call.method === 'GET' && call.path === `/nostr/event/${sendResult.eventId}`
    )
    assert.isObject(getCall)
  })

  it('should surface a service 400 validation error through orchestrator send()', async () => {
    stubEmptyChain()

    // A malformed signed event (bad sig length) must be rejected by the fake
    // service with 400; RestRelayClient maps that to a validation error.
    senderRelay.signEvent = async ({ msg, tags }) => ({
      id: crypto.createHash('sha256').update(msg).digest('hex'),
      pubkey: 'f'.repeat(64),
      created_at: Math.floor(Date.now() / 1000),
      kind: 1,
      tags,
      content: msg,
      sig: 'too-short'
    })

    try {
      await senderUut.send({
        recipientAddr: recipWallet.walletInfo.cashAddress,
        text: 'will be rejected by the service'
      })
      assert.fail('Unexpected result')
    } catch (err) {
      assert.include(err.message, 'HTTP 400 validation error')
      assert.include(err.message, 'Invalid nostr event: sig must be 128-char hex')
      assert.equal(err.status, 400)
      assert.equal(err.code, 'VALIDATION_ERROR')
    }

    assert.equal(service.events.size, 0)
  })

  it('should degrade read() to an empty inbox when the service relay is 503', async () => {
    stubEmptyChain()
    service.relayDown = true

    const messages = await recipUut.read({ addr: recipWallet.walletInfo.cashAddress })
    assert.deepEqual(messages, [])
  })

  it('should return null from getEvent() on a 404 so the orchestrator skips unknown chain signals', async () => {
    const missingEventId = 'e'.repeat(64)
    assert.isNull(await recipRelay.getEvent({ eventId: missingEventId }))
  })
})
