/*
  Unit tests for the BCH-rail PSFFPP pin payment provider
  (lib/bch-pin-payment-provider.js) and the payment-rail selection logic in
  lib/psffpp-pin-client.js.

  Chris's 12-27 direction: BCH-direct pin payment (paid by the orchestrator's
  injected wallet) is the DEFAULT; x402 (USDC on Base) is an opt-in
  alternative. A fake wallet stands in for minimal-slp-wallet and a fake fetch
  stands in for the stager + pin-service, so these tests never touch the
  network and never hold keys.
*/

// npm libraries
const chai = require('chai')
const assert = chai.assert
const sinon = require('sinon')

// Unit under test
const BchPinPaymentProvider = require('../../lib/bch-pin-payment-provider')
const PsffppPinClient = require('../../lib/psffpp-pin-client')
const X402PaymentProvider = require('../../lib/x402-payment-provider')
const BchMessage = require('../../index')

const CID = 'bafkreievby65vydodeliryzl2dkxfc4y5ig7rtsbkangzifpqiryh5xb64'
const PAYMENT_TXID = 'b'.repeat(64)
const CLAIM_TXID = 'c'.repeat(64)
const PAYOUT_ADDRESS = 'bitcoincash:pvgwrxah5cftxj0upwp04py5qzwqy9hj0xy89svmjw8s9zr90r9tu4xdjnl82'
const WALLET_ADDRESS = 'bitcoincash:qwallet0000000000000000000000000000000000'

function makeResponse (status, body, headers = {}, binary = null) {
  const text = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body))
  return {
    status,
    ok: status >= 200 && status < 300,
    headers,
    text: async () => text,
    json: async () => (body === undefined ? null : (typeof body === 'string' ? JSON.parse(body) : body)),
    arrayBuffer: async () => {
      if (!binary) return new ArrayBuffer(0)
      const buf = Buffer.from(binary)
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    }
  }
}

function makeFetch (handler) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init })
    return handler(url, init, calls)
  }
  fetchImpl.calls = calls
  return fetchImpl
}

// Minimal fake wallet (the surface BchPinPaymentProvider / PsffppPinClient
// uses): walletInfo, send(), getUtxos(), ar.sendTx(), bchjs.
function makeWallet (overrides = {}) {
  const calls = { send: [], broadcast: [] }
  const encodedScripts = []

  class FakeTransactionBuilder {
    constructor () {
      this.inputs = []
      this.outputs = []
      this.signArgs = null
      this.hashTypes = { SIGHASH_ALL: 1 }
    }

    addInput (txid, vout) {
      this.inputs.push([txid, vout])
    }

    addOutput (data, value) {
      this.outputs.push([data, value])
    }

    sign (idx, pair, redeemScript, hashType, value) {
      this.signArgs = [idx, pair, redeemScript, hashType, value]
    }

    build () {
      const self = this
      return {
        byteLength: () => overrides.txByteLength || 250,
        toHex: () => 'deadbeef',
        _builder: self
      }
    }
  }

  const bchjs = {
    Script: {
      opcodes: { OP_RETURN: 106 },
      encode: (chunks) => {
        encodedScripts.push(chunks)
        return Buffer.concat(chunks.map(c => (Buffer.isBuffer(c) ? c : Buffer.from([c]))))
      }
    },
    ECPair: {
      fromWIF: (wif) => ({ wif })
    },
    TransactionBuilder: FakeTransactionBuilder
  }

  const wallet = {
    walletInfo: {
      cashAddress: WALLET_ADDRESS,
      address: WALLET_ADDRESS,
      privateKey: 'test-wif'
    },
    bchjs,
    utxos: {
      utxoStore: {
        bchUtxos: [{ tx_hash: 'a'.repeat(64), tx_pos: 0, value: 10000 }]
      }
    },
    send: async (outputs) => {
      calls.send.push(outputs)
      return PAYMENT_TXID
    },
    getUtxos: async () => ({
      bchUtxos: [{ tx_hash: 'a'.repeat(64), tx_pos: 0, value: 10000 }]
    }),
    ar: {
      sendTx: async (hex) => {
        calls.broadcast.push(hex)
        return CLAIM_TXID
      }
    }
  }

  Object.assign(wallet, overrides.wallet || {})

  return { wallet, calls, encodedScripts }
}

// Happy-path handler for the verified BCH-rail endpoint sequence.
function bchHandler ({ pinUrl, stageUrl, alreadyClaimed = false, claimResponse } = {}) {
  return (url, init, calls) => {
    if (url === `${stageUrl}/ipfs/upload`) {
      return makeResponse(200, { success: true, cid: CID })
    }
    if (url === `${pinUrl}/ipfs/pin-status/${CID}`) {
      if (alreadyClaimed) {
        return makeResponse(200, {
          success: true,
          proofOfBurnTxid: PAYMENT_TXID,
          claimTxid: CLAIM_TXID,
          dataPinned: true
        })
      }
      return makeResponse(404, { success: false, status: 404 })
    }
    if (url === `${pinUrl}/ipfs/payment-address`) {
      return makeResponse(200, { address: PAYOUT_ADDRESS, satsPerMb: 5700, minPaymentSats: 4000 })
    }
    if (url === `${pinUrl}/ipfs/pin-claim`) {
      return makeResponse(200, claimResponse || { success: true })
    }
    throw new Error(`unexpected request in test: ${url} (${calls.length})`)
  }
}

describe('#bch-pin-payment-provider.js', () => {
  let originalPinEnv, originalStageEnv

  beforeEach(() => {
    originalPinEnv = process.env.PSFFPP_PIN_URL_BCH
    originalStageEnv = process.env.PSFFPP_STAGE_URL
    delete process.env.PSFFPP_PIN_URL_BCH
    delete process.env.PSFFPP_STAGE_URL
  })

  afterEach(() => {
    if (originalPinEnv === undefined) delete process.env.PSFFPP_PIN_URL_BCH
    else process.env.PSFFPP_PIN_URL_BCH = originalPinEnv
    if (originalStageEnv === undefined) delete process.env.PSFFPP_STAGE_URL
    else process.env.PSFFPP_STAGE_URL = originalStageEnv
  })

  describe('#constructor', () => {
    it('should require an injected wallet', () => {
      try {
        new BchPinPaymentProvider() // eslint-disable-line no-new
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'requires an injected wallet')
        assert.include(err.message, 'No keys are held by this library')
      }
    })

    it('should default to the verified BCH-rail pin-service and stager hosts', () => {
      const { wallet } = makeWallet()
      const uut = new BchPinPaymentProvider({ wallet })
      assert.equal(uut.pinUrl, 'https://free-bch.fullstack.cash')
      assert.equal(uut.stageUrl, 'https://file-stage.fullstack.cash')
      assert.equal(uut.wallet, wallet)
    })

    it('should read endpoints from PSFFPP_PIN_URL_BCH / PSFFPP_STAGE_URL and allow injection', () => {
      const { wallet } = makeWallet()

      process.env.PSFFPP_PIN_URL_BCH = 'http://localhost:5031/'
      process.env.PSFFPP_STAGE_URL = 'http://localhost:5040/'
      const fromEnv = new BchPinPaymentProvider({ wallet })
      assert.equal(fromEnv.pinUrl, 'http://localhost:5031')
      assert.equal(fromEnv.stageUrl, 'http://localhost:5040')

      const injected = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: 'https://pinservice.example/',
        stageUrl: 'https://stager.example'
      })
      assert.equal(injected.pinUrl, 'https://pinservice.example')
      assert.equal(injected.stageUrl, 'https://stager.example')
    })

    it('should be exported from the package entry point', () => {
      assert.equal(BchMessage.BchPinPaymentProvider, BchPinPaymentProvider)
    })
  })

  describe('#requiredSatsBCH', () => {
    it('should apply the PS010 flat 4,000-sat minimum payment', () => {
      const { requiredSatsBCH } = BchPinPaymentProvider
      assert.equal(requiredSatsBCH({ fileSizeBytes: 50000, satsPerMb: 2000 }), 4000)
      assert.equal(requiredSatsBCH({ fileSizeBytes: 0, satsPerMb: 2000 }), 4000)
      assert.equal(requiredSatsBCH({ fileSizeBytes: 1, satsPerMb: 2000 }), 4000)
      assert.equal(requiredSatsBCH({ fileSizeBytes: 90000, satsPerMb: 2000 }), 4000)
    })

    it('should meter above the floor with decimal MB and integer math', () => {
      const { requiredSatsBCH } = BchPinPaymentProvider
      // 100000 bytes * 2000 sats/MB / 1e6 = 200 (no float drift -> 201)
      assert.equal(requiredSatsBCH({ fileSizeBytes: 100000, satsPerMb: 2000 }), 4000)
      assert.equal(requiredSatsBCH({ fileSizeBytes: 2000000, satsPerMb: 5700 }), 11400)
      assert.equal(requiredSatsBCH({ fileSizeBytes: 1000000, satsPerMb: 5700 }), 5700)
    })

    it('should validate its inputs', () => {
      const { requiredSatsBCH } = BchPinPaymentProvider
      try {
        requiredSatsBCH({ fileSizeBytes: -1, satsPerMb: 2000 })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'fileSizeBytes')
      }
      try {
        requiredSatsBCH({ fileSizeBytes: 1, satsPerMb: 0 })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'satsPerMb')
      }
    })
  })

  describe('#buildClaimScript', () => {
    it('should build OP_RETURN | 00510000 | paymentTxid | cid | filename', () => {
      const { wallet } = makeWallet()
      const script = BchPinPaymentProvider.buildClaimScript(wallet.bchjs, {
        paymentTxid: PAYMENT_TXID,
        cid: CID,
        filename: 'hello.txt'
      })

      assert.isTrue(Buffer.isBuffer(script))
      assert.equal(script[0], 106)
      assert.isTrue(script.includes(Buffer.from('00510000', 'hex')))
      assert.isTrue(script.includes(Buffer.from(PAYMENT_TXID, 'hex')))
      assert.isTrue(script.includes(Buffer.from(CID)))
      assert.isTrue(script.includes(Buffer.from('hello.txt')))
    })

    it('should reject a malformed payment txid', () => {
      const { wallet } = makeWallet()
      try {
        BchPinPaymentProvider.buildClaimScript(wallet.bchjs, {
          paymentTxid: 'not-a-txid',
          cid: CID,
          filename: 'hello.txt'
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, '64 hex character')
      }
    })
  })

  describe('#pin', () => {
    const pinUrl = 'https://pin.example'
    const stageUrl = 'https://stage.example'

    it('should run the full BCH flow: upload -> quote -> pay -> claim -> submit', async () => {
      const { wallet, calls } = makeWallet()
      const fetchImpl = makeFetch(bchHandler({ pinUrl, stageUrl }))
      const claimTxBuilder = sinon.stub().resolves(CLAIM_TXID)

      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: fetchImpl,
        claimTxBuilder
      })

      const plain = Buffer.from('hello bch rail attachment')
      const result = await uut.pin(plain, 'hello.txt')

      // Receipt shape: { cid, size, paymentTxid, claimTxid }.
      assert.equal(result.cid, CID)
      assert.equal(result.size, plain.length)
      assert.equal(result.paymentTxid, PAYMENT_TXID)
      assert.equal(result.claimTxid, CLAIM_TXID)
      assert.equal(result.satsPaid, 4000)
      assert.equal(result.payoutAddress, PAYOUT_ADDRESS)

      // Verified endpoint sequence.
      assert.equal(fetchImpl.calls.length, 4)
      assert.equal(fetchImpl.calls[0].url, `${stageUrl}/ipfs/upload`)
      assert.equal(fetchImpl.calls[0].init.method, 'POST')
      assert.equal(fetchImpl.calls[1].url, `${pinUrl}/ipfs/pin-status/${CID}`)
      assert.equal(fetchImpl.calls[1].init.method, 'GET')
      assert.equal(fetchImpl.calls[2].url, `${pinUrl}/ipfs/payment-address`)
      assert.equal(fetchImpl.calls[2].init.method, 'GET')
      assert.equal(fetchImpl.calls[3].url, `${pinUrl}/ipfs/pin-claim`)
      assert.equal(fetchImpl.calls[3].init.method, 'POST')

      // Upload is multipart with the file field + filename.
      const form = fetchImpl.calls[0].init.body
      assert.isFunction(form.get)
      const file = form.get('file')
      assert.equal(file.name, 'hello.txt')
      assert.equal(file.size, plain.length)

      // Payment TX: quoted sats to the quoted payout address via the wallet.
      assert.equal(calls.send.length, 1)
      assert.deepEqual(calls.send[0], [{ address: PAYOUT_ADDRESS, amountSat: 4000 }])

      // Claim TX carries the payment txid (field 2) and the CID/filename.
      assert.equal(claimTxBuilder.callCount, 1)
      const builderArgs = claimTxBuilder.args[0][0]
      assert.equal(builderArgs.cid, CID)
      assert.equal(builderArgs.filename, 'hello.txt')
      assert.equal(builderArgs.paymentTxid, PAYMENT_TXID)
      assert.equal(builderArgs.wallet, wallet)

      // Pin claim body: proofOfBurnTxid carries the payment txid (PS010 §5.2).
      assert.deepEqual(JSON.parse(fetchImpl.calls[3].init.body), {
        proofOfBurnTxid: PAYMENT_TXID,
        cid: CID,
        claimTxid: CLAIM_TXID,
        filename: 'hello.txt',
        address: WALLET_ADDRESS
      })
    })

    it('should quote the metered price for a larger file', async () => {
      const { wallet, calls } = makeWallet()
      const fetchImpl = makeFetch(bchHandler({ pinUrl, stageUrl }))
      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: fetchImpl,
        claimTxBuilder: async () => CLAIM_TXID
      })

      // 2 MB at 5700 sats/MB = 11400 sats (above the 4,000 floor).
      const buf = Buffer.alloc(2000000, 1)
      const result = await uut.pin(buf, 'big.bin')

      assert.equal(result.satsPaid, 11400)
      assert.deepEqual(calls.send[0], [{ address: PAYOUT_ADDRESS, amountSat: 11400 }])
    })

    it('should not pay again when the pin-service already holds a claim for the CID', async () => {
      const { wallet, calls } = makeWallet()
      const fetchImpl = makeFetch(bchHandler({ pinUrl, stageUrl, alreadyClaimed: true }))
      const claimTxBuilder = sinon.stub().resolves(CLAIM_TXID)
      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: fetchImpl,
        claimTxBuilder
      })

      const result = await uut.pin(Buffer.from('data'), 'data.bin')

      assert.equal(result.cid, CID)
      assert.isTrue(result.alreadyClaimed)
      assert.equal(result.size, 4)
      assert.equal(result.filename, 'data.bin')
      assert.equal(result.paymentTxid, PAYMENT_TXID)
      assert.equal(result.claimTxid, CLAIM_TXID)
      assert.isTrue(result.dataPinned)

      // No payment, no claim TX, no pin-claim submit.
      assert.equal(calls.send.length, 0)
      assert.equal(claimTxBuilder.callCount, 0)
      assert.equal(fetchImpl.calls.length, 2)
    })

    it('should skip on the live flat pin-status record shape and rebuild the full receipt', async () => {
      const { wallet, calls } = makeWallet()
      const liveRecord = {
        _id: '6b319893ad7a7258efdf13e2',
        proofOfBurnTxid: PAYMENT_TXID,
        cid: CID,
        filename: 'gate-att.txt',
        claimTxid: CLAIM_TXID,
        height: 983611,
        blockHeight: 983611,
        satsPaid: 4000,
        payoutAddress: PAYOUT_ADDRESS,
        paymentKind: 'bch-pool',
        validClaim: true,
        dataPinned: true,
        endpoint: 'getPinStatus',
        success: true,
        status: 200
      }
      const fetchImpl = makeFetch((url, init, fetchCalls) => {
        if (url === `${stageUrl}/ipfs/upload`) return makeResponse(200, { success: true, cid: CID })
        if (url === `${pinUrl}/ipfs/pin-status/${CID}`) return makeResponse(200, liveRecord)
        throw new Error(`unexpected request in test: ${url} (${fetchCalls.length})`)
      })
      const claimTxBuilder = sinon.stub().resolves(CLAIM_TXID)
      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: fetchImpl,
        claimTxBuilder
      })

      const plain = Buffer.from('gate attachment')
      const result = await uut.pin(plain, 'gate-att.txt')

      assert.equal(result.cid, CID)
      assert.equal(result.size, plain.length)
      assert.equal(result.filename, 'gate-att.txt')
      assert.equal(result.paymentTxid, PAYMENT_TXID)
      assert.equal(result.claimTxid, CLAIM_TXID)
      assert.equal(result.satsPaid, 4000)
      assert.equal(result.payoutAddress, PAYOUT_ADDRESS)
      assert.isTrue(result.alreadyClaimed)
      assert.isTrue(result.dataPinned)

      // No quote, payment send, claim TX broadcast, or pin-claim submit.
      assert.equal(fetchImpl.calls.length, 2)
      assert.equal(fetchImpl.calls[0].url, `${stageUrl}/ipfs/upload`)
      assert.equal(fetchImpl.calls[1].url, `${pinUrl}/ipfs/pin-status/${CID}`)
      assert.equal(calls.send.length, 0)
      assert.equal(calls.broadcast.length, 0)
      assert.equal(claimTxBuilder.callCount, 0)
    })

    it('should skip when the pin-status record is nested in a success wrapper or array', async () => {
      const record = {
        _id: 'nested',
        proofOfBurnTxid: PAYMENT_TXID,
        cid: CID,
        filename: 'nested.bin',
        claimTxid: CLAIM_TXID,
        dataPinned: true
      }
      const shapes = [
        { success: true, data: record },
        { success: true, result: record },
        [record],
        { success: true, data: [record] }
      ]

      for (let i = 0; i < shapes.length; i++) {
        const { wallet, calls } = makeWallet()
        const fetchImpl = makeFetch((url) => {
          if (url === `${stageUrl}/ipfs/upload`) return makeResponse(200, { success: true, cid: CID })
          if (url === `${pinUrl}/ipfs/pin-status/${CID}`) return makeResponse(200, shapes[i])
          throw new Error(`unexpected request in test: ${url}`)
        })
        const claimTxBuilder = sinon.stub().resolves(CLAIM_TXID)
        const uut = new BchPinPaymentProvider({
          wallet,
          pinUrlBch: pinUrl,
          stageUrl,
          fetch: fetchImpl,
          claimTxBuilder
        })

        const buf = Buffer.from('nested data')
        const result = await uut.pin(buf, 'nested.bin')

        assert.equal(result.cid, CID, `shape ${i}`)
        assert.equal(result.size, buf.length, `shape ${i}`)
        assert.equal(result.filename, 'nested.bin', `shape ${i}`)
        assert.equal(result.paymentTxid, PAYMENT_TXID, `shape ${i}`)
        assert.equal(result.claimTxid, CLAIM_TXID, `shape ${i}`)
        assert.isTrue(result.alreadyClaimed, `shape ${i}`)
        assert.equal(calls.send.length, 0, `shape ${i}`)
        assert.equal(calls.broadcast.length, 0, `shape ${i}`)
        assert.equal(claimTxBuilder.callCount, 0, `shape ${i}`)
      }
    })

    it('should treat a 200 pin-status record with no claimTxid as not claimed and run the fresh flow', async () => {
      const { wallet, calls } = makeWallet()
      const fetchImpl = makeFetch((url, init, fetchCalls) => {
        if (url === `${stageUrl}/ipfs/upload`) return makeResponse(200, { success: true, cid: CID })
        if (url === `${pinUrl}/ipfs/pin-status/${CID}`) {
          return makeResponse(200, {
            success: true,
            proofOfBurnTxid: PAYMENT_TXID,
            cid: CID,
            filename: 'data.bin',
            dataPinned: true
          })
        }
        if (url === `${pinUrl}/ipfs/payment-address`) {
          return makeResponse(200, { address: PAYOUT_ADDRESS, satsPerMb: 5700, minPaymentSats: 4000 })
        }
        if (url === `${pinUrl}/ipfs/pin-claim`) return makeResponse(200, { success: true })
        throw new Error(`unexpected request in test: ${url} (${fetchCalls.length})`)
      })
      const claimTxBuilder = sinon.stub().resolves(CLAIM_TXID)
      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: fetchImpl,
        claimTxBuilder
      })

      const buf = Buffer.from('data')
      const result = await uut.pin(buf, 'data.bin')

      assert.equal(result.cid, CID)
      assert.equal(result.size, buf.length)
      assert.isUndefined(result.alreadyClaimed)
      assert.equal(result.paymentTxid, PAYMENT_TXID)
      assert.equal(result.claimTxid, CLAIM_TXID)

      // Fresh flow: upload, pin-status, quote, submit + one payment + one claim.
      assert.equal(fetchImpl.calls.length, 4)
      assert.equal(calls.send.length, 1)
      assert.equal(claimTxBuilder.callCount, 1)
    })

    it('should fail before uploading when the wallet can not pay', async () => {
      const { wallet } = makeWallet({ wallet: { send: undefined } })
      const fetchImpl = makeFetch(() => makeResponse(200, {}))
      const uut = new BchPinPaymentProvider({ wallet, pinUrlBch: pinUrl, stageUrl, fetch: fetchImpl })

      try {
        await uut.pin(Buffer.from('data'), 'data.bin')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'can not pay')
        assert.include(err.message, 'send()')
      }

      // Nothing was uploaded/published without a way to pay.
      assert.equal(fetchImpl.calls.length, 0)
    })

    it('should fail before uploading when the Pin Claim TX can not be built', async () => {
      const { wallet } = makeWallet({ wallet: { bchjs: undefined } })
      const fetchImpl = makeFetch(() => makeResponse(200, {}))
      const uut = new BchPinPaymentProvider({ wallet, pinUrlBch: pinUrl, stageUrl, fetch: fetchImpl })

      try {
        await uut.pin(Buffer.from('data'), 'data.bin')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'requires wallet.bchjs')
        assert.include(err.message, 'claimTxBuilder')
      }

      assert.equal(fetchImpl.calls.length, 0)
    })

    it('should fail before uploading when the wallet has no address', async () => {
      const { wallet } = makeWallet({ wallet: { walletInfo: {} } })
      const fetchImpl = makeFetch(() => makeResponse(200, {}))
      const uut = new BchPinPaymentProvider({ wallet, pinUrlBch: pinUrl, stageUrl, fetch: fetchImpl })

      try {
        await uut.pin(Buffer.from('data'), 'data.bin')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'cashAddress')
      }

      assert.equal(fetchImpl.calls.length, 0)
    })

    it('should validate buffer and name', async () => {
      const { wallet } = makeWallet()
      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: makeFetch(() => makeResponse(200, {})),
        claimTxBuilder: async () => CLAIM_TXID
      })

      try {
        await uut.pin(Buffer.alloc(0), 'empty.txt')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'non-empty buffer')
      }

      try {
        await uut.pin(Buffer.from('x'), '')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'non-empty file name')
      }
    })

    it('should throw with the service message when the upload fails', async () => {
      const { wallet } = makeWallet()
      const fetchImpl = makeFetch(() => makeResponse(500, { error: 'helia addFile failed' }))
      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: fetchImpl,
        claimTxBuilder: async () => CLAIM_TXID
      })

      try {
        await uut.pin(Buffer.from('data'), 'data.bin')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'PSFFPP upload failed')
        assert.include(err.message, 'HTTP 500')
        assert.include(err.message, 'helia addFile failed')
      }
    })

    it('should throw when the upload does not return a CID', async () => {
      const { wallet } = makeWallet()
      const fetchImpl = makeFetch(() => makeResponse(200, { success: true, hash: 'no cid' }))
      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: fetchImpl,
        claimTxBuilder: async () => CLAIM_TXID
      })

      try {
        await uut.pin(Buffer.from('data'), 'data.bin')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'did not return a CID')
      }
    })

    it('should refuse to pay when the quote has no payout address or rate', async () => {
      const { wallet, calls } = makeWallet()
      const fetchImpl = makeFetch((url) => {
        if (url.endsWith('/ipfs/upload')) return makeResponse(200, { cid: CID })
        if (url.includes('/ipfs/pin-status/')) return makeResponse(404, {})
        return makeResponse(200, { satsPerMb: 5700 })
      })
      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: fetchImpl,
        claimTxBuilder: async () => CLAIM_TXID
      })

      try {
        await uut.pin(Buffer.from('data'), 'data.bin')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'did not return a payout address')
        assert.include(err.message, 'Refusing to pay')
      }

      assert.equal(calls.send.length, 0)
    })

    it('should not submit the claim when the payment broadcast returns no txid', async () => {
      const { wallet } = makeWallet({ wallet: { send: async () => null } })
      const fetchImpl = makeFetch(bchHandler({ pinUrl, stageUrl }))
      const claimTxBuilder = sinon.stub().resolves(CLAIM_TXID)
      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: fetchImpl,
        claimTxBuilder
      })

      try {
        await uut.pin(Buffer.from('data'), 'data.bin')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'did not return a transaction ID')
      }

      assert.equal(claimTxBuilder.callCount, 0)
      // upload + pin-status + payment-address only; no pin-claim submit.
      assert.equal(fetchImpl.calls.length, 3)
    })

    it('should report both txids when the pin-service rejects the claim (F3)', async () => {
      const { wallet } = makeWallet()
      const fetchImpl = makeFetch(bchHandler({
        pinUrl,
        stageUrl,
        claimResponse: {
          success: false,
          details: `F3: Claim TX ${CLAIM_TXID} is not confirmed. Rejecting pin claim.`
        }
      }))
      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: fetchImpl,
        claimTxBuilder: async () => CLAIM_TXID
      })

      try {
        await uut.pin(Buffer.from('data'), 'data.bin')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'F3: Claim TX')
        assert.include(err.message, 'not confirmed')
        assert.include(err.message, 'Do NOT re-pay')
        assert.equal(err.paymentTxid, PAYMENT_TXID)
        assert.equal(err.claimTxid, CLAIM_TXID)
        assert.equal(err.cid, CID)
        assert.equal(err.filename, 'data.bin')
      }
    })

    it('should build and broadcast the Pin Claim TX inline with wallet.bchjs', async () => {
      const { wallet, calls, encodedScripts } = makeWallet()
      const fetchImpl = makeFetch(bchHandler({ pinUrl, stageUrl }))
      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: fetchImpl
      })

      const result = await uut.pin(Buffer.from('inline claim'), 'inline.txt')

      assert.equal(result.claimTxid, CLAIM_TXID)
      assert.equal(result.paymentTxid, PAYMENT_TXID)

      // The claim OP_RETURN was built from the payment txid + CID + filename.
      assert.equal(encodedScripts.length, 1)
      const chunks = encodedScripts[0]
      assert.equal(chunks[0], 106)
      assert.equal(chunks[1].toString('hex'), '00510000')
      assert.equal(chunks[2].toString('hex'), PAYMENT_TXID)
      assert.equal(chunks[3].toString('utf8'), CID)
      assert.equal(chunks[4].toString('utf8'), 'inline.txt')

      // The signed claim TX was broadcast through the wallet's own path.
      assert.deepEqual(calls.broadcast, ['deadbeef'])
    })

    it('should raise the claim TX fee above the 500-sat floor for a large signed TX', async () => {
      const { wallet, calls } = makeWallet({ txByteLength: 600 })
      const fetchImpl = makeFetch(bchHandler({ pinUrl, stageUrl }))
      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: fetchImpl,
        feeRateSatPerByte: 1
      })

      const result = await uut.pin(Buffer.from('big claim tx'), 'big.txt')
      assert.equal(result.claimTxid, CLAIM_TXID)
      assert.equal(calls.broadcast.length, 1)
    })

    it('should fail closed when the wallet has no spendable UTXO for the claim fee', async () => {
      const { wallet } = makeWallet({
        wallet: {
          getUtxos: async () => ({ bchUtxos: [{ tx_hash: 'a'.repeat(64), tx_pos: 0, value: 600 }] }),
          utxos: { utxoStore: { bchUtxos: [] } }
        }
      })
      const fetchImpl = makeFetch(bchHandler({ pinUrl, stageUrl }))
      const uut = new BchPinPaymentProvider({
        wallet,
        pinUrlBch: pinUrl,
        stageUrl,
        fetch: fetchImpl
      })

      try {
        await uut.pin(Buffer.from('data'), 'data.bin')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'no BCH UTXO big enough')
      }
    })
  })
})

describe('#psffpp-pin-client.js payment rail selection', () => {
  const pinUrl = 'https://pin.example'
  const stageUrl = 'https://stage.example'

  it('should default to the BCH rail when a wallet is injected', () => {
    const { wallet } = makeWallet()
    const uut = new PsffppPinClient({ wallet })

    assert.equal(uut.rail, 'bch')
    assert.instanceOf(uut.bchPaymentProvider, BchPinPaymentProvider)
    assert.equal(uut.bchPaymentProvider.wallet, wallet)
    assert.isNull(uut.paymentProvider)
  })

  it('should default to the BCH rail even when an x402 signer is also present', () => {
    const { wallet } = makeWallet()
    const signer = { address: '0x' + 'a'.repeat(40), signTypedData: async () => '0x00' }
    const uut = new PsffppPinClient({ wallet, signer })

    // Chris 12-27: BCH-direct is the DEFAULT; x402 is opt-in.
    assert.equal(uut.rail, 'bch')
    assert.instanceOf(uut.bchPaymentProvider, BchPinPaymentProvider)
    assert.isNull(uut.paymentProvider)
  })

  it('should use the opt-in x402 rail when only an EVM signer is injected', () => {
    const signer = { address: '0x' + 'a'.repeat(40), signTypedData: async () => '0x00' }
    const uut = new PsffppPinClient({ signer })

    assert.equal(uut.rail, 'x402')
    assert.instanceOf(uut.paymentProvider, X402PaymentProvider)
    assert.equal(uut.paymentProvider.signer, signer)
    assert.isNull(uut.bchPaymentProvider)
  })

  it('should use the x402 rail when only a paymentProvider is injected', () => {
    const paymentProvider = { createPaymentHeaders: async () => ({}) }
    const uut = new PsffppPinClient({ paymentProvider })

    assert.equal(uut.rail, 'x402')
    assert.equal(uut.paymentProvider, paymentProvider)
  })

  it('should throw a clear not-configured error before upload when neither rail is configured', async () => {
    const fetchImpl = makeFetch(() => makeResponse(200, {}))
    const uut = new PsffppPinClient({ fetch: fetchImpl })

    assert.isNull(uut.rail)
    assert.isNull(uut.bchPaymentProvider)
    assert.isNull(uut.paymentProvider)

    try {
      await uut.pin(Buffer.from('hello'), 'hello.txt')
      assert.fail('Unexpected result')
    } catch (err) {
      assert.include(err.message, 'not configured to pay')
      assert.include(err.message, 'config.wallet')
      assert.include(err.message, 'config.signer')
      assert.include(err.message, 'config.paymentProvider')
      assert.include(err.message, 'download() works without a signer')
    }

    // Nothing was uploaded/published without a way to pay.
    assert.equal(fetchImpl.calls.length, 0)
  })

  it('should honour an explicit config.rail force, even when both rails are configured', () => {
    const { wallet } = makeWallet()
    const signer = { address: '0x' + 'a'.repeat(40), signTypedData: async () => '0x00' }

    const forcedX402 = new PsffppPinClient({ wallet, signer, rail: 'x402' })
    assert.equal(forcedX402.rail, 'x402')
    assert.instanceOf(forcedX402.paymentProvider, X402PaymentProvider)
    assert.isNull(forcedX402.bchPaymentProvider)

    const forcedBch = new PsffppPinClient({ wallet, signer, rail: 'bch' })
    assert.equal(forcedBch.rail, 'bch')
    assert.instanceOf(forcedBch.bchPaymentProvider, BchPinPaymentProvider)
    assert.isNull(forcedBch.paymentProvider)
  })

  it('should honour an injected bchPaymentProvider as an explicit provider', async () => {
    const provider = { pin: sinon.stub().resolves({ cid: CID, size: 5, paymentTxid: PAYMENT_TXID, claimTxid: CLAIM_TXID }) }
    const uut = new PsffppPinClient({ bchPaymentProvider: provider })

    assert.equal(uut.rail, 'bch')
    assert.equal(uut.bchPaymentProvider, provider)

    const result = await uut.pin(Buffer.from('hello'), 'hello.txt')
    assert.equal(result.cid, CID)
    assert.equal(result.claimTxid, CLAIM_TXID)
    assert.equal(provider.pin.callCount, 1)
    assert.isTrue(Buffer.isBuffer(provider.pin.args[0][0]))
    assert.equal(provider.pin.args[0][1], 'hello.txt')
  })

  it('should throw on an unknown forced rail', () => {
    const { wallet } = makeWallet()
    try {
      new PsffppPinClient({ wallet, rail: 'lightning' }) // eslint-disable-line no-new
      assert.fail('Unexpected result')
    } catch (err) {
      assert.include(err.message, 'unknown config.rail')
      assert.include(err.message, 'bch')
      assert.include(err.message, 'x402')
    }
  })

  it('should throw when the x402 rail is forced without a signer or paymentProvider', () => {
    try {
      new PsffppPinClient({ rail: 'x402' }) // eslint-disable-line no-new
      assert.fail('Unexpected result')
    } catch (err) {
      assert.include(err.message, 'config.rail "x402" requires')
      assert.include(err.message, 'config.signer')
      assert.include(err.message, 'config.paymentProvider')
    }
  })

  it('should throw when the BCH rail is forced without a wallet', () => {
    try {
      new PsffppPinClient({ rail: 'bch' }) // eslint-disable-line no-new
      assert.fail('Unexpected result')
    } catch (err) {
      assert.include(err.message, 'BCH rail requires an injected wallet')
    }
  })

  it('should drive the full BCH pin flow through PsffppPinClient.pin()', async () => {
    const { wallet, calls } = makeWallet()
    const fetchImpl = makeFetch(bchHandler({ pinUrl, stageUrl }))
    const uut = new PsffppPinClient({
      wallet,
      pinUrlBch: pinUrl,
      stageUrl,
      fetch: fetchImpl,
      claimTxBuilder: async () => CLAIM_TXID
    })

    const plain = Buffer.from('orchestrator attachment')
    const result = await uut.pin(plain, 'attachment.bin')

    assert.equal(result.cid, CID)
    assert.equal(result.size, plain.length)
    assert.equal(result.paymentTxid, PAYMENT_TXID)
    assert.equal(result.claimTxid, CLAIM_TXID)
    assert.equal(calls.send.length, 1)
    assert.equal(fetchImpl.calls.length, 4)
  })

  it('should keep download() free and signer-free on the default rail', async () => {
    const payload = Buffer.from([0x01, 0x02, 0x03])
    const downloadUrl = 'https://download.example'
    const fetchImpl = makeFetch(() => makeResponse(200, undefined, {}, payload))
    const { wallet } = makeWallet()
    const uut = new PsffppPinClient({ wallet, downloadUrl, fetch: fetchImpl })

    const result = await uut.download(CID)

    assert.isTrue(Buffer.isBuffer(result))
    assert.isTrue(result.equals(payload))
    assert.equal(fetchImpl.calls[0].url, `${downloadUrl}/ipfs/download/${CID}`)
    assert.equal(fetchImpl.calls[0].init.method, 'GET')
  })
})
