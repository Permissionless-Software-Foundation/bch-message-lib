/*
  PSF message signal OP_RETURN encoding (v1).

  A "signal" is a small BCH transaction that acts as the deterministic on-chain
  inbox bell and receipt for a message published to a Nostr relay. It carries
  the recipient's address hash, the Nostr event ID of the message, and a flags
  byte in a single OP_RETURN output.

  Byte layout of the OP_RETURN data (55 bytes total, comfortably inside the
  80-byte budget):

    byte   0      magic byte 'M' (0x4d)
    byte   1      version 0x01
    bytes  2..21  recipient address hash (20 bytes). This is the HASH160 of the
                  recipient's locking script, i.e. bchjs.Address.toHash160(addr)
                  decoded to bytes. It is identical for the cashaddr and legacy
                  encodings of the same address, so it is format independent.
    bytes 22..53  Nostr event ID (32 bytes, the raw bytes of the 64-character
                  hex event ID)
    byte   54     flags:
                    bit0 (0x01) = message has attachments (encrypted, pinned
                                  with PSFFPP; CIDs ride inside the encrypted
                                  Nostr payload)
                    bit1 (0x02) = signal requested (sender paid for this
                                  on-chain notification / receipt)
                    bits2..7    = reserved, must be zero

  On chain the data is written as two pushdata chunks after OP_RETURN, matching
  the existing PS001 pattern used by minimal-slp-wallet's
  opReturn.createTransaction():

    OP_RETURN <0x4d01> <53-byte payload>

  Decoders concatenate every pushdata chunk that follows OP_RETURN, so a single
  55-byte push (or any different chunking of the same bytes) decodes
  identically. The encoding is pure data handling; it does not touch keys or
  the network.
*/

'use strict'

// Magic byte 'M'.
const MAGIC = 0x4d

// Encoding version.
const VERSION = 0x01

// Hex prefix handed to minimal-slp-wallet's opReturn.createTransaction().
// The first byte is the magic, the second is the version.
const PREFIX_HEX = '4d01'

// Flag bits.
const FLAG_HAS_ATTACHMENTS = 0x01
const FLAG_SIGNAL_REQUESTED = 0x02
const RESERVED_FLAGS_MASK = 0xfc

// Fixed field sizes.
const ADDR_HASH_BYTES = 20
const EVENT_ID_BYTES = 32
const FLAGS_BYTES = 1
const PAYLOAD_BYTES = ADDR_HASH_BYTES + EVENT_ID_BYTES + FLAGS_BYTES // 53
const SIGNAL_BYTES = 2 + PAYLOAD_BYTES // 55 (magic + version + payload)

// The 80-byte OP_RETURN budget this encoding was designed against.
const OP_RETURN_BUDGET_BYTES = 80

const EVENT_ID_HEX_REGEX = /^[0-9a-f]{64}$/i

// Validate that a string is a 64-character hex Nostr event ID.
function validateEventId (eventId) {
  if (typeof eventId !== 'string' || !EVENT_ID_HEX_REGEX.test(eventId)) {
    throw new Error('eventId must be a 64-character hex string (a Nostr event ID).')
  }
  return eventId.toLowerCase()
}

// Validate that a string is a 40-character hex address hash.
function validateAddrHashHex (addrHashHex) {
  if (typeof addrHashHex !== 'string' || !/^[0-9a-f]{40}$/i.test(addrHashHex)) {
    throw new Error('addrHash must be 20 bytes (a 40-character hex string).')
  }
  return addrHashHex.toLowerCase()
}

function validateFlags (flags) {
  if (typeof flags !== 'number' || !Number.isInteger(flags) || flags < 0 || flags > 255) {
    throw new Error('flags must be an integer between 0 and 255.')
  }
  if (flags & RESERVED_FLAGS_MASK) {
    throw new Error('flags contains reserved bits. Only bit0 (has-attachments) and bit1 (signal-requested) are defined in version 0x01.')
  }
  return flags
}

// Encode the signal data.
// - addrHash: Buffer/Uint8Array of 20 bytes, or a 40-character hex string.
// - eventId: 64-character hex string (or a Buffer/Uint8Array of 32 bytes).
// - flags: integer bitmask (default 0).
// Returns { prefix, payload, data }:
// - prefix: hex string ('4d01') to pass to opReturn.createTransaction().
// - payload: 53-byte Buffer (the second pushdata chunk).
// - data: the full 55-byte Buffer (prefix bytes + payload).
function encodeSignal (inObj = {}) {
  const { addrHash, eventId, flags = 0 } = inObj

  let addrHashBuf
  if (Buffer.isBuffer(addrHash) || addrHash instanceof Uint8Array) {
    addrHashBuf = Buffer.from(addrHash)
    if (addrHashBuf.length !== ADDR_HASH_BYTES) {
      throw new Error('addrHash must be 20 bytes.')
    }
  } else {
    addrHashBuf = Buffer.from(validateAddrHashHex(addrHash), 'hex')
  }

  let eventIdBuf
  if (Buffer.isBuffer(eventId) || eventId instanceof Uint8Array) {
    eventIdBuf = Buffer.from(eventId)
    if (eventIdBuf.length !== EVENT_ID_BYTES) {
      throw new Error('eventId must be 32 bytes.')
    }
  } else {
    eventIdBuf = Buffer.from(validateEventId(eventId), 'hex')
  }

  const flagsByte = validateFlags(flags)

  const payload = Buffer.concat([addrHashBuf, eventIdBuf, Buffer.from([flagsByte])])
  const data = Buffer.concat([Buffer.from([MAGIC, VERSION]), payload])

  return { prefix: PREFIX_HEX, payload, data }
}

// Decode raw signal data (the concatenated OP_RETURN pushdata).
// Returns null if the bytes are not a v1 signal. Throws on invalid input type.
function decodeSignalData (data) {
  if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array)) {
    throw new Error('data must be a Buffer or Uint8Array.')
  }

  const buf = Buffer.from(data)

  // Only the exact v1 layout is understood. Anything else is simply not a
  // signal (other OP_RETURN protocols share the chain).
  if (buf.length !== SIGNAL_BYTES) return null
  if (buf[0] !== MAGIC) return null
  if (buf[1] !== VERSION) return null

  const addrHash = buf.slice(2, 2 + ADDR_HASH_BYTES)
  const eventIdBuf = buf.slice(2 + ADDR_HASH_BYTES, SIGNAL_BYTES - FLAGS_BYTES)
  const flags = buf[SIGNAL_BYTES - 1]

  return {
    magic: MAGIC,
    version: VERSION,
    addrHash,
    addrHashHex: addrHash.toString('hex'),
    eventIdBuf,
    eventId: eventIdBuf.toString('hex'),
    flags,
    hasAttachments: Boolean(flags & FLAG_HAS_ATTACHMENTS),
    signalRequested: Boolean(flags & FLAG_SIGNAL_REQUESTED)
  }
}

// Parse the pushdata chunks of an OP_RETURN output into a single Buffer.
// Accepts:
// - a scriptPubKey hex string ('6a...')
// - an asm string ('OP_RETURN <hex> <hex> ...')
// - an object with a hex and/or asm property (e.g. txData vout.scriptPubKey)
// Returns the concatenated data Buffer, or null if the script is not an
// OP_RETURN or cannot be parsed.
function parseOpReturnData (script) {
  if (script && typeof script === 'object' && !Buffer.isBuffer(script) && !(script instanceof Uint8Array)) {
    if (typeof script.hex === 'string') return parseOpReturnScriptHex(script.hex)
    if (typeof script.asm === 'string') return parseOpReturnAsm(script.asm)
    return null
  }

  if (Buffer.isBuffer(script) || script instanceof Uint8Array) {
    return parseOpReturnScriptHex(Buffer.from(script).toString('hex'))
  }

  if (typeof script !== 'string') return null

  if (script.startsWith('OP_RETURN')) return parseOpReturnAsm(script)

  return parseOpReturnScriptHex(script)
}

function parseOpReturnScriptHex (scriptHex) {
  if (typeof scriptHex !== 'string' || scriptHex.length < 2 || scriptHex.length % 2 !== 0) return null

  const buf = Buffer.from(scriptHex, 'hex')
  if (buf.length < 1 || buf[0] !== 0x6a) return null

  const chunks = []
  let i = 1
  while (i < buf.length) {
    const opcode = buf[i]
    i += 1

    let length
    if (opcode < 0x4c) {
      length = opcode
    } else if (opcode === 0x4c) {
      if (i + 1 > buf.length) return null
      length = buf[i]
      i += 1
    } else if (opcode === 0x4d) {
      if (i + 2 > buf.length) return null
      length = buf.readUInt16LE(i)
      i += 2
    } else if (opcode === 0x4e) {
      if (i + 4 > buf.length) return null
      length = buf.readUInt32LE(i)
      i += 4
    } else {
      // Non-push opcode in an OP_RETURN script: not something we understand.
      return null
    }

    if (i + length > buf.length) return null
    chunks.push(buf.slice(i, i + length))
    i += length
  }

  return Buffer.concat(chunks)
}

function parseOpReturnAsm (asm) {
  if (typeof asm !== 'string') return null

  const words = asm.trim().split(/\s+/)
  if (words[0] !== 'OP_RETURN') return null

  const chunks = []
  for (let i = 1; i < words.length; i++) {
    const word = words[i]
    // Skip any non-push opcodes; only pushdata words carry OP_RETURN payload.
    if (word.startsWith('OP_')) continue
    // The asm renderer may drop a leading zero from an odd-length hex string.
    const hex = word.length % 2 === 0 ? word : `0${word}`
    chunks.push(Buffer.from(hex, 'hex'))
  }

  return Buffer.concat(chunks)
}

// Decode a transaction output script (scriptPubKey hex/asm or object) into a
// v1 signal. Returns null if the script is not a v1 signal.
function decodeSignalScript (script) {
  const data = parseOpReturnData(script)
  if (!data) return null
  return decodeSignalData(data)
}

module.exports = {
  MAGIC,
  VERSION,
  PREFIX_HEX,
  FLAG_HAS_ATTACHMENTS,
  FLAG_SIGNAL_REQUESTED,
  ADDR_HASH_BYTES,
  EVENT_ID_BYTES,
  PAYLOAD_BYTES,
  SIGNAL_BYTES,
  OP_RETURN_BUDGET_BYTES,
  validateEventId,
  validateAddrHashHex,
  validateFlags,
  encodeSignal,
  decodeSignalData,
  decodeSignalScript,
  parseOpReturnData
}
