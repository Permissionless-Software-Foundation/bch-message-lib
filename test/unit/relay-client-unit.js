/*
  Unit tests for the default Nostr relay transport (lib/relay-client.js).

  The bch-nostr / nostr libraries are replaced with small stubs so these tests
  never touch the network.
*/

// npm libraries
const chai = require('chai')
const assert = chai.assert
const sinon = require('sinon')

// Unit under test
const RelayClient = require('../../lib/relay-client')

const PUBKEY = 'a'.repeat(64)
const EVENT_ID = 'b'.repeat(64)

// Fake of the nostr RelayPool used to test listEvents().
class FakeRelayPool {
  constructor (urls) {
    this.handlers = {}
    this.relays = urls.map(url => ({
      url,
      subscriptions: [],
      closed: false,
      subscribe (subId, filter) {
        this.subscriptions.push({ subId, filter })
      },
      close () {
        this.closed = true
      }
    }))
    FakeRelayPool.lastPool = this
  }

  on (method, fn) {
    this.handlers[method] = fn
    return this
  }

  close () {
    for (const relay of this.relays) relay.close()
  }

  emit (method, ...args) {
    if (this.handlers[method]) this.handlers[method](...args)
  }
}

// Wait one turn of the event loop so the async listEvents() has created its pool.
function tick () {
  return new Promise(resolve => setImmediate(resolve))
}

describe('#relay-client.js', () => {
  let sandbox, uut

  beforeEach(() => {
    sandbox = sinon.createSandbox()
    uut = new RelayClient({ relayWs: 'wss://relay.example', timeoutMs: 100 })
  })

  afterEach(() => sandbox.restore())

  describe('#constructor', () => {
    it('should default to the cashstack relay', () => {
      const testUut = new RelayClient()
      assert.equal(testUut.relayWs, 'wss://nostr-relay.cashstack.nl')
    })

    it('should allow the relay websocket URL to be overridden', () => {
      assert.equal(uut.relayWs, 'wss://relay.example')
    })
  })

  describe('#publish', () => {
    it('should throw if wif is missing', async () => {
      try {
        await uut.publish({ msg: 'ciphertext' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'requires a WIF private key')
      }
    })

    it('should throw if msg is missing', async () => {
      try {
        await uut.publish({ wif: 'L2rVamh4TxbTaTZ7oX9pJyNNS2E9ZbkbKs8rjNxZGuq57J2caxY2' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'requires a message string')
      }
    })

    it('should throw if tags is not an array', async () => {
      try {
        await uut.publish({ wif: 'wif', msg: 'ciphertext', tags: 'nope' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'requires tags to be an array')
      }
    })

    it('should delegate to bch-nostr post.uploadToNostr()', async () => {
      const { privKeyBuf } = { privKeyBuf: Buffer.from('privkey') }
      const fakeBchNostr = {
        keys: {
          createNostrPubKeyFromWif: sandbox.stub().returns({
            privKeyBuf,
            nostrPubKey: 'c'.repeat(64)
          })
        },
        post: {
          uploadToNostr: sandbox.stub().resolves(EVENT_ID)
        }
      }
      sandbox.stub(uut, '_loadBchNostr').resolves(fakeBchNostr)

      const tags = [['p', PUBKEY]]
      const result = await uut.publish({
        wif: 'L2rVamh4TxbTaTZ7oX9pJyNNS2E9ZbkbKs8rjNxZGuq57J2caxY2',
        msg: 'ciphertext',
        tags
      })

      assert.equal(result, EVENT_ID)

      const uploadObj = fakeBchNostr.post.uploadToNostr.args[0][0]
      assert.equal(uploadObj.privKeyBuf, privKeyBuf)
      assert.equal(uploadObj.nostrPubKey, 'c'.repeat(64))
      assert.equal(uploadObj.relayWs, 'wss://relay.example')
      assert.equal(uploadObj.msg, 'ciphertext')
      assert.equal(uploadObj.kind, 1)
      assert.deepEqual(uploadObj.tags, tags)
    })

    it('should give a clear error when bch-nostr is not installed', async function () {
      // Skip if bch-nostr happens to be resolvable in the test environment.
      let installed = true
      try {
        await import('bch-nostr')
      } catch (err) {
        installed = false
      }
      if (installed) return this.skip()

      try {
        await uut.publish({ wif: 'wif', msg: 'ciphertext' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, "Could not load 'bch-nostr'")
        assert.include(err.message, 'inject a relayClient')
      }
    })
  })

  describe('#getEvent', () => {
    it('should throw if eventId is missing', async () => {
      try {
        await uut.getEvent({})
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'requires an eventId string')
      }
    })

    it('should delegate to bch-nostr read.getNostrMsg()', async () => {
      const fakeBchNostr = {
        read: {
          getNostrMsg: sandbox.stub().resolves({ message: 'ciphertext' })
        }
      }
      sandbox.stub(uut, '_loadBchNostr').resolves(fakeBchNostr)

      const result = await uut.getEvent({ eventId: EVENT_ID })

      assert.deepEqual(result, { id: EVENT_ID, content: 'ciphertext' })
      assert.deepEqual(
        fakeBchNostr.read.getNostrMsg.args[0][0],
        { eventId: EVENT_ID, relayWs: 'wss://relay.example' }
      )
    })

    it('should time out when the relay never returns the event', async () => {
      const testUut = new RelayClient({ relayWs: 'wss://relay.example', timeoutMs: 20 })
      const fakeBchNostr = {
        read: {
          getNostrMsg: sandbox.stub().returns(new Promise(() => {}))
        }
      }
      sandbox.stub(testUut, '_loadBchNostr').resolves(fakeBchNostr)

      try {
        await testUut.getEvent({ eventId: EVENT_ID })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'Timed out waiting for Nostr event')
      }
    })
  })

  describe('#listEvents', () => {
    beforeEach(() => {
      sandbox.stub(uut, '_loadNostr').resolves({ RelayPool: FakeRelayPool })
    })

    it('should throw on an invalid pubkey', async () => {
      try {
        await uut.listEvents({ pubkey: 'nope' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, '64-character hex pubkey')
      }
    })

    it('should subscribe with a #p filter and resolve on EOSE', async () => {
      const promise = uut.listEvents({ pubkey: PUBKEY, since: 1700000000 })
      await tick()

      const pool = FakeRelayPool.lastPool
      const relay = pool.relays[0]
      pool.emit('open', relay)

      assert.equal(relay.subscriptions.length, 1)
      assert.deepEqual(relay.subscriptions[0].filter, {
        kinds: [1],
        '#p': [PUBKEY],
        limit: 50,
        since: 1700000000
      })

      pool.emit('event', relay, 'psf-msg-list', { id: 'ev1', content: 'one' })
      pool.emit('event', relay, 'psf-msg-list', { id: 'ev2', content: 'two' })
      pool.emit('eose', relay)

      const events = await promise
      assert.equal(events.length, 2)
      assert.equal(events[0].id, 'ev1')
      assert.isTrue(relay.closed)
    })

    it('should reject when the relay reports an error', async () => {
      const promise = uut.listEvents({ pubkey: PUBKEY })
      await tick()
      const pool = FakeRelayPool.lastPool
      pool.emit('error', pool.relays[0], new Error('connection refused'))

      try {
        await promise
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'Relay wss://relay.example error: connection refused')
      }
    })

    it('should resolve with whatever arrived before the timeout', async () => {
      const testUut = new RelayClient({ relayWs: 'wss://relay.example', timeoutMs: 20 })
      sandbox.stub(testUut, '_loadNostr').resolves({ RelayPool: FakeRelayPool })

      const promise = testUut.listEvents({ pubkey: PUBKEY })
      await tick()
      const pool = FakeRelayPool.lastPool
      pool.emit('open', pool.relays[0])
      pool.emit('event', pool.relays[0], 'psf-msg-list', { id: 'ev1', content: 'one' })

      const events = await promise
      assert.equal(events.length, 1)
      assert.isTrue(pool.relays[0].closed)
    })
  })
})
