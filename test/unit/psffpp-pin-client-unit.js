/*
  Unit tests for the PSFFPP pin client (lib/psffpp-pin-client.js) and the
  x402 payment provider helper (lib/x402-payment-provider.js).

  A fake fetch stands in for the public x402 stager / download gateway, and
  a fake payment provider stands in for the EIP-3009 signer, so these tests
  never touch the network and never hold keys.
*/

// npm libraries
const chai = require('chai')
const assert = chai.assert
const sinon = require('sinon')

// Unit under test
const PsffppPinClient = require('../../lib/psffpp-pin-client')
const X402PaymentProvider = require('../../lib/x402-payment-provider')
const BchMessage = require('../../index')

const CID = 'bafkreievby65vydodeliryzl2dkxfc4y5ig7rtsbkangzifpqiryh5xb64'

const PAYMENT_REQUIRED = {
  x402Version: 2,
  error: 'PAYMENT-SIGNATURE header is required',
  resource: { url: 'https://file-hosting.cashstack.nl/ipfs/generatePinClaim' },
  accepts: [{
    scheme: 'exact',
    network: 'eip155:8453',
    amount: '4200',
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    payTo: '0xA0E13bFE195837Ac5cCd155E2dD7ab7615a16B30',
    maxTimeoutSeconds: 60,
    extra: { name: 'USD Coin', version: '2' }
  }]
}

const SETTLEMENT = { success: true, transaction: '0x' + '1'.repeat(64) }

function base64Json (obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64')
}

// Fake fetch response with the small surface PsffppPinClient uses.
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

function hasHeader (init, name) {
  const headers = (init && init.headers) || {}
  const lower = name.toLowerCase()
  return Object.keys(headers).some(key => key.toLowerCase() === lower)
}

function headerValue (init, name) {
  const headers = (init && init.headers) || {}
  const lower = name.toLowerCase()
  const key = Object.keys(headers).find(k => k.toLowerCase() === lower)
  return key ? headers[key] : undefined
}

describe('#psffpp-pin-client.js', () => {
  let sandbox, originalPinEnv

  beforeEach(() => {
    sandbox = sinon.createSandbox()
    originalPinEnv = process.env.PSFFPP_PIN_URL
    delete process.env.PSFFPP_PIN_URL
  })

  afterEach(() => {
    sandbox.restore()
    if (originalPinEnv === undefined) {
      delete process.env.PSFFPP_PIN_URL
    } else {
      process.env.PSFFPP_PIN_URL = originalPinEnv
    }
  })

  describe('#constructor', () => {
    it('should default to the public x402 stager endpoint', () => {
      const uut = new PsffppPinClient()
      assert.equal(uut.pinUrl, 'https://file-hosting.cashstack.nl')
      assert.equal(uut.downloadUrl, 'https://free-bch.fullstack.cash')
    })

    it('should read the pin URL from PSFFPP_PIN_URL and allow injection', () => {
      process.env.PSFFPP_PIN_URL = 'http://localhost:5040/'
      const fromEnv = new PsffppPinClient()
      assert.equal(fromEnv.pinUrl, 'http://localhost:5040')

      const injected = new PsffppPinClient({
        pinUrl: 'https://stager.example',
        downloadUrl: 'https://download.example/'
      })
      assert.equal(injected.pinUrl, 'https://stager.example')
      assert.equal(injected.downloadUrl, 'https://download.example')
    })

    it('should expose the ②a pinClient interface shape', () => {
      const uut = new PsffppPinClient()
      assert.isFunction(uut.pin)
      assert.isFunction(uut.download)
    })

    it('should build an X402PaymentProvider when a signer is injected', () => {
      const signer = { address: '0x' + 'a'.repeat(40), signTypedData: async () => '0x00' }
      const uut = new PsffppPinClient({ signer })
      assert.instanceOf(uut.paymentProvider, X402PaymentProvider)
      assert.equal(uut.paymentProvider.signer, signer)
    })

    it('should be exported from the package entry point', () => {
      assert.equal(BchMessage.PsffppPinClient, PsffppPinClient)
      assert.equal(BchMessage.X402PaymentProvider, X402PaymentProvider)
    })
  })

  describe('#pin', () => {
    const pinUrl = 'https://pin.example'

    it('should throw a clear not-configured error without a signer, before any upload', async () => {
      const fetchImpl = makeFetch(() => makeResponse(200, {}))
      const uut = new PsffppPinClient({ pinUrl, fetch: fetchImpl })

      try {
        await uut.pin(Buffer.from('hello'), 'hello.txt')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'not configured to pay')
        assert.include(err.message, 'config.signer')
        assert.include(err.message, 'config.paymentProvider')
        assert.include(err.message, 'download() works without a signer')
      }

      // Nothing was uploaded/published without a way to pay for the pin.
      assert.equal(fetchImpl.calls.length, 0)
    })

    it('should validate buffer and name', async () => {
      const uut = new PsffppPinClient({
        pinUrl,
        fetch: makeFetch(() => makeResponse(200, {})),
        paymentProvider: { createPaymentHeaders: async () => ({}) }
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

    it('should upload, follow the 402 -> sign -> retry flow, and return { cid, size }', async () => {
      const plain = Buffer.from('top secret attachment')
      const createPaymentHeaders = sandbox.stub().resolves({
        'PAYMENT-SIGNATURE': 'signed-x402-payload'
      })

      const fetchImpl = makeFetch((url, init, calls) => {
        if (url === `${pinUrl}/ipfs/upload`) {
          return makeResponse(200, { cid: CID, size: plain.length })
        }
        if (url === `${pinUrl}/ipfs/generatePinClaim`) {
          if (!hasHeader(init, 'PAYMENT-SIGNATURE')) {
            return makeResponse(402, {}, { 'PAYMENT-REQUIRED': base64Json(PAYMENT_REQUIRED) })
          }
          // Paid retry: echo the claim receipt + settlement header.
          return makeResponse(
            200,
            { success: true, paymentTxid: 'p'.repeat(64), claimTxid: 'c'.repeat(64) },
            { 'PAYMENT-RESPONSE': base64Json(SETTLEMENT) }
          )
        }
        throw new Error(`unexpected request in test: ${url} (${calls.length})`)
      })

      const uut = new PsffppPinClient({
        pinUrl,
        fetch: fetchImpl,
        paymentProvider: { createPaymentHeaders }
      })

      const result = await uut.pin(plain, 'secret.txt')

      assert.equal(result.cid, CID)
      assert.equal(result.size, plain.length)
      assert.equal(result.paymentTxid, 'p'.repeat(64))
      assert.equal(result.claimTxid, 'c'.repeat(64))
      assert.deepEqual(result.settlement, SETTLEMENT)

      // Request sequence: upload -> unpaid claim -> paid retry.
      assert.equal(fetchImpl.calls.length, 3)
      assert.equal(fetchImpl.calls[0].url, `${pinUrl}/ipfs/upload`)
      assert.equal(fetchImpl.calls[0].init.method, 'POST')

      // The upload is multipart with the file field and filename.
      const form = fetchImpl.calls[0].init.body
      assert.isFunction(form.get)
      const file = form.get('file')
      assert.equal(file.name, 'secret.txt')
      assert.equal(file.size, plain.length)

      // Unpaid claim body is JSON { cid, filename }.
      assert.equal(fetchImpl.calls[1].url, `${pinUrl}/ipfs/generatePinClaim`)
      assert.deepEqual(JSON.parse(fetchImpl.calls[1].init.body), { cid: CID, filename: 'secret.txt' })

      // The decoded PaymentRequired payload was handed to the payment provider.
      assert.equal(createPaymentHeaders.callCount, 1)
      assert.deepEqual(createPaymentHeaders.args[0][0], PAYMENT_REQUIRED)

      // The paid retry carried the payment signature header + claim body.
      assert.equal(fetchImpl.calls[2].url, `${pinUrl}/ipfs/generatePinClaim`)
      assert.equal(headerValue(fetchImpl.calls[2].init, 'PAYMENT-SIGNATURE'), 'signed-x402-payload')
      assert.deepEqual(JSON.parse(fetchImpl.calls[2].init.body), { cid: CID, filename: 'secret.txt' })
    })

    it('should decode a PaymentRequired payload carried in the 402 body', async () => {
      const createPaymentHeaders = sandbox.stub().resolves({ 'PAYMENT-SIGNATURE': 'sig' })
      const fetchImpl = makeFetch((url, init) => {
        if (url.endsWith('/ipfs/upload')) return makeResponse(200, { cid: CID })
        if (!hasHeader(init, 'PAYMENT-SIGNATURE')) return makeResponse(402, PAYMENT_REQUIRED)
        return makeResponse(200, { success: true, claimTxid: 'c'.repeat(64) })
      })
      const uut = new PsffppPinClient({
        pinUrl,
        fetch: fetchImpl,
        paymentProvider: { createPaymentHeaders }
      })

      const result = await uut.pin(Buffer.from('data'), 'data.bin')

      assert.equal(result.cid, CID)
      assert.equal(createPaymentHeaders.callCount, 1)
      assert.deepEqual(createPaymentHeaders.args[0][0], PAYMENT_REQUIRED)
    })

    it('should return the existing claim on a 200 without charging (already pinned)', async () => {
      const createPaymentHeaders = sandbox.stub().resolves({ 'PAYMENT-SIGNATURE': 'sig' })
      const fetchImpl = makeFetch((url) => {
        if (url.endsWith('/ipfs/upload')) return makeResponse(200, { cid: CID })
        return makeResponse(200, { success: true, alreadyPinned: true, claimTxid: 'c'.repeat(64) })
      })
      const uut = new PsffppPinClient({
        pinUrl,
        fetch: fetchImpl,
        paymentProvider: { createPaymentHeaders }
      })

      const result = await uut.pin(Buffer.from('data'), 'data.bin')

      assert.equal(result.cid, CID)
      assert.isTrue(result.alreadyPinned)
      assert.equal(createPaymentHeaders.callCount, 0)
      assert.equal(fetchImpl.calls.length, 2)
    })

    it('should throw a clear error when the upload does not return a CID', async () => {
      const fetchImpl = makeFetch(() => makeResponse(200, { hash: 'no cid here' }))
      const uut = new PsffppPinClient({
        pinUrl,
        fetch: fetchImpl,
        paymentProvider: { createPaymentHeaders: async () => ({}) }
      })

      try {
        await uut.pin(Buffer.from('data'), 'data.bin')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'did not return a CID')
      }
    })

    it('should throw with the service message when the upload fails', async () => {
      const fetchImpl = makeFetch(() => makeResponse(500, { error: 'helia addFile failed' }))
      const uut = new PsffppPinClient({
        pinUrl,
        fetch: fetchImpl,
        paymentProvider: { createPaymentHeaders: async () => ({}) }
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

    it('should throw when a 402 has no PaymentRequired payload', async () => {
      const fetchImpl = makeFetch((url) => {
        if (url.endsWith('/ipfs/upload')) return makeResponse(200, { cid: CID })
        return makeResponse(402, {})
      })
      const uut = new PsffppPinClient({
        pinUrl,
        fetch: fetchImpl,
        paymentProvider: { createPaymentHeaders: async () => ({ 'PAYMENT-SIGNATURE': 'sig' }) }
      })

      try {
        await uut.pin(Buffer.from('data'), 'data.bin')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, '402 response did not carry a PaymentRequired payload')
      }
    })

    it('should propagate a payment provider error and not retry', async () => {
      const fetchImpl = makeFetch((url) => {
        if (url.endsWith('/ipfs/upload')) return makeResponse(200, { cid: CID })
        return makeResponse(402, {}, { 'PAYMENT-REQUIRED': base64Json(PAYMENT_REQUIRED) })
      })
      const uut = new PsffppPinClient({
        pinUrl,
        fetch: fetchImpl,
        paymentProvider: {
          createPaymentHeaders: async () => { throw new Error('signer refused to sign') }
        }
      })

      try {
        await uut.pin(Buffer.from('data'), 'data.bin')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'signer refused to sign')
      }

      assert.equal(fetchImpl.calls.length, 2)
    })

    it('should throw when the paid retry fails', async () => {
      const fetchImpl = makeFetch((url, init) => {
        if (url.endsWith('/ipfs/upload')) return makeResponse(200, { cid: CID })
        if (!hasHeader(init, 'PAYMENT-SIGNATURE')) {
          return makeResponse(402, {}, { 'PAYMENT-REQUIRED': base64Json(PAYMENT_REQUIRED) })
        }
        return makeResponse(422, { error: 'F5: insufficient sats' })
      })
      const uut = new PsffppPinClient({
        pinUrl,
        fetch: fetchImpl,
        paymentProvider: { createPaymentHeaders: async () => ({ 'PAYMENT-SIGNATURE': 'sig' }) }
      })

      try {
        await uut.pin(Buffer.from('data'), 'data.bin')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'PSFFPP paid pin claim failed')
        assert.include(err.message, 'HTTP 422')
        assert.include(err.message, 'F5: insufficient sats')
      }
    })
  })

  describe('#download', () => {
    const downloadUrl = 'https://download.example'

    it('should download bytes from the free retrieval endpoint, signer-free', async () => {
      const payload = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe])
      const fetchImpl = makeFetch(() => makeResponse(200, undefined, {}, payload))
      const uut = new PsffppPinClient({ downloadUrl, fetch: fetchImpl })

      // No paymentProvider / signer configured.
      assert.isNull(uut.paymentProvider)

      const result = await uut.download(CID)

      assert.isTrue(Buffer.isBuffer(result))
      assert.isTrue(result.equals(payload))
      assert.equal(fetchImpl.calls[0].url, `${downloadUrl}/ipfs/download/${CID}`)
      assert.equal(fetchImpl.calls[0].init.method, 'GET')
      assert.isFalse(hasHeader(fetchImpl.calls[0].init, 'PAYMENT-SIGNATURE'))
    })

    it('should throw a clear error on 404', async () => {
      const fetchImpl = makeFetch(() => makeResponse(404, { error: 'Not Found' }))
      const uut = new PsffppPinClient({ downloadUrl, fetch: fetchImpl })

      try {
        await uut.download(CID)
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'was not found')
        assert.include(err.message, 'HTTP 404')
        assert.equal(err.status, 404)
      }
    })

    it('should throw on other non-2xx responses', async () => {
      const fetchImpl = makeFetch(() => makeResponse(502, 'bad gateway'))
      const uut = new PsffppPinClient({ downloadUrl, fetch: fetchImpl })

      try {
        await uut.download(CID)
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'HTTP 502')
        assert.equal(err.status, 502)
      }
    })

    it('should throw if cid is missing', async () => {
      const uut = new PsffppPinClient({ downloadUrl, fetch: makeFetch(() => makeResponse(200, undefined)) })
      try {
        await uut.download('')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'requires a CID string')
      }
    })
  })
})

describe('#x402-payment-provider.js', () => {
  it('should require an injected EVM signer with address + signTypedData', () => {
    try {
      new X402PaymentProvider() // eslint-disable-line no-new
      assert.fail('Unexpected result')
    } catch (err) {
      assert.include(err.message, 'requires an injected EVM signer')
    }

    try {
      new X402PaymentProvider({ signer: { address: 'not-an-address', signTypedData: () => {} } }) // eslint-disable-line no-new
      assert.fail('Unexpected result')
    } catch (err) {
      assert.include(err.message, 'requires an injected EVM signer')
    }
  })

  it('should select the exact accept for the configured network', () => {
    const selected = X402PaymentProvider.selectAcceptRequirement(PAYMENT_REQUIRED, { network: 'eip155:8453' })
    assert.equal(selected.payTo, PAYMENT_REQUIRED.accepts[0].payTo)
    assert.equal(selected.amount, '4200')
  })

  it('should fail closed when the 402 offers no accept for the network', () => {
    try {
      X402PaymentProvider.selectAcceptRequirement(PAYMENT_REQUIRED, { network: 'eip155:84532' })
      assert.fail('Unexpected result')
    } catch (err) {
      assert.include(err.message, '402 offers no exact accept for network eip155:84532')
      assert.include(err.message, 'eip155:8453')
    }
  })

  it('should fail closed on an empty or malformed accepts list', () => {
    try {
      X402PaymentProvider.selectAcceptRequirement({ accepts: [] })
      assert.fail('Unexpected result')
    } catch (err) {
      assert.include(err.message, 'has no accepts array')
    }

    try {
      X402PaymentProvider.selectAcceptRequirement({
        accepts: [{ scheme: 'exact', network: 'eip155:8453', payTo: 'bogus', amount: '100' }]
      })
      assert.fail('Unexpected result')
    } catch (err) {
      assert.include(err.message, 'No usable exact accept')
    }
  })

  it('should fill in the known USDC EIP-712 domain when the 402 omits extra', () => {
    const requirement = {
      scheme: 'exact',
      network: 'eip155:8453',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      payTo: '0x' + 'a'.repeat(40),
      amount: '4200'
    }
    const result = X402PaymentProvider.applyEvmDomainDefaults(requirement)
    assert.isTrue(result.patched)
    assert.equal(result.requirement.extra.name, 'USD Coin')
    assert.equal(result.requirement.extra.version, '2')
    assert.isTrue(X402PaymentProvider.hasEvmDomain(result.requirement))
  })

  it('should give a clear error when the host @x402 packages are not installed', async function () {
    // Skip if @x402 happens to be resolvable in the test environment.
    let installed = true
    try {
      await import('@x402/core/client')
    } catch (err) {
      installed = false
    }
    if (installed) return this.skip()

    const signer = { address: '0x' + 'a'.repeat(40), signTypedData: async () => '0x00' }
    const uut = new X402PaymentProvider({ signer })

    try {
      await uut.createPaymentHeaders(PAYMENT_REQUIRED)
      assert.fail('Unexpected result')
    } catch (err) {
      assert.include(err.message, 'Could not load the @x402 client libraries')
      assert.include(err.message, '@x402/core')
      assert.include(err.message, 'paymentProvider')
    }
  })
})
