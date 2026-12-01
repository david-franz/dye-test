// Runs around every integration test file: records each command dye-test's clients send, and fails
// the file if any of them breaks a hard rule (spec §1.4, §18).

import { afterAll, beforeAll, expect } from 'vitest'
import { recordAwsCommands } from '../helpers/aws-recorder'

let recorder: ReturnType<typeof recordAwsCommands> | undefined

beforeAll(() => {
  recorder = recordAwsCommands()
})

afterAll(() => {
  recorder?.stop()
  expect(recorder?.violations() ?? []).toEqual([])
})
