/*
  Unit tests for the message orchestrator (lib/msg-orchestrator.js).
*/

// npm libraries
const chai = require('chai')
const assert = chai.assert
const sinon = require('sinon')
const crypto = require('crypto')
const BchWallet = require('minimal-slp-wallet')

// Local libraries
const { MockRelayClient, MockPinClient } = require('./mocks/msg-mocks')

// Unit under test
const MsgOrchestrator = require('../../lib/msg-orchestrator')
const BchMessage = require('../../index')

const SENDER_WIF = 'L2rVamh4TxbTaTZ7oX9pJyNNS2E9ZbkbKs8rjNxZGuq57J2caxY2'
const RECIP_WIF = 'KwTZ3nCkprAVfhv9ixsFJw3sExcWdjKFuUaFdJsfUFbeGsZdBGnP'

describe('#msg-orchestrator.js', () => {
  let sandbox, senderWallet, recipWallet, relayClient, pinClient, uut

  before(async () => {
    senderWallet = new BchWallet(SENDER_WIF, { noUpdate: true })
    await senderWallet.walletInfoPromise

    recipWallet = new BchWallet(RECIP_WIF, { noUpdate: true })
    await recipWallet.walletInfoPromise
  })

  beforeEach(() => {
    sandbox = sinon.createSandbox()

    relayClient = new MockRelayClient()
    pinClient = new MockPinClient()

    uut = new MsgOrchestrator({
      wallet: senderWallet,
      relayClient,
      pinClient
    })
  })

  afterEach(() => sandbox.restore())

  describe('#constructor', () => {
    it('should throw if a wallet is not provided', () => {
      try {
        new MsgOrchestrator() // eslint-disable-line no-new
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'Instance of minimal-slp-wallet must be passed')
      }
    })

    it('should accept the wallet and injected clients', () => {
      const testUut = new MsgOrchestrator({
        wallet: senderWallet,
        relayClient,
        pinClient
      })

      assert.equal(testUut.wallet, senderWallet)
      assert.equal(testUut.relayClient, relayClient)
      assert.equal(testUut.pinClient, pinClient)
    })

    it('should provide the orchestrator on BchMessage instances', () => {
      const msgLib = new BchMessage({ wallet: senderWallet, relayClient, pinClient })

      assert.isFunction(msgLib.msg.send)
      assert.isFunction(msgLib.msg.read)
      assert.equal(msgLib.msg.wallet, senderWallet)
    })
  })

  describe('#API shape', () => {
    it('should expose send/read and the signal tx helpers', () => {
      assert.isFunction(uut.send)
      assert.isFunction(uut.read)
      assert.isFunction(uut.buildSignalTx)
      assert.isFunction(uut.sendSignalTx)
      assert.isFunction(uut.decryptAttachment)
    })

    it('should export the helpers from the package entry point', () => {
      assert.equal(BchMessage.MsgOrchestrator, MsgOrchestrator)
      assert.isObject(BchMessage.SignalEncoding)
      assert.isFunction(BchMessage.RelayClient)
    })
  })

  describe('#send() error paths', () => {
    it('should throw if recipientAddr is missing', async () => {
      try {
        await uut.send({ text: 'hello' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'A BCH address string is required')
      }
    })

    it('should throw on an invalid recipient address', async () => {
      try {
        await uut.send({ recipientAddr: 'not-a-bch-address', text: 'hello' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'Invalid BCH address')
      }
    })

    it('should throw if text is not a string', async () => {
      try {
        await uut.send({ recipientAddr: recipWallet.walletInfo.cashAddress, text: 42 })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'text must be a string')
      }
    })

    it('should throw if text exceeds the practical limit', async () => {
      const bigText = 'a'.repeat(MsgOrchestrator.MAX_TEXT_BYTES + 1)

      try {
        await uut.send({ recipientAddr: recipWallet.walletInfo.cashAddress, text: bigText })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'practical limit')
        assert.include(err.message, 'attachment')
      }
    })

    it('should throw if attachments is not an array', async () => {
      try {
        await uut.send({
          recipientAddr: recipWallet.walletInfo.cashAddress,
          text: 'hello',
          attachments: 'nope'
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'attachments must be an array')
      }
    })

    it('should throw if attachments are provided without a pinClient', async () => {
      const testUut = new MsgOrchestrator({ wallet: senderWallet, relayClient })

      try {
        await testUut.send({
          recipientAddr: recipWallet.walletInfo.cashAddress,
          text: 'hello',
          attachments: [{ name: 'a.txt', buffer: Buffer.from('data') }]
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'attachments require an injected pinClient')
      }
    })

    it('should throw if signal is not a boolean', async () => {
      try {
        await uut.send({ recipientAddr: recipWallet.walletInfo.cashAddress, text: 'hello', signal: 'yes' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'signal must be a boolean')
      }
    })

    it('should throw if an attachment is malformed', async () => {
      try {
        await uut.send({
          recipientAddr: recipWallet.walletInfo.cashAddress,
          text: 'hello',
          attachments: [{ buffer: Buffer.from('data') }]
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'attachments[0].name must be a non-empty string')
      }

      try {
        await uut.send({
          recipientAddr: recipWallet.walletInfo.cashAddress,
          text: 'hello',
          attachments: [{ name: 'a.txt', buffer: Buffer.alloc(0) }]
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'is empty')
      }

      try {
        await uut.send({
          recipientAddr: recipWallet.walletInfo.cashAddress,
          text: 'hello',
          attachments: [{ name: 'a.txt', buffer: 12345 }]
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'attachment buffer must be a Buffer')
      }
    })

    it('should throw if an attachment has both buffer and cid, or neither', async () => {
      try {
        await uut.send({
          recipientAddr: recipWallet.walletInfo.cashAddress,
          text: 'hello',
          attachments: [{ name: 'a.txt', buffer: Buffer.from('data'), cid: 'bafy123' }]
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'must have either buffer or cid, not both')
      }

      try {
        await uut.send({
          recipientAddr: recipWallet.walletInfo.cashAddress,
          text: 'hello',
          attachments: [{ name: 'a.txt' }]
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'must have either buffer or cid')
        assert.notInclude(err.message, 'not both')
      }

      try {
        await uut.send({
          recipientAddr: recipWallet.walletInfo.cashAddress,
          text: 'hello',
          attachments: [{ name: 'a.txt', cid: '' }]
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'attachments[0].cid must be a non-empty string')
      }
    })

    it('should throw if the recipient public key cannot be retrieved', async () => {
      sandbox.stub(senderWallet, 'getPubKey').resolves(false)

      try {
        await uut.send({ recipientAddr: recipWallet.walletInfo.cashAddress, text: 'hello' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'Could not retrieve the public key')
      }
    })

    it('should throw if the wallet has no private key to sign the event', async () => {
      sandbox.stub(senderWallet, 'getPubKey').resolves(recipWallet.walletInfo.publicKey)
      const savedWif = senderWallet.walletInfo.privateKey
      senderWallet.walletInfo.privateKey = undefined

      try {
        await uut.send({ recipientAddr: recipWallet.walletInfo.cashAddress, text: 'hello' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'wallet.walletInfo.privateKey (WIF) is required')
      } finally {
        senderWallet.walletInfo.privateKey = savedWif
      }
    })

    it('should throw if pinClient does not return a CID', async () => {
      sandbox.stub(senderWallet, 'getPubKey').resolves(recipWallet.walletInfo.publicKey)
      pinClient.badPinResult = true

      try {
        await uut.send({
          recipientAddr: recipWallet.walletInfo.cashAddress,
          text: 'hello',
          attachments: [{ name: 'a.txt', buffer: Buffer.from('data') }]
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'did not return a CID')
      }
    })

    it('should throw if the relay client does not return a valid event ID', async () => {
      sandbox.stub(senderWallet, 'getPubKey').resolves(recipWallet.walletInfo.publicKey)
      relayClient.publish = async () => 'not-a-hex-event-id'

      try {
        await uut.send({ recipientAddr: recipWallet.walletInfo.cashAddress, text: 'hello' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'eventId must be a 64-character hex string')
      }
    })

    it('should throw if the relay publish fails', async () => {
      sandbox.stub(senderWallet, 'getPubKey').resolves(recipWallet.walletInfo.publicKey)
      relayClient.publishError = new Error('relay is down')

      try {
        await uut.send({ recipientAddr: recipWallet.walletInfo.cashAddress, text: 'hello' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'relay is down')
      }
    })

    it('should surface the published event ID if the signal tx fails', async () => {
      sandbox.stub(senderWallet, 'getPubKey').resolves(recipWallet.walletInfo.publicKey)
      sandbox.stub(senderWallet, 'getUtxos').resolves()
      senderWallet.utxos.utxoStore = { bchUtxos: [] }

      try {
        await uut.send({
          recipientAddr: recipWallet.walletInfo.cashAddress,
          text: 'hello',
          signal: true
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'was published to Nostr')
        assert.include(err.message, 'signal transaction failed')
        assert.isString(err.eventId)
        assert.isTrue(/^[0-9a-f]{64}$/.test(err.eventId))
        assert.deepEqual(err.pinCids, [])
      }
    })
  })

  describe('#send() happy paths (mocked)', () => {
    beforeEach(() => {
      sandbox.stub(senderWallet, 'getPubKey').resolves(recipWallet.walletInfo.publicKey)
    })

    it('should publish an encrypted event and return the event ID', async () => {
      const result = await uut.send({
        recipientAddr: recipWallet.walletInfo.cashAddress,
        text: 'hello world'
      })

      assert.isString(result.eventId)
      assert.isTrue(/^[0-9a-f]{64}$/.test(result.eventId))
      assert.deepEqual(result.pinCids, [])
      assert.isUndefined(result.signalTxid)

      // Published content is ciphertext, and the event is tagged with the
      // recipient's x-only Nostr pubkey.
      assert.equal(relayClient.publishCalls.length, 1)
      const published = relayClient.publishCalls[0]
      assert.equal(published.wif, SENDER_WIF)
      assert.notInclude(published.msg, 'hello world')
      assert.deepEqual(published.tags, [['p', pubKeyToNostr(recipWallet.walletInfo.publicKey)]])
      assert.equal(published.kind, 1)
    })

    it('should encrypt-then-pin attachments and return their CIDs', async () => {
      const plain = Buffer.from('secret attachment bytes')

      const result = await uut.send({
        recipientAddr: recipWallet.walletInfo.cashAddress,
        text: 'see attached',
        attachments: [{ name: 'secret.txt', buffer: plain }]
      })

      assert.equal(result.pinCids.length, 1)
      assert.isString(result.pinCids[0])

      // pinClient received the ciphertext, not the plaintext.
      assert.equal(pinClient.pinCalls.length, 1)
      assert.equal(pinClient.pinCalls[0].name, 'secret.txt')
      assert.isFalse(pinClient.pinCalls[0].buffer.equals(plain))
      assert.notInclude(pinClient.pinCalls[0].buffer.toString('utf8'), 'secret attachment bytes')
    })

    it('should embed a pre-pinned attachment as-is without calling pinClient.pin()', async () => {
      const preCid = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
      const preAttachment = { cid: preCid, name: 'already-pinned.txt', size: 42 }

      const result = await uut.send({
        recipientAddr: recipWallet.walletInfo.cashAddress,
        text: 'retry send',
        attachments: [preAttachment]
      })

      assert.deepEqual(result.pinCids, [preCid])
      assert.equal(pinClient.pinCalls.length, 0)

      // Decrypt the published payload as the recipient and verify the
      // pre-pinned attachment metadata was embedded unchanged.
      const recipUut = new MsgOrchestrator({ wallet: recipWallet, relayClient, pinClient })
      const payloadHex = await recipUut._decryptHex(relayClient.publishCalls[0].msg)
      const payload = JSON.parse(Buffer.from(payloadHex, 'hex').toString('utf8'))
      assert.deepEqual(payload.attachments, [preAttachment])
    })

    it('should allow a pre-pinned attachment without an injected pinClient', async () => {
      const preCid = 'bafybeiprepinnedwithoutpinclient'
      const testUut = new MsgOrchestrator({ wallet: senderWallet, relayClient })

      const result = await testUut.send({
        recipientAddr: recipWallet.walletInfo.cashAddress,
        text: 'pre-pinned only',
        attachments: [{ cid: preCid, name: 'pre.txt' }]
      })

      assert.deepEqual(result.pinCids, [preCid])
    })

    it('should support mixed pre-pinned and buffered attachments in order', async () => {
      const plain = Buffer.from('fresh buffered bytes')
      const preCidA = 'bafybeiprepinnedA'
      const preCidB = 'bafybeiprepinnedB'

      const result = await uut.send({
        recipientAddr: recipWallet.walletInfo.cashAddress,
        text: 'mixed attachments',
        attachments: [
          { cid: preCidA, name: 'pre-a.txt', size: 11 },
          { name: 'fresh.txt', buffer: plain },
          { cid: preCidB, name: 'pre-b.txt', size: 22 }
        ]
      })

      // Only the buffered attachment is pinned.
      assert.equal(pinClient.pinCalls.length, 1)
      assert.equal(pinClient.pinCalls[0].name, 'fresh.txt')

      // pinCids preserves attachment order across both forms.
      const freshCid = result.pinCids[1]
      assert.deepEqual(result.pinCids, [preCidA, freshCid, preCidB])
      assert.notEqual(freshCid, preCidA)
      assert.notEqual(freshCid, preCidB)

      const recipUut = new MsgOrchestrator({ wallet: recipWallet, relayClient, pinClient })
      const payloadHex = await recipUut._decryptHex(relayClient.publishCalls[0].msg)
      const payload = JSON.parse(Buffer.from(payloadHex, 'hex').toString('utf8'))
      assert.deepEqual(payload.attachments, [
        { cid: preCidA, name: 'pre-a.txt', size: 11 },
        { cid: freshCid, name: 'fresh.txt', size: plain.length },
        { cid: preCidB, name: 'pre-b.txt', size: 22 }
      ])
    })
  })

  describe('#buildSignalTx() / #sendSignalTx() error paths', () => {
    it('should throw on an invalid recipient address', async () => {
      try {
        await uut.buildSignalTx({
          recipientAddr: 'bogus',
          eventId: crypto.randomBytes(32).toString('hex')
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'Invalid BCH address')
      }
    })

    it('should throw on an invalid event ID', async () => {
      try {
        await uut.buildSignalTx({
          recipientAddr: recipWallet.walletInfo.cashAddress,
          eventId: 'too-short'
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'eventId must be a 64-character hex string')
      }
    })

    it('should throw if the wallet has no BCH UTXOs', async () => {
      sandbox.stub(senderWallet, 'getUtxos').resolves()
      senderWallet.utxos.utxoStore = { bchUtxos: [] }

      try {
        await uut.buildSignalTx({
          recipientAddr: recipWallet.walletInfo.cashAddress,
          eventId: crypto.randomBytes(32).toString('hex')
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'no BCH UTXOs available')
      }
    })
  })

  describe('#read() error paths', () => {
    it('should throw if addr is missing', async () => {
      try {
        await uut.read({})
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'A BCH address string is required')
      }
    })

    it('should throw on an invalid addr', async () => {
      try {
        await uut.read({ addr: 'nope' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'Invalid BCH address')
      }
    })

    it('should throw on an invalid since cursor', async () => {
      try {
        await uut.read({ addr: recipWallet.walletInfo.cashAddress, since: 'yesterday' })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'since must be a unix timestamp')
      }
    })

    it('should throw if the wallet does not control addr', async () => {
      // uut holds the sender wallet, reading for the recipient address.
      try {
        await uut.read({ addr: recipWallet.walletInfo.cashAddress })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'does not control address')
      }
    })
  })

  describe('#decryptAttachment() error paths', () => {
    it('should throw if no attachment is provided', async () => {
      try {
        await uut.decryptAttachment({})
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'attachment with a cid property is required')
      }
    })

    it('should throw if no pinClient with download() is available', async () => {
      const testUut = new MsgOrchestrator({ wallet: senderWallet, relayClient })

      try {
        await testUut.decryptAttachment({ attachment: { cid: 'bafy123' } })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'pinClient with a download(cid) method is required')
      }
    })
  })

  describe('#address hash determinism', () => {
    it('should derive the same address hash for cashaddr and legacy encodings', () => {
      const cashAddr = recipWallet.walletInfo.cashAddress
      const legacyAddr = senderWallet.bchjs.Address.toLegacyAddress(cashAddr)

      const cashHash = uut._addrHashHex(cashAddr)
      const legacyHash = uut._addrHashHex(legacyAddr)

      assert.equal(cashHash, legacyHash)
      assert.isTrue(/^[0-9a-f]{40}$/.test(cashHash))
    })
  })

  describe('#read() resilience', () => {
    it('should fall back to the chain scan when relay listing fails', async () => {
      // Build a recipient wallet with a mocked chain containing one signal tx
      // for a message whose event is not on the relay at all.
      const SignalEncoding = require('../../lib/signal-encoding')
      const addr = recipWallet.walletInfo.cashAddress
      const addrHashHex = uut._addrHashHex(addr)
      const eventId = crypto.randomBytes(32).toString('hex')

      const encoded = SignalEncoding.encodeSignal({
        addrHash: addrHashHex,
        eventId,
        flags: 0x02
      })

      const signalScriptHex = recipWallet.bchjs.Script.encode2([
        recipWallet.bchjs.Script.opcodes.OP_RETURN,
        Buffer.from(encoded.prefix, 'hex'),
        encoded.payload
      ]).toString('hex')

      const dustScriptHex = '76a914' + addrHashHex + '88ac'

      const txData = [{
        txid: crypto.randomBytes(32).toString('hex'),
        vin: [{ address: senderWallet.walletInfo.cashAddress }],
        vout: [
          { n: 0, scriptPubKey: { hex: signalScriptHex } },
          { n: 1, scriptPubKey: { hex: dustScriptHex } }
        ],
        time: 1700000000
      }]

      sandbox.stub(recipWallet, 'getTransactions').resolves([{ tx_hash: txData[0].txid }])
      sandbox.stub(recipWallet, 'getTxData').resolves(txData)

      const listRelay = new MockRelayClient()
      listRelay.listEventsError = new Error('relay unreachable')

      const testUut = new MsgOrchestrator({
        wallet: recipWallet,
        relayClient: listRelay,
        pinClient
      })

      // The event cannot be fetched (relay has no events), so read returns an
      // empty list without throwing despite the relay listing failure.
      const result = await testUut.read({ addr })
      assert.isArray(result)
      assert.equal(result.length, 0)
      assert.equal(listRelay.listEventsCalls.length, 1)
    })
  })
})

// Derive the x-only Nostr pubkey the same way the orchestrator does.
function pubKeyToNostr (pubKeyHex) {
  return MsgOrchestrator.pubKeyToNostrPubKey(pubKeyHex)
}
