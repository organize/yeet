import * as fc from 'fast-check'
import { getEventListeners } from 'node:events'
import { describe, expect, it } from 'vitest'

import { mulberry32 } from './fuzz-random.test-helper.ts'
import { checkProperty } from './property.test-helper.ts'
import {
  bytes,
  chunks,
  collectText,
  consume,
  json,
  lines,
  ndjson,
  sse,
  text,
  type SseEvent,
} from './stream.ts'

const encoder = new TextEncoder()

async function* fragment(input: string, random: () => number) {
  const data = encoder.encode(input)
  for (let offset = 0; offset < data.length;) {
    if (random() < 0.25) yield data.subarray(offset, offset)
    const end = offset + 1 + Math.floor(random() * 11)
    yield data.subarray(offset, end)
    offset = end
  }
}

describe('stream fuzzing', () => {
  it('matches a whole-buffer NDJSON parser across byte cuts and consumer stops', async () => {
    await checkProperty(
      'ndjson',
      fc.asyncProperty(
        fc.array(fc.constantFrom('{"word":"🐙"}', '42', '{', '', 'false'), {
          minLength: 1,
          maxLength: 10,
        }),
        fc.nat(1000),
        fc.array(fc.integer({ min: 1, max: 9 }), {
          minLength: 1,
          maxLength: 8,
        }),
        fc.integer({ min: 1, max: 12 }),
        async (records, cut, widths, limit) => {
          const encoded = new TextEncoder().encode(records.join('\r\n'))
          const data = encoded.subarray(0, cut % (encoded.length + 1))
          const expected = new TextDecoder()
            .decode(data)
            .split('\n')
            .filter((line) => line.trim())
            .map((line) => {
              try {
                return JSON.parse(line) as unknown
              } catch {
                return 'ParseError'
              }
            })
            .slice(0, limit)
          let closed = 0
          async function* source() {
            try {
              let offset = 0
              let chunk = 0
              while (offset < data.length) {
                const width = widths[chunk++ % widths.length]!
                yield data.subarray(offset, offset + width)
                offset += width
              }
            } finally {
              closed++
            }
          }
          const actual = []
          for await (const item of ndjson(source())) {
            actual.push(item._tag === 'Left' ? item.error._tag : item.value)
            if (actual.length === limit) break
          }
          expect(actual).toEqual(expected)
          expect(closed).toBe(1)
        },
      ),
    )
  })

  it('recovers record by record across arbitrary NDJSON byte boundaries', async () => {
    for (let seed = 0; seed < 96; seed++) {
      const random = mulberry32(seed)
      let input = ''
      const expected: unknown[] = []
      for (let record = 0; record < 12; record++) {
        const id = 9007199254740993n + BigInt(record)
        const kind = Math.floor(random() * 4)
        if (kind === 0) {
          input += '{"unfinished":'
          expected.push('ParseError')
        } else if (kind === 1) {
          input += '{"id":0.5}'
          expected.push('ParseError')
        } else if (kind === 2) {
          input += `{"id":${id},"label":"🐙"}`
          expected.push({ id, label: '🐙' })
        }
        if (record < 11 || random() < 0.5)
          input += random() < 0.5 ? '\r\n' : '\n'
      }
      const actual = []
      for await (const item of ndjson(fragment(input, random), {
        reviver(key, value, context) {
          return key === 'id' && context.source !== undefined
            ? BigInt(context.source)
            : value
        },
      }))
        actual.push(item._tag === 'Left' ? item.error._tag : item.value)
      expect(actual, `NDJSON seed ${seed}`).toEqual(expected)
    }
  })

  it('preserves SSE event boundaries, IDs and retry fields across chunk splits', async () => {
    for (let seed = 0; seed < 96; seed++) {
      const random = mulberry32(seed)
      let input = ''
      let id: string | undefined
      const expected: SseEvent[] = []
      for (let frame = 0; frame < 8; frame++) {
        const eol = random() < 0.5 ? '\n' : '\r\n'
        if (random() < 0.5) {
          id = String(frame)
          input += `id: ${id}${eol}`
        }
        const retry = Math.floor(random() * 1000)
        input += `retry: ${retry}${eol}`
        const invalid = ['', '+2', '1e2', '0x10', ' 3'][
          Math.floor(random() * 5)
        ]
        input += `retry: ${invalid}${eol}data: 🐙${eol}data:${eol}${eol}: heartbeat${eol}${eol}`
        expected.push({
          event: 'message',
          data: '🐙\n',
          retry,
          ...(id === undefined ? {} : { id }),
        })
      }
      const actual = []
      for await (const item of sse(fragment(input, random)))
        actual.push(item._tag === 'Left' ? item.error : item.value)
      expect(actual, `SSE seed ${seed}`).toEqual(expected)
    }
  })

  it('reports acquisition failures and releases listeners across stream entry points', async () => {
    const cause = new Error('cursor unavailable')
    const broken: AsyncIterable<never> = {
      [Symbol.asyncIterator]() {
        throw cause
      },
    }
    const locked = new ReadableStream<never>()
    const owner = locked.getReader()
    try {
      for (const source of [broken, locked]) {
        const { signal } = new AbortController()
        const options = { signal }
        const results = [
          await bytes(source, options),
          await text(source, options),
          await json(source, options),
          await consume(source, { signal, each() {} }),
          await collectText(source, options),
          ...(await Array.fromAsync(chunks(source, options))),
          ...(await Array.fromAsync(lines(source, options))),
          ...(await Array.fromAsync(ndjson(source, options))),
          ...(await Array.fromAsync(sse(source, options))),
        ]
        expect(results).toHaveLength(9)
        for (const result of results) {
          expect(result).toMatchObject({
            _tag: 'Left',
            error: {
              _tag: 'StreamReadError',
              cause: source === broken ? cause : expect.any(TypeError),
            },
          })
        }
        expect(getEventListeners(signal, 'abort')).toHaveLength(0)
        expect(locked.locked).toBe(true)
      }
    } finally {
      owner.releaseLock()
    }
  })
})
