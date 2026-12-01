// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are templates.

import { describe, expect, it } from 'vitest'
import {
  hasTemplate,
  interpolate,
  interpolateString,
  parseTemplate,
  referencesIn,
  type Scope,
} from '../../../src/yaml/template'

const scope: Scope = {
  dye: 'dye-01abc',
  dyes: { order: 'dye-order-01abc', sku: 'dye-sku-01abc' },
  run: { id: 'tester-01abc', short: '01abc' },
  fixtures: { sku: { id: 'sku-7', tags: ['a', 'b'] } },
  steps: { send: { meta: { messageId: 'm-1' } }, list: { items: [{ id: 1 }, { id: 2 }] } },
  vars: { stage: 'dev', qty: 2, flags: { fast: true } },
  env: { API_TOKEN: 'secret' },
  environment: { name: 'dev', region: 'ap-southeast-2', accountId: '111111111111' },
}

describe('templates', () => {
  it('parses literal parts and references', () => {
    expect(parseTemplate('orders-in-${vars.stage}')).toEqual({
      parts: ['orders-in-', { text: 'vars.stage', root: 'vars', path: ['stage'] }],
      single: false,
    })
    expect(parseTemplate('${ steps.list.items[1].id }').parts[0]).toMatchObject({
      root: 'steps',
      path: ['list', 'items', 1, 'id'],
    })
    expect(parseTemplate('plain').single).toBe(false)
    expect(hasTemplate('a $${literal} b')).toBe(false)
    expect(referencesIn({ a: ['${dye}', { b: 'x-${run.short}' }] }).map((r) => r.text)).toEqual([
      'dye',
      'run.short',
    ])
  })

  it('keeps the type of a single reference, and joins anything else into a string', () => {
    expect(interpolate('${vars.qty}', scope)).toBe(2)
    expect(interpolate('${vars.flags}', scope)).toEqual({ fast: true })
    expect(interpolate('qty ${vars.qty}', scope)).toBe('qty 2')
    expect(interpolate('${fixtures.sku.tags}!', scope)).toBe('["a","b"]!')
    expect(interpolate({ orderId: '${dye}', n: ['${steps.list.items[0].id}'] }, scope)).toEqual({
      orderId: 'dye-01abc',
      n: [1],
    })
    expect(interpolate(5, scope)).toBe(5)
    expect(interpolateString('${vars.qty}', scope)).toBe('2')
  })

  it('reads every root', () => {
    expect(
      interpolate(
        '${dye} ${dyes.order} ${run.id} ${fixtures.sku.id} ${steps.send.meta.messageId} ${env.API_TOKEN} ${environment.region}',
        scope,
      ),
    ).toBe('dye-01abc dye-order-01abc tester-01abc sku-7 m-1 secret ap-southeast-2')
  })

  it('treats $${ as a literal ${', () => {
    expect(interpolate('cost: $${vars.qty} is literal, ${vars.qty} is not', scope)).toBe(
      'cost: ${vars.qty} is literal, 2 is not',
    )
  })

  it('rejects malformed templates and unknown roots', () => {
    expect(() => parseTemplate('${vars.stage')).toThrow('without a closing "}"')
    expect(() => parseTemplate('${}')).toThrow('empty "${}"')
    expect(() => parseTemplate('${secrets.x}')).toThrow(
      'starts with "secrets", which isn\'t something a scenario can refer to',
    )
    expect(() => parseTemplate('${vars..x}')).toThrow("isn't a reference")
  })

  it('names the fields that do exist when one is missing', () => {
    expect(() => interpolate('${steps.send.meta.sequence}', scope)).toThrow(
      '${steps.send.meta.sequence}: steps.send.meta has no field "sequence". It has: messageId.',
    )
    expect(() => interpolate('${steps.later.body}', scope)).toThrow(
      'no step "later" has run. It has: send, list.',
    )
    expect(() => interpolate('${fixtures.user.id}', scope)).toThrow('no fixture "user" was created')
    expect(() => interpolate('${steps.list.items[5].id}', scope)).toThrow(
      'steps.list.items has 2 items, so it has no [5]',
    )
    expect(() => interpolate('${vars.stage.name}', scope)).toThrow(
      'vars.stage is the string "dev", so it has no field "name"',
    )
    expect(() => interpolate('${env.MISSING}', scope)).toThrow("${env.MISSING}: MISSING isn't set.")
    expect(() => interpolate('${dye.x}', scope)).toThrow('is a string, with no fields')
  })
})
