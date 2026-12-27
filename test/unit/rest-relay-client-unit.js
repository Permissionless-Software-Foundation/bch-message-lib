/*
  Unit tests for the REST relay transport (lib/rest-relay-client.js).

  A fake fetch stands in for the bch-message-service REST API so these tests
  never touch the network.
*/

// npm libraries
const chai = require('chai')
const assert = chai.assert
const sinon = require('sinon')

// Unit under test
const RestRelayClient = require('../../lib/rest-relay-client')
const BchMessage = require('../../index')

const PUBKEY = 'a'.repeat(64)
const EVENT_ID = 'b'.repeat(64)

// Fake fetch response with the small surface RestRelayClient uses.
function makeResponse (status, body, headers = {}) {
  const text = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body))
  return {
    status,
    ok: status >= 200 && status < 300,
    headers,
    text: async () => text,
    json: async () => (body === undefined ? null : (typeof body === 'string' ? JSON.parse(body) : body))
  }
}

// Build a fake fetch that answers from a route function and records calls.
function makeFetch (handler) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  fetchImpl.calls = calls
  return fetchImpl
}

describe('#rest-relay-client.js', () => {
  let sandbox, originalEnv

  beforeEach(() => {
    sandbox = sinon.createSandbox()
    originalEnv = process.env.BCH_MESSAGE_SERVICE_URL
    delete process.env.BCH_MESSAGE_SERVICE_URL
  })

  afterEach(() => {
    sandbox.restore()
    if (originalEnv === undefined) {
      delete process.env.BCH_MESSAGE_SERVICE_URL
    } else {
      process.env.BCH_MESSAGE_SERVICE_URL = originalEnv
    }
  })

  describe('#constructor', () => {
    it('should throw a clear error when no base URL is injected or in env', () => {
      try {
        new RestRelayClient() // eslint-disable-line no-new
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'RestRelayClient requires the bch-message-service base URL')
        assert.include(err.message, 'BCH_MESSAGE_SERVICE_URL')
      }
    })

    it('should read the base URL from BCH_MESSAGE_SERVICE_URL', () => {
      process.env.BCH_MESSAGE_SERVICE_URL = 'https://msg.example.com/'
      const uut = new RestRelayClient()
      assert.equal(uut.baseUrl, 'https://msg.example.com')
    })

    it('should prefer the constructor baseUrl over the env var', () => {
      process.env.BCH_MESSAGE_SERVICE_URL = 'https://env.example.com'
      const uut = new RestRelayClient({ baseUrl: 'https://injected.example.com/' })
      assert.equal(uut.baseUrl, 'https://injected.example.com')
    })

    it('should be exported from the package entry point', () => {
      assert.equal(BchMessage.RestRelayClient, RestRelayClient)
    })
  })

  describe('#publish', () => {
    const baseUrl = 'https://msg.example.com'

    it('should POST a pre-signed event to /nostr/event and return its id', async () => {
      const event = {
        id: EVENT_ID,
        pubkey: PUBKEY,
        created_at: 1700000000,
        kind: 1,
        tags: [['p', PUBKEY]],
        content: 'ciphertext',
        sig: 'c'.repeat(128)
      }
      const fetchImpl = makeFetch(() => makeResponse(200, { published: true }))
      const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl })

      const result = await uut.publish({ event })

      assert.equal(result, EVENT_ID)
      assert.equal(fetchImpl.calls.length, 1)
      assert.equal(fetchImpl.calls[0].url, `${baseUrl}/nostr/event`)
      assert.equal(fetchImpl.calls[0].init.method, 'POST')
      assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body), { event })
    })

    it('should throw if the event property is not a signed event', async () => {
      const uut = new RestRelayClient({ baseUrl, fetch: makeFetch(() => makeResponse(200, {})) })
      try {
        await uut.publish({ event: { content: 'no id' } })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'signed Nostr event object with an id')
      }
    })

    it('should sign { wif, msg, kind, tags } locally via the injected signEvent and relay it', async () => {
      const signedEvent = {
        id: EVENT_ID,
        pubkey: PUBKEY,
        created_at: 1700000001,
        kind: 1,
        tags: [['p', PUBKEY]],
        content: 'ciphertext',
        sig: 'd'.repeat(128)
      }
      const signEvent = sandbox.stub().resolves(signedEvent)
      const fetchImpl = makeFetch(() => makeResponse(200, { published: true }))
      const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl, signEvent })

      const result = await uut.publish({
        wif: 'L2rVamh4TxbTaTZ7oX9pJyNNS2E9ZbkbKs8rjNxZGuq57J2caxY2',
        msg: 'ciphertext',
        kind: 1,
        tags: [['p', PUBKEY]]
      })

      assert.equal(result, EVENT_ID)
      assert.equal(signEvent.args[0][0].msg, 'ciphertext')
      assert.deepEqual(signEvent.args[0][0].tags, [['p', PUBKEY]])
      assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body), { event: signedEvent })
    })

    it('should sign with bch-nostr keys + post.finalizeEvent when no signEvent is injected', async () => {
      const privKeyBuf = Buffer.from('privkey')
      const signedEvent = { id: EVENT_ID, content: 'ciphertext', sig: 'e'.repeat(128) }
      const finalizeEvent = sandbox.stub().returns(signedEvent)
      const fakeBchNostr = {
        keys: {
          createNostrPubKeyFromWif: sandbox.stub().returns({ privKeyBuf, nostrPubKey: PUBKEY })
        },
        post: { finalizeEvent }
      }
      const fetchImpl = makeFetch(() => makeResponse(200, { published: true }))
      const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl })
      sandbox.stub(uut, '_loadBchNostr').resolves(fakeBchNostr)

      const result = await uut.publish({ wif: 'wif', msg: 'ciphertext', tags: [['p', PUBKEY]] })

      assert.equal(result, EVENT_ID)
      assert.equal(finalizeEvent.args[0][0].content, 'ciphertext')
      assert.equal(finalizeEvent.args[0][0].kind, 1)
      assert.equal(finalizeEvent.args[0][1], privKeyBuf)
    })

    it('should throw if wif is missing', async () => {
      const uut = new RestRelayClient({ baseUrl, fetch: makeFetch(() => makeResponse(200, {})) })
      try {
        await uut.publish({ msg: 'ciphertext' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'requires a WIF private key')
      }
    })

    it('should throw if msg is missing', async () => {
      const uut = new RestRelayClient({ baseUrl, fetch: makeFetch(() => makeResponse(200, {})) })
      try {
        await uut.publish({ wif: 'wif' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'requires a message string')
      }
    })

    it('should throw if tags is not an array', async () => {
      const uut = new RestRelayClient({ baseUrl, fetch: makeFetch(() => makeResponse(200, {})) })
      try {
        await uut.publish({ wif: 'wif', msg: 'ciphertext', tags: 'nope' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'requires tags to be an array')
      }
    })

    it('should map a 400 response to a validation error', async () => {
      const event = { id: EVENT_ID, content: 'x' }
      const fetchImpl = makeFetch(() => makeResponse(400, {
        success: false,
        error: 'Invalid Nostr event: missing sig'
      }))
      const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl })

      try {
        await uut.publish({ event })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'HTTP 400 validation error')
        assert.include(err.message, 'Invalid Nostr event: missing sig')
        assert.equal(err.status, 400)
        assert.equal(err.code, 'VALIDATION_ERROR')
      }
    })

    it('should throw with the service message on 502 and 503', async () => {
      const event = { id: EVENT_ID, content: 'x' }

      for (const status of [502, 503]) {
        const fetchImpl = makeFetch(() => makeResponse(status, {
          success: false,
          error: 'relay unavailable',
          code: 'NOSTR_RELAY_WS_UNSET'
        }))
        const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl })

        try {
          await uut.publish({ event })
          assert.fail('Unexpected result')
        } catch (err) {
          assert.include(err.message, `HTTP ${status}`)
          assert.include(err.message, 'relay unavailable')
          assert.equal(err.status, status)
          assert.equal(err.serviceCode, 'NOSTR_RELAY_WS_UNSET')
        }
      }
    })

    it('should wrap fetch/network failures clearly', async () => {
      const event = { id: EVENT_ID, content: 'x' }
      const fetchImpl = sandbox.stub().rejects(new Error('ECONNREFUSED'))
      const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl })

      try {
        await uut.publish({ event })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'bch-message-service request POST /nostr/event failed')
        assert.include(err.message, 'ECONNREFUSED')
      }
    })

    it('should throw a clear error when fetch is unavailable', async () => {
      const uut = new RestRelayClient({ baseUrl, fetch: null })
      uut.fetch = null
      try {
        await uut.publish({ event: { id: EVENT_ID, content: 'x' } })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'No fetch implementation available')
      }
    })
  })

  describe('#getEvent', () => {
    const baseUrl = 'https://msg.example.com'

    it('should GET /nostr/event/:id and return the raw event', async () => {
      const event = { id: EVENT_ID, content: 'ciphertext', created_at: 1700000000 }
      const fetchImpl = makeFetch(() => makeResponse(200, event))
      const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl })

      const result = await uut.getEvent({ eventId: EVENT_ID })

      assert.deepEqual(result, event)
      assert.equal(fetchImpl.calls[0].url, `${baseUrl}/nostr/event/${EVENT_ID}`)
      assert.equal(fetchImpl.calls[0].init.method, 'GET')
    })

    it('should return null on 404', async () => {
      const fetchImpl = makeFetch(() => makeResponse(404, { success: false, error: 'Not found' }))
      const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl })

      const result = await uut.getEvent({ eventId: EVENT_ID })
      assert.isNull(result)
    })

    it('should throw on 400 (bad event id)', async () => {
      const fetchImpl = makeFetch(() => makeResponse(400, { success: false, error: 'Invalid event id' }))
      const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl })

      try {
        await uut.getEvent({ eventId: 'nope' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'HTTP 400 validation error')
        assert.include(err.message, 'Invalid event id')
        assert.equal(err.status, 400)
      }
    })

    it('should throw on 503 with the service message', async () => {
      const fetchImpl = makeFetch(() => makeResponse(503, {
        success: false,
        error: 'NOSTR_RELAY_WS is not configured',
        code: 'NOSTR_RELAY_WS_UNSET',
        hint: 'set NOSTR_RELAY_WS'
      }))
      const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl })

      try {
        await uut.getEvent({ eventId: EVENT_ID })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'HTTP 503')
        assert.include(err.message, 'NOSTR_RELAY_WS is not configured')
        assert.equal(err.hint, 'set NOSTR_RELAY_WS')
      }
    })

    it('should throw if eventId is missing', async () => {
      const uut = new RestRelayClient({ baseUrl, fetch: makeFetch(() => makeResponse(200, {})) })
      try {
        await uut.getEvent({})
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'requires an eventId string')
      }
    })
  })

  describe('#listEvents', () => {
    const baseUrl = 'https://msg.example.com'

    it('should GET /nostr/events/:pubkey with since and limit query params', async () => {
      const events = [{ id: EVENT_ID, content: 'ciphertext', created_at: 1700000000 }]
      const fetchImpl = makeFetch(() => makeResponse(200, events))
      const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl })

      const result = await uut.listEvents({ pubkey: PUBKEY, since: 1700000000, limit: 25 })

      assert.deepEqual(result, events)
      assert.equal(
        fetchImpl.calls[0].url,
        `${baseUrl}/nostr/events/${PUBKEY}?since=1700000000&limit=25`
      )
    })

    it('should default limit to 50 and omit since when not provided', async () => {
      const fetchImpl = makeFetch(() => makeResponse(200, []))
      const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl })

      const result = await uut.listEvents({ pubkey: PUBKEY })

      assert.deepEqual(result, [])
      assert.equal(fetchImpl.calls[0].url, `${baseUrl}/nostr/events/${PUBKEY}?limit=50`)
    })

    it('should throw on an invalid pubkey', async () => {
      const uut = new RestRelayClient({ baseUrl, fetch: makeFetch(() => makeResponse(200, [])) })
      try {
        await uut.listEvents({ pubkey: 'nope' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, '64-character hex pubkey')
      }
    })

    it('should throw on a non-array response', async () => {
      const fetchImpl = makeFetch(() => makeResponse(200, { not: 'an array' }))
      const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl })
      try {
        await uut.listEvents({ pubkey: PUBKEY })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'non-array response')
      }
    })

    it('should throw with the service message on 502', async () => {
      const fetchImpl = makeFetch(() => makeResponse(502, {
        success: false,
        error: 'Relay connection/query failure or timeout'
      }))
      const uut = new RestRelayClient({ baseUrl, fetch: fetchImpl })

      try {
        await uut.listEvents({ pubkey: PUBKEY })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'HTTP 502')
        assert.include(err.message, 'Relay connection/query failure or timeout')
      }
    })
  })
})
