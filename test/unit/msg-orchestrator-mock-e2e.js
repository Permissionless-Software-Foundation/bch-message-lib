/*
  Mocked end-to-end tests for the message orchestrator.

  These tests exercise the full send() -> read() round trip without touching
  the network:
  - a real minimal-slp-wallet instance (from a test WIF) builds and signs a
    real signal transaction, which is parsed back out of the raw tx hex,
  - a mock relay client stands in for the Nostr relay,
  - a mock pinClient stands in for PSFFPP pinning,
  - the chain lookup (getTransactions / getTxData) is stubbed with the real
    signal transaction.
*/

// npm libraries
const chai = require('chai')
const assert = chai.assert
const sinon = require('sinon')
const crypto = require('crypto')
const BchWallet = require('minimal-slp-wallet')

// Local libraries
const { MockRelayClient, MockPinClient, parseTxOutputs, makeTxDataFromHex } = require('./mocks/msg-mocks')
const SignalEncoding = require('../../lib/signal-encoding')

// Unit under test
const MsgOrchestrator = require('../../lib/msg-orchestrator')

const SENDER_WIF = 'L2rVamh4TxbTaTZ7oX9pJyNNS2E9ZbkbKs8rjNxZGuq57J2caxY2'
const RECIP_WIF = 'KwTZ3nCkprAVfhv9ixsFJw3sExcWdjKFuUaFdJsfUFbeGsZdBGnP'

// A funded-looking mock UTXO for building real signal txs offline.
const MOCK_UTXOS = [{
  tx_hash: 'a'.repeat(64),
  tx_pos: 0,
  value: 100000,
  height: 850000
}]

describe('#msg-orchestrator mock E2E', () => {
  let sandbox, senderWallet, recipWallet, relayClient, pinClient, senderUut, recipUut
  let broadcasts

  before(async () => {
    senderWallet = new BchWallet(SENDER_WIF, { noUpdate: true })
    await senderWallet.walletInfoPromise

    recipWallet = new BchWallet(RECIP_WIF, { noUpdate: true })
    await recipWallet.walletInfoPromise
  })

  beforeEach(() => {
    sandbox = sinon.createSandbox()
    broadcasts = []

    relayClient = new MockRelayClient()
    pinClient = new MockPinClient()

    // Sender: recipient pubkey lookup, UTXO refresh, and broadcast capture.
    sandbox.stub(senderWallet, 'getPubKey').resolves(recipWallet.walletInfo.publicKey)
    sandbox.stub(senderWallet, 'getUtxos').callsFake(async () => {
      senderWallet.utxos.utxoStore = { bchUtxos: MOCK_UTXOS }
    })
    sandbox.stub(senderWallet.ar, 'sendTx').callsFake(async (hex) => {
      broadcasts.push(hex)
      return crypto.createHash('sha256').update(hex).digest('hex')
    })

    senderUut = new MsgOrchestrator({
      wallet: senderWallet,
      relayClient,
      pinClient
    })

    recipUut = new MsgOrchestrator({
      wallet: recipWallet,
      relayClient,
      pinClient
    })
  })

  afterEach(() => sandbox.restore())

  // Register raw signal txs as the recipient's chain history.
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

  function stubEmptyChain () {
    sandbox.stub(recipWallet, 'getTransactions').resolves([])
    sandbox.stub(recipWallet, 'getTxData').resolves([])
  }

  it('should send and read a text message without a signal tx', async () => {
    stubEmptyChain()

    const sendResult = await senderUut.send({
      recipientAddr: recipWallet.walletInfo.cashAddress,
      text: 'hello from the mock relay'
    })

    assert.isString(sendResult.eventId)
    assert.isTrue(/^[0-9a-f]{64}$/.test(sendResult.eventId))
    assert.deepEqual(sendResult.pinCids, [])
    assert.notProperty(sendResult, 'signalTxid')
    assert.equal(broadcasts.length, 0)

    const messages = await recipUut.read({ addr: recipWallet.walletInfo.cashAddress })

    assert.equal(messages.length, 1)
    const msg = messages[0]
    assert.equal(msg.eventId, sendResult.eventId)
    assert.equal(msg.text, 'hello from the mock relay')
    assert.deepEqual(msg.attachments, [])
    assert.isUndefined(msg.signalTxid)
    assert.equal(msg.verified, false)

    // The relay was queried with the recipient's x-only Nostr pubkey.
    assert.equal(relayClient.listEventsCalls.length, 1)
    assert.equal(
      relayClient.listEventsCalls[0].pubkey,
      MsgOrchestrator.pubKeyToNostrPubKey(recipWallet.walletInfo.publicKey)
    )
  })

  it('should send and read a text message with an attachment and a signal tx', async () => {
    const plain = Buffer.from('top secret attachment contents')

    const sendResult = await senderUut.send({
      recipientAddr: recipWallet.walletInfo.cashAddress,
      text: 'see attached',
      attachments: [{ name: 'secret.txt', buffer: plain }],
      signal: true
    })

    assert.isString(sendResult.eventId)
    assert.equal(sendResult.pinCids.length, 1)
    assert.isString(sendResult.signalTxid)
    assert.isTrue(/^[0-9a-f]{64}$/.test(sendResult.signalTxid))
    assert.equal(broadcasts.length, 1)

    // Inspect the real broadcast signal transaction.
    const outputs = parseTxOutputs(broadcasts[0])
    assert.isAtLeast(outputs.length, 3)

    // OP_RETURN output carries the v1 signal encoding.
    const opReturn = outputs.find(out => out.scriptHex.startsWith('6a'))
    assert.isObject(opReturn)
    assert.isAtMost(opReturn.scriptHex.length / 2, SignalEncoding.OP_RETURN_BUDGET_BYTES)

    const decoded = SignalEncoding.decodeSignalScript({ hex: opReturn.scriptHex })
    assert.isNotNull(decoded)
    assert.equal(decoded.eventId, sendResult.eventId)
    assert.equal(decoded.addrHashHex, senderUut._addrHashHex(recipWallet.walletInfo.cashAddress))
    assert.equal(decoded.flags, SignalEncoding.FLAG_HAS_ATTACHMENTS | SignalEncoding.FLAG_SIGNAL_REQUESTED)
    assert.isTrue(decoded.hasAttachments)
    assert.isTrue(decoded.signalRequested)

    // Dust output pays the recipient address (chain-as-inbox-bell).
    const addrHashHex = senderUut._addrHashHex(recipWallet.walletInfo.cashAddress)
    const dustOutput = outputs.find(
      out => out.scriptHex === `76a914${addrHashHex}88ac`
    )
    assert.isObject(dustOutput)
    assert.equal(dustOutput.valueSat, MsgOrchestrator.SIGNAL_DUST_SAT)

    // Feed the tx back as the recipient's chain history.
    stubChain([broadcasts[0]])

    const messages = await recipUut.read({ addr: recipWallet.walletInfo.cashAddress })
    assert.equal(messages.length, 1)

    const msg = messages[0]
    assert.equal(msg.eventId, sendResult.eventId)
    assert.equal(msg.text, 'see attached')
    assert.equal(msg.attachments.length, 1)
    assert.equal(msg.attachments[0].cid, sendResult.pinCids[0])
    assert.equal(msg.attachments[0].name, 'secret.txt')
    assert.equal(msg.attachments[0].size, plain.length)
    assert.equal(msg.signalTxid, sendResult.signalTxid)
    assert.equal(msg.verified, true)
    assert.equal(msg.sender, senderWallet.walletInfo.cashAddress)

    // Attachments are not downloaded during read().
    assert.equal(pinClient.downloadCalls.length, 0)

    // The recipient can download and decrypt the attachment explicitly.
    const downloaded = await recipUut.decryptAttachment({ attachment: msg.attachments[0] })
    assert.isTrue(downloaded.equals(plain))
    assert.equal(pinClient.downloadCalls.length, 1)
    assert.equal(pinClient.downloadCalls[0], sendResult.pinCids[0])
  })

  it('should preserve attachment order across multiple attachments', async () => {
    stubEmptyChain()

    const sendResult = await senderUut.send({
      recipientAddr: recipWallet.walletInfo.cashAddress,
      text: 'two files',
      attachments: [
        { name: 'one.txt', buffer: Buffer.from('first file') },
        { name: 'two.txt', buffer: Buffer.from('second file!') }
      ]
    })

    assert.equal(sendResult.pinCids.length, 2)

    const messages = await recipUut.read({ addr: recipWallet.walletInfo.cashAddress })
    const msg = messages[0]

    assert.equal(msg.attachments.length, 2)
    assert.equal(msg.attachments[0].name, 'one.txt')
    assert.equal(msg.attachments[0].cid, sendResult.pinCids[0])
    assert.equal(msg.attachments[0].size, 10)
    assert.equal(msg.attachments[1].name, 'two.txt')
    assert.equal(msg.attachments[1].cid, sendResult.pinCids[1])
    assert.equal(msg.attachments[1].size, 12)

    const first = await recipUut.decryptAttachment({ attachment: msg.attachments[0] })
    const second = await recipUut.decryptAttachment({ attachment: msg.attachments[1] })
    assert.equal(first.toString(), 'first file')
    assert.equal(second.toString(), 'second file!')
  })

  it('should honor the since cursor across chain signal txs and relay events', async () => {
    const first = await senderUut.send({
      recipientAddr: recipWallet.walletInfo.cashAddress,
      text: 'older message',
      signal: true
    })

    const second = await senderUut.send({
      recipientAddr: recipWallet.walletInfo.cashAddress,
      text: 'newer message',
      signal: true
    })

    assert.equal(broadcasts.length, 2)
    stubChain(broadcasts)

    // Align relay event timestamps with the mocked chain timestamps.
    relayClient.events.get(first.eventId).created_at = 1700000000
    relayClient.events.get(second.eventId).created_at = 1700000100

    const all = await recipUut.read({ addr: recipWallet.walletInfo.cashAddress })
    assert.equal(all.length, 2)
    assert.equal(all[0].text, 'older message')
    assert.equal(all[0].verified, true)
    assert.equal(all[1].text, 'newer message')
    assert.equal(all[1].verified, true)

    const recent = await recipUut.read({
      addr: recipWallet.walletInfo.cashAddress,
      since: 1700000050
    })
    assert.equal(recent.length, 1)
    assert.equal(recent[0].eventId, second.eventId)
    assert.equal(recent[0].text, 'newer message')
    assert.equal(recent[0].signalTxid, second.signalTxid)
    assert.equal(recent[0].verified, true)
    assert.equal(relayClient.listEventsCalls[1].since, 1700000050)
  })

  it('should merge relay-only messages with signal-backed messages and fetch missing events by id', async () => {
    const noSignal = await senderUut.send({
      recipientAddr: recipWallet.walletInfo.cashAddress,
      text: 'relay only'
    })

    const withSignal = await senderUut.send({
      recipientAddr: recipWallet.walletInfo.cashAddress,
      text: 'signal backed',
      signal: true
    })

    stubChain(broadcasts)

    // Simulate a relay listing that only returns the first event; the second
    // must be fetched by id from the chain signal record.
    const originalList = relayClient.listEvents.bind(relayClient)
    relayClient.listEvents = async (inObj) => {
      const events = await originalList(inObj)
      return events.filter(ev => ev.id === noSignal.eventId)
    }

    const messages = await recipUut.read({ addr: recipWallet.walletInfo.cashAddress })
    assert.equal(messages.length, 2)

    const relayOnly = messages.find(m => m.eventId === noSignal.eventId)
    assert.isObject(relayOnly)
    assert.equal(relayOnly.text, 'relay only')
    assert.isUndefined(relayOnly.signalTxid)
    assert.equal(relayOnly.verified, false)

    const signalBacked = messages.find(m => m.eventId === withSignal.eventId)
    assert.isObject(signalBacked)
    assert.equal(signalBacked.text, 'signal backed')
    assert.equal(signalBacked.signalTxid, withSignal.signalTxid)
    assert.equal(signalBacked.verified, true)
    assert.equal(relayClient.getEventCalls.length, 1)
    assert.equal(relayClient.getEventCalls[0].eventId, withSignal.eventId)
  })

  it('should mark a signal tx without a dust output to the recipient as unverified', async () => {
    const sendResult = await senderUut.send({
      recipientAddr: recipWallet.walletInfo.cashAddress,
      text: 'missing dust',
      signal: true
    })

    // Strip everything but the OP_RETURN output from the mocked chain tx.
    const txData = makeTxDataFromHex({
      txHex: broadcasts[0],
      txid: crypto.createHash('sha256').update(broadcasts[0]).digest('hex'),
      sender: senderWallet.walletInfo.cashAddress,
      recipient: recipWallet.walletInfo.cashAddress,
      time: 1700000000
    })
    txData.vout = txData.vout.filter(vout => vout.scriptPubKey.hex.startsWith('6a'))

    sandbox.stub(recipWallet, 'getTransactions').resolves([{ tx_hash: txData.txid }])
    sandbox.stub(recipWallet, 'getTxData').resolves([txData])

    const messages = await recipUut.read({ addr: recipWallet.walletInfo.cashAddress })
    assert.equal(messages.length, 1)
    assert.equal(messages[0].eventId, sendResult.eventId)
    assert.equal(messages[0].signalTxid, sendResult.signalTxid)
    assert.equal(messages[0].verified, false)
  })

  it('should skip events that cannot be decrypted by the wallet', async () => {
    stubEmptyChain()

    // Inject a relay event that is not decryptable (garbage ciphertext) and
    // tagged for the recipient.
    const junkId = crypto.createHash('sha256').update('junk').digest('hex')
    relayClient.events.set(junkId, {
      id: junkId,
      content: 'deadbeef',
      created_at: Math.floor(Date.now() / 1000),
      tags: [[
        'p',
        MsgOrchestrator.pubKeyToNostrPubKey(recipWallet.walletInfo.publicKey)
      ]]
    })

    const sendResult = await senderUut.send({
      recipientAddr: recipWallet.walletInfo.cashAddress,
      text: 'real message'
    })

    const messages = await recipUut.read({ addr: recipWallet.walletInfo.cashAddress })
    assert.equal(messages.length, 1)
    assert.equal(messages[0].eventId, sendResult.eventId)
    assert.equal(messages[0].text, 'real message')
  })
})
