/*
  Unit tests for hybrid post-quantum content encryption (lib/pq-crypto.js)
  and the opt-in MsgOrchestrator hybrid integration.
*/

// npm libraries
const chai = require('chai')
const assert = chai.assert
const sinon = require('sinon')
const crypto = require('crypto')
const BchWallet = require('minimal-slp-wallet')
const EncryptLib = require('bch-encrypt-lib')
const wif = require('wif')

const { ml_kem768: mlKem768 } = require('@noble/post-quantum/ml-kem')
const secp = require('@noble/secp256k1')
const { chacha20poly1305 } = require('@noble/ciphers/chacha')
const { hkdf } = require('@noble/hashes/hkdf')
const { sha256 } = require('@noble/hashes/sha256')
const { sha512 } = require('@noble/hashes/sha512')
const {
  concatBytes,
  utf8ToBytes
} = require('@noble/hashes/utils')

// Local libraries
const { MockRelayClient, MockPinClient } = require('./mocks/msg-mocks')
const PqCrypto = require('../../lib/pq-crypto')
const MsgOrchestrator = require('../../lib/msg-orchestrator')

// Fixed fake test fixtures (derived from labels, never real keys).
const RECIP_EC_PRIV = sha256(utf8ToBytes('psf-test-recipient-ec-key-v1'))
const OTHER_EC_PRIV = sha256(utf8ToBytes('psf-test-other-ec-key-v1'))
const RECIP_EC_PUB = secp.getPublicKey(RECIP_EC_PRIV, true)

const RECIP_PQ_SEED = Buffer.from(sha512(utf8ToBytes('psf-test-recipient-pq-seed-v1')))
const OTHER_PQ_SEED = Buffer.from(sha512(utf8ToBytes('psf-test-other-pq-seed-v1')))

// BIP39 test-vector mnemonics (public fake fixtures, no funds).
const SENDER_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const RECIP_MNEMONIC = 'legal winner thank year wave sausage worth useful legal winner thank yellow'

describe('#pq-crypto.js', () => {
  let recipEcWif, recipPqKp, otherPqKp

  before(() => {
    recipEcWif = wif.encode({
      version: 128,
      privateKey: Buffer.from(RECIP_EC_PRIV),
      compressed: true
    })
    recipPqKp = PqCrypto.derivePqKeypair(RECIP_PQ_SEED)
    otherPqKp = PqCrypto.derivePqKeypair(OTHER_PQ_SEED)
  })

  describe('#derivePqKeypair()', () => {
    it('should deterministically derive the same ML-KEM-768 keypair from the same seed', () => {
      const a = PqCrypto.derivePqKeypair(RECIP_PQ_SEED)
      const b = PqCrypto.derivePqKeypair(RECIP_PQ_SEED)

      assert.deepEqual(Array.from(a.ek), Array.from(b.ek))
      assert.deepEqual(Array.from(a.dk), Array.from(b.dk))
      assert.equal(a.ek.length, 1184)
      assert.equal(a.dk.length, 2400)
      assert.equal(a.ek.length, PqCrypto.MLKEM_EK_BYTES)
      assert.equal(a.dk.length, PqCrypto.MLKEM_DK_BYTES)
    })

    it('should derive a different keypair from a different seed', () => {
      const a = PqCrypto.derivePqKeypair(RECIP_PQ_SEED)
      const b = PqCrypto.derivePqKeypair(OTHER_PQ_SEED)

      assert.notDeepEqual(Array.from(a.ek), Array.from(b.ek))
      assert.notDeepEqual(Array.from(a.dk), Array.from(b.dk))
    })

    it('should reject a seed with the wrong length', () => {
      assert.throws(() => PqCrypto.derivePqKeypair(Buffer.alloc(32)), /64-byte seed/)
      assert.throws(() => PqCrypto.derivePqKeypair('not-bytes'), /Uint8Array or Buffer/)
    })

    it('should match the documented HMAC-SHA512 seed derivation', () => {
      const expectedIkm = crypto
        .createHmac('sha512', Buffer.from('psf/mlkem768/v1'))
        .update(RECIP_PQ_SEED)
        .digest()
      const expectedKp = mlKem768.keygen(new Uint8Array(expectedIkm))
      const actual = PqCrypto.derivePqKeypair(RECIP_PQ_SEED)

      assert.deepEqual(Array.from(actual.ek), Array.from(expectedKp.publicKey))
      assert.deepEqual(Array.from(actual.dk), Array.from(expectedKp.secretKey))
    })
  })

  describe('#ML-KEM-768 known-answer', () => {
    it('should encapsulate and decapsulate to the same shared secret', () => {
      const kp = PqCrypto.derivePqKeypair(RECIP_PQ_SEED)
      const kem = mlKem768.encapsulate(kp.ek)

      assert.equal(kem.cipherText.length, 1088)
      assert.equal(kem.sharedSecret.length, 32)

      const decapped = mlKem768.decapsulate(kem.cipherText, kp.dk)
      assert.deepEqual(Array.from(decapped), Array.from(kem.sharedSecret))
    })

    it('should throw on a malformed/truncated kem ciphertext', () => {
      const kp = PqCrypto.derivePqKeypair(RECIP_PQ_SEED)
      const kem = mlKem768.encapsulate(kp.ek)
      const truncated = kem.cipherText.slice(0, 100)

      assert.throws(() => mlKem768.decapsulate(truncated, kp.dk))
    })

    it('should reject a tampered kem ciphertext (implicit rejection -> hybrid AEAD failure)', () => {
      const kp = PqCrypto.derivePqKeypair(RECIP_PQ_SEED)
      const kem = mlKem768.encapsulate(kp.ek)
      const tampered = Buffer.from(kem.cipherText)
      tampered[0] ^= 0x01

      // FIPS 203 decapsulation uses implicit rejection rather than throwing.
      const decapped = mlKem768.decapsulate(new Uint8Array(tampered), kp.dk)
      assert.notDeepEqual(Array.from(decapped), Array.from(kem.sharedSecret))

      // At the hybrid layer a tampered kem ciphertext must throw.
      const payloadHex = PqCrypto.encryptHybrid({
        recipientEcPubKey: RECIP_EC_PUB,
        recipientPqEk: kp.ek,
        plaintext: Buffer.from('hybrid secret')
      })
      const raw = Buffer.from(payloadHex, 'hex')
      raw[1 + 33] ^= 0x01 // first byte of kem ciphertext

      assert.throws(
        () => PqCrypto.decryptHybrid({
          payloadHex: raw.toString('hex'),
          recipientEcPrivKey: RECIP_EC_PRIV,
          recipientPqDk: kp.dk
        }),
        /hybrid decrypt failed/
      )
    })
  })

  describe('#encryptHybrid() / #decryptHybrid()', () => {
    it('should round-trip a Buffer plaintext exactly', () => {
      const plain = Buffer.from('quantum-safe content \u{1f512}', 'utf8')
      const payloadHex = PqCrypto.encryptHybrid({
        recipientEcPubKey: RECIP_EC_PUB,
        recipientPqEk: recipPqKp.ek,
        plaintext: plain
      })

      assert.isString(payloadHex)
      assert.equal(payloadHex.slice(0, 2), '02')
      assert.isTrue(PqCrypto.isHybridPayload(payloadHex))

      const decrypted = PqCrypto.decryptHybrid({
        payloadHex,
        recipientEcPrivKey: RECIP_EC_PRIV,
        recipientPqDk: recipPqKp.dk
      })

      assert.isTrue(Buffer.isBuffer(decrypted))
      assert.isTrue(decrypted.equals(plain))
    })

    it('should round-trip a UTF-8 string plaintext and a WIF recipient key', () => {
      const plain = 'hello hybrid world'
      const payloadHex = PqCrypto.encryptHybrid({
        recipientEcPubKey: Buffer.from(RECIP_EC_PUB).toString('hex'),
        recipientPqEk: recipPqKp.ek,
        plaintext: plain
      })

      const decrypted = PqCrypto.decryptHybrid({
        payloadHex,
        recipientEcPrivKey: recipEcWif,
        recipientPqDk: recipPqKp.dk
      })

      assert.equal(decrypted.toString('utf8'), plain)
    })

    it('should have the documented wire layout', () => {
      const plain = Buffer.from('layout test')
      const payloadHex = PqCrypto.encryptHybrid({
        recipientEcPubKey: RECIP_EC_PUB,
        recipientPqEk: recipPqKp.ek,
        plaintext: plain
      })
      const raw = Buffer.from(payloadHex, 'hex')

      assert.equal(raw[0], 0x02)
      assert.equal(raw.length, PqCrypto.HEADER_BYTES + plain.length + PqCrypto.TAG_BYTES)
      assert.equal(raw.length, 1 + 33 + 1088 + 12 + plain.length + 16)

      const ephemPub = raw.slice(1, 34)
      assert.isTrue(ephemPub[0] === 0x02 || ephemPub[0] === 0x03)
    })

    it('should throw on a wrong EC private key', () => {
      const payloadHex = PqCrypto.encryptHybrid({
        recipientEcPubKey: RECIP_EC_PUB,
        recipientPqEk: recipPqKp.ek,
        plaintext: Buffer.from('wrong ec key')
      })

      assert.throws(
        () => PqCrypto.decryptHybrid({
          payloadHex,
          recipientEcPrivKey: OTHER_EC_PRIV,
          recipientPqDk: recipPqKp.dk
        }),
        /hybrid decrypt failed/
      )
    })

    it('should throw on a wrong PQ decapsulation key', () => {
      const payloadHex = PqCrypto.encryptHybrid({
        recipientEcPubKey: RECIP_EC_PUB,
        recipientPqEk: recipPqKp.ek,
        plaintext: Buffer.from('wrong pq key')
      })

      assert.throws(
        () => PqCrypto.decryptHybrid({
          payloadHex,
          recipientEcPrivKey: RECIP_EC_PRIV,
          recipientPqDk: otherPqKp.dk
        }),
        /hybrid decrypt failed/
      )
    })

    it('should throw on tampered ciphertext, tag, nonce, or ephemeral pubkey', () => {
      const plain = Buffer.from('tamper test payload')
      const payloadHex = PqCrypto.encryptHybrid({
        recipientEcPubKey: RECIP_EC_PUB,
        recipientPqEk: recipPqKp.ek,
        plaintext: plain
      })

      // Last ciphertext/tag byte.
      let raw = Buffer.from(payloadHex, 'hex')
      raw[raw.length - 1] ^= 0x01
      assert.throws(() => PqCrypto.decryptHybrid({
        payloadHex: raw.toString('hex'),
        recipientEcPrivKey: RECIP_EC_PRIV,
        recipientPqDk: recipPqKp.dk
      }), /hybrid decrypt failed/)

      // First AEAD ciphertext byte (just after the nonce).
      raw = Buffer.from(payloadHex, 'hex')
      raw[PqCrypto.HEADER_BYTES] ^= 0x01
      assert.throws(() => PqCrypto.decryptHybrid({
        payloadHex: raw.toString('hex'),
        recipientEcPrivKey: RECIP_EC_PRIV,
        recipientPqDk: recipPqKp.dk
      }), /hybrid decrypt failed/)

      // Nonce byte.
      raw = Buffer.from(payloadHex, 'hex')
      raw[PqCrypto.HEADER_BYTES - 1] ^= 0x01
      assert.throws(() => PqCrypto.decryptHybrid({
        payloadHex: raw.toString('hex'),
        recipientEcPrivKey: RECIP_EC_PRIV,
        recipientPqDk: recipPqKp.dk
      }), /hybrid decrypt failed/)

      // Ephemeral public key byte.
      raw = Buffer.from(payloadHex, 'hex')
      raw[5] ^= 0x01
      assert.throws(() => PqCrypto.decryptHybrid({
        payloadHex: raw.toString('hex'),
        recipientEcPrivKey: RECIP_EC_PRIV,
        recipientPqDk: recipPqKp.dk
      }), /hybrid decrypt failed/)

      // Truncated payload.
      const truncated = payloadHex.slice(0, payloadHex.length - 4)
      assert.throws(() => PqCrypto.decryptHybrid({
        payloadHex: truncated,
        recipientEcPrivKey: RECIP_EC_PRIV,
        recipientPqDk: recipPqKp.dk
      }), /hybrid decrypt failed/)
    })

    it('should reject wrong-sized PQ keys and malformed inputs', () => {
      assert.throws(() => PqCrypto.encryptHybrid({
        recipientEcPubKey: RECIP_EC_PUB,
        recipientPqEk: Buffer.alloc(100),
        plaintext: 'x'
      }), /must be 1184 bytes/)

      assert.throws(() => PqCrypto.encryptHybrid({
        recipientEcPubKey: RECIP_EC_PUB,
        recipientPqEk: recipPqKp.ek,
        plaintext: 12345
      }), /plaintext must be/)
    })
  })

  describe('#isHybridPayload()', () => {
    it('should return true for a v2 hybrid payload', () => {
      const payloadHex = PqCrypto.encryptHybrid({
        recipientEcPubKey: RECIP_EC_PUB,
        recipientPqEk: recipPqKp.ek,
        plaintext: Buffer.from('isHybridPayload true')
      })

      assert.isTrue(PqCrypto.isHybridPayload(payloadHex))
    })

    it('should return false for non-hybrid / malformed inputs', () => {
      assert.isFalse(PqCrypto.isHybridPayload(''))
      assert.isFalse(PqCrypto.isHybridPayload(null))
      assert.isFalse(PqCrypto.isHybridPayload(12345))
      assert.isFalse(PqCrypto.isHybridPayload('zzzz'))
      assert.isFalse(PqCrypto.isHybridPayload('0203'))
      assert.isFalse(PqCrypto.isHybridPayload('02' + '00'.repeat(100)))
      // Wrong version byte but valid length.
      assert.isFalse(PqCrypto.isHybridPayload('04' + '00'.repeat(PqCrypto.HEADER_BYTES + PqCrypto.TAG_BYTES)))
      // Odd-length hex.
      assert.isFalse(PqCrypto.isHybridPayload('02' + '0'.repeat(PqCrypto.HEADER_BYTES + PqCrypto.TAG_BYTES)))
    })

    it('should return true for a minimal header-sized 0x02 payload', () => {
      const fake = '02' + '00'.repeat(PqCrypto.HEADER_BYTES + PqCrypto.TAG_BYTES - 1)
      assert.isTrue(PqCrypto.isHybridPayload(fake))
    })
  })

  describe('#HKDF key derivation cross-check', () => {
    it('should match an independently computed HKDF-SHA256 vector', () => {
      const ecdhSecret = Buffer.alloc(32, 0x01)
      const kemSharedSecret = Buffer.alloc(32, 0x02)

      const expected = Buffer.from(crypto.hkdfSync(
        'sha256',
        Buffer.concat([ecdhSecret, kemSharedSecret]),
        Buffer.from('psf/hybrid-v2'),
        Buffer.from('psf/msg-content-cek'),
        32
      ))

      // Hard-coded vector computed independently with Node crypto.hkdfSync.
      assert.equal(
        expected.toString('hex'),
        '64ee28cf8616dc898ee62963d0db6324cb86743b64aad0f1802c9835623d644d'
      )

      const actual = Buffer.from(PqCrypto.deriveHybridKek({ ecdhSecret, kemSharedSecret }))
      assert.equal(actual.toString('hex'), expected.toString('hex'))
    })

    it('should derive the exact AEAD key used in an encrypted payload', () => {
      const plain = Buffer.from('cross-check this payload')
      const payloadHex = PqCrypto.encryptHybrid({
        recipientEcPubKey: RECIP_EC_PUB,
        recipientPqEk: recipPqKp.ek,
        plaintext: plain
      })
      const raw = Buffer.from(payloadHex, 'hex')

      const ephemPub = raw.slice(1, 34)
      const kemCt = raw.slice(34, 34 + 1088)
      const nonce = raw.slice(34 + 1088, 34 + 1088 + 12)
      const ciphertext = raw.slice(PqCrypto.HEADER_BYTES)

      const ecdhSecret = Buffer.from(secp.getSharedSecret(RECIP_EC_PRIV, ephemPub, true).slice(1, 33))
      const kemSharedSecret = Buffer.from(mlKem768.decapsulate(kemCt, recipPqKp.dk))

      // Compute the kek directly with @noble/hashes using the documented spec.
      const expectedKek = hkdf(
        sha256,
        concatBytes(new Uint8Array(ecdhSecret), new Uint8Array(kemSharedSecret)),
        utf8ToBytes('psf/hybrid-v2'),
        utf8ToBytes('psf/msg-content-cek'),
        32
      )

      const moduleKek = PqCrypto.deriveHybridKek({ ecdhSecret, kemSharedSecret })
      assert.deepEqual(Array.from(moduleKek), Array.from(expectedKek))

      const opened = chacha20poly1305(expectedKek, nonce).decrypt(ciphertext)
      assert.deepEqual(Array.from(opened), Array.from(plain))
    })
  })

  describe('#decryptAny() v1 compatibility', () => {
    let encryptLib

    before(() => {
      encryptLib = new EncryptLib({ bchjs: {} })
    })

    it('should fall through to classic ECIES for a v1 payload', async () => {
      const plainHex = Buffer.from('legacy v1 content').toString('hex')
      const v1CipherHex = await encryptLib.encryption.encryptFile(
        Buffer.from(RECIP_EC_PUB).toString('hex'),
        plainHex
      )

      assert.isFalse(PqCrypto.isHybridPayload(v1CipherHex))

      const decryptedHex = await PqCrypto.decryptAny({
        payloadHex: v1CipherHex,
        privKey: recipEcWif
      })

      assert.equal(decryptedHex, plainHex)
    })

    it('should decrypt a hybrid payload through decryptAny', async () => {
      const plain = Buffer.from('hybrid via decryptAny')
      const payloadHex = PqCrypto.encryptHybrid({
        recipientEcPubKey: RECIP_EC_PUB,
        recipientPqEk: recipPqKp.ek,
        plaintext: plain
      })

      const decryptedHex = await PqCrypto.decryptAny({
        payloadHex,
        privKey: recipEcWif,
        recipientPqDk: recipPqKp.dk
      })

      assert.equal(decryptedHex, plain.toString('hex'))
    })

    it('should throw when decrypting a hybrid payload without the right PQ key', async () => {
      const payloadHex = PqCrypto.encryptHybrid({
        recipientEcPubKey: RECIP_EC_PUB,
        recipientPqEk: recipPqKp.ek,
        plaintext: Buffer.from('no pq key')
      })

      try {
        await PqCrypto.decryptAny({ payloadHex, privKey: recipEcWif })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'hybrid decrypt failed')
      }
    })

    it('should fall back to the legacy decryptor if a 0x02-leading payload is not decryptable as hybrid', async () => {
      // Defensive path: a hypothetical legacy payload whose first byte is 0x02
      // and whose length trips the hybrid heuristic must still be rescueable.
      const fakeHybridLooking = '02' + '00'.repeat(PqCrypto.HEADER_BYTES + PqCrypto.TAG_BYTES - 1)
      assert.isTrue(PqCrypto.isHybridPayload(fakeHybridLooking))

      let fallbackCalled = false
      const fakeEncryptLib = {
        encryption: {
          decryptFile: async (privKey, encryptedHex) => {
            fallbackCalled = true
            assert.equal(privKey, recipEcWif)
            assert.equal(encryptedHex, fakeHybridLooking)
            return 'deadbeef'
          }
        }
      }

      const decryptedHex = await PqCrypto.decryptAny({
        payloadHex: fakeHybridLooking,
        privKey: recipEcWif,
        encryptLib: fakeEncryptLib
      })

      assert.isTrue(fallbackCalled)
      assert.equal(decryptedHex, 'deadbeef')
    })
  })
})

describe('#msg-orchestrator hybrid PQ integration', () => {
  let sandbox, senderWallet, recipWallet, relayClient, pinClient
  let recipPqEk, senderPqEk

  before(async () => {
    senderWallet = new BchWallet(SENDER_MNEMONIC, { noUpdate: true })
    await senderWallet.walletInfoPromise

    recipWallet = new BchWallet(RECIP_MNEMONIC, { noUpdate: true })
    await recipWallet.walletInfoPromise

    recipPqEk = await PqCrypto.getPqEk(recipWallet)
    senderPqEk = await PqCrypto.getPqEk(senderWallet)
  })

  beforeEach(() => {
    sandbox = sinon.createSandbox()
    relayClient = new MockRelayClient()
    pinClient = new MockPinClient()

    sandbox.stub(senderWallet, 'getPubKey').resolves(recipWallet.walletInfo.publicKey)
    sandbox.stub(recipWallet, 'getTransactions').resolves([])
    sandbox.stub(recipWallet, 'getTxData').resolves([])
  })

  afterEach(() => sandbox.restore())

  it('should derive a deterministic cached wallet PQ keypair from the mnemonic', async () => {
    const a = await PqCrypto.getPqKeypair(recipWallet)
    const b = await PqCrypto.getPqKeypair(recipWallet)

    assert.strictEqual(a, b)
    assert.equal(a.ek.length, PqCrypto.MLKEM_EK_BYTES)
    assert.equal(a.dk.length, PqCrypto.MLKEM_DK_BYTES)
    assert.deepEqual(Array.from(a.ek), Array.from(recipPqEk))
  })

  it('should keep the exact v1 ECIES path when pq is not configured', async () => {
    const senderUut = new MsgOrchestrator({ wallet: senderWallet, relayClient, pinClient })
    const recipUut = new MsgOrchestrator({ wallet: recipWallet, relayClient, pinClient })

    const result = await senderUut.send({
      recipientAddr: recipWallet.walletInfo.cashAddress,
      text: 'legacy message'
    })

    assert.isFalse(PqCrypto.isHybridPayload(relayClient.publishCalls[0].msg))

    const messages = await recipUut.read({ addr: recipWallet.walletInfo.cashAddress })
    assert.equal(messages.length, 1)
    assert.equal(messages[0].eventId, result.eventId)
    assert.equal(messages[0].text, 'legacy message')
    assert.notProperty(messages[0], 'senderPqEk')
  })

  it('should fall back to v1 when pq.getPqPubkeyFor() returns null', async () => {
    const senderUut = new MsgOrchestrator({
      wallet: senderWallet,
      relayClient,
      pinClient,
      pq: { getPqPubkeyFor: async () => null }
    })

    await senderUut.send({
      recipientAddr: recipWallet.walletInfo.cashAddress,
      text: 'no pq key yet'
    })

    assert.isFalse(PqCrypto.isHybridPayload(relayClient.publishCalls[0].msg))
  })

  it('should send and read a hybrid-encrypted message with senderPqEk embedded', async () => {
    const senderUut = new MsgOrchestrator({
      wallet: senderWallet,
      relayClient,
      pinClient,
      pq: { getPqPubkeyFor: async () => recipPqEk }
    })
    const recipUut = new MsgOrchestrator({ wallet: recipWallet, relayClient, pinClient })

    const result = await senderUut.send({
      recipientAddr: recipWallet.walletInfo.cashAddress,
      text: 'quantum-safe hello'
    })

    const cipherHex = relayClient.publishCalls[0].msg
    assert.isTrue(PqCrypto.isHybridPayload(cipherHex))
    assert.notInclude(cipherHex, Buffer.from('quantum-safe hello').toString('hex'))

    const messages = await recipUut.read({ addr: recipWallet.walletInfo.cashAddress })
    assert.equal(messages.length, 1)
    assert.equal(messages[0].eventId, result.eventId)
    assert.equal(messages[0].text, 'quantum-safe hello')
    assert.equal(messages[0].senderPqEk, Buffer.from(senderPqEk).toString('base64'))
  })

  it('should hybrid-encrypt attachments and decrypt them via decryptAttachment()', async () => {
    const senderUut = new MsgOrchestrator({
      wallet: senderWallet,
      relayClient,
      pinClient,
      pq: { getPqPubkeyFor: async () => recipPqEk }
    })
    const recipUut = new MsgOrchestrator({ wallet: recipWallet, relayClient, pinClient })

    const plain = Buffer.from('quantum-safe attachment bytes')
    await senderUut.send({
      recipientAddr: recipWallet.walletInfo.cashAddress,
      text: 'see attached',
      attachments: [{ name: 'pq.txt', buffer: plain }]
    })

    assert.isTrue(PqCrypto.isHybridPayload(relayClient.publishCalls[0].msg))
    assert.isTrue(PqCrypto.isHybridPayload(pinClient.pinCalls[0].buffer.toString('hex')))

    const messages = await recipUut.read({ addr: recipWallet.walletInfo.cashAddress })
    assert.equal(messages.length, 1)
    assert.equal(messages[0].attachments.length, 1)

    const downloaded = await recipUut.decryptAttachment({ attachment: messages[0].attachments[0] })
    assert.isTrue(downloaded.equals(plain))
  })

  it('should reject an invalid-sized recipient PQ key from the provider', async () => {
    const senderUut = new MsgOrchestrator({
      wallet: senderWallet,
      relayClient,
      pinClient,
      pq: { getPqPubkeyFor: async () => Buffer.alloc(10) }
    })

    try {
      await senderUut.send({
        recipientAddr: recipWallet.walletInfo.cashAddress,
        text: 'bad ek'
      })
      assert.fail('Unexpected result')
    } catch (err) {
      assert.include(err.message, 'expected 1184 bytes')
    }
  })
})
