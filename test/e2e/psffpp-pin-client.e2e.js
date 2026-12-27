/*
  OPTIONAL real-network end-to-end test for PsffppPinClient.download().

  Skipped by default. To run it, set:
    PSFFPP_E2E_CID=<a CID already staged/pinned on PSFFPP>
    Optional: PSFFPP_DOWNLOAD_URL (default https://free-bch.fullstack.cash)

  Example:
    PSFFPP_E2E_CID=bafy... npx mocha --timeout 60000 test/e2e/psffpp-pin-client.e2e.js

  No keys or payment are needed: download() is free and signer-free.
*/

// npm libraries
const chai = require('chai')
const assert = chai.assert

// Unit under test
const PsffppPinClient = require('../../lib/psffpp-pin-client')

const runE2E = Boolean(process.env.PSFFPP_E2E_CID)

;(runE2E ? describe : describe.skip)('#psffpp-pin-client e2e', () => {
  it('should download a pinned CID from the free retrieval gateway', async () => {
    const uut = new PsffppPinClient()
    const buf = await uut.download(process.env.PSFFPP_E2E_CID)

    assert.isTrue(Buffer.isBuffer(buf))
    assert.isAbove(buf.length, 0)
  })
})
