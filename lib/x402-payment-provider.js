/*
  Adapter between PsffppPinClient and the established @x402 v2 client libs.

  This module does NOT implement EIP-3009 signing itself. It wires the caller's
  injected EVM signer into the same @x402 v2 client flow used by the reference
  client in PSF's ipfs-file-stager repo
  (examples/x402-pin-client.mjs: 402 -> sign EIP-3009 -> retry with
  PAYMENT-SIGNATURE). Signing is delegated to @x402/core + @x402/evm.

  The @x402 packages are loaded lazily from the host app with a dynamic ESM
  import so bch-message-lib adds NO dependencies and its CommonJS/browserify
  core stays small. Host install (if you use this provider):

      npm i @x402/core@2.6.0 @x402/evm@2.6.0

  Or inject your own paymentProvider into PsffppPinClient.

  Keys never live here: the caller supplies a signer, for example a viem
  LocalAccount from privateKeyToAccount() (address + signTypedData), or a CDP
  smart account with the same shape.

  Signer contract:
      { address: '0x' + 40 hex chars, signTypedData(typedData) -> hex }

  Payment provider contract (what PsffppPinClient calls):
      createPaymentHeaders(paymentRequired) -> Promise<headers object>
  The returned headers include PAYMENT-SIGNATURE (base64 x402 v2 payload).
*/

'use strict'

const DEFAULT_NETWORK = 'eip155:8453'

// Known canonical Base USDC EIP-712 domains. Used only as a fallback when a
// server's 402 PaymentRequired payload omits extra.name / extra.version.
const USDC_EIP712_DOMAINS = {
  'eip155:8453': { name: 'USD Coin', version: '2' },
  'eip155:84532': { name: 'USDC', version: '2' }
}

const USDC_EIP712_BY_ASSET = {
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': { name: 'USD Coin', version: '2' },
  '0x036cbd53842c5426634e7929541ec2318f3dcf7e': { name: 'USDC', version: '2' }
}

const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/

// Dynamic ESM import (browserify-safe) for the host-installed @x402 packages.
const dynamicImport = new Function('specifier', 'return import(specifier)') // eslint-disable-line no-new-func

function isEvmAddress (value) {
  return EVM_ADDRESS_RE.test(String(value || ''))
}

// Atomic USDC amount as a decimal string, or null when missing/invalid/zero.
function normalizeAcceptAmount (accept) {
  const raw = accept && (accept.amount !== undefined ? accept.amount : (accept.maxAmountRequired !== undefined ? accept.maxAmountRequired : accept.value))
  if (raw === undefined || raw === null || raw === '') return null
  const str = String(raw).trim()
  if (!/^[0-9]+$/.test(str)) return null
  if (/^0+$/.test(str)) return null
  return str
}

function describeAccepts (accepts = []) {
  return accepts
    .map(a => `${(a && a.scheme) || '?'}@${(a && a.network) || '?'}`)
    .join(', ')
}

// Pick the `exact` accept for the configured network. Fails closed on a
// malformed payTo, a non-positive amount, or a network mismatch: a payment
// client must never pay on the wrong chain or to a bogus address.
function selectAcceptRequirement (paymentRequired, { network = DEFAULT_NETWORK, scheme = 'exact' } = {}) {
  const accepts = paymentRequired && Array.isArray(paymentRequired.accepts) ? paymentRequired.accepts : []
  if (accepts.length === 0) {
    throw new Error('PaymentRequired payload has no accepts array.')
  }

  const eligible = accepts.filter(accept =>
    accept &&
    accept.scheme === scheme &&
    isEvmAddress(accept.payTo) &&
    normalizeAcceptAmount(accept)
  )

  if (eligible.length === 0) {
    throw new Error(
      `No usable ${scheme} accept in the 402 response (need scheme, 0x payTo, amount > 0). ` +
      `Offered: ${describeAccepts(accepts) || 'none'}`
    )
  }

  const match = eligible.find(accept => accept.network === network)
  if (match) {
    return Object.assign({}, match, { amount: normalizeAcceptAmount(match) })
  }

  const offered = []
  for (let i = 0; i < eligible.length; i++) {
    if (offered.indexOf(eligible[i].network) === -1) offered.push(eligible[i].network)
  }
  throw new Error(
    `402 offers no ${scheme} accept for network ${network} (offered: ${offered.join(', ')}). ` +
    "Set the client's network to the stager's network."
  )
}

function lookupEip712Domain (network, asset) {
  if (asset) {
    const byAsset = USDC_EIP712_BY_ASSET[String(asset).toLowerCase()]
    if (byAsset) return Object.assign({}, byAsset)
  }
  const byNetwork = USDC_EIP712_DOMAINS[network]
  if (byNetwork) return Object.assign({}, byNetwork)
  return null
}

function hasEvmDomain (requirement) {
  return Boolean(requirement && requirement.extra && requirement.extra.name && requirement.extra.version)
}

// Fill in extra.name/extra.version from the known USDC domain when a server's
// 402 accept omits them. Returns { requirement, patched }.
function applyEvmDomainDefaults (requirement) {
  const extra = Object.assign({}, (requirement && requirement.extra) || {})
  if (extra.name && extra.version) {
    return { requirement: Object.assign({}, requirement, { extra }), patched: false }
  }
  const domain = lookupEip712Domain(requirement && requirement.network, requirement && requirement.asset)
  if (!domain) {
    return { requirement: Object.assign({}, requirement, { extra }), patched: false }
  }
  if (!extra.name) extra.name = domain.name
  if (!extra.version) extra.version = domain.version
  return { requirement: Object.assign({}, requirement, { extra }), patched: true }
}

class X402PaymentProvider {
  constructor (config = {}) {
    const signer = config.signer
    if (!signer || !isEvmAddress(signer.address) || typeof signer.signTypedData !== 'function') {
      throw new Error(
        'X402PaymentProvider requires an injected EVM signer with a 0x address (40 hex chars) ' +
        'and a signTypedData() method (e.g. a viem account). No payment keys are held by this library.'
      )
    }

    this.signer = signer
    this.network = config.network || DEFAULT_NETWORK
    this._httpClient = null
  }

  // Lazily load the host-installed @x402 packages and wire the signer into the
  // x402 HTTP client. Reuses the established @x402 v2 client libs.
  async _getHttpClient () {
    if (this._httpClient) return this._httpClient

    let coreMod, evmMod
    try {
      coreMod = await dynamicImport('@x402/core/client')
      evmMod = await dynamicImport('@x402/evm/exact/client')
    } catch (err) {
      throw new Error(
        `Could not load the @x402 client libraries (${err.message}). Install ` +
        '@x402/core and @x402/evm in the host app, or inject your own ' +
        'paymentProvider into PsffppPinClient.'
      )
    }

    const X402Client = coreMod.x402Client || (coreMod.default && coreMod.default.x402Client)
    const X402HTTPClient = coreMod.x402HTTPClient || (coreMod.default && coreMod.default.x402HTTPClient)
    const registerExactEvmScheme = evmMod.registerExactEvmScheme || (evmMod.default && evmMod.default.registerExactEvmScheme)

    if (typeof X402Client !== 'function' || typeof X402HTTPClient !== 'function' || typeof registerExactEvmScheme !== 'function') {
      throw new Error('The installed @x402 packages did not export x402Client / x402HTTPClient / registerExactEvmScheme as expected.')
    }

    const coreClient = new X402Client()
    registerExactEvmScheme(coreClient, { signer: this.signer })
    this._httpClient = new X402HTTPClient(coreClient)

    return this._httpClient
  }

  // Build the PAYMENT-SIGNATURE header(s) for a decoded PaymentRequired
  // payload. Returns a plain headers object.
  async createPaymentHeaders (paymentRequired) {
    const selected = selectAcceptRequirement(paymentRequired, { network: this.network })
    const { requirement } = applyEvmDomainDefaults(selected)

    if (!hasEvmDomain(requirement)) {
      throw new Error(
        `Cannot sign an EIP-3009 authorization: the 402 accept for ${requirement.network} ` +
        'has no EIP-712 domain (extra.name/version) and the asset is not a known USDC contract.'
      )
    }

    const httpClient = await this._getHttpClient()

    // Narrow to the single selected accept so @x402/core signs exactly that one.
    const narrowed = Object.assign({}, paymentRequired, { accepts: [requirement] })
    const paymentPayload = await httpClient.createPaymentPayload(narrowed)
    const headers = httpClient.encodePaymentSignatureHeader(paymentPayload)

    if (!headers || typeof headers !== 'object') {
      throw new Error('@x402 HTTP client did not return payment signature headers.')
    }

    return headers
  }
}

module.exports = X402PaymentProvider
module.exports.DEFAULT_NETWORK = DEFAULT_NETWORK
module.exports.selectAcceptRequirement = selectAcceptRequirement
module.exports.applyEvmDomainDefaults = applyEvmDomainDefaults
module.exports.hasEvmDomain = hasEvmDomain
module.exports.isEvmAddress = isEvmAddress
