import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runAwsAction } from '../../../src/aws/aws-step'
import { DyeConfigError, DyeGuardError } from '../../../src/core/errors'
import { makeTempDir, type TempDir } from '../../helpers/temp'

let dir: TempDir
beforeEach(async () => {
  dir = await makeTempDir()
  // A client dye-test doesn't bundle, installed in the user's project.
  await dir.write('package.json', '{ "name": "project", "private": true }\n')
  await dir.write(
    'node_modules/@aws-sdk/client-fakesvc/package.json',
    '{ "name": "@aws-sdk/client-fakesvc", "main": "index.js" }\n',
  )
  await dir.write(
    'node_modules/@aws-sdk/client-fakesvc/index.js',
    `class FakeSvcClient {
  constructor(config) { this.config = config }
  async send(command) { return { $metadata: { httpStatusCode: 200 }, echo: command.input, region: this.config.region } }
  destroy() { FakeSvcClient.destroyed = true }
}
class PingCommand { constructor(input) { this.input = input } }
module.exports = { __Client: class {}, FakeSvcClient, PingCommand }
`,
  )
})
afterEach(async () => {
  await dir.remove()
})

const ctx = (assertArn: (arn: string) => void = () => {}) => ({
  awsConfig: { region: 'ap-southeast-2' },
  assertArn,
  projectRoot: dir.path,
})

describe('the aws step', () => {
  it("uses a client from the user's project, with the run's config, without $metadata", async () => {
    const result = await runAwsAction(ctx(), {
      service: 'fakesvc',
      command: 'PingCommand',
      input: { a: 1 },
    })
    expect(result).toEqual({ output: { echo: { a: 1 }, region: 'ap-southeast-2' } })
  })

  it('refuses ARNs the guard refuses, before loading anything', async () => {
    const refuse = (arn: string) => {
      throw new Error(`${arn} is in account 999999999999`)
    }
    await expect(
      runAwsAction(ctx(refuse), {
        service: 'fakesvc',
        command: 'Ping',
        input: { Topic: 'arn:aws:sns:us-east-1:999999999999:t' },
      }),
    ).rejects.toThrow(DyeGuardError)
  })

  it('names bad service names', async () => {
    await expect(runAwsAction(ctx(), { service: 'Bad Name', command: 'X' })).rejects.toThrow(
      DyeConfigError,
    )
  })
})
