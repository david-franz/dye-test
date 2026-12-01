import { describe, expect, it } from 'vitest'
import { parseTarget } from '../../../src/core/uri'

describe('parseTarget', () => {
  it('reads each scheme, with names or ARNs', () => {
    expect(parseTarget('kinesis://orders-in')).toEqual({ scheme: 'kinesis', name: 'orders-in' })
    expect(parseTarget('sns://arn:aws:sns:us-east-1:111111111111:events')).toEqual({
      scheme: 'sns',
      name: 'arn:aws:sns:us-east-1:111111111111:events',
    })
    expect(parseTarget('s3://uploads/incoming/a.json')).toEqual({
      scheme: 's3',
      name: 'uploads',
      key: 'incoming/a.json',
    })
    expect(parseTarget('s3://uploads')).toEqual({ scheme: 's3', name: 'uploads' })
  })

  it('leaves flow names alone, and refuses unknown schemes or missing names', () => {
    expect(parseTarget('ordersIn')).toBeUndefined()
    expect(() => parseTarget('kafka://x')).toThrow('unknown scheme "kafka://"')
    expect(() => parseTarget('sns://')).toThrow('needs a name after sns://')
  })
})
