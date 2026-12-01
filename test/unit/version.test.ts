import { describe, expect, it } from 'vitest'
import pkg from '../../package.json' with { type: 'json' }
import { createProgram } from '../../src/cli/program'
import { version } from '../../src/index'

describe('version', () => {
  it('matches package.json', () => {
    expect(version).toBe(pkg.version)
  })

  it('is reported by the CLI', () => {
    const program = createProgram()
    expect(program.name()).toBe('dye')
    expect(program.version()).toBe(pkg.version)
  })
})
