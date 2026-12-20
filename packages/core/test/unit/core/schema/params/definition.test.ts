import { describe, expect, it } from 'vitest'
import { codecs } from '../../../../../src/core/codecs/catalog'
import { createDefinedQueryParam } from '../../../../../src/core/schema/params/definition'
import { queryParam } from '../../../../../src/core/schema/params/query-param'

describe('defined query param write guard', () => {
  it('throws when write outputs outside the declared paths', () => {
    const broken = createDefinedQueryParam<{ from: string, to: string }>({
      paths: ['from'],
      read: () => undefined,
      write: value => ({ from: value.from, to: value.to }),
    })

    expect(() => broken.write({ from: 'a', to: 'b' })).toThrow(/not in the declared paths/)
  })

  it('allows write output that stays within the declared paths', () => {
    const dateRange = createDefinedQueryParam<{ from: string, to: string }>({
      paths: ['from', 'to'],
      read: () => undefined,
      write: value => ({ from: value.from, to: value.to }),
    })

    expect(() => dateRange.write({ from: 'a', to: 'b' })).not.toThrow()
  })

  it('checks every call', () => {
    let mode: 'empty' | 'leak' = 'empty'
    const field = createDefinedQueryParam<string>({
      paths: ['from'],
      read: () => undefined,
      write: () => (mode === 'empty'
        ? {}
        : { from: 'x', leaked: 'y' }),
    })

    expect(() => field.write('a')).not.toThrow()

    mode = 'leak'

    expect(() => field.write('a')).toThrow(/not in the declared paths/)
  })
})

describe('parse diagnostics', () => {
  it('reports malformed values only through the optional read context', () => {
    const invalid: Array<[string, unknown]> = []
    const count = queryParam('count', codecs.integer)
    count.read({ count: 'abc' })
    count.read({ count: 'def' }, {
      onInvalid: (path, raw) => invalid.push([path, raw]),
    })

    expect(invalid).toEqual([
      ['count', 'def'],
    ])
  })
})
