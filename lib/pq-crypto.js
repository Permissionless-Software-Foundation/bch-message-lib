/*
  Hybrid post-quantum content encryption (phase ②e).

  v2 payloads combine classical secp256k1 ECDH with NIST FIPS 203 ML-KEM-768
  (via @noble/post-quantum, @noble/secp256k1, @noble/hashes, @noble/ciphers).
  The hybrid construction is classic + PQ: an attacker must break BOTH the
  elliptic-curve ECDH and ML-KEM to recover the content encryption key.

  Wire format (hex string):
    version (1B, 0x02)
    || ephemeral secp256k1 pubkey (33B compressed)
    || ML-KEM-768 ciphertext (1088B)
    || ChaCha20-Poly1305 nonce (12B)
    || ChaCha20-Poly1305 ciphertext + 16B Poly1305 tag

  Key derivation:
    CEK = 32 random bytes (actually the AEAD key derived below is the KEK)
    ecdhSecret = secp256k1 ECDH(ephemeralPriv, recipientEcPubKey).x (32B)
    kem = mlKem768.encapsulate(recipientPqEk)
    kek = HKDF-SHA256(
      ikm = ecdhSecret || kem.sharedSecret,
      salt = utf8("psf/hybrid-v2"),
      info = utf8("psf/msg-content-cek"),
      L = 32
    )
    ciphertext = ChaCha20-Poly1305(kek, nonce).encrypt(plaintext)

  ML-KEM-768 keypairs are derived deterministically from a 64-byte seed:
    ikm = HMAC-SHA512(key = utf8("psf/mlkem768/v1"), data = seedBytes)
    { ek, dk } = mlKem768.keygen(ikm)

  Backward compatibility: v1 payloads (classic bch-encrypt-lib ECIES) are
  still decrypted by decryptAny() / the MsgOrchestrator. Hybrid encryption is
  strictly opt-in.
*/

'use strict'

const EncryptLib = require('bch-encrypt-lib')
const wif = require('wif')

const { ml_kem768: mlKem768 } = require('@noble/post-quantum/ml-kem')
const secp = require('@noble/secp256k1')
const { chacha20poly1305 } = require('@noble/ciphers/chacha')
const { hkdf } = require('@noble/hashes/hkdf')
const { sha256 } = require('@noble/hashes/sha256')
const { sha512 } = require('@noble/hashes/sha512')
const { hmac } = require('@noble/hashes/hmac')
const {
  concatBytes,
  hexToBytes,
  bytesToHex,
  utf8ToBytes,
  randomBytes
} = require('@noble/hashes/utils')

// Wire format constants.
const HYBRID_VERSION = 0x02
const EPHEMERAL_PUBKEY_BYTES = 33
const KEM_CIPHERTEXT_BYTES = 1088 // ML-KEM-768 ciphertext length (FIPS 203)
const NONCE_BYTES = 12
const TAG_BYTES = 16
const HEADER_BYTES = 1 + EPHEMERAL_PUBKEY_BYTES + KEM_CIPHERTEXT_BYTES + NONCE_BYTES

// ML-KEM-768 key sizes per FIPS 203. Note: the encapsulation key is 1184 bytes
// (the phase-②e task text said 1188; FIPS 203 / @noble/post-quantum use 1184).
const MLKEM_EK_BYTES = mlKem768.publicKeyLen
const MLKEM_DK_BYTES = 2400

// Domain-separation labels.
const KEYGEN_HMAC_LABEL = utf8ToBytes('psf/mlkem768/v1')
const HYBRID_HKDF_SALT = utf8ToBytes('psf/hybrid-v2')
const HYBRID_HKDF_INFO = utf8ToBytes('psf/msg-content-cek')
const WIF_SEED_LABEL = utf8ToBytes('psf/wallet-wif-seed/v1')

// Touch every @noble/secp256k1 export once. This works around a tinyify /
// common-shakeify bug that mis-prunes the library's comma-joined export
// assignments when the browser bundle is rebuilt.
function validateSecpExports () {
  if (
    !secp.CURVE || !secp.Point || !secp.Signature ||
    !secp.bytesToHex || !secp.hexToBytes || !secp.getPublicKey ||
    !secp.recoverPublicKey || !secp.getSharedSecret || !secp.sign ||
    !secp.signSync || !secp.verify || !secp.schnorr || !secp.utils
  ) {
    throw new Error('@noble/secp256k1 module is missing expected exports.')
  }
}
validateSecpExports()

// Per-wallet PQ keypair cache (WeakMap so wallets can be garbage collected).
const walletKeyCache = new WeakMap()

// Lazily created bare bch-encrypt-lib instance for legacy decryptAny() calls.
let _legacyEncryptLib = null

function legacyEncryptLib () {
  if (!_legacyEncryptLib) {
    // Encryption/decryption in bch-encrypt-lib is independent of bchjs.
    _legacyEncryptLib = new EncryptLib({ bchjs: {} })
  }
  return _legacyEncryptLib
}

// Deterministically derive an ML-KEM-768 keypair from a 64-byte seed.
function derivePqKeypair (seedBytes) {
  if (!(seedBytes instanceof Uint8Array)) {
    throw new Error('derivePqKeypair() requires a Uint8Array or Buffer seed.')
  }
  if (seedBytes.length !== 64) {
    throw new Error(`derivePqKeypair() requires a 64-byte seed; got ${seedBytes.length} bytes.`)
  }

  const ikm = hmac(sha512, KEYGEN_HMAC_LABEL, seedBytes)
  const kp = mlKem768.keygen(ikm)

  return {
    ek: kp.publicKey,
    dk: kp.secretKey
  }
}

// Derive the 32-byte hybrid AEAD key (KEK) from the EC ECDH secret and the
// ML-KEM shared secret.
function deriveHybridKek (inObj = {}) {
  const { ecdhSecret, kemSharedSecret } = inObj

  if (!(ecdhSecret instanceof Uint8Array)) {
    throw new Error('deriveHybridKek() requires an ecdhSecret Uint8Array.')
  }
  if (!(kemSharedSecret instanceof Uint8Array)) {
    throw new Error('deriveHybridKek() requires a kemSharedSecret Uint8Array.')
  }

  const ikm = concatBytes(ecdhSecret, kemSharedSecret)
  return hkdf(sha256, ikm, HYBRID_HKDF_SALT, HYBRID_HKDF_INFO, 32)
}

// Normalize a secp256k1 public key given as hex string or bytes.
function normalizeEcPubKey (recipientEcPubKey) {
  let pubBytes
  if (typeof recipientEcPubKey === 'string') {
    pubBytes = hexToBytes(recipientEcPubKey)
  } else if (recipientEcPubKey instanceof Uint8Array) {
    pubBytes = recipientEcPubKey
  } else {
    throw new Error('recipientEcPubKey must be a hex string or Uint8Array.')
  }

  if (pubBytes.length !== 33 && pubBytes.length !== 65) {
    throw new Error('recipientEcPubKey must be a 33-byte compressed or 65-byte uncompressed secp256k1 public key.')
  }
  if (pubBytes.length === 33 && pubBytes[0] !== 0x02 && pubBytes[0] !== 0x03) {
    throw new Error('Invalid compressed secp256k1 public key prefix.')
  }
  if (pubBytes.length === 65 && pubBytes[0] !== 0x04) {
    throw new Error('Invalid uncompressed secp256k1 public key prefix.')
  }

  return pubBytes
}

// Normalize a secp256k1 private key given as a WIF string, 64-char hex string,
// or 32-byte Uint8Array.
function normalizeEcPrivKey (privKey) {
  let privBytes
  if (typeof privKey === 'string') {
    if (privKey.length === 52) {
      privBytes = wif.decode(privKey).privateKey
    } else {
      privBytes = hexToBytes(privKey)
    }
  } else if (privKey instanceof Uint8Array) {
    privBytes = privKey
  } else {
    throw new Error('recipientEcPrivKey must be a WIF/hex string or Uint8Array.')
  }

  if (privBytes.length !== 32) {
    throw new Error('recipientEcPrivKey must be 32 bytes.')
  }

  return privBytes
}

// Normalize the plaintext input for encryption.
function normalizePlaintext (plaintext) {
  if (plaintext instanceof Uint8Array) return plaintext
  if (typeof plaintext === 'string') return utf8ToBytes(plaintext)
  throw new Error('plaintext must be a string, Buffer, or Uint8Array.')
}

// secp256k1 x-coordinate ECDH shared secret (32 bytes).
function ecdhX (privBytes, pubBytes) {
  // getSharedSecret returns a 33-byte compressed point (prefix || x).
  const sharedPoint = secp.getSharedSecret(privBytes, pubBytes, true)
  return sharedPoint.slice(1, 33)
}

// Encrypt plaintext into a v2 hybrid payload. Returns a hex string.
function encryptHybrid (inObj = {}) {
  const { recipientEcPubKey, recipientPqEk, plaintext } = inObj

  const recipientPubBytes = normalizeEcPubKey(recipientEcPubKey)

  if (!(recipientPqEk instanceof Uint8Array)) {
    throw new Error('recipientPqEk must be a Uint8Array or Buffer.')
  }
  if (recipientPqEk.length !== MLKEM_EK_BYTES) {
    throw new Error(`recipientPqEk must be ${MLKEM_EK_BYTES} bytes (ML-KEM-768 encapsulation key); got ${recipientPqEk.length} bytes.`)
  }

  const plainBytes = normalizePlaintext(plaintext)

  // The HKDF output (kek) is the ChaCha20-Poly1305 content key. Its entropy
  // comes from the fresh ephemeral secp256k1 key and ML-KEM encapsulation.

  // b. Ephemeral secp256k1 keypair and ECDH secret.
  let ephemeralPriv = randomBytes(32)
  while (!secp.utils.isValidPrivateKey(ephemeralPriv)) {
    ephemeralPriv = randomBytes(32)
  }
  const ephemeralPub = secp.getPublicKey(ephemeralPriv, true)
  const ecdhSecret = ecdhX(ephemeralPriv, recipientPubBytes)

  // c. ML-KEM-768 encapsulation.
  const kem = mlKem768.encapsulate(recipientPqEk)
  const kemCiphertext = kem.cipherText
  const kemSharedSecret = kem.sharedSecret

  if (kemCiphertext.length !== KEM_CIPHERTEXT_BYTES) {
    throw new Error(`Unexpected ML-KEM-768 ciphertext length: ${kemCiphertext.length}.`)
  }

  // d. Hybrid HKDF key derivation.
  const kek = deriveHybridKek({ ecdhSecret, kemSharedSecret })

  // e. ChaCha20-Poly1305 AEAD.
  const nonce = randomBytes(NONCE_BYTES)
  const ciphertext = chacha20poly1305(kek, nonce).encrypt(plainBytes)

  // f. Wire format.
  const payload = concatBytes(
    Uint8Array.of(HYBRID_VERSION),
    ephemeralPub,
    kemCiphertext,
    nonce,
    ciphertext
  )

  return bytesToHex(payload)
}

// Decrypt a v2 hybrid payload. Returns a Buffer of plaintext bytes.
// Any failure (wrong key, tampered payload, malformed input) throws
// Error('hybrid decrypt failed').
function decryptHybrid (inObj = {}) {
  try {
    const { payloadHex, recipientEcPrivKey, recipientPqDk } = inObj

    if (typeof payloadHex !== 'string' || !payloadHex) {
      throw new Error('payloadHex required')
    }

    const payload = hexToBytes(payloadHex)

    if (payload.length < HEADER_BYTES + TAG_BYTES) {
      throw new Error('payload too short')
    }
    if (payload[0] !== HYBRID_VERSION) {
      throw new Error('unsupported version')
    }

    if (!(recipientPqDk instanceof Uint8Array) || recipientPqDk.length !== MLKEM_DK_BYTES) {
      throw new Error('invalid PQ decapsulation key')
    }

    const privBytes = normalizeEcPrivKey(recipientEcPrivKey)

    let offset = 1
    const ephemeralPub = payload.slice(offset, offset + EPHEMERAL_PUBKEY_BYTES)
    offset += EPHEMERAL_PUBKEY_BYTES

    const kemCiphertext = payload.slice(offset, offset + KEM_CIPHERTEXT_BYTES)
    offset += KEM_CIPHERTEXT_BYTES

    const nonce = payload.slice(offset, offset + NONCE_BYTES)
    offset += NONCE_BYTES

    const ciphertext = payload.slice(offset)

    if (ephemeralPub[0] !== 0x02 && ephemeralPub[0] !== 0x03) {
      throw new Error('invalid ephemeral public key')
    }

    const ecdhSecret = ecdhX(privBytes, ephemeralPub)
    const kemSharedSecret = mlKem768.decapsulate(kemCiphertext, recipientPqDk)
    const kek = deriveHybridKek({ ecdhSecret, kemSharedSecret })

    const plain = chacha20poly1305(kek, nonce).decrypt(ciphertext)
    return Buffer.from(plain)
  } catch (err) {
    throw new Error('hybrid decrypt failed')
  }
}

// Returns true if payloadHex looks like a v2 hybrid payload: first byte 0x02
// and length at least the fixed header plus the AEAD tag.
function isHybridPayload (payloadHex) {
  if (typeof payloadHex !== 'string' || !payloadHex) return false
  if (payloadHex.length % 2 !== 0) return false
  if (!/^[0-9a-fA-F]+$/.test(payloadHex)) return false

  let bytes
  try {
    bytes = hexToBytes(payloadHex)
  } catch (err) {
    return false
  }

  if (bytes.length < HEADER_BYTES + TAG_BYTES) return false
  return bytes[0] === HYBRID_VERSION
}

// Decrypt any supported payload format. Hybrid v2 payloads use decryptHybrid;
// everything else delegates to the classic bch-encrypt-lib decryptFile path.
// Returns the plaintext as a hex string (matching decryptFile's contract).
async function decryptAny (inObj = {}) {
  const { payloadHex, privKey, recipientPqDk, encryptLib } = inObj

  if (typeof payloadHex !== 'string' || !payloadHex) {
    throw new Error('An encrypted hex string is required.')
  }

  const lib = encryptLib || legacyEncryptLib()

  if (isHybridPayload(payloadHex)) {
    let hybridErr
    try {
      const plain = decryptHybrid({
        payloadHex,
        recipientEcPrivKey: privKey,
        recipientPqDk
      })
      return plain.toString('hex')
    } catch (err) {
      hybridErr = err
    }

    // Defensive fallback: a large legacy v1 payload can start with 0x02 (its
    // compressed ephemeral pubkey prefix) and be misclassified by the length
    // heuristic above. Try the classic ECIES path before giving up.
    try {
      return await lib.encryption.decryptFile(privKey, payloadHex)
    } catch (err) {
      throw hybridErr
    }
  }

  return lib.encryption.decryptFile(privKey, payloadHex)
}

// Derive (and cache) the PQ keypair for a wallet. Uses the BIP39 mnemonic seed
// when available; WIF-only wallets fall back to a deterministic 64-byte seed
// derived from the private key bytes so they can still have a PQ identity.
async function deriveWalletPqKeypair (wallet) {
  if (!wallet || typeof wallet !== 'object') {
    throw new Error('A wallet object is required to derive its PQ keypair.')
  }

  const info = wallet.walletInfo || {}
  const mnemonic = info.mnemonic || wallet.mnemonic

  let seedBytes
  if (typeof mnemonic === 'string' && mnemonic) {
    const bchjs = wallet.bchjs
    if (!bchjs || !bchjs.Mnemonic || typeof bchjs.Mnemonic.toSeed !== 'function') {
      throw new Error('wallet.bchjs.Mnemonic is required to derive the PQ seed from the wallet mnemonic.')
    }
    const seed = await bchjs.Mnemonic.toSeed(mnemonic)
    seedBytes = Buffer.from(seed)
  } else if (typeof info.privateKey === 'string' && info.privateKey) {
    const privBytes = wif.decode(info.privateKey).privateKey
    seedBytes = sha512(concatBytes(WIF_SEED_LABEL, privBytes))
  } else {
    throw new Error('Wallet mnemonic or private key is required to derive a post-quantum keypair.')
  }

  return derivePqKeypair(seedBytes)
}

// Cached async accessor for a wallet's PQ keypair { ek, dk }.
function getPqKeypair (wallet) {
  if (!wallet || typeof wallet !== 'object') {
    return Promise.reject(new Error('A wallet object is required to derive its PQ keypair.'))
  }
  if (walletKeyCache.has(wallet)) return walletKeyCache.get(wallet)

  const promise = deriveWalletPqKeypair(wallet).catch(err => {
    walletKeyCache.delete(wallet)
    throw err
  })
  walletKeyCache.set(wallet, promise)
  return promise
}

// Convenience helper: the wallet's ML-KEM-768 encapsulation (public) key.
async function getPqEk (wallet) {
  const kp = await getPqKeypair(wallet)
  return kp.ek
}

// Convenience helper: the wallet's ML-KEM-768 decapsulation (secret) key.
async function getPqDk (wallet) {
  const kp = await getPqKeypair(wallet)
  return kp.dk
}

module.exports = {
  HYBRID_VERSION,
  EPHEMERAL_PUBKEY_BYTES,
  KEM_CIPHERTEXT_BYTES,
  NONCE_BYTES,
  TAG_BYTES,
  HEADER_BYTES,
  MLKEM_EK_BYTES,
  MLKEM_DK_BYTES,
  derivePqKeypair,
  deriveHybridKek,
  encryptHybrid,
  decryptHybrid,
  isHybridPayload,
  decryptAny,
  deriveWalletPqKeypair,
  getPqKeypair,
  getPqEk,
  getPqDk
}
