/*
  An npm JavaScript library for front end web apps. Implements a minimal
  Bitcoin Cash wallet.
*/

/* eslint-disable no-async-promise-executor */

'use strict'

const MemoLib = require('./lib/memo')
const MsgOrchestrator = require('./lib/msg-orchestrator')
const SignalEncoding = require('./lib/signal-encoding')
const RelayClient = require('./lib/relay-client')

// const MeritLib = require('./lib/merit')

class BchMessage {
  constructor (config = {}) {
    if (!config.wallet) {
      throw new Error(
        'minimal-slp-wallet instance must be passed in the config object when instantiating.'
      )
    }
    this.wallet = config.wallet

    this.memo = new MemoLib(config)

    // High-level message orchestrator: send()/read() over Nostr + BCH signal
    // tx + pinned attachments. Optional config.pinClient / config.relayClient.
    this.msg = new MsgOrchestrator(config)

    // this.merit = new MeritLib(config)
  }
}

BchMessage.MsgOrchestrator = MsgOrchestrator
BchMessage.SignalEncoding = SignalEncoding
BchMessage.RelayClient = RelayClient

module.exports = BchMessage
