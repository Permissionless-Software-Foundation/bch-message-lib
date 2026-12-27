/*
  Unit tests for the OP_RETURN signal encoding (lib/signal-encoding.js).
*/

// npm libraries
const chai = require('chai')
const assert = chai.assert
const BchWallet = require('minimal-slp-wallet')

// Unit under test
const SignalEncoding = require('../../lib/signal-encoding')

const WIF = 'L2rVamh4TxbTaTZ7oX9pJyNNS2E9ZbkbKs8rjNxZGuq57J2caxY2'
const ADDR_HASH = 'a0f2535fb89a0be4bde43bb4fd5842a0d2e42200'
const EVENT_ID = 'dd7d858b3aa379fec70c5f08b6422c392ce9aa9739bd7fd062bfe335db5fd0cb'

describe('#signal-encoding.js', () => {
  let bchjs

  before(async () => {
    const wallet = new BchWallet(WIF, { noUpdate: true })
    await wallet.walletInfoPromise
    bchjs = wallet.bchjs
  })

  describe('#encodeSignal / #decodeSignalData', () => {
    it('should round-trip a signal with no flags', () => {
      const encoded = SignalEncoding.encodeSignal({
        addrHash: ADDR_HASH,
        eventId: EVENT_ID,
        flags: 0
      })

      assert.equal(encoded.prefix, '4d01')
      assert.equal(encoded.payload.length, SignalEncoding.PAYLOAD_BYTES)
      assert.equal(encoded.payload.length, 53)
      assert.equal(encoded.data.length, SignalEncoding.SIGNAL_BYTES)
      assert.equal(encoded.data.length, 55)

      const decoded = SignalEncoding.decodeSignalData(encoded.data)

      assert.equal(decoded.magic, 0x4d)
      assert.equal(decoded.version, 0x01)
      assert.equal(decoded.addrHashHex, ADDR_HASH)
      assert.equal(decoded.addrHash.length, 20)
      assert.equal(decoded.eventId, EVENT_ID)
      assert.equal(decoded.flags, 0)
      assert.equal(decoded.hasAttachments, false)
      assert.equal(decoded.signalRequested, false)
    })

    it('should encode and decode the has-attachments flag (bit0)', () => {
      const encoded = SignalEncoding.encodeSignal({
        addrHash: ADDR_HASH,
        eventId: EVENT_ID,
        flags: 0x01
      })

      const decoded = SignalEncoding.decodeSignalData(encoded.data)
      assert.equal(decoded.flags, 0x01)
      assert.equal(decoded.hasAttachments, true)
      assert.equal(decoded.signalRequested, false)
    })

    it('should encode and decode the signal-requested flag (bit1)', () => {
      const encoded = SignalEncoding.encodeSignal({
        addrHash: ADDR_HASH,
        eventId: EVENT_ID,
        flags: 0x02
      })

      const decoded = SignalEncoding.decodeSignalData(encoded.data)
      assert.equal(decoded.flags, 0x02)
      assert.equal(decoded.hasAttachments, false)
      assert.equal(decoded.signalRequested, true)
    })

    it('should encode and decode both flags together', () => {
      const encoded = SignalEncoding.encodeSignal({
        addrHash: ADDR_HASH,
        eventId: EVENT_ID,
        flags: 0x03
      })

      const decoded = SignalEncoding.decodeSignalData(encoded.data)
      assert.equal(decoded.flags, 0x03)
      assert.equal(decoded.hasAttachments, true)
      assert.equal(decoded.signalRequested, true)
    })

    it('should accept a Buffer addrHash and a 32-byte Buffer eventId', () => {
      const encoded = SignalEncoding.encodeSignal({
        addrHash: Buffer.from(ADDR_HASH, 'hex'),
        eventId: Buffer.from(EVENT_ID, 'hex'),
        flags: 0x02
      })

      const decoded = SignalEncoding.decodeSignalData(encoded.data)
      assert.equal(decoded.addrHashHex, ADDR_HASH)
      assert.equal(decoded.eventId, EVENT_ID)
    })

    it('should normalize an uppercase eventId to lowercase hex', () => {
      const encoded = SignalEncoding.encodeSignal({
        addrHash: ADDR_HASH,
        eventId: EVENT_ID.toUpperCase(),
        flags: 0
      })

      const decoded = SignalEncoding.decodeSignalData(encoded.data)
      assert.equal(decoded.eventId, EVENT_ID)
    })

    it('should throw on reserved flag bits', () => {
      try {
        SignalEncoding.encodeSignal({
          addrHash: ADDR_HASH,
          eventId: EVENT_ID,
          flags: 0x04
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'reserved bits')
      }
    })

    it('should throw on out-of-range flags', () => {
      try {
        SignalEncoding.encodeSignal({
          addrHash: ADDR_HASH,
          eventId: EVENT_ID,
          flags: -1
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'flags must be an integer')
      }
    })

    it('should throw on an invalid addrHash', () => {
      try {
        SignalEncoding.encodeSignal({
          addrHash: 'abcd',
          eventId: EVENT_ID
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'addrHash must be 20 bytes')
      }
    })

    it('should throw on an invalid eventId', () => {
      try {
        SignalEncoding.encodeSignal({
          addrHash: ADDR_HASH,
          eventId: 'not-a-nostr-event-id'
        })
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'eventId must be a 64-character hex string')
      }
    })

    it('should return null for non-signal data (wrong magic, version, or length)', () => {
      const encoded = SignalEncoding.encodeSignal({
        addrHash: ADDR_HASH,
        eventId: EVENT_ID,
        flags: 0
      })

      // Wrong magic.
      const badMagic = Buffer.from(encoded.data)
      badMagic[0] = 0x4e
      assert.equal(SignalEncoding.decodeSignalData(badMagic), null)

      // Wrong version.
      const badVersion = Buffer.from(encoded.data)
      badVersion[1] = 0x02
      assert.equal(SignalEncoding.decodeSignalData(badVersion), null)

      // Wrong length (truncated, or future longer format).
      assert.equal(SignalEncoding.decodeSignalData(encoded.data.slice(0, 54)), null)
      assert.equal(SignalEncoding.decodeSignalData(Buffer.concat([encoded.data, Buffer.from([0])])), null)
    })

    it('should throw when decoding a non-buffer', () => {
      try {
        SignalEncoding.decodeSignalData('not-a-buffer')
        assert.fail('Unexpected result')
      } catch (err) {
        assert.include(err.message, 'data must be a Buffer')
      }
    })
  })

  describe('#decodeSignalScript', () => {
    it('should decode a signal written as the standard two-push OP_RETURN script', () => {
      const encoded = SignalEncoding.encodeSignal({
        addrHash: ADDR_HASH,
        eventId: EVENT_ID,
        flags: 0x03
      })

      const script = bchjs.Script.encode2([
        bchjs.Script.opcodes.OP_RETURN,
        Buffer.from(encoded.prefix, 'hex'),
        encoded.payload
      ])

      // The encoding is designed for the 80-byte OP_RETURN budget.
      assert.isAtMost(script.length, SignalEncoding.OP_RETURN_BUDGET_BYTES)
      assert.equal(script.length, 58)

      const decodedHex = SignalEncoding.decodeSignalScript({ hex: script.toString('hex') })
      assert.equal(decodedHex.addrHashHex, ADDR_HASH)
      assert.equal(decodedHex.eventId, EVENT_ID)
      assert.equal(decodedHex.flags, 0x03)
      assert.equal(decodedHex.hasAttachments, true)
      assert.equal(decodedHex.signalRequested, true)

      // Same script, plain hex string input.
      const decodedRaw = SignalEncoding.decodeSignalScript(script.toString('hex'))
      assert.equal(decodedRaw.eventId, EVENT_ID)

      // Same script, asm string input (as returned by an indexer).
      const asm = `OP_RETURN ${encoded.prefix} ${encoded.payload.toString('hex')}`
      const decodedAsm = SignalEncoding.decodeSignalScript({ asm })
      assert.equal(decodedAsm.eventId, EVENT_ID)
      assert.equal(decodedAsm.flags, 0x03)
    })

    it('should decode a single-push OP_RETURN script identically', () => {
      const encoded = SignalEncoding.encodeSignal({
        addrHash: ADDR_HASH,
        eventId: EVENT_ID,
        flags: 0x02
      })

      const script = bchjs.Script.encode2([
        bchjs.Script.opcodes.OP_RETURN,
        encoded.data
      ])

      const decoded = SignalEncoding.decodeSignalScript({ hex: script.toString('hex') })
      assert.equal(decoded.addrHashHex, ADDR_HASH)
      assert.equal(decoded.eventId, EVENT_ID)
      assert.equal(decoded.flags, 0x02)
    })

    it('should return null for a non-OP_RETURN script', () => {
      const p2pkh = '76a914a0f2535fb89a0be4bde43bb4fd5842a0d2e4220088ac'
      assert.equal(SignalEncoding.decodeSignalScript({ hex: p2pkh }), null)
    })

    it('should return null for an unrelated OP_RETURN (e.g. PS001 MSG NOSTR)', () => {
      // The existing PS001 signal: OP_RETURN <6dd2> <"MSG NOSTR ...">
      const data = Buffer.from('MSG NOSTR 12345 test subject', 'utf8')
      const script = bchjs.Script.encode2([
        bchjs.Script.opcodes.OP_RETURN,
        Buffer.from('6dd2', 'hex'),
        data
      ])

      assert.equal(SignalEncoding.decodeSignalScript({ hex: script.toString('hex') }), null)
      assert.equal(
        SignalEncoding.decodeSignalScript({ asm: `OP_RETURN 6dd2 ${data.toString('hex')}` }),
        null
      )
    })

    it('should return null for malformed inputs', () => {
      assert.equal(SignalEncoding.decodeSignalScript(null), null)
      assert.equal(SignalEncoding.decodeSignalScript(undefined), null)
      assert.equal(SignalEncoding.decodeSignalScript({}), null)
      assert.equal(SignalEncoding.decodeSignalScript('zz'), null)
      assert.equal(SignalEncoding.decodeSignalScript('6a'), null)
    })
  })

  describe('#parseOpReturnData', () => {
    it('should concatenate multiple pushdata chunks', () => {
      const encoded = SignalEncoding.encodeSignal({
        addrHash: ADDR_HASH,
        eventId: EVENT_ID,
        flags: 0
      })

      const script = bchjs.Script.encode2([
        bchjs.Script.opcodes.OP_RETURN,
        Buffer.from(encoded.prefix, 'hex'),
        encoded.payload.slice(0, 20),
        encoded.payload.slice(20)
      ])

      const data = SignalEncoding.parseOpReturnData({ hex: script.toString('hex') })
      assert.equal(data.toString('hex'), encoded.data.toString('hex'))
    })
  })
})
