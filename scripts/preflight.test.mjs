#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 SecPal Contributors
// SPDX-License-Identifier: CC0-1.0

import assert from 'node:assert/strict'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('preflight checks domains before installing the locked graph and validates once', () => {
  const directory = mkdtempSync(join(tmpdir(), 'contracts-preflight-'))
  try {
    mkdirSync(join(directory, 'scripts'))
    mkdirSync(join(directory, 'bin'))
    mkdirSync(join(directory, 'node_modules/.bin'), { recursive: true })
    copyFileSync(
      new URL('./preflight.sh', import.meta.url),
      join(directory, 'scripts/preflight.sh')
    )
    writeFileSync(
      join(directory, 'scripts/check-domains.sh'),
      "printf 'domains\\n' >> preflight-calls.log\n"
    )
    writeFileSync(
      join(directory, 'bin/npm'),
      '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> preflight-calls.log\n',
      { mode: 0o755 }
    )
    for (const executable of ['bin/reuse', 'node_modules/.bin/markdownlint']) {
      writeFileSync(
        join(directory, executable),
        '#!/usr/bin/env bash\nexit 0\n',
        { mode: 0o755 }
      )
    }

    const environment = {
      ...process.env,
      PATH: `${join(directory, 'bin')}:/usr/bin:/bin`,
    }
    const init = spawnSync(
      'git',
      ['init', '--quiet', '--initial-branch=preflight-fixture'],
      {
        cwd: directory,
        env: environment,
        encoding: 'utf8',
      }
    )
    assert.equal(init.status, 0, init.stderr)

    const result = spawnSync('bash', ['scripts/preflight.sh'], {
      cwd: directory,
      env: environment,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(
      readFileSync(join(directory, 'preflight-calls.log'), 'utf8'),
      'domains\nci\nrun validate\n'
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
