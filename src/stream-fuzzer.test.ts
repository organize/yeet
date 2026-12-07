import { describe, expect, it } from 'vitest'

import { mulberry32 } from './fuzz-random.test-helper.ts'
import { ndjson, sse, type SseEvent } from './stream.ts'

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
})
