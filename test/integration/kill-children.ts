// Runs after every integration test: stops any child process the test started and left running,
// for example because it timed out (test/helpers/children.ts).

import { afterEach } from 'vitest'
import { killChildren } from '../helpers/children'

afterEach(() => {
  killChildren()
})
