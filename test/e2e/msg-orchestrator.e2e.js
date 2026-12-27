/*
  OPTIONAL real-network end-to-end test for the message orchestrator.

  Skipped by default. To run it, provide:
  - E2E_WIF: WIF private key of a funded BCH wallet (sender AND recipient wallet
    for the simplest round trip; the message is sent to the wallet's own
    address).
  - Optional E2E_RELAY_WS: Nostr relay websocket URL.
  - The host needs `bch-nostr` and `nostr` installed for the default
    RelayClient, and a pinClient if attachments are tested.

  Example:
    E2E_WIF=L2... npx mocha --timeout 120000 test/e2e/msg-orchestrator.e2e.js
*/

// npm libraries
const chai = require('chai')
const assert = chai.assert
const BchWallet = require('minimal-slp-wallet')

// Unit under test
const MsgOrchestrator = require('../../lib/msg-orchestrator')

const runE2E = Boolean(process.env.E2E_WIF)

;(runE2E ? describe : describe.skip)('#msg-orchestrator e2e', () => {
  let wallet, uut

  before(async () => {
    wallet = new BchWallet(process.env.E2E_WIF, { noUpdate: true })
    await wallet.walletInfoPromise

    const config = { wallet }
    if (process.env.E2E_RELAY_WS) config.relayWs = process.env.E2E_RELAY_WS
    uut = new MsgOrchestrator(config)

    await wallet.getUtxos()
  })

  it('should send and read back an E2EE text message with a signal tx', async () => {
    const addr = wallet.walletInfo.cashAddress

    const sendResult = await uut.send({
      recipientAddr: addr,
      text: `e2e test message ${Date.now()}`,
      signal: true
    })

    console.log('sendResult: ', sendResult)

    assert.isString(sendResult.eventId)
    assert.isString(sendResult.signalTxid)

    const messages = await uut.read({ addr })
    console.log('messages: ', JSON.stringify(messages, null, 2))

    const found = messages.find(msg => msg.eventId === sendResult.eventId)
    assert.isObject(found)
    assert.equal(found.signalTxid, sendResult.signalTxid)
  })
})
