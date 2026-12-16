// The Cursor transport encodes every frame with this hand-rolled protobuf
// layer. It is the one part of the vendored code that can be covered without a
// live connection, and an encoding slip there would corrupt every request.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  varintEncode, concatBytes, Writer, Reader, encodeValue, decodeValue,
} from '../lib/cursor/proto.js'

test('varint round-trips the interesting bit lengths', () => {
  for (const value of [0, 1, 127, 128, 300, 16383, 16384, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
    assert.equal(new Reader(varintEncode(value)).varint(), value)
  }
})

test('concatBytes keeps order and length', () => {
  const joined = concatBytes([new Uint8Array([1, 2]), new Uint8Array([]), new Uint8Array([3])])
  assert.deepEqual([...joined], [1, 2, 3])
})

test('Writer then Reader round-trips a string and a varint', () => {
  const bytes = new Writer().string(1, 'hello').varint(2, 42).finish()
  const reader = new Reader(bytes)
  const first = reader.tag()
  assert.deepEqual(first, { field: 1, wireType: 2 })
  assert.equal(reader.string(), 'hello')
  const second = reader.tag()
  assert.deepEqual(second, { field: 2, wireType: 0 })
  assert.equal(reader.varint(), 42)
})

test('encodeValue/decodeValue survive a nested structure', () => {
  const value = { a: 'text', b: 7, c: [1, 2, 3], d: { e: true } }
  assert.deepEqual(decodeValue(encodeValue(value)), value)
})

test('a truncated frame throws instead of returning garbage', () => {
  const bytes = new Writer().string(1, 'abc').finish()
  const reader = new Reader(bytes.slice(0, bytes.length - 2))
  reader.tag()
  assert.throws(() => reader.bytes(), /truncated/)
})
