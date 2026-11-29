#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 SecPal Contributors
// SPDX-License-Identifier: CC0-1.0

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as yaml from 'js-yaml'

const guardPath = fileURLToPath(
  new URL('./check-openapi-verified-endpoints.mjs', import.meta.url)
)
const contractPath = fileURLToPath(
  new URL('../docs/openapi.yaml', import.meta.url)
)
const contract = readFileSync(contractPath, 'utf8')
const YAML_RESOLUTION_RETRY_DELAYS = [50, 100, 200]
const retrySignal = new Int32Array(new SharedArrayBuffer(4))

const parsedContract = yaml.load(contract)
function resolveParameter(candidate, parameter) {
  const prefix = '#/components/parameters/'
  if (parameter?.$ref?.startsWith(prefix)) {
    return candidate.components.parameters[parameter.$ref.slice(prefix.length)]
  }

  return parameter
}

function employeeComplianceAlertParameter(candidate, name) {
  const parameter = candidate.paths[
    '/employees/compliance-alerts'
  ].get.parameters
    .map((entry) => resolveParameter(candidate, entry))
    .find((entry) => entry?.name === name)

  assert.ok(parameter, `Missing employee compliance-alert parameter ${name}`)

  return parameter
}

function isTransientYamlResolutionFailure(result) {
  return (
    result.status !== 0 &&
    /ERR_MODULE_NOT_FOUND/.test(result.stderr) &&
    /js-yaml/.test(result.stderr)
  )
}

function waitForYamlResolutionRetry(delay) {
  Atomics.wait(retrySignal, 0, 0, delay)
}

function runGuard(
  source,
  {
    guard = guardPath,
    spawn = spawnSync,
    waitForRetry = waitForYamlResolutionRetry,
    writeCandidate = writeFileSync,
  } = {}
) {
  const directory = mkdtempSync(join(tmpdir(), 'verified-endpoints-'))
  const candidatePath = join(directory, 'openapi.yaml')

  try {
    writeCandidate(candidatePath, source)

    const options = {
      encoding: 'utf8',
    }
    let result = spawn(process.execPath, [guard, candidatePath], options)

    for (const delay of YAML_RESOLUTION_RETRY_DELAYS) {
      if (!isTransientYamlResolutionFailure(result)) {
        break
      }

      waitForRetry(delay)
      result = spawn(process.execPath, [guard, candidatePath], options)
    }

    return result
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('removes the temporary directory when candidate creation fails', () => {
  let candidatePath

  assert.throws(
    () =>
      runGuard(contract, {
        writeCandidate(path) {
          candidatePath = path
          throw new Error('simulated candidate write failure')
        },
      }),
    /simulated candidate write failure/
  )

  assert.ok(candidatePath, 'expected runGuard to attempt candidate creation')
  assert.equal(existsSync(dirname(candidatePath)), false)
})

test('retries a transient js-yaml module resolution failure', () => {
  let calls = 0
  const retryDelays = []
  const result = runGuard(contract, {
    spawn() {
      calls += 1

      if (calls < 3) {
        return {
          status: 1,
          stderr:
            "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'js-yaml' imported from guard.mjs",
        }
      }

      return { status: 0, stderr: '', stdout: '' }
    },
    waitForRetry(delay) {
      retryDelays.push(delay)
    },
  })

  assert.equal(result.status, 0)
  assert.equal(calls, 3)
  assert.deepEqual(retryDelays, [50, 100])
})

test('stops retrying after the bounded js-yaml backoff', () => {
  let calls = 0
  const retryDelays = []
  const result = runGuard(contract, {
    spawn() {
      calls += 1
      return {
        status: 1,
        stderr:
          "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'js-yaml' imported from guard.mjs",
      }
    },
    waitForRetry(delay) {
      retryDelays.push(delay)
    },
  })

  assert.equal(result.status, 1)
  assert.equal(calls, 4)
  assert.deepEqual(retryDelays, [50, 100, 200])
})

test('rejects republication of the retired session logout alias', () => {
  const candidate = structuredClone(parsedContract)
  candidate.paths['/auth/session/logout'] = {
    post: {
      operationId: 'logoutLegacySessionAlias',
    },
  }

  const result = runGuard(yaml.dump(candidate))

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /session\/logout is retired/i)
})

test('requires the staged manual BWR declaration and rejects a live claim', () => {
  const path = '/employees/{employee}/bwr/evidence'
  const operation = parsedContract.paths[path]?.post
  assert.equal(operation?.['x-activation-issue'], 'SecPal/api#3115')

  const missing = structuredClone(parsedContract)
  delete missing.paths[path].post
  const missingResult = runGuard(yaml.dump(missing))
  assert.equal(missingResult.status, 1, missingResult.stdout)
  assert.match(missingResult.stderr, /staged personnel/)

  const unqualified = structuredClone(parsedContract)
  delete unqualified.paths[path].post['x-activation-issue']
  const unqualifiedResult = runGuard(yaml.dump(unqualified))
  assert.equal(unqualifiedResult.status, 1, unqualifiedResult.stdout)
  assert.match(unqualifiedResult.stderr, /staged personnel/)
})

test('rejects retired personnel intake and raw destruction even with renamed parameters', () => {
  for (const [method, path] of [
    ['post', '/onboarding/submissions/{submissionId}/files'],
    ['delete', '/employees/{employeeId}/documents/{documentId}'],
  ]) {
    const candidate = structuredClone(parsedContract)
    candidate.paths[path] = { [method]: { operationId: 'retiredOperation' } }
    const result = runGuard(yaml.dump(candidate))
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /retired personnel/)
  }
})

test('rejects returning a BWR export operation or permission to the contract', () => {
  const retired = [
    [
      '/employees/{employee}/bwr/export',
      { post: { operationId: 'exportBwr' } },
    ],
    [
      '/employees/{employeeId}/bwr/exports/{file}/download',
      { get: { operationId: 'downloadBwrExport' } },
    ],
  ]
  for (const [path, item] of retired) {
    const candidate = structuredClone(parsedContract)
    candidate.paths[path] = item

    const result = runGuard(yaml.dump(candidate))

    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /BWR file export is retired/)
  }

  const candidate = structuredClone(parsedContract)
  candidate.paths['/employees/{employee}/bwr/evidence'].post.description =
    'Requires employees.export.'
  const result = runGuard(yaml.dump(candidate))

  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, /employees\.export is retired/)
})

test('validates staged personnel and invitation request examples', () => {
  const candidate = structuredClone(parsedContract)
  const media = (uri, type = 'application/json') =>
    candidate.paths[uri].post.requestBody.content[type].examples
  const bwr = media('/employees/{employee}/bwr/evidence')
  const bwrUpload = bwr.uploadCompleted.value
  const bwrDestruction = bwr.copyDestructionDeclared.value
  const bwrRegistration = bwr.registrationObserved.value
  assert.equal(bwrDestruction.kind, 'copy_destruction_declared')
  assert.equal(bwrRegistration.bwr_id, '0001234')
  Object.assign(bwr, {
    encodedBwrCopy: { value: { ...bwrUpload, file: 'c3ludGhldGlj' } },
    assertedActor: {
      value: { ...bwrUpload, actor_membership_id: bwrUpload.reference },
    },
    mixedObservation: {
      value: { ...bwrUpload, registration_state: 'active' },
    },
    unknownStatus: {
      value: { ...bwrRegistration, registration_state: 'not_registered' },
    },
    numericBwrId: { value: { ...bwrRegistration, bwr_id: 1234 } },
    prematureId: {
      value: { ...bwrRegistration, registration_state: 'pending' },
    },
    unboundDestruction: {
      value: {
        kind: bwrDestruction.kind,
        reference: bwrDestruction.reference,
        observed_at: bwrDestruction.observed_at,
      },
    },
  })
  const documents = media(
    '/employees/{employee}/personnel-evidence',
    'multipart/form-data'
  )
  const permit = documents.workAuthorization.value
  Object.assign(documents, {
    uploadCopy: { value: { ...permit, classification: 'bwr_upload' } },
    missingPurpose: { value: { ...permit, approvals: [] } },
    misplacedPurpose: { value: { ...permit, classification: 'identity' } },
    assertedVisibility: { value: { ...permit, visible_to_employee: true } },
    unreviewedHealth: {
      value: {
        ...permit,
        classification: 'health',
        approvals: [
          {
            rule: 'reviewed_purpose',
            rule_version: 'example.v1',
            legal_basis: 'Example only',
            applicability_reference: bwrUpload.reference,
            source_reviewed_on: '2026-11-29',
            review_due_at: '2027-02-15T10:00:00Z',
          },
        ],
      },
    },
  })
  const end = media(
    '/employees/{employee}/employment-periods/{period}/end-decisions'
  )
  end.missingValidatedReceipt = {
    value: {
      ...end.firstDecision.value,
      observations: [end.firstDecision.value.observations[0]],
    },
  }
  const patch =
    candidate.paths['/employees/{employee}'].patch.requestBody.content[
      'application/json'
    ]
  patch.examples = {
    misplacedReportDate: { value: { bwr_submission_date: '2026-11-27' } },
  }
  candidate.paths['/onboarding/submissions'].post.requestBody.content[
    'application/json'
  ].examples = {
    encodedOnboardingCopy: {
      value: {
        form_template_id: bwrUpload.reference,
        form_data: { id_document_copy: 'c3ludGhldGlj' },
      },
    },
  }
  const accept = media('/auth/invitations/{operationId}/accept')
  accept.proofWithoutBirthDate = {
    value: {
      ...accept.newEmployeeLink.value,
      employee_proof: { first_name: 'Erika', last_name: 'Musterfrau' },
    },
  }
  const register = media('/auth/invitations/{operationId}/register')
  register.assertedEmployee = {
    value: {
      ...register.newEmployeeLink.value,
      employee_proof: {
        ...register.newEmployeeLink.value.employee_proof,
        employee_id: '550e8400-e29b-41d4-a716-446655440000',
      },
    },
  }

  const directory = mkdtempSync(join(tmpdir(), 'personnel-examples-'))
  try {
    const file = join(directory, 'openapi.yaml')
    const config = join(directory, 'redocly.yaml')
    writeFileSync(file, yaml.dump(candidate))
    writeFileSync(config, 'rules:\n  no-invalid-media-type-examples: error\n')
    const cli = fileURLToPath(
      new URL('../node_modules/.bin/redocly', import.meta.url)
    )
    const result = spawnSync(
      process.execPath,
      [cli, 'lint', '--config', config, file],
      { encoding: 'utf8' }
    )
    const diagnostics = result.stdout + result.stderr
    assert.equal(result.status, 1, diagnostics)
    for (const name of [
      'encodedBwrCopy',
      'assertedActor',
      'mixedObservation',
      'unknownStatus',
      'numericBwrId',
      'prematureId',
      'unboundDestruction',
      'uploadCopy',
      'missingPurpose',
      'misplacedPurpose',
      'assertedVisibility',
      'unreviewedHealth',
      'missingValidatedReceipt',
      'misplacedReportDate',
      'encodedOnboardingCopy',
      'proofWithoutBirthDate',
      'assertedEmployee',
    ]) {
      assert.ok(
        diagnostics.includes('examples/' + name + '/value'),
        diagnostics
      )
    }
    for (const name of [
      'uploadCompleted',
      'copyDestructionDeclared',
      'registrationObserved',
      'workAuthorization',
      'firstDecision',
      'correction',
      'employeeInvitation',
      'ordinaryInvitation',
      'newEmployeeLink',
    ]) {
      assert.ok(
        !diagnostics.includes('examples/' + name + '/value'),
        diagnostics
      )
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('accepts canonical logout security alternatives independent of order', () => {
  const candidate = structuredClone(parsedContract)
  candidate.paths['/auth/logout'].post.security.reverse()

  const result = runGuard(yaml.dump(candidate))

  assert.equal(result.status, 0, result.stderr)
})

test('rejects canonical logout security regressions', () => {
  const mutations = [
    {
      invariant: 'Bearer authentication alternative',
      mutate(candidate) {
        candidate.paths['/auth/logout'].post.security = candidate.paths[
          '/auth/logout'
        ].post.security.filter(
          (requirement) => requirement.BearerAuth === undefined
        )
      },
    },
    {
      invariant: 'session authentication alternative',
      mutate(candidate) {
        candidate.paths['/auth/logout'].post.security = candidate.paths[
          '/auth/logout'
        ].post.security.filter(
          (requirement) => requirement.SessionAuth === undefined
        )
      },
    },
    {
      invariant: 'session CSRF requirement',
      mutate(candidate) {
        const sessionRequirement = candidate.paths[
          '/auth/logout'
        ].post.security.find(
          (requirement) => requirement.SessionAuth !== undefined
        )
        delete sessionRequirement.CsrfToken
      },
    },
    {
      invariant: 'anonymous security alternative',
      mutate(candidate) {
        candidate.paths['/auth/logout'].post.security.push({})
      },
    },
  ]

  for (const { invariant, mutate } of mutations) {
    const candidate = structuredClone(parsedContract)
    mutate(candidate)

    const result = runGuard(yaml.dump(candidate))

    assert.notEqual(result.status, 0, `${invariant}: ${result.stdout}`)
    assert.match(
      result.stderr,
      /canonical \/auth\/logout security alternatives/i,
      invariant
    )
  }
})

test('does not retry other guard failures', () => {
  let calls = 0
  const result = runGuard(contract, {
    spawn() {
      calls += 1
      return {
        status: 1,
        stderr:
          "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'unrelated-package' imported from guard.mjs",
      }
    },
  })

  assert.equal(result.status, 1)
  assert.equal(calls, 1)
})

test('recovers from a real js-yaml ESM resolution failure', () => {
  const fixtureDirectory = mkdtempSync(join(tmpdir(), 'yaml-resolution-'))
  const fixtureGuardPath = join(fixtureDirectory, 'guard.mjs')
  const fixturePackagePath = join(fixtureDirectory, 'node_modules', 'js-yaml')
  const retryDelays = []

  try {
    writeFileSync(fixtureGuardPath, "import 'js-yaml'\n")

    const result = runGuard(contract, {
      guard: fixtureGuardPath,
      waitForRetry(delay) {
        retryDelays.push(delay)
        mkdirSync(fixturePackagePath, { recursive: true })
        writeFileSync(
          join(fixturePackagePath, 'package.json'),
          JSON.stringify({
            name: 'js-yaml',
            version: '0.0.0',
            type: 'module',
            exports: './index.mjs',
          })
        )
        writeFileSync(join(fixturePackagePath, 'index.mjs'), '')
        waitForYamlResolutionRetry(delay)
      },
    })

    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(retryDelays, [50])
  } finally {
    rmSync(fixtureDirectory, { recursive: true, force: true })
  }
})

test('accepts the repository contract', () => {
  const result = runGuard(contract)

  assert.equal(result.status, 0, result.stderr)
})

test('rejects reintroduction of retired user authorization paths', () => {
  for (const pathKey of [
    '/roles/{id}',
    '/users/{userId}/permissions',
    '/me/organizational-scopes',
    '/permissions',
    '/tenant-memberships',
    '/users/{user}/access-assignments',
  ]) {
    const candidate = structuredClone(parsedContract)
    candidate.paths[pathKey] = { get: { operationId: 'legacyAuthorization' } }

    const result = runGuard(yaml.dump(candidate))
    assert.notEqual(result.status, 0, result.stdout)
    assert.match(result.stderr, /retired user-based authorization path/)
  }
})

test('rejects widening browser switch authentication or losing its neutral error', () => {
  const candidate = structuredClone(parsedContract)
  const operation = candidate.paths['/auth/membership-context'].put
  operation.security.push({ BearerAuth: [] })
  operation.responses['409'] = { $ref: '#/components/responses/Conflict' }

  const result = runGuard(yaml.dump(candidate))
  assert.notEqual(result.status, 0, result.stdout)
  assert.match(
    result.stderr,
    /must preserve its membership and identity authentication modes/
  )
  assert.match(
    result.stderr,
    /must reuse the neutral 409 MembershipUnavailable response/
  )
})

test('rejects cacheable authentication, membership, and email step-up responses', () => {
  const candidate = structuredClone(parsedContract)
  const operations = [
    ['post', '/auth/login', '200'],
    ['post', '/auth/token', '201'],
    ['get', '/auth/membership-context', '200'],
    ['put', '/auth/membership-context', '200'],
    ['put', '/auth/token/membership-context', '200'],
    ['post', '/me/email-change-requests/passkey-challenge', '201'],
  ]
  for (const [method, pathKey, status] of operations) {
    delete candidate.paths[pathKey][method].responses[status].headers[
      'Cache-Control'
    ]
  }

  const result = runGuard(yaml.dump(candidate))
  assert.notEqual(result.status, 0, result.stdout)
  for (const [method, pathKey, status] of operations) {
    const label = `${method.toUpperCase()} ${pathKey} ${status}`
    assert.ok(
      result.stderr.includes(`${label} must require Cache-Control: no-store.`),
      label
    )
  }
})

test('rejects omission of public invitation proof consumption', () => {
  const candidate = structuredClone(parsedContract)
  delete candidate.paths['/auth/invitations/{operationId}/register']

  const result = runGuard(yaml.dump(candidate))
  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /missing operations/i)
  assert.ok(
    result.stderr.includes('POST /auth/invitations/{operationId}/register')
  )
})

test('declares write-only personal proof on both invitation acceptance paths', () => {
  for (const action of ['accept', 'register']) {
    const operation =
      parsedContract.paths[`/auth/invitations/{operationId}/${action}`].post
    const requestRef =
      operation.requestBody.content['application/json'].schema.$ref
    const request =
      parsedContract.components.schemas[requestRef.split('/').at(-1)]
    assert.equal(operation['x-activation-issue'], 'SecPal/api#3115')
    assert.equal(request.additionalProperties, false)
    assert.equal(request.required.includes('employee_proof'), false)
    assert.deepEqual(request.properties.employee_proof, {
      $ref: '#/components/schemas/EmployeeLinkProof',
      writeOnly: true,
    })
  }
  const proof = parsedContract.components.schemas.EmployeeLinkProof
  assert.equal(proof.additionalProperties, false)
  assert.deepEqual(proof.required, ['first_name', 'last_name', 'date_of_birth'])
  assert.equal(proof.properties.date_of_birth.format, 'date')

  const candidate = structuredClone(parsedContract)
  candidate.components.schemas.EmployeeLinkProof.additionalProperties = true
  candidate.components.schemas.AcceptInvitedIdentityRequest.required.push(
    'employee_proof'
  )
  const result = runGuard(yaml.dump(candidate))
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, /closed name and date-of-birth request schema/)
  assert.match(
    result.stderr,
    /staged invitation request and Employee proof boundary/
  )
})

test('retires legacy bootstrap and assignment routes, including renamed parameters', () => {
  const retired = [
    '/onboarding/validate-token',
    '/onboarding/complete',
    '/customers/{customerId}/assignments',
    '/sites/{siteId}/assignments',
    '/customer-assignments/{id}',
    '/site-assignments/{id}',
    '/me/customer-assignments',
    '/me/site-assignments',
  ]
  for (const uri of retired) {
    const candidate = structuredClone(parsedContract)
    candidate.paths[uri] = { get: { operationId: 'restoreLegacyOperation' } }
    const result = runGuard(yaml.dump(candidate))
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /retired assignment or onboarding bootstrap/)
  }
})

test('requires no-store on personnel content and permits private', () => {
  const header = parsedContract.components.headers.PersonnelEvidenceCacheControl
  assert.equal(header.required, true)
  const pattern = new RegExp(header.schema.pattern)
  for (const value of ['no-store', 'no-store, private', 'private,no-store']) {
    assert.match(value, pattern)
  }
  for (const value of [
    'private',
    'no-cache',
    'no-store, public',
    'no-store, max-age=3600',
    'private, no-store, s-maxage=0',
    'no-store-extra',
    'no-store\n',
  ]) {
    assert.doesNotMatch(value, pattern)
  }
  const candidate = structuredClone(parsedContract)
  candidate.components.headers.PersonnelEvidenceCacheControl.schema.pattern =
    'no-store'
  const result = runGuard(yaml.dump(candidate))
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, /staged personnel content uncached/)
})

test('keeps personnel content, mutations and generic onboarding distinct', () => {
  const evidence = '/employees/{employee}/personnel-evidence/{evidence}'
  for (const mutate of [
    (candidate) => (candidate.paths[evidence + '/download'].get.security = []),
    (candidate) =>
      delete candidate.paths[evidence + '/content'].get.responses['200']
        .headers['Cache-Control'],
    (candidate) => {
      candidate.paths[evidence] = {
        delete: { operationId: 'deleteEvidence' },
      }
    },
    (candidate) =>
      (candidate.paths[evidence + '/holds'].post.security = [
        { BearerAuth: [] },
        { SessionAuth: [] },
      ]),
    (candidate) =>
      delete candidate.paths[evidence + '/erasure-requests'].post.responses[
        '409'
      ],
    (candidate) =>
      (candidate.paths[evidence + '/corrections'].post.requestBody.content = {
        'application/json': {
          schema: { $ref: '#/components/schemas/PersonnelEvidenceWrite' },
        },
      }),
  ]) {
    const candidate = structuredClone(parsedContract)
    mutate(candidate)
    const result = runGuard(yaml.dump(candidate))
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /staged personnel/)
  }
  assert.ok(parsedContract.paths['/onboarding/submissions'].post)
  assert.ok(parsedContract.paths['/onboarding/submissions/{submission}'].patch)
})

test('documents the current-password step-up for passkey enrollment', () => {
  const passkeyStepUp =
    parsedContract.components.schemas.PasskeyCurrentPasswordStepUpRequest
  const registrationStart =
    parsedContract.paths['/me/passkeys/challenges/registration'].post
  const registrationVerificationOperation =
    parsedContract.paths[
      '/me/passkeys/challenges/registration/{challengeId}/verify'
    ].post
  const registrationVerification =
    parsedContract.components.schemas.PasskeyRegistrationVerificationRequest
  const registrationVerificationStepUp = registrationVerification.allOf?.find(
    (schema) =>
      schema.$ref === '#/components/schemas/PasskeyCurrentPasswordStepUpRequest'
  )
  const registrationVerificationCredential =
    registrationVerification.allOf?.find(
      (schema) => schema.properties?.credential
    )

  assert.deepEqual(passkeyStepUp.required, ['current_password'])
  assert.equal(passkeyStepUp.properties.current_password.type, 'string')
  assert.equal(passkeyStepUp.properties.current_password.format, 'password')
  assert.equal(passkeyStepUp.properties.current_password.writeOnly, true)
  assert.equal(registrationStart.requestBody.required, true)
  assert.equal(
    registrationStart.requestBody.content['application/json'].schema.$ref,
    '#/components/schemas/PasskeyCurrentPasswordStepUpRequest'
  )
  assert.equal(
    registrationStart.responses['422'].$ref,
    '#/components/responses/ValidationError'
  )
  assert.ok(registrationStart.requestBody.content['application/json'].examples)
  assert.equal(
    registrationVerificationOperation.requestBody.content['application/json']
      .schema.$ref,
    '#/components/schemas/PasskeyRegistrationVerificationRequest'
  )
  assert.equal(registrationVerificationOperation.requestBody.required, true)
  assert.ok(
    registrationVerificationOperation.requestBody.content['application/json']
      .examples
  )
  assert.ok(
    registrationVerificationStepUp,
    'Passkey enrollment verification must reuse the current-password step-up schema'
  )
  assert.equal(registrationVerificationCredential.type, 'object')
  assert.deepEqual(registrationVerificationCredential.required, ['credential'])
  assert.equal(
    registrationVerificationCredential.properties.credential.$ref,
    '#/components/schemas/PasskeyRegistrationCredential'
  )
  assert.deepEqual(registrationVerificationCredential.properties.label.type, [
    'string',
    'null',
  ])
  assert.equal(
    registrationVerificationCredential.properties.label.maxLength,
    100
  )
})

test('documents the current-password step-up for passkey deletion', () => {
  const passkeyStepUp =
    parsedContract.components.schemas.PasskeyCurrentPasswordStepUpRequest
  const passkeyDeletion =
    parsedContract.paths['/me/passkeys/{credentialId}'].delete

  assert.match(passkeyStepUp.description, /deletion/i)
  assert.match(
    passkeyStepUp.properties.current_password.description,
    /deletion/i
  )
  assert.equal(passkeyDeletion.requestBody.required, true)
  assert.equal(
    passkeyDeletion.requestBody.content['application/json'].schema.$ref,
    '#/components/schemas/PasskeyCurrentPasswordStepUpRequest'
  )
  assert.ok(passkeyDeletion.requestBody.content['application/json'].examples)
  assert.equal(
    passkeyDeletion.responses['422'].$ref,
    '#/components/responses/ValidationError'
  )
  assert.equal(
    passkeyDeletion.responses['429'].$ref,
    '#/components/responses/SimpleTooManyRequests'
  )
  assert.match(passkeyDeletion.description, /drop bodies on `DELETE` requests/i)
  assert.match(passkeyDeletion.description, /Content-Type: application\/json/)
})

test('rejects passkey enrollment contract invariant regressions', () => {
  const mutations = [
    {
      invariant: 'current_password remains required',
      apply(candidate) {
        candidate.components.schemas.PasskeyCurrentPasswordStepUpRequest.required =
          []
      },
    },
    {
      invariant: 'only current_password is required by the step-up schema',
      apply(candidate) {
        candidate.components.schemas.PasskeyCurrentPasswordStepUpRequest.required.push(
          'unexpected'
        )
      },
    },
    {
      invariant: 'current_password remains a string',
      apply(candidate) {
        candidate.components.schemas.PasskeyCurrentPasswordStepUpRequest.properties.current_password.type =
          'integer'
      },
    },
    {
      invariant: 'current_password retains the password format',
      apply(candidate) {
        delete candidate.components.schemas.PasskeyCurrentPasswordStepUpRequest
          .properties.current_password.format
      },
    },
    {
      invariant: 'current_password remains write-only',
      apply(candidate) {
        candidate.components.schemas.PasskeyCurrentPasswordStepUpRequest.properties.current_password.writeOnly = false
      },
    },
    {
      invariant: 'challenge creation request body remains required',
      apply(candidate) {
        candidate.paths[
          '/me/passkeys/challenges/registration'
        ].post.requestBody.required = false
      },
    },
    {
      invariant: 'challenge creation reuses the password step-up schema',
      apply(candidate) {
        candidate.paths[
          '/me/passkeys/challenges/registration'
        ].post.requestBody.content['application/json'].schema = {
          type: 'object',
        }
      },
    },
    {
      invariant: 'challenge creation documents validation errors',
      apply(candidate) {
        candidate.paths['/me/passkeys/challenges/registration'].post.responses[
          '422'
        ].$ref = '#/components/responses/Conflict'
      },
    },
    {
      invariant: 'verification request body remains required',
      apply(candidate) {
        candidate.paths[
          '/me/passkeys/challenges/registration/{challengeId}/verify'
        ].post.requestBody.required = false
      },
    },
    {
      invariant: 'verification reuses its canonical request schema',
      apply(candidate) {
        candidate.paths[
          '/me/passkeys/challenges/registration/{challengeId}/verify'
        ].post.requestBody.content['application/json'].schema.$ref =
          '#/components/schemas/PasskeyCurrentPasswordStepUpRequest'
      },
    },
    {
      invariant: 'verification reuses the password step-up schema',
      apply(candidate) {
        candidate.components.schemas.PasskeyRegistrationVerificationRequest.allOf =
          candidate.components.schemas.PasskeyRegistrationVerificationRequest.allOf.slice(
            1
          )
      },
    },
    {
      invariant: 'verification retains the credential object branch',
      apply(candidate) {
        candidate.components.schemas.PasskeyRegistrationVerificationRequest.allOf =
          candidate.components.schemas.PasskeyRegistrationVerificationRequest.allOf.slice(
            0,
            1
          )
      },
    },
    {
      invariant: 'verification credential branch remains an object',
      apply(candidate) {
        candidate.components.schemas.PasskeyRegistrationVerificationRequest.allOf[1].type =
          'array'
      },
    },
    {
      invariant: 'verification keeps credential required',
      apply(candidate) {
        candidate.components.schemas.PasskeyRegistrationVerificationRequest.allOf[1].required =
          []
      },
    },
    {
      invariant: 'verification keeps label optional',
      apply(candidate) {
        candidate.components.schemas.PasskeyRegistrationVerificationRequest.allOf[1].required.push(
          'label'
        )
      },
    },
    {
      invariant: 'verification label remains nullable',
      apply(candidate) {
        candidate.components.schemas.PasskeyRegistrationVerificationRequest.allOf[1].properties.label.type =
          'string'
      },
    },
    {
      invariant: 'verification label retains its maximum length',
      apply(candidate) {
        candidate.components.schemas.PasskeyRegistrationVerificationRequest.allOf[1].properties.label.maxLength = 255
      },
    },
    {
      invariant: 'verification reuses the registration credential schema',
      apply(candidate) {
        candidate.components.schemas.PasskeyRegistrationVerificationRequest.allOf[1].properties.credential.$ref =
          '#/components/schemas/PasskeyAuthenticationCredential'
      },
    },
    {
      invariant: 'challenge creation example includes current_password',
      apply(candidate) {
        delete candidate.paths['/me/passkeys/challenges/registration'].post
          .requestBody.content['application/json'].examples
          .current_password_step_up.value.current_password
      },
    },
    {
      invariant: 'verification example includes current_password',
      apply(candidate) {
        delete candidate.paths[
          '/me/passkeys/challenges/registration/{challengeId}/verify'
        ].post.requestBody.content['application/json'].examples
          .verify_registration.value.current_password
      },
    },
    {
      invariant: 'verification example includes credential',
      apply(candidate) {
        delete candidate.paths[
          '/me/passkeys/challenges/registration/{challengeId}/verify'
        ].post.requestBody.content['application/json'].examples
          .verify_registration.value.credential
      },
    },
  ]

  for (const mutation of mutations) {
    const candidate = structuredClone(parsedContract)
    mutation.apply(candidate)

    const result = runGuard(yaml.dump(candidate))

    assert.notEqual(result.status, 0, `${mutation.invariant}: ${result.stdout}`)
    assert.match(result.stderr, /passkey enrollment/i)
  }
})

test('rejects passkey deletion contract invariant regressions', () => {
  const mutations = [
    {
      invariant: 'deletion request body remains required',
      apply(candidate) {
        candidate.paths[
          '/me/passkeys/{credentialId}'
        ].delete.requestBody.required = false
      },
    },
    {
      invariant: 'deletion reuses the password step-up schema',
      apply(candidate) {
        candidate.paths[
          '/me/passkeys/{credentialId}'
        ].delete.requestBody.content['application/json'].schema = {
          type: 'object',
        }
      },
    },
    {
      invariant: 'deletion example includes current_password',
      apply(candidate) {
        delete candidate.paths['/me/passkeys/{credentialId}'].delete.requestBody
          .content['application/json'].examples.current_password_step_up.value
          .current_password
      },
    },
    {
      invariant: 'deletion example matches the required schema',
      apply(candidate) {
        candidate.paths[
          '/me/passkeys/{credentialId}'
        ].delete.requestBody.content[
          'application/json'
        ].examples.current_password_step_up.value.current_password = 123
      },
    },
    {
      invariant: 'deletion warns clients to transport the required JSON body',
      apply(candidate) {
        candidate.paths['/me/passkeys/{credentialId}'].delete.description =
          'Remove one enrolled passkey from the authenticated user account.'
      },
    },
    {
      invariant: 'deletion documents validation errors',
      apply(candidate) {
        candidate.paths['/me/passkeys/{credentialId}'].delete.responses[
          '422'
        ].$ref = '#/components/responses/Conflict'
      },
    },
    {
      invariant: 'deletion documents message-only throttling',
      apply(candidate) {
        candidate.paths['/me/passkeys/{credentialId}'].delete.responses[
          '429'
        ].$ref = '#/components/responses/TooManyRequests'
      },
    },
  ]

  for (const mutation of mutations) {
    const candidate = structuredClone(parsedContract)
    mutation.apply(candidate)

    const result = runGuard(yaml.dump(candidate))

    assert.notEqual(result.status, 0, `${mutation.invariant}: ${result.stdout}`)
    assert.match(result.stderr, /passkey deletion/i)
  }
})

test('omits retired Android enrollment and provisioning contracts', () => {
  const serialized = JSON.stringify(parsedContract)
  const retiredPaths = [
    '/android-enrollment-sessions',
    '/android-enrollment-sessions/{session}',
    '/android-enrollment-sessions/{session}/revoke',
    '/android/bootstrap/exchange',
  ]
  const retiredSchemas = [
    'AndroidEnrollmentMode',
    'AndroidEnrollmentSessionStatus',
    'AndroidProvisioningProfile',
    'AndroidEnrollmentSession',
    'AndroidProvisioningOperatorExtras',
    'AndroidProvisioningQrPayload',
    'AndroidEnrollmentSessionCreateRequest',
    'AndroidEnrollmentSessionResponse',
    'AndroidEnrollmentSessionCreateResponse',
    'AndroidEnrollmentSessionCollectionResponse',
    'AndroidEnrollmentSessionRevokeRequest',
    'AndroidBootstrapExchangeRequest',
    'AndroidBootstrapExchangeResponse',
  ]

  for (const path of retiredPaths) {
    assert.equal(
      parsedContract.paths[path],
      undefined,
      `${path} must be absent`
    )
  }

  for (const schema of retiredSchemas) {
    assert.equal(
      parsedContract.components.schemas[schema],
      undefined,
      `${schema} must be absent`
    )
  }

  assert.doesNotMatch(serialized, /managed_android_enrollment/)
})

function schemaVersionValueIsValid(schema, value) {
  if (schema?.type === 'integer' && !Number.isInteger(value)) {
    return false
  }

  if (Object.hasOwn(schema ?? {}, 'const') && schema.const !== value) {
    return false
  }

  if (schema?.enum && !schema.enum.includes(value)) {
    return false
  }

  if (schema?.minimum !== undefined && value < schema.minimum) {
    return false
  }

  if (schema?.maximum !== undefined && value > schema.maximum) {
    return false
  }

  return true
}

const invalidSchemaVersionValues = [
  3,
  1,
  5,
  -1,
  4.5,
  '4',
  null,
  true,
  [4],
  { value: 4 },
]

function collectSchemaVersions(candidate) {
  const schemaVersions = []
  const notificationInstallation =
    candidate.paths['/me/notification-installations/{installationId}']?.put
  const canonicalExampleCollections = [
    candidate.components.responses.NotificationInstallationConflict?.content[
      'application/json'
    ]?.examples,
    notificationInstallation?.requestBody?.content?.['application/json']
      ?.examples,
    notificationInstallation?.responses?.['200']?.content?.['application/json']
      ?.examples,
    notificationInstallation?.responses?.['201']?.content?.['application/json']
      ?.examples,
    candidate.paths['/bootstrap']?.get?.responses?.['200']?.content?.[
      'application/json'
    ]?.examples,
  ]

  function visit(value) {
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item)
      }

      return
    }

    if (value === null || typeof value !== 'object') {
      return
    }

    for (const [key, nestedValue] of Object.entries(value)) {
      if (key === 'schema_version' && Number.isInteger(nestedValue)) {
        schemaVersions.push(nestedValue)
      }

      visit(nestedValue)
    }
  }

  for (const examples of canonicalExampleCollections) {
    visit(examples)
  }

  return schemaVersions
}

test('permits exactly integer schema 4 for every runtime schema version', () => {
  const schemaVersionProperties = [
    parsedContract.components.schemas.NotificationRuntimeState.properties
      .schema_version,
    parsedContract.components.schemas.NotificationRuntimeStateConflictDetails
      .properties.schema_version,
    parsedContract.components.schemas.BootstrapCompatibility.properties
      .schema_version,
  ]
  const schemaVersions = collectSchemaVersions(parsedContract)

  assert.ok(schemaVersions.length > 0, 'expected schema_version examples')
  assert.deepEqual([...new Set(schemaVersions)], [4])

  for (const schema of schemaVersionProperties) {
    assert.equal(schema.type, 'integer')
    assert.equal(schema.const, 4)
    assert.equal(schema.example, 4)
    assert.equal(schemaVersionValueIsValid(schema, 4), true)

    for (const invalidValue of invalidSchemaVersionValues) {
      assert.equal(
        schemaVersionValueIsValid(schema, invalidValue),
        false,
        `schema_version must reject ${JSON.stringify(invalidValue)}`
      )
    }
  }
})

test('limits the schema-version inventory to canonical runtime examples', () => {
  const candidate = structuredClone(parsedContract)
  candidate.info['x-unrelated-contract'] = { schema_version: 3 }

  assert.deepEqual([...new Set(collectSchemaVersions(candidate))], [4])
})

test('rejects every noncanonical schema-version value in endpoint examples', () => {
  for (const invalidValue of invalidSchemaVersionValues) {
    const candidate = structuredClone(parsedContract)
    candidate.paths[
      '/me/notification-installations/{installationId}'
    ].put.requestBody.content[
      'application/json'
    ].examples.androidFcmRegistered.value.runtime.schema_version = invalidValue

    const result = runGuard(yaml.dump(candidate))

    assert.notEqual(
      result.status,
      0,
      `schema_version ${JSON.stringify(invalidValue)}: ${result.stdout}`
    )
    assert.match(result.stderr, /schema version/i)
  }
})

test('rejects schema 3 in every canonical example surface', () => {
  const mutations = [
    (candidate) => {
      candidate.components.responses.NotificationInstallationConflict.content[
        'application/json'
      ].examples.staleAndroidFcmRuntime.value.details.schema_version = 3
    },
    (candidate) => {
      candidate.paths[
        '/me/notification-installations/{installationId}'
      ].put.requestBody.content[
        'application/json'
      ].examples.androidFcmRegistered.value.runtime.schema_version = 3
    },
    (candidate) => {
      candidate.paths[
        '/me/notification-installations/{installationId}'
      ].put.responses['200'].content[
        'application/json'
      ].examples.androidFcmCredentialRotated.value.data.runtime.schema_version =
        3
    },
    (candidate) => {
      candidate.paths[
        '/me/notification-installations/{installationId}'
      ].put.responses['201'].content[
        'application/json'
      ].examples.androidFcmRegistered.value.data.runtime.schema_version = 3
    },
    (candidate) => {
      candidate.paths['/bootstrap'].get.responses['200'].content[
        'application/json'
      ].examples.supportedAndroidClient.value.data.compatibility.schema_version =
        3
    },
  ]

  for (const mutate of mutations) {
    const candidate = structuredClone(parsedContract)
    mutate(candidate)

    const result = runGuard(yaml.dump(candidate))

    assert.notEqual(result.status, 0, result.stdout)
    assert.match(result.stderr, /schema version/i)
  }
})

test('ignores schema-version values outside the canonical runtime surfaces', () => {
  const candidate = structuredClone(parsedContract)
  candidate.info['x-unrelated-contract'] = {
    schema_version: 3,
  }

  const result = runGuard(yaml.dump(candidate))

  assert.equal(result.status, 0, result.stderr)
})

test('rejects noncanonical runtime schema-version constraints', () => {
  const schemaNames = [
    'NotificationRuntimeState',
    'NotificationRuntimeStateConflictDetails',
    'BootstrapCompatibility',
  ]
  const mutations = [
    (schema) => (schema.const = 3),
    (schema) => delete schema.const,
    (schema) => (schema.type = 'number'),
    (schema) => (schema.example = 3),
    (schema) => (schema.maximum = 3),
    (schema) => (schema.not = { const: 4 }),
  ]

  for (const schemaName of schemaNames) {
    for (const mutate of mutations) {
      const candidate = structuredClone(parsedContract)
      mutate(candidate.components.schemas[schemaName].properties.schema_version)

      const result = runGuard(yaml.dump(candidate))

      assert.notEqual(result.status, 0, `${schemaName}: ${result.stdout}`)
      assert.match(result.stderr, /schema version/i)
    }
  }
})

test('preserves the public Android release metadata contracts', () => {
  const schemas = parsedContract.components.schemas
  const latestPath =
    parsedContract.paths['/android/channels/{channel}/latest.json']
  const versionedPath =
    parsedContract.paths['/android/releases/{version}/metadata.json']

  assert.deepEqual(schemas.AndroidReleaseChannel.enum, [
    'managed_device',
    'direct_apk',
    'github_release',
    'obtainium',
  ])

  assert.equal(latestPath.get.operationId, 'getLatestAndroidReleaseMetadata')
  assert.deepEqual(latestPath.get.tags, ['Android Distribution'])
  assert.deepEqual(latestPath.get.security, [])
  assert.equal(
    latestPath.get.responses['200'].content['application/json'].schema.$ref,
    '#/components/schemas/AndroidLatestReleaseMetadataResponse'
  )
  assert.deepEqual(Object.keys(latestPath.get.responses), [
    '200',
    '404',
    '429',
    '500',
  ])

  assert.equal(
    versionedPath.get.operationId,
    'getVersionedAndroidReleaseMetadata'
  )
  assert.deepEqual(versionedPath.get.tags, ['Android Distribution'])
  assert.deepEqual(versionedPath.get.security, [])
  assert.equal(
    versionedPath.get.responses['200'].content['application/json'].schema.$ref,
    '#/components/schemas/AndroidVersionedReleaseMetadataResponse'
  )
  assert.deepEqual(Object.keys(versionedPath.get.responses), [
    '200',
    '404',
    '429',
    '500',
  ])

  assert.equal(
    schemas.AndroidLatestReleaseMetadataResponse.properties.data.$ref,
    '#/components/schemas/AndroidLatestReleaseMetadata'
  )
  assert.equal(
    schemas.AndroidVersionedReleaseMetadataResponse.properties.data.$ref,
    '#/components/schemas/AndroidVersionedReleaseMetadata'
  )
})

test('rejects EmployeeResource response field inventory drift', () => {
  const mutations = [
    (candidate) =>
      delete candidate.components.schemas.Employee.properties
        .additional_certifications,
    (candidate) =>
      (candidate.components.schemas.Employee.properties.schema_only_field = {
        type: 'string',
      }),
  ]

  for (const mutate of mutations) {
    const candidate = structuredClone(parsedContract)
    mutate(candidate)

    const result = runGuard(yaml.dump(candidate))

    assert.notEqual(result.status, 0, result.stdout)
    assert.match(result.stderr, /EmployeeResource field/i)
  }
})

test('rejects EmployeeResource requiredness and relationship drift', () => {
  const mutations = [
    (candidate) =>
      (candidate.components.schemas.Employee.properties.qualifications.items = {
        $ref: '#/components/schemas/QualificationResource',
      }),
    (candidate) =>
      candidate.components.schemas.Employee.required.push('documents'),
    (candidate) =>
      (candidate.components.schemas.Employee.required =
        candidate.components.schemas.Employee.required.filter(
          (property) => property !== 'requires_work_permit'
        )),
    (candidate) =>
      (candidate.components.schemas.Employee.properties.firearms_license_number.description =
        'Decrypted firearms-license number.'),
    (candidate) =>
      (candidate.components.schemas.Employee.properties.addresses.description =
        'Employee address records.'),
  ]

  for (const mutate of mutations) {
    const candidate = structuredClone(parsedContract)
    mutate(candidate)

    const result = runGuard(yaml.dump(candidate))

    assert.notEqual(result.status, 0, result.stdout)
    assert.match(result.stderr, /EmployeeResource field/i)
  }
})

test('rejects EmployeeResource response schema-shape drift', () => {
  const mutations = [
    (candidate) =>
      (candidate.components.schemas.Employee.properties.requires_work_permit = {
        type: 'string',
      }),
    (candidate) =>
      (candidate.components.schemas.Employee.properties.work_permit_type.enum =
        ['unlimited', 'limited', 'none']),
    (candidate) =>
      (candidate.components.schemas.EmployeeCreateRequest.properties.work_permit_type.enum =
        ['unlimited', 'limited', 'none']),
    (candidate) =>
      candidate.components.schemas.EmployeeUpdateRequest.properties.work_permit_type.enum.pop(),
    (candidate) =>
      (candidate.components.schemas.EmployeeAdditionalCertification.properties.expiry_date.format =
        'date'),
  ]

  for (const mutate of mutations) {
    const candidate = structuredClone(parsedContract)
    mutate(candidate)

    const result = runGuard(yaml.dump(candidate))

    assert.notEqual(result.status, 0, result.stdout)
    assert.match(result.stderr, /EmployeeResource field/i)
  }
})

test('rejects a missing employee compliance-alert collection operation', () => {
  const candidate = structuredClone(parsedContract)
  delete candidate.paths['/employees/compliance-alerts']

  const result = runGuard(yaml.dump(candidate))

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /GET \/employees\/compliance-alerts/)
})

test('rejects employee compliance-alert filters that drift from the API', () => {
  const candidate = structuredClone(parsedContract)
  const parameters =
    candidate.paths['/employees/compliance-alerts'].get.parameters
  candidate.paths['/employees/compliance-alerts'].get.parameters =
    parameters.filter(
      (parameter) =>
        resolveParameter(candidate, parameter)?.name !== 'compliance_status'
    )

  const result = runGuard(yaml.dump(candidate))

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /effective.*compliance_status/i)
})

test('rejects employee compliance-alert parameter schema drift', () => {
  const mutations = [
    ['page', (parameter) => (parameter.schema.minimum = 0)],
    ['per_page', (parameter) => (parameter.schema.maximum = 1000)],
    ['status', (parameter) => (parameter.schema = { type: 'integer' })],
    ['search', (parameter) => (parameter.schema.maxLength = 256)],
    ['establishment_id', (parameter) => (parameter.in = 'header')],
  ]

  for (const [name, mutate] of mutations) {
    const candidate = structuredClone(parsedContract)
    mutate(employeeComplianceAlertParameter(candidate, name))

    const result = runGuard(yaml.dump(candidate))

    assert.notEqual(result.status, 0, `${name}: ${result.stdout}`)
    assert.match(result.stderr, new RegExp(name, 'i'))
  }
})

test('rejects unsupported employee compliance-alert severity values', () => {
  const candidate = structuredClone(parsedContract)
  candidate.components.schemas.EmployeeComplianceAlertStatus.enum = ['warning']

  const result = runGuard(yaml.dump(candidate))

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /warning, critical, and expired/i)
})

test('rejects an untyped employee compliance-alert payload', () => {
  const candidate = structuredClone(parsedContract)
  delete candidate.components.schemas.Employee.properties.expiring_documents

  const result = runGuard(yaml.dump(candidate))

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /expiring_documents/i)
})

test('rejects employee compliance-alert payload schema drift', () => {
  const mutations = [
    (candidate) =>
      candidate.components.schemas.Employee.required.splice(
        candidate.components.schemas.Employee.required.indexOf(
          'expiring_documents'
        ),
        1
      ),
    (candidate) =>
      (candidate.components.schemas.EmployeeComplianceAlertDocument.properties.status =
        { type: 'string' }),
    (candidate) =>
      (candidate.components.schemas.EmployeeComplianceAlertDocument.properties.days_until_expiry.maximum = 31),
  ]

  for (const mutate of mutations) {
    const candidate = structuredClone(parsedContract)
    mutate(candidate)

    const result = runGuard(yaml.dump(candidate))

    assert.notEqual(result.status, 0, result.stdout)
    assert.match(result.stderr, /expiring_documents/i)
  }
})

test('rejects optional authentication and response contract drift', () => {
  const mutations = [
    (operation) => operation.security.push({}),
    (operation) =>
      (operation.responses['200'].content['application/json'].schema.$ref =
        '#/components/schemas/EmployeeResponse'),
    (operation) =>
      (operation.responses['401'].$ref = '#/components/responses/BadRequest'),
    (operation) =>
      (operation.responses['403'].$ref = '#/components/responses/BadRequest'),
    (operation) =>
      (operation.responses['422'].$ref = '#/components/responses/BadRequest'),
    (operation) =>
      (operation.responses['500'].$ref = '#/components/responses/BadRequest'),
  ]

  for (const mutate of mutations) {
    const candidate = structuredClone(parsedContract)
    mutate(candidate.paths['/employees/compliance-alerts'].get)

    const result = runGuard(yaml.dump(candidate))

    assert.notEqual(result.status, 0, result.stdout)
    assert.match(result.stderr, /authenticated.*standard error responses/i)
  }
})
