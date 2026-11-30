#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 SecPal Contributors
// SPDX-License-Identifier: CC0-1.0

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as yaml from 'js-yaml'

const contractPath = fileURLToPath(
  new URL('../docs/openapi.yaml', import.meta.url)
)
const guardPath = fileURLToPath(
  new URL('./check-domain-contracts.mjs', import.meta.url)
)
const redoclyPath = fileURLToPath(
  new URL('../node_modules/.bin/redocly', import.meta.url)
)
const contractSource = readFileSync(contractPath, 'utf8')
const contract = yaml.load(contractSource)
const schemas = contract.components.schemas
const paths = contract.paths

function resolveParameter(candidate, parameter) {
  const prefix = '#/components/parameters/'
  if (parameter?.$ref?.startsWith(prefix)) {
    return candidate.components.parameters[parameter.$ref.slice(prefix.length)]
  }

  return parameter
}

function acceptsFixedClosedError(schema, value) {
  if (
    schema?.type !== 'object' ||
    schema.additionalProperties !== false ||
    JSON.stringify(schema.required) !== JSON.stringify(['message', 'code']) ||
    JSON.stringify(Object.keys(schema.properties ?? {})) !==
      JSON.stringify(['message', 'code']) ||
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    JSON.stringify(Object.keys(value)) !== JSON.stringify(['message', 'code'])
  ) {
    return false
  }

  return (
    schema.properties.message?.enum?.includes(value.message) === true &&
    schema.properties.code?.enum?.includes(value.code) === true
  )
}

function satisfiesUniqueBy(schema, value) {
  const uniqueBy = schema?.['x-unique-by']
  if (
    !Array.isArray(value) ||
    !Array.isArray(uniqueBy) ||
    uniqueBy.length === 0
  ) {
    return false
  }

  const seen = new Set()
  for (const item of value) {
    if (
      typeof item !== 'object' ||
      item === null ||
      Array.isArray(item) ||
      uniqueBy.some((field) => !Object.hasOwn(item, field))
    ) {
      return false
    }
    const key = JSON.stringify(uniqueBy.map((field) => item[field]))
    if (seen.has(key)) return false
    seen.add(key)
  }
  return true
}

function matchesSchemaPattern(schema, value) {
  return (
    schema?.type === 'string' &&
    typeof value === 'string' &&
    new RegExp(schema.pattern, 'u').test(value)
  )
}

const transactionalValidationErrorRules = [
  [/^request$/, 'The request body is invalid.'],
  [/^customer$/, 'The customer payload is invalid.'],
  [
    /^customer\.(vat_id|name|billing_address(?:\.(?:street|city|postal_code|country|latitude|longitude))?|is_active)$/,
    'The customer field is invalid.',
  ],
  [/^customer_establishments$/, 'The assignment collection is invalid.'],
  [
    /^customer_establishments$/,
    'Each establishment may be assigned at most once.',
  ],
  [/^customer_establishments\.[0-9]+$/, 'The assignment item is invalid.'],
  [
    /^customer_establishments\.[0-9]+\.establishment_id$/,
    'The selected establishment is invalid.',
  ],
  [
    /^customer_establishments\.[0-9]+\.customer_id$/,
    'The selected customer is invalid.',
  ],
  [
    /^customer_establishments\.[0-9]+\.(contact_name|phone|email|comments)$/,
    'The contact field is invalid.',
  ],
]

function acceptsTransactionalValidationProblem(value) {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    JSON.stringify(Object.keys(value)) !==
      JSON.stringify(['message', 'errors']) ||
    value.message !== 'The given data was invalid.' ||
    typeof value.errors !== 'object' ||
    value.errors === null ||
    Array.isArray(value.errors) ||
    Object.keys(value.errors).length === 0
  ) {
    return false
  }

  return Object.entries(value.errors).every(([field, messages]) => {
    return (
      Array.isArray(messages) &&
      messages.length === 1 &&
      transactionalValidationErrorRules.some(
        ([pattern, message]) => pattern.test(field) && messages[0] === message
      )
    )
  })
}

function acceptsTransactionalValidationEvidence(example, semantics) {
  if (!acceptsTransactionalValidationProblem(example?.value)) return false

  const categoryGroups = {
    'extra-property-request': 'request',
    'extra-property-customer': 'customer',
    'extra-property-assignment-item': 'customer_establishments_item',
    'extra-property-unrelated-field': 'request',
    'structural-customer': 'customer',
    'structural-collection': 'customer_establishments',
    'structural-item': 'customer_establishments_item',
  }
  const groupName = categoryGroups[example?.category]
  if (!groupName) return true

  const structural =
    semantics.request_validation?.parsed_structural_or_domain
      ?.structural_errors?.[groupName]
  return (
    structural?.causes?.includes(example?.cause) === true &&
    JSON.stringify(example.value.errors) ===
      JSON.stringify({
        [structural.field.replace('<index>', '0')]: [structural.message],
      })
  )
}

function runGuard(candidate) {
  const directory = mkdtempSync(join(tmpdir(), 'domain-contracts-'))
  const candidatePath = join(directory, 'openapi.yaml')
  writeFileSync(candidatePath, yaml.dump(candidate))

  try {
    return spawnSync(process.execPath, [guardPath, candidatePath], {
      encoding: 'utf8',
    })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function validateTransactionalRequest(requestBody) {
  const directory = mkdtempSync(join(tmpdir(), 'transactional-request-'))
  const trafficPath = join(directory, 'traffic.ndjson')
  writeFileSync(
    trafficPath,
    JSON.stringify({
      request: {
        method: 'PUT',
        url: 'https://api.secpal.dev/v1/customers/550e8400-e29b-41d4-a716-446655440000/transactional-edit',
        headers: {
          'content-type': 'application/json',
          'if-match': '"customer-edit-current"',
        },
        body: requestBody,
      },
      response: {
        status: 500,
        headers: { 'content-type': 'application/json' },
        body: {
          message: 'An internal error occurred',
          code: 'INTERNAL_ERROR',
        },
      },
    })
  )

  try {
    return spawnSync(
      redoclyPath,
      [
        'drift',
        trafficPath,
        '--api',
        contractPath,
        '--traffic-format',
        'ndjson',
        '--rules',
        'schema-consistency',
        '--format',
        'json',
      ],
      { encoding: 'utf8' }
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('rejects duplicate membership IDs even when their state and display fields differ', () => {
  const candidate = structuredClone(contract)
  const example =
    candidate.paths['/auth/membership-context'].get.responses['200'].content[
      'application/json'
    ].examples.singleActive
  const [membership] = example.value.memberships
  example.value.memberships.push({
    ...membership,
    status: 'planned',
    selected: false,
    tenant_name: 'Distinct display name',
  })

  const result = runGuard(candidate)
  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /must represent each membership_id once/)
})

test('requires fail-closed server enforcement for duplicate membership IDs', () => {
  const candidate = structuredClone(contract)
  delete candidate.components.schemas.MembershipContext.properties.memberships[
    'x-unique-by-validation'
  ]

  const result = runGuard(candidate)
  assert.notEqual(result.status, 0, result.stdout)
  assert.match(
    result.stderr,
    /must reject duplicate membership_id before publishing/
  )
})

test('accepts the repository domain contract', () => {
  const result = runGuard(contract)

  assert.equal(result.status, 0, result.stderr)
})

test('uses lossless canonical BIGINT strings for Activity wire identifiers', () => {
  const identifier = { $ref: '#/components/schemas/PositiveBigIntId' }
  const schema = schemas.PositiveBigIntId
  assert.deepEqual(schemas.Activity.properties.id, identifier)
  assert.deepEqual(schemas.Activity.properties.tenant_id, identifier)
  for (const value of ['1', '9007199254740993', '9223372036854775807']) {
    assert.equal(matchesSchemaPattern(schema, value), true, value)
  }
  for (const value of [
    1,
    '0',
    '01',
    '+1',
    '1\n',
    '9007199254740993.0',
    '9223372036854775808',
    '10000000000000000000',
    '550e8400-e29b-41d4-a716-446655440001',
  ]) {
    assert.equal(matchesSchemaPattern(schema, value), false, String(value))
  }
  for (const suffix of ['', '/verify']) {
    const operation = paths[`/activity-logs/{activity}${suffix}`].get
    const activity = operation.parameters
      .map((parameter) => resolveParameter(contract, parameter))
      .find(
        ({ name, in: location }) => name === 'activity' && location === 'path'
      )
    assert.deepEqual(activity?.schema, identifier)
  }
  const verification =
    paths['/activity-logs/{activity}/verify'].get.responses['200'].content[
      'application/json'
    ].schema.properties.data.properties
  assert.deepEqual(verification.activity_id, identifier)
})

test('rejects a JSON number in an Activity wire example', () => {
  const candidate = structuredClone(contract)
  const response = candidate.paths['/activity-logs'].get.responses['200']
  response.content[
    'application/json'
  ].examples.paginatedResponse.value.data[0].id = 9007199254740992

  const result = runGuard(candidate)
  assert.notEqual(result.status, 0, result.stdout)
  assert.match(
    result.stderr,
    /Activity and Tenant identifiers must retain canonical BIGINT strings/
  )
})

test('preserves unavailable Activity evidence as distinct from an invalid proof', () => {
  const verification = {
    $ref: '#/components/schemas/ActivityVerificationStatus',
  }
  assert.deepEqual(schemas.Activity.properties.verification, verification)
  const response =
    paths['/activity-logs/{activity}/verify'].get.responses['200'].content[
      'application/json'
    ]
  assert.deepEqual(
    response.schema.properties.data.properties.verification,
    verification
  )
  for (const field of [
    'chain_valid',
    'chain_link_valid',
    'merkle_valid',
    'ots_valid',
  ]) {
    assert.deepEqual(
      schemas.ActivityVerificationStatus.properties[field].type,
      ['boolean', 'null']
    )
  }
  assert.equal(
    response.examples.otsNotYetAnchored.value.data.verification.ots_valid,
    null
  )
  assert.equal(
    response.examples.merkleInvalid.value.data.verification.merkle_valid,
    false
  )
})

test('generic OpenAPI validation rejects unknown transactional billing address properties', () => {
  const result = validateTransactionalRequest({
    customer: {
      billing_address: {
        street: 'Hauptstraße 123',
        city: 'Berlin',
        postal_code: '10115',
        country: 'DE',
        internal_account_id: 'must-not-be-accepted',
      },
    },
    customer_establishments: [],
  })
  const output = `${result.stdout}\n${result.stderr}`

  assert.notEqual(result.status, 0, output)
  assert.match(output, /Request schema mismatch/)
  assert.match(output, /customer\.billing_address/)
  assert.match(output, /unevaluatedProperties/)
})

test('defines one transactional customer edit aggregate contract', () => {
  const operation = paths['/customers/{customer}/transactional-edit']?.put
  const customerGet = paths['/customers/{customer}']?.get

  assert.ok(operation, 'transactional customer edit operation must exist')
  assert.equal(operation.operationId, 'transactionallyEditCustomer')
  assert.equal(
    operation.requestBody.content['application/json'].schema.$ref,
    '#/components/schemas/CustomerTransactionalEditRequest'
  )
  assert.equal(
    operation.responses['200'].content['application/json'].schema.$ref,
    '#/components/schemas/CustomerTransactionalEditResponse'
  )
  assert.equal(
    operation.parameters.find((parameter) => parameter.name === 'If-Match')
      ?.required,
    true
  )
  assert.deepEqual(
    Object.keys(schemas.CustomerTransactionalEditRequest.properties),
    ['customer', 'customer_establishments']
  )
  assert.deepEqual(schemas.CustomerTransactionalEditRequest.required, [
    'customer',
    'customer_establishments',
  ])
  assert.equal(
    schemas.CustomerTransactionalEditRequest.properties.customer_establishments
      .items.$ref,
    '#/components/schemas/CustomerTransactionalEditEstablishmentRequest'
  )
  const transactionalItem =
    schemas.CustomerTransactionalEditEstablishmentRequest
  assert.deepEqual(transactionalItem.allOf, [
    { $ref: '#/components/schemas/CustomerEstablishmentCreateRequest' },
  ])
  assert.deepEqual(transactionalItem['x-contact-field-semantics'], {
    fields: ['contact_name', 'phone', 'email', 'comments'],
    membership: {
      present_existing_pair: 'retain',
      present_new_pair: 'create',
      absent_existing_pair: 'delete subject to conflict rules',
    },
    retained_pair: {
      omitted: 'preserve stored value',
      null: 'clear to null',
      value: 'replace stored value',
    },
    new_pair: {
      omitted: 'initialize null',
      null: 'initialize null',
      value: 'initialize supplied value',
    },
  })
  for (const field of ['contact_name', 'phone', 'email', 'comments']) {
    const retained = transactionalItem[
      'x-contact-field-examples'
    ].retained.find((example) => example.field === field)
    const created = transactionalItem['x-contact-field-examples'].new.find(
      (example) => example.field === field
    )
    assert.equal(retained.omitted_result, retained.stored_value)
    assert.equal(retained.null_result, null)
    assert.equal(retained.value_result, retained.value)
    assert.equal(created.omitted_result, null)
    assert.equal(created.null_result, null)
    assert.equal(created.value_result, created.value)
  }
  assert.deepEqual(
    schemas.CustomerTransactionalEditRequest.properties.customer_establishments[
      'x-unique-by'
    ],
    ['establishment_id']
  )
  const assignmentCollection =
    schemas.CustomerTransactionalEditRequest.properties.customer_establishments
  assert.equal(assignmentCollection.uniqueItems, true)
  assert.deepEqual(assignmentCollection['x-unique-by-validation'], {
    validator: 'secpal-keyed-uniqueness',
    authority: 'SecPal semantic validation and server enforcement',
    json_schema_scope: 'uniqueItems compares complete array items only',
    violation: {
      status: 422,
      field: 'customer_establishments',
      message: 'Each establishment may be assigned at most once.',
    },
  })
  const collectionUniqueness =
    schemas.CustomerTransactionalEditRequest.properties.customer_establishments[
      'x-uniqueness-examples'
    ]
  assert.notEqual(
    collectionUniqueness.accepted[0].value[0].establishment_id,
    collectionUniqueness.accepted[0].value[1].establishment_id
  )
  assert.equal(
    collectionUniqueness.accepted[0].value[0].email,
    collectionUniqueness.accepted[0].value[1].email
  )
  assert.equal(
    satisfiesUniqueBy(
      assignmentCollection,
      collectionUniqueness.accepted[0].value
    ),
    true
  )
  assert.deepEqual(
    collectionUniqueness.rejected.map((example) => example.category),
    [
      'exact-duplicate',
      'different-contact-name',
      'different-phone',
      'different-email',
      'different-comments',
    ]
  )
  for (const example of collectionUniqueness.rejected) {
    assert.equal(satisfiesUniqueBy(assignmentCollection, example.value), false)
    assert.equal(example.status, 422)
    assert.equal(example.field, 'customer_establishments')
    assert.equal(
      example.message,
      'Each establishment may be assigned at most once.'
    )
  }
  assert.deepEqual(
    schemas.CustomerTransactionalEditResult.allOf.map((schema) => schema.$ref),
    [
      '#/components/schemas/Customer',
      '#/components/schemas/CustomerTransactionalEditRequiredRelationships',
    ]
  )
  assert.deepEqual(
    schemas.CustomerTransactionalEditRequiredRelationships.required,
    ['customer_establishments']
  )
  assert.equal(
    schemas.CustomerTransactionalEditRequiredRelationships.properties
      .customer_establishments.$ref,
    '#/components/schemas/CustomerEstablishmentRelationship'
  )
  assert.deepEqual(
    Object.entries(
      schemas.CustomerTransactionalEditRequiredRelationships.properties
    ).filter(([, schema]) => schema === false),
    [
      ['sites', false],
      ['sites_count', false],
    ]
  )
  const projectionExamples =
    schemas.CustomerTransactionalEditRequiredRelationships[
      'x-validation-examples'
    ]
  assert.deepEqual(Object.keys(projectionExamples.accepted[0].value), [
    'customer_establishments',
  ])
  assert.deepEqual(
    projectionExamples.rejected.map((example) =>
      Object.keys(example.value).find(
        (property) => property !== 'customer_establishments'
      )
    ),
    ['sites', 'sites_count']
  )
  const getAuthorization =
    customerGet['x-aggregate-etag-authorization-examples']
  assert.equal(
    getAuthorization.accepted[0].complete_assignment_visibility,
    true
  )
  assert.equal(getAuthorization.accepted[0].aggregate_etag, true)
  assert.equal(getAuthorization.rejected[0].site_assignment_only, true)
  assert.equal(getAuthorization.rejected[0].aggregate_etag, false)
  assert.deepEqual(customerGet['x-strong-etag-semantics'], {
    representation_scope: 'entire actual 200 response representation',
    invalidated_by: 'any observable change to any emitted data member',
    includes: [
      'customer master data',
      'customer_establishments',
      'sites',
      'sites_count',
      'every other emitted field',
    ],
    put_precondition: 'conservative 412 is intentional',
  })
  assert.deepEqual(operation['x-etag-precondition-semantics'], {
    source_operation: 'GET /customers/{customer}',
    source_header: 'ETag',
    validator_strength: 'strong',
    representation_scope: 'entire actual 200 response representation',
    invalidated_by: 'any observable change to any emitted data member',
    initial_comparison_basis:
      'current actual emitted GET representation including current temporal state',
    temporal_boundary_before_initial_comparison:
      'reflected in current representation; older validator is stale',
    stale_response: '412 CustomerTransactionalEditStale',
    conservative_rejection:
      'represented changes unrelated to the mutation are stale',
    success_etag: 'absent',
    next_validator: 'refetch GET /customers/{customer} and use its fresh ETag',
  })
  const strongEntityTag = schemas.StrongEntityTag
  const getEtagSchema = customerGet.responses['200'].headers.ETag.schema
  const ifMatchSchema = operation.parameters.find(
    (parameter) => parameter.name === 'If-Match'
  ).schema
  assert.deepEqual(getEtagSchema, {
    $ref: '#/components/schemas/StrongEntityTag',
  })
  assert.deepEqual(ifMatchSchema, {
    $ref: '#/components/schemas/StrongEntityTag',
  })
  assert.deepEqual(strongEntityTag, {
    type: 'string',
    description:
      'Canonical strong HTTP entity-tag syntax: a quoted opaque tag without the weak `W/` prefix or control characters.',
    pattern: '^"[!#-~\\u0080-\\u00FF]*"$',
    example: '"customer-edit-8f14e45fceea167a5a36dedd4bea2543"',
  })
  assert.equal(matchesSchemaPattern(strongEntityTag, '"opaque-tag"'), true)
  for (const invalid of [
    'W/"opaque-tag"',
    'opaque-tag',
    '"unterminated',
    '"bad\u0001tag"',
  ]) {
    assert.equal(matchesSchemaPattern(strongEntityTag, invalid), false)
  }
  assert.equal(operation.responses['200'].headers?.ETag, undefined)
  assert.partialDeepStrictEqual(operation['x-transactional-edit-semantics'], {
    request_validation: {
      malformed_or_protocol: {
        causes: [
          'malformed_or_unparseable_json',
          'request_syntax_or_protocol_failure',
        ],
        status: 400,
        response: '#/components/responses/BadRequest',
      },
      parsed_structural_or_domain: {
        status: 422,
        response:
          '#/components/responses/CustomerTransactionalEditValidationError',
        structural_errors: {
          request: {
            causes: ['extra_property'],
            field: 'request',
            message: 'The request body is invalid.',
          },
          customer: {
            causes: ['missing', 'null', 'non_object', 'extra_property'],
            field: 'customer',
            message: 'The customer payload is invalid.',
          },
          customer_establishments: {
            causes: ['missing', 'null', 'non_array'],
            field: 'customer_establishments',
            message: 'The assignment collection is invalid.',
          },
          customer_establishments_item: {
            causes: ['null', 'scalar', 'array', 'non_object', 'extra_property'],
            field: 'customer_establishments.<index>',
            message: 'The assignment item is invalid.',
          },
        },
        unknown_property_handling: {
          property_name_disclosed: false,
          dynamic_error_paths: false,
        },
      },
    },
    atomicity: {
      scope: ['customer', 'customer_establishments'],
      commit: 'success-only',
      non_success: 'rollback-complete-edit',
      if_match_commit_coupling: {
        required: true,
        state_revalidation_scope:
          'persisted representation state and representation-visibility authority state',
        concurrency_guarantee:
          'representation-affecting state mutations remain protected through commit',
        concurrent_representation_affecting_state_mutation: {
          mutation_scope:
            'persisted representation state or representation-visibility authority state',
          operation_authorization: 'remains-valid',
          commit: 'prohibited',
          rollback: 'complete-edit',
          status: 412,
          response: '#/components/responses/CustomerTransactionalEditStale',
        },
        wall_clock_only_after_successful_comparison:
          'does not invalidate the comparison or require 412 or rollback',
      },
    },
    authorization_revalidation: {
      scope: 'required transactional-edit operation authority',
      before_mutation: true,
      before_commit: true,
      failure: {
        status: 403,
        response: '#/components/responses/CustomerTransactionalEditForbidden',
        closed: true,
        rollback: 'complete-edit',
        classified_as_if_match_stale: false,
      },
    },
    assignment_eligibility: {
      required: {
        active: true,
        non_deleted: true,
        same_tenant: true,
        caller_authorized: true,
      },
      indistinguishable_invalid_states: [
        'missing',
        'inaccessible',
        'cross_tenant',
        'inactive',
        'deleted',
      ],
      failure: {
        status: 422,
        response:
          '#/components/responses/CustomerTransactionalEditValidationError',
        field: 'customer_establishments.<index>.establishment_id',
        message: 'The selected establishment is invalid.',
        distinguish_states: false,
        disclosure: 'none',
      },
    },
    dependency_conflicts: {
      remove_link_used_by_site: 'rejected',
      failure: {
        status: 409,
        response: '#/components/responses/CustomerTransactionalEditConflict',
        dependent_resource_disclosure: false,
      },
    },
    authorization_precedence: {
      required_authority: {
        customers_update: true,
        tenant_scoped_customers_read: true,
        active_membership: true,
        complete_snapshot_authority: true,
      },
      operation_authorization_before_path_lookup: true,
      unauthorized: {
        path_states: ['existing', 'missing', 'tenant_inaccessible'],
        status: 403,
        response: '#/components/responses/CustomerTransactionalEditForbidden',
        path_existence_lookup: 'prohibited',
        resource_existence_disclosure: 'none',
        indistinguishable: true,
      },
      authorized: {
        path_lookup: 'tenant_scoped',
        indistinguishable_states: ['missing', 'tenant_inaccessible'],
        status: 404,
        response: '#/components/responses/CustomerTransactionalEditNotFound',
        indistinguishable: true,
      },
      state_matrix: [
        {
          authorized: false,
          path_state: 'existing',
          status: 403,
          lookup: false,
        },
        {
          authorized: false,
          path_state: 'missing',
          status: 403,
          lookup: false,
        },
        {
          authorized: false,
          path_state: 'tenant_inaccessible',
          status: 403,
          lookup: false,
        },
        {
          authorized: true,
          path_state: 'existing',
          status: 'continue',
          lookup: true,
        },
        { authorized: true, path_state: 'missing', status: 404, lookup: true },
        {
          authorized: true,
          path_state: 'tenant_inaccessible',
          status: 404,
          lookup: true,
        },
      ],
    },
    failure_precedence: {
      ordered_stages: [
        'authentication',
        'operation_authorization',
        'tenant_scoped_customer_lookup',
        'if_match_precondition',
        'request_content_schema_and_domain_validation',
        'dependency_conflicts',
        'mutation',
      ],
      stages: {
        authentication: {
          failure_status: 401,
          response: '#/components/responses/Unauthorized',
        },
        operation_authorization: {
          failure_status: 403,
          response: '#/components/responses/CustomerTransactionalEditForbidden',
          path_customer_lookup_permitted: false,
        },
        tenant_scoped_customer_lookup: {
          missing_status: 404,
          tenant_inaccessible_status: 404,
          response: '#/components/responses/CustomerTransactionalEditNotFound',
          missing_and_tenant_inaccessible_indistinguishable: true,
        },
        if_match_precondition: {
          stale_status: 412,
          response: '#/components/responses/CustomerTransactionalEditStale',
          later_stages_evaluated_when_stale: false,
        },
        request_content_schema_and_domain_validation: {
          malformed_or_unparseable_status: 400,
          malformed_response: '#/components/responses/BadRequest',
          parsed_schema_or_domain_failure_status: 422,
          parsed_failure_response:
            '#/components/responses/CustomerTransactionalEditValidationError',
        },
        dependency_conflicts: {
          failure_status: 409,
          response: '#/components/responses/CustomerTransactionalEditConflict',
        },
        mutation: {
          reached_only_after_prior_stages_pass: true,
        },
      },
      mixed_failure_state_matrix: [
        { case: 'authentication_failure', status: 401 },
        {
          case: 'operation_authorization_failure_any_state',
          status: 403,
          path_customer_lookup: false,
        },
        {
          case: 'authorized_missing_stale_invalid',
          status: 404,
        },
        {
          case: 'authorized_tenant_inaccessible_stale_invalid',
          status: 404,
          same_as: 'authorized_missing_stale_invalid',
        },
        {
          case: 'existing_stale_malformed',
          status: 412,
        },
        {
          case: 'existing_stale_parsed_invalid',
          status: 412,
        },
        {
          case: 'existing_stale_dependency_conflict',
          status: 412,
        },
        {
          case: 'existing_current_malformed',
          status: 400,
        },
        {
          case: 'existing_current_parsed_invalid_dependency_conflict',
          status: 422,
        },
        {
          case: 'existing_current_valid_dependency_conflict',
          status: 409,
        },
        {
          case: 'existing_current_valid_no_dependency_conflict',
          status: 'mutation',
        },
      ],
    },
    contract_runtime_boundary: {
      contract_proof:
        'normative contract cannot weaken while maintained validation passes',
      runtime_proof_owner: 'SecPal/api#1332',
      runtime_obligations: [
        'transaction rollback',
        'authorization revalidation',
        'assignment eligibility',
        'dependency conflicts',
        'request validation routing',
        'authorization-before-lookup',
        'failure precedence',
      ],
    },
    authority_classification: {
      machine_readable_material_groups: [
        'atomicity',
        'authorization_revalidation',
        'assignment_eligibility',
        'dependency_conflicts',
        'request_validation',
        'authorization_precedence',
        'failure_precedence',
      ],
      prose_only_material_invariants: 0,
      guard_false_confidence: 0,
      material_x_extensions_without_executable_authority: 0,
    },
  })
  const putAuthorization = operation['x-authorization-examples']
  assert.equal(
    putAuthorization.accepted[0].complete_assignment_visibility,
    true
  )
  assert.equal(putAuthorization.rejected[0].site_assignment_only, true)
  assert.equal(putAuthorization.rejected[0].status, 403)
  const authorizationDeniedResponse =
    contract.components.responses.CustomerTransactionalEditForbidden
  const authorizationDeniedSchema =
    schemas.CustomerTransactionalEditForbiddenError
  const authorizationDeniedMedia =
    authorizationDeniedResponse.content['application/json']
  assert.equal(
    authorizationDeniedMedia.schema.$ref,
    '#/components/schemas/CustomerTransactionalEditForbiddenError'
  )
  assert.deepEqual(authorizationDeniedMedia.example, {
    message: 'Insufficient permissions',
    code: 'FORBIDDEN',
  })
  assert.equal(
    acceptsFixedClosedError(
      authorizationDeniedSchema,
      authorizationDeniedSchema['x-validation-examples'].accepted[0].value
    ),
    true
  )
  for (const rejected of authorizationDeniedSchema['x-validation-examples']
    .rejected) {
    assert.equal(
      acceptsFixedClosedError(authorizationDeniedSchema, rejected.value),
      false
    )
  }
  const customerMismatch =
    schemas.CustomerTransactionalEditRequest['x-validation-examples']
      .rejected[0]
  assert.notEqual(
    customerMismatch.path_customer_id,
    customerMismatch.value.customer_establishments[0].customer_id
  )
  assert.equal(customerMismatch.status, 422)
  assert.deepEqual(
    ['403', '404', '409', '412', '422'].map(
      (status) => operation.responses[status].$ref
    ),
    [
      '#/components/responses/CustomerTransactionalEditForbidden',
      '#/components/responses/CustomerTransactionalEditNotFound',
      '#/components/responses/CustomerTransactionalEditConflict',
      '#/components/responses/CustomerTransactionalEditStale',
      '#/components/responses/CustomerTransactionalEditValidationError',
    ]
  )
  for (const [responseName, schemaName, message, code] of [
    [
      'CustomerTransactionalEditConflict',
      'CustomerTransactionalEditConflictError',
      'The customer edit conflicts with the current resource state.',
      'CUSTOMER_EDIT_CONFLICT',
    ],
    [
      'CustomerTransactionalEditStale',
      'CustomerTransactionalEditStaleError',
      'The customer edit snapshot is stale.',
      'CUSTOMER_EDIT_STALE',
    ],
  ]) {
    const response = contract.components.responses[responseName]
    assert.equal(
      response.content['application/json'].schema.$ref,
      `#/components/schemas/${schemaName}`
    )
    assert.deepEqual(response.content['application/json'].example, {
      message,
      code,
    })
    assert.deepEqual(schemas[schemaName].properties.message.enum, [message])
    assert.deepEqual(schemas[schemaName].properties.code.enum, [code])
    assert.equal(
      acceptsFixedClosedError(schemas[schemaName], { message, code }),
      true
    )
  }
  const mismatchResponse =
    contract.components.responses.CustomerTransactionalEditValidationError
      .content['application/json'].examples.customerMismatch.value
  assert.deepEqual(
    mismatchResponse.errors['customer_establishments.0.customer_id'],
    ['The selected customer is invalid.']
  )
  const validationResponse =
    contract.components.responses.CustomerTransactionalEditValidationError
  assert.equal(
    validationResponse.content['application/json'].schema.$ref,
    '#/components/schemas/CustomerTransactionalEditValidationProblem'
  )
  const validationExamples =
    schemas.CustomerTransactionalEditValidationProblem['x-validation-examples']
  assert.equal(validationExamples.accepted.length, 21)
  assert.deepEqual(
    validationExamples.accepted
      .slice(0, 13)
      .map(({ category, cause }) => ({ category, cause })),
    [
      { category: 'extra-property-request', cause: 'extra_property' },
      { category: 'extra-property-customer', cause: 'extra_property' },
      {
        category: 'extra-property-assignment-item',
        cause: 'extra_property',
      },
      { category: 'structural-customer', cause: 'missing' },
      { category: 'structural-customer', cause: 'null' },
      { category: 'structural-customer', cause: 'non_object' },
      { category: 'structural-collection', cause: 'missing' },
      { category: 'structural-collection', cause: 'null' },
      { category: 'structural-collection', cause: 'non_array' },
      { category: 'structural-item', cause: 'null' },
      { category: 'structural-item', cause: 'scalar' },
      { category: 'structural-item', cause: 'array' },
      { category: 'structural-item', cause: 'non_object' },
    ]
  )
  assert.equal(
    operation['x-transactional-edit-semantics'].request_validation
      .malformed_or_protocol.status,
    400
  )
  assert.equal(
    operation.responses['400'].$ref,
    '#/components/responses/BadRequest'
  )
  for (const example of validationExamples.accepted) {
    assert.equal(
      acceptsTransactionalValidationEvidence(
        example,
        operation['x-transactional-edit-semantics']
      ),
      true
    )
  }
  for (const example of validationExamples.rejected) {
    assert.equal(
      acceptsTransactionalValidationEvidence(
        example,
        operation['x-transactional-edit-semantics']
      ),
      false
    )
  }
  assert.deepEqual(
    validationExamples.rejected.map((example) => example.category),
    [
      'top-level-property',
      'unexpected-error-key',
      'arbitrary-string',
      'cross-tenant-detail',
      'resource-existence-hint',
      'unexpected-assignment-field',
      'contact-arbitrary-string',
      'contact-tenant-disclosure',
      'contact-resource-disclosure',
      'contact-database-internal-text',
      'extra-property-root-disclosure',
      'extra-property-customer-disclosure',
      'extra-property-item-disclosure',
      'extra-property-dynamic-path',
      'extra-property-unrelated-field',
    ]
  )
  const notFoundResponse =
    contract.components.responses.CustomerTransactionalEditNotFound
  const notFoundSchema = schemas.CustomerTransactionalEditNotFoundError
  assert.equal(
    notFoundResponse.content['application/json'].schema.$ref,
    '#/components/schemas/CustomerTransactionalEditNotFoundError'
  )
  assert.deepEqual(notFoundResponse.content['application/json'].example, {
    message: 'Resource not found',
    code: 'NOT_FOUND',
  })
  assert.deepEqual(notFoundSchema.properties.message.enum, [
    'Resource not found',
  ])
  assert.deepEqual(notFoundSchema.properties.code.enum, ['NOT_FOUND'])
  const notFoundExamples = notFoundSchema['x-validation-examples']
  assert.deepEqual(
    notFoundExamples.accepted[0].value,
    notFoundExamples.accepted[1].value
  )
  for (const example of notFoundExamples.accepted) {
    assert.equal(acceptsFixedClosedError(notFoundSchema, example.value), true)
  }
  for (const example of notFoundExamples.rejected) {
    assert.equal(acceptsFixedClosedError(notFoundSchema, example.value), false)
  }
})

test('guard retains the aggregate edit baseline', () => {
  const candidate = structuredClone(contract)
  const operation =
    candidate.paths['/customers/{customer}/transactional-edit'].put
  operation.parameters = operation.parameters.filter(
    (parameter) => parameter.name !== 'If-Match'
  )
  operation.description =
    'Requires `customers.update`; unscoped callers require `customers.update`. OU scopes do not grant access to customer or site domain writes; callers with any organizational scopes receive 403.'
  operation.responses['422'] = {
    $ref: '#/components/responses/ValidationError',
  }

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /same full-representation GET validator/)
  assert.match(result.stderr, /tenant-safe failures/)
  assert.match(result.stderr, /complete authentication.*responses/)
})

test('guard rejects weakened transactional customer edit semantics', async (t) => {
  const mutations = [
    {
      name: 'F1 complete-snapshot authorization',
      expected: /complete-snapshot authorization/,
      mutate(candidate) {
        delete candidate.paths['/customers/{customer}'].get[
          'x-aggregate-etag-authorization-examples'
        ]
      },
    },
    {
      name: 'F1 strong ETag rejects subset-only coverage',
      expected: /entire GET representation/,
      mutate(candidate) {
        candidate.paths['/customers/{customer}'].get[
          'x-strong-etag-semantics'
        ].representation_scope =
          'customer master data and customer_establishments only'
      },
    },
    {
      name: 'F1 PUT rejects narrowed validator scope',
      expected: /same full-representation GET validator/,
      mutate(candidate) {
        candidate.paths['/customers/{customer}/transactional-edit'].put[
          'x-etag-precondition-semantics'
        ].representation_scope =
          'customer master data and customer_establishments only'
      },
    },
    {
      name: 'F1 PUT rejects a separate transactional aggregate ETag',
      expected: /same full-representation GET validator/,
      mutate(candidate) {
        candidate.paths['/customers/{customer}/transactional-edit'].put[
          'x-etag-precondition-semantics'
        ].source_operation = 'transactional aggregate validator'
      },
    },
    {
      name: 'F1 PUT success rejects a reintroduced ETag',
      expected: /same full-representation GET validator/,
      mutate(candidate) {
        candidate.paths[
          '/customers/{customer}/transactional-edit'
        ].put.responses['200'].headers = {
          ETag: { schema: { type: 'string' } },
        }
      },
    },
    {
      name: 'F1 PUT rejects reduced response as the next GET validator',
      expected: /same full-representation GET validator/,
      mutate(candidate) {
        candidate.paths['/customers/{customer}/transactional-edit'].put[
          'x-etag-precondition-semantics'
        ].next_validator =
          'use the reduced PUT 200 response ETag as the next GET validator'
      },
    },
    {
      name: 'F1 PUT requires fresh GET refetch semantics',
      expected: /same full-representation GET validator/,
      mutate(candidate) {
        delete candidate.paths['/customers/{customer}/transactional-edit'].put[
          'x-etag-precondition-semantics'
        ].next_validator
      },
    },
    {
      name: 'F1 GET and PUT scopes must agree',
      expected: /same full-representation GET validator/,
      mutate(candidate) {
        candidate.paths['/customers/{customer}'].get[
          'x-strong-etag-semantics'
        ].representation_scope = 'full customer aggregate representation'
      },
    },
    {
      name: 'ETag rejects an unrestricted GET header string',
      expected: /canonical strong entity-tag schema/,
      mutate(candidate) {
        candidate.paths['/customers/{customer}'].get.responses[
          '200'
        ].headers.ETag.schema = { type: 'string' }
      },
    },
    {
      name: 'ETag rejects an unrestricted PUT If-Match string',
      expected: /canonical strong entity-tag schema/,
      mutate(candidate) {
        candidate.paths[
          '/customers/{customer}/transactional-edit'
        ].put.parameters.find(
          (parameter) => parameter.name === 'If-Match'
        ).schema = {
          type: 'string',
        }
      },
    },
    {
      name: 'ETag rejects unrestricted behavior',
      expected: /canonical strong entity-tag schema/,
      mutate(candidate) {
        candidate.components.schemas.StrongEntityTag.pattern = '^.*$'
      },
    },
    {
      name: 'ETag rejects targeted accepted-weak widening',
      expected: /canonical strong entity-tag schema/,
      mutate(candidate) {
        candidate.components.schemas.StrongEntityTag.pattern =
          '^(?:"[!#-~\\u0080-\\u00FF]*"|W/"accepted-weak")$'
      },
    },
    {
      name: 'ETag rejects generic weak entity-tag acceptance',
      expected: /canonical strong entity-tag schema/,
      mutate(candidate) {
        candidate.components.schemas.StrongEntityTag.pattern =
          '^(?:W/)?"[!#-~\\u0080-\\u00FF]*"$'
      },
    },
    {
      name: 'ETag rejects unquoted acceptance',
      expected: /canonical strong entity-tag schema/,
      mutate(candidate) {
        candidate.components.schemas.StrongEntityTag.pattern =
          '^(?:"[!#-~\\u0080-\\u00FF]*"|unquoted)$'
      },
    },
    {
      name: 'ETag rejects unterminated acceptance',
      expected: /canonical strong entity-tag schema/,
      mutate(candidate) {
        candidate.components.schemas.StrongEntityTag.pattern =
          '^(?:"[!#-~\\u0080-\\u00FF]*"|"unterminated)$'
      },
    },
    {
      name: 'ETag rejects control-character acceptance',
      expected: /canonical strong entity-tag schema/,
      mutate(candidate) {
        candidate.components.schemas.StrongEntityTag.pattern = '^"[\\s\\S]*"$'
      },
    },
    {
      name: 'ETag rejects divergent GET and PUT schema authorities',
      expected: /canonical strong entity-tag schema/,
      mutate(candidate) {
        candidate.paths[
          '/customers/{customer}/transactional-edit'
        ].put.parameters.find(
          (parameter) => parameter.name === 'If-Match'
        ).schema = {
          $ref: '#/components/schemas/StringFilter',
        }
      },
    },
    ...[
      {
        name: 'atomic partial commit',
        mutate(semantics) {
          semantics.atomicity.commit = 'partial'
        },
      },
      {
        name: 'atomic unspecified commit',
        mutate(semantics) {
          delete semantics.atomicity.commit
        },
      },
      {
        name: 'atomic 4xx commit',
        mutate(semantics) {
          semantics.atomicity.commit = '4xx-commits'
        },
      },
      {
        name: 'atomic 5xx commit',
        mutate(semantics) {
          semantics.atomicity.commit = '5xx-commits'
        },
      },
      {
        name: 'atomic scope excludes relationships',
        mutate(semantics) {
          semantics.atomicity.scope = ['customer']
        },
      },
      {
        name: 'authorization before-mutation revalidation false',
        mutate(semantics) {
          semantics.authorization_revalidation.before_mutation = false
        },
      },
      {
        name: 'authorization before-commit revalidation false',
        mutate(semantics) {
          semantics.authorization_revalidation.before_commit = false
        },
      },
      {
        name: 'authorization revalidation removed',
        mutate(semantics) {
          delete semantics.authorization_revalidation
        },
      },
      {
        name: 'authorization failure ceases to be 403',
        mutate(semantics) {
          semantics.authorization_revalidation.failure.status = 401
        },
      },
      {
        name: 'authorization failure ceases to be closed',
        mutate(semantics) {
          semantics.authorization_revalidation.failure.closed = false
        },
      },
      {
        name: 'authorization failure loses dedicated response',
        mutate(semantics) {
          semantics.authorization_revalidation.failure.response =
            '#/components/responses/Forbidden'
        },
      },
      ...['active', 'non_deleted', 'same_tenant', 'caller_authorized'].flatMap(
        (constraint) => [
          {
            name: `eligibility ${constraint} false`,
            mutate(semantics) {
              semantics.assignment_eligibility.required[constraint] = false
            },
          },
          {
            name: `eligibility ${constraint} absent`,
            mutate(semantics) {
              delete semantics.assignment_eligibility.required[constraint]
            },
          },
        ]
      ),
      ...['missing', 'inaccessible', 'cross_tenant', 'inactive', 'deleted'].map(
        (state) => ({
          name: `eligibility invalid state ${state} removed`,
          mutate(semantics) {
            semantics.assignment_eligibility.indistinguishable_invalid_states =
              semantics.assignment_eligibility.indistinguishable_invalid_states.filter(
                (candidate) => candidate !== state
              )
          },
        })
      ),
      {
        name: 'eligibility invalid states distinguished',
        mutate(semantics) {
          semantics.assignment_eligibility.failure.distinguish_states = true
        },
      },
      {
        name: 'eligibility failure permits disclosure',
        mutate(semantics) {
          semantics.assignment_eligibility.failure.disclosure =
            'tenant and resource existence'
        },
      },
      {
        name: 'eligibility failure moved from establishment field',
        mutate(semantics) {
          semantics.assignment_eligibility.failure.field =
            'customer_establishments.<index>.customer_id'
        },
      },
      {
        name: 'eligibility failure ceases to be neutral 422',
        mutate(semantics) {
          semantics.assignment_eligibility.failure.status = 409
        },
      },
      {
        name: 'eligibility failure loses dedicated response',
        mutate(semantics) {
          semantics.assignment_eligibility.failure.response =
            '#/components/responses/ValidationError'
        },
      },
      {
        name: 'Site-linked removal becomes allowed',
        mutate(semantics) {
          semantics.dependency_conflicts.remove_link_used_by_site = 'allowed'
        },
      },
      {
        name: 'Site-linked removal becomes deletable',
        mutate(semantics) {
          semantics.dependency_conflicts.remove_link_used_by_site =
            'delete dependent Site'
        },
      },
      {
        name: 'dependency conflict ceases to be 409',
        mutate(semantics) {
          semantics.dependency_conflicts.failure.status = 422
        },
      },
      {
        name: 'dependency conflict loses dedicated response',
        mutate(semantics) {
          semantics.dependency_conflicts.failure.response =
            '#/components/responses/Conflict'
        },
      },
      {
        name: 'dependency conflict permits resource disclosure',
        mutate(semantics) {
          semantics.dependency_conflicts.failure.dependent_resource_disclosure = true
        },
      },
      ...[
        ['customer', 'missing'],
        ['customer', 'null'],
        ['customer', 'non_object'],
        ['customer_establishments', 'missing'],
        ['customer_establishments', 'null'],
        ['customer_establishments', 'non_array'],
        ['customer_establishments_item', 'null'],
        ['customer_establishments_item', 'scalar'],
        ['customer_establishments_item', 'array'],
        ['customer_establishments_item', 'non_object'],
      ].map(([group, cause]) => ({
        name: `structural validation removes ${group} ${cause}`,
        mutate(semantics) {
          const structural =
            semantics.request_validation.parsed_structural_or_domain
              .structural_errors[group]
          structural.causes = structural.causes.filter(
            (candidate) => candidate !== cause
          )
        },
      })),
      ...[
        ['request', 'extra_property'],
        ['customer', 'extra_property'],
        ['customer_establishments_item', 'extra_property'],
      ].map(([group, cause]) => ({
        name: `extra-property validation removes ${group} ${cause}`,
        mutate(semantics) {
          const structural =
            semantics.request_validation.parsed_structural_or_domain
              .structural_errors[group]
          structural.causes = structural.causes.filter(
            (candidate) => candidate !== cause
          )
        },
      })),
      {
        name: 'extra-property root remaps to customer field',
        mutate(semantics) {
          semantics.request_validation.parsed_structural_or_domain.structural_errors.request.field =
            'customer'
        },
      },
      {
        name: 'extra-property names become disclosable',
        mutate(semantics) {
          semantics.request_validation.parsed_structural_or_domain.unknown_property_handling.property_name_disclosed = true
        },
      },
      {
        name: 'extra-property dynamic error paths become allowed',
        mutate(semantics) {
          semantics.request_validation.parsed_structural_or_domain.unknown_property_handling.dynamic_error_paths = true
        },
      },
      {
        name: 'failure precedence validation runs before If-Match',
        mutate(semantics) {
          const stages = semantics.failure_precedence.ordered_stages
          ;[stages[3], stages[4]] = [stages[4], stages[3]]
        },
      },
      {
        name: 'failure precedence conflicts run before If-Match',
        mutate(semantics) {
          const stages = semantics.failure_precedence.ordered_stages
          ;[stages[3], stages[5]] = [stages[5], stages[3]]
        },
      },
      {
        name: 'failure precedence conflicts run before validation',
        mutate(semantics) {
          const stages = semantics.failure_precedence.ordered_stages
          ;[stages[4], stages[5]] = [stages[5], stages[4]]
        },
      },
      {
        name: 'malformed JSON becomes 422',
        mutate(semantics) {
          semantics.request_validation.malformed_or_protocol.status = 422
        },
      },
      {
        name: 'parsed structural validation becomes 400',
        mutate(semantics) {
          semantics.request_validation.parsed_structural_or_domain.status = 400
        },
      },
      {
        name: 'structural customer remaps to unrelated field',
        mutate(semantics) {
          semantics.request_validation.parsed_structural_or_domain.structural_errors.customer.field =
            'customer.tenant_id'
        },
      },
      {
        name: 'structural collection weakens duplicate message',
        mutate(semantics) {
          semantics.request_validation.parsed_structural_or_domain.structural_errors.customer_establishments.message =
            'Each establishment may be assigned at most once.'
        },
      },
      {
        name: 'operation authorization runs after path lookup',
        mutate(semantics) {
          semantics.authorization_precedence.operation_authorization_before_path_lookup = false
        },
      },
      {
        name: 'unauthorized caller receives 404',
        mutate(semantics) {
          semantics.authorization_precedence.unauthorized.status = 404
        },
      },
      {
        name: 'unauthorized path existence lookup is permitted',
        mutate(semantics) {
          semantics.authorization_precedence.unauthorized.path_existence_lookup =
            'permitted'
        },
      },
      {
        name: 'unauthorized path states are distinguished',
        mutate(semantics) {
          semantics.authorization_precedence.unauthorized.indistinguishable = false
        },
      },
      {
        name: 'unauthorized response discloses existence',
        mutate(semantics) {
          semantics.authorization_precedence.unauthorized.resource_existence_disclosure =
            'path state'
        },
      },
      {
        name: 'authorized missing and inaccessible diverge',
        mutate(semantics) {
          semantics.authorization_precedence.authorized.indistinguishable = false
        },
      },
      {
        name: 'unauthorized matrix performs existing lookup',
        mutate(semantics) {
          semantics.authorization_precedence.state_matrix[0].lookup = true
        },
      },
      {
        name: 'unauthorized matrix distinguishes missing as 404',
        mutate(semantics) {
          semantics.authorization_precedence.state_matrix[1].status = 404
        },
      },
      {
        name: 'authorization precedence uses generic open 403',
        mutate(semantics) {
          semantics.authorization_precedence.unauthorized.response =
            '#/components/responses/Forbidden'
        },
      },
      {
        name: 'authorization precedence uses generic open 404',
        mutate(semantics) {
          semantics.authorization_precedence.authorized.response =
            '#/components/responses/NotFound'
        },
      },
      {
        name: 'failure precedence lookup runs before authorization',
        mutate(semantics) {
          const stages = semantics.failure_precedence.ordered_stages
          ;[stages[1], stages[2]] = [stages[2], stages[1]]
        },
      },
      {
        name: 'failure precedence evaluates later stages when stale',
        mutate(semantics) {
          semantics.failure_precedence.stages.if_match_precondition.later_stages_evaluated_when_stale = true
        },
      },
      ...[
        ['existing_stale_malformed', 400],
        ['existing_stale_parsed_invalid', 422],
        ['existing_stale_dependency_conflict', 409],
        ['existing_current_malformed', 422],
        ['existing_current_parsed_invalid_dependency_conflict', 409],
        ['existing_current_valid_dependency_conflict', 422],
        ['authorized_missing_stale_invalid', 412],
        ['authorized_tenant_inaccessible_stale_invalid', 412],
      ].map(([caseName, status]) => ({
        name: `failure precedence rejects ${caseName} as ${status}`,
        mutate(semantics) {
          semantics.failure_precedence.mixed_failure_state_matrix.find(
            (entry) => entry.case === caseName
          ).status = status
        },
      })),
      {
        name: 'failure precedence permits path lookup after failed authorization',
        mutate(semantics) {
          semantics.failure_precedence.stages.operation_authorization.path_customer_lookup_permitted = true
        },
      },
      {
        name: 'failure precedence substitutes open 403 response',
        mutate(semantics) {
          semantics.failure_precedence.stages.operation_authorization.response =
            '#/components/responses/Forbidden'
        },
      },
      {
        name: 'failure precedence substitutes open 404 response',
        mutate(semantics) {
          semantics.failure_precedence.stages.tenant_scoped_customer_lookup.response =
            '#/components/responses/NotFound'
        },
      },
      {
        name: 'contract-runtime boundary removed',
        mutate(semantics) {
          delete semantics.contract_runtime_boundary
        },
      },
      {
        name: 'material invariant becomes prose-only',
        mutate(semantics) {
          semantics.authority_classification.prose_only_material_invariants = 1
        },
      },
      {
        name: 'guard false-confidence becomes nonzero',
        mutate(semantics) {
          semantics.authority_classification.guard_false_confidence = 1
        },
      },
      {
        name: 'material extension lacks executable authority',
        mutate(semantics) {
          semantics.authority_classification.material_x_extensions_without_executable_authority = 1
        },
      },
    ].map((mutation) => ({
      name: `machine semantics reject ${mutation.name}`,
      expected: /machine-readable transactional semantics/,
      mutate(candidate) {
        mutation.mutate(
          candidate.paths['/customers/{customer}/transactional-edit'].put[
            'x-transactional-edit-semantics'
          ]
        )
      },
    })),
    {
      name: 'F1 deterministic denial rejects generic Forbidden',
      expected: /fixed authorization denial payload/,
      mutate(candidate) {
        candidate.paths[
          '/customers/{customer}/transactional-edit'
        ].put.responses['403'] = {
          $ref: '#/components/responses/Forbidden',
        }
      },
    },
    {
      name: 'F1 deterministic denial rejects schema replacement',
      expected: /fixed authorization denial payload/,
      mutate(candidate) {
        candidate.components.responses.CustomerTransactionalEditForbidden.content[
          'application/json'
        ].schema.$ref = '#/components/schemas/Error'
      },
    },
    {
      name: 'F1 deterministic denial rejects code mutation',
      expected: /fixed authorization denial payload/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditForbiddenError.properties.code.enum =
          ['CUSTOMER_EDIT_FORBIDDEN']
      },
    },
    {
      name: 'F1 deterministic denial rejects message mutation',
      expected: /fixed authorization denial payload/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditForbiddenError.properties.message.enum =
          ['The caller lacks complete assignment visibility.']
      },
    },
    {
      name: 'F1 deterministic denial rejects details disclosure',
      expected: /fixed authorization denial payload/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditForbiddenError.properties.details =
          { type: 'object' }
      },
    },
    {
      name: 'F1 deterministic denial rejects arbitrary disclosure fields',
      expected: /fixed authorization denial payload/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditForbiddenError.properties.denied_scope =
          { type: 'string' }
      },
    },
    {
      name: 'F2 rejects removed establishment-key uniqueness',
      expected: /establishment-key uniqueness/,
      mutate(candidate) {
        delete candidate.components.schemas.CustomerTransactionalEditRequest
          .properties.customer_establishments['x-unique-by']
      },
    },
    {
      name: 'F2 rejects changed establishment-key uniqueness',
      expected: /establishment-key uniqueness/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditRequest.properties.customer_establishments[
          'x-unique-by'
        ] = ['customer_id']
      },
    },
    {
      name: 'F2 rejects bypassed SecPal semantic validation',
      expected: /establishment-key uniqueness/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditRequest.properties.customer_establishments[
          'x-unique-by-validation'
        ].validator = 'json-schema-uniqueItems-only'
      },
    },
    {
      name: 'F2 rejects differing-contact duplicate acceptance',
      expected: /establishment-key uniqueness/,
      mutate(candidate) {
        const rejected =
          candidate.components.schemas.CustomerTransactionalEditRequest
            .properties.customer_establishments['x-uniqueness-examples']
            .rejected
        rejected.find(
          (example) => example.category === 'different-email'
        ).value[1].establishment_id = '780e8400-e29b-41d4-a716-446655440099'
      },
    },
    {
      name: 'F3 committed response projection',
      expected: /committed response projection/,
      mutate(candidate) {
        delete candidate.components.schemas
          .CustomerTransactionalEditRequiredRelationships.properties.sites
      },
    },
    ...[
      {
        name: 'F4 rejects response schema-ref drift',
        mutate(candidate) {
          candidate.components.responses.CustomerTransactionalEditConflict.content[
            'application/json'
          ].schema.$ref = '#/components/schemas/Error'
        },
      },
      {
        name: 'F4 rejects response example drift',
        mutate(candidate) {
          candidate.components.responses.CustomerTransactionalEditStale.content[
            'application/json'
          ].example.code = 'STALE'
        },
      },
      {
        name: 'F4 rejects enum drift',
        mutate(candidate) {
          candidate.components.schemas.CustomerTransactionalEditStaleError.properties.code.enum =
            ['STALE']
        },
      },
      {
        name: 'F4 rejects additionalProperties true',
        mutate(candidate) {
          candidate.components.schemas.CustomerTransactionalEditConflictError.additionalProperties = true
        },
      },
      {
        name: 'F4 rejects absent additionalProperties',
        mutate(candidate) {
          delete candidate.components.schemas
            .CustomerTransactionalEditStaleError.additionalProperties
        },
      },
      {
        name: 'F4 rejects a third property',
        mutate(candidate) {
          candidate.components.schemas.CustomerTransactionalEditConflictError.properties.details =
            { type: 'object' }
        },
      },
      {
        name: 'F4 rejects missing required message',
        mutate(candidate) {
          candidate.components.schemas.CustomerTransactionalEditConflictError.required =
            ['code']
        },
      },
      {
        name: 'F4 rejects missing required code',
        mutate(candidate) {
          candidate.components.schemas.CustomerTransactionalEditStaleError.required =
            ['message']
        },
      },
      {
        name: 'F4 rejects a non-object schema',
        mutate(candidate) {
          candidate.components.schemas.CustomerTransactionalEditConflictError.type =
            'array'
        },
      },
    ].map((mutation) => ({
      ...mutation,
      expected: /fixed closed conflict and stale payloads/,
    })),
    {
      name: 'F5 path and body customer identity',
      expected: /path and body customer identity/,
      mutate(candidate) {
        delete candidate.components.schemas.CustomerTransactionalEditRequest[
          'x-validation-examples'
        ]
      },
    },
    {
      name: 'A rejects generic transactional validation response',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        candidate.paths[
          '/customers/{customer}/transactional-edit'
        ].put.responses['422'] = {
          $ref: '#/components/responses/ValidationError',
        }
      },
    },
    {
      name: 'A rejects transactional validation schema substitution',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        candidate.components.responses.CustomerTransactionalEditValidationError.content[
          'application/json'
        ].schema.$ref = '#/components/schemas/ValidationProblem'
      },
    },
    {
      name: 'A rejects an open transactional validation envelope',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditValidationProblem.additionalProperties = true
      },
    },
    {
      name: 'extra-property 422 rejects missing request authority',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        delete candidate.components.schemas
          .CustomerTransactionalEditValidationProblem.properties.errors
          .patternProperties['^request$']
      },
    },
    {
      name: 'extra-property 422 rejects open request messages',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditInvalidRequestBodyErrors.items =
          { type: 'string' }
      },
    },
    {
      name: 'extra-property 422 rejects root property-name disclosure',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditInvalidRequestBodyErrors.items.enum =
          ['Unknown property secret_field.']
      },
    },
    {
      name: 'extra-property 422 preserves closed request schema',
      expected: /must remain closed/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditRequest.additionalProperties = true
      },
    },
    {
      name: 'extra-property 422 preserves closed customer update request schema',
      expected: /CustomerUpdateRequest must remain closed/,
      mutate(candidate) {
        candidate.components.schemas.CustomerUpdateRequest.additionalProperties = true
      },
    },
    {
      name: 'extra-property 422 preserves closed assignment create request schema',
      expected: /CustomerEstablishmentCreateRequest must remain closed/,
      mutate(candidate) {
        candidate.components.schemas.CustomerEstablishmentCreateRequest.additionalProperties = true
      },
    },
    ...[
      'extra-property-request',
      'extra-property-customer',
      'extra-property-assignment-item',
    ].map((category) => ({
      name: `extra-property 422 preserves accepted ${category} evidence`,
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        const examples =
          candidate.components.schemas
            .CustomerTransactionalEditValidationProblem['x-validation-examples']
            .accepted
        examples.splice(
          examples.findIndex((example) => example.category === category),
          1
        )
      },
    })),
    {
      name: 'A rejects arbitrary transactional validation strings',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditInvalidEstablishmentErrors.items.enum =
          ['Establishment 123 belongs to another tenant.']
      },
    },
    {
      name: 'A rejects missing contact-field validation variants',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        delete candidate.components.schemas
          .CustomerTransactionalEditValidationProblem.properties.errors
          .patternProperties[
          '^customer_establishments\\.[0-9]+\\.(contact_name|phone|email|comments)$'
        ]
      },
    },
    {
      name: 'A rejects contact-field message drift',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditInvalidContactFieldErrors.items.enum =
          ['The contact field failed an internal database constraint.']
      },
    },
    {
      name: 'structural 422 rejects missing customer field authority',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        delete candidate.components.schemas
          .CustomerTransactionalEditValidationProblem.properties.errors
          .patternProperties['^customer$']
      },
    },
    {
      name: 'structural 422 rejects missing indexed item authority',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        delete candidate.components.schemas
          .CustomerTransactionalEditValidationProblem.properties.errors
          .patternProperties['^customer_establishments\\.[0-9]+$']
      },
    },
    {
      name: 'structural 422 rejects open collection messages',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditInvalidAssignmentCollectionErrors.items =
          {
            type: 'string',
          }
      },
    },
    {
      name: 'structural 422 rejects customer disclosure message',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditInvalidCustomerPayloadErrors.items.enum =
          ['Customer from tenant 42 is invalid.']
      },
    },
    {
      name: 'structural 422 rejects unrelated field remapping',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditValidationProblem.properties.errors.patternProperties[
          '^customer.tenant_id$'
        ] =
          candidate.components.schemas.CustomerTransactionalEditValidationProblem.properties.errors.patternProperties[
            '^customer$'
          ]
      },
    },
    {
      name: 'structural 422 preserves duplicate collection message authority',
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditAssignmentCollectionErrors.oneOf =
          [
            {
              $ref: '#/components/schemas/CustomerTransactionalEditInvalidAssignmentCollectionErrors',
            },
          ]
      },
    },
    ...[
      ['structural-customer', 'missing'],
      ['structural-customer', 'null'],
      ['structural-customer', 'non_object'],
      ['structural-collection', 'missing'],
      ['structural-collection', 'null'],
      ['structural-collection', 'non_array'],
      ['structural-item', 'null'],
      ['structural-item', 'scalar'],
      ['structural-item', 'array'],
      ['structural-item', 'non_object'],
    ].map(([category, cause]) => ({
      name: `structural 422 preserves ${category} ${cause} evidence`,
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        const examples =
          candidate.components.schemas
            .CustomerTransactionalEditValidationProblem['x-validation-examples']
            .accepted
        examples.splice(
          examples.findIndex(
            (example) =>
              example.category === category && example.cause === cause
          ),
          1
        )
      },
    })),
    ...[
      'top-level-property',
      'unexpected-error-key',
      'arbitrary-string',
      'cross-tenant-detail',
      'resource-existence-hint',
      'unexpected-assignment-field',
      'contact-arbitrary-string',
      'contact-tenant-disclosure',
      'contact-resource-disclosure',
      'contact-database-internal-text',
      'extra-property-root-disclosure',
      'extra-property-customer-disclosure',
      'extra-property-item-disclosure',
      'extra-property-dynamic-path',
      'extra-property-unrelated-field',
    ].map((category) => ({
      name: `A preserves rejected ${category} evidence`,
      expected: /dedicated closed validation schema/,
      mutate(candidate) {
        const examples =
          candidate.components.schemas
            .CustomerTransactionalEditValidationProblem['x-validation-examples']
            .rejected
        examples.splice(
          examples.findIndex((example) => example.category === category),
          1
        )
      },
    })),
    {
      name: 'B rejects generic transactional NotFound',
      expected: /dedicated response\/schema references/,
      mutate(candidate) {
        candidate.paths[
          '/customers/{customer}/transactional-edit'
        ].put.responses['404'] = {
          $ref: '#/components/responses/NotFound',
        }
      },
    },
    {
      name: 'B rejects transactional 404 schema substitution',
      expected: /dedicated response\/schema references/,
      mutate(candidate) {
        candidate.components.responses.CustomerTransactionalEditNotFound.content[
          'application/json'
        ].schema.$ref = '#/components/schemas/Error'
      },
    },
    {
      name: 'B rejects transactional 404 message drift',
      expected: /dedicated response\/schema references/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditNotFoundError.properties.message.enum =
          ['Customer exists in another tenant.']
      },
    },
    {
      name: 'B rejects transactional 404 code drift',
      expected: /dedicated response\/schema references/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditNotFoundError.properties.code.enum =
          ['CUSTOMER_NOT_FOUND']
      },
    },
    {
      name: 'B rejects appended transactional 404 message enum',
      expected: /dedicated response\/schema references/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditNotFoundError.properties.message.enum.push(
          'Customer not found'
        )
      },
    },
    {
      name: 'B rejects appended transactional 404 code enum',
      expected: /dedicated response\/schema references/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditNotFoundError.properties.code.enum.push(
          'CUSTOMER_NOT_FOUND'
        )
      },
    },
    ...[
      'message-drift',
      'code-drift',
      'details',
      'tenant-id',
      'existence-hint',
      'extra-property',
    ].map((category) => ({
      name: `B preserves rejected ${category} evidence`,
      expected: /dedicated response\/schema references/,
      mutate(candidate) {
        const examples =
          candidate.components.schemas.CustomerTransactionalEditNotFoundError[
            'x-validation-examples'
          ].rejected
        examples.splice(
          examples.findIndex((example) => example.category === category),
          1
        )
      },
    })),
    {
      name: 'C retains the create-contract overlay',
      expected: /contact semantics/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditEstablishmentRequest.allOf =
          []
      },
    },
    {
      name: 'C retains omission, null, and value semantics',
      expected: /contact semantics/,
      mutate(candidate) {
        candidate.components.schemas.CustomerTransactionalEditEstablishmentRequest[
          'x-contact-field-semantics'
        ].retained_pair.omitted = 'clear to null'
      },
    },
    ...['contact_name', 'phone', 'email', 'comments'].map((field) => ({
      name: `C preserves retained and new ${field} evidence`,
      expected: /contact semantics/,
      mutate(candidate) {
        const examples =
          candidate.components.schemas
            .CustomerTransactionalEditEstablishmentRequest[
            'x-contact-field-examples'
          ]
        examples.retained.find(
          (example) => example.field === field
        ).omitted_result = null
        examples.new.find((example) => example.field === field).null_result =
          'unexpected'
      },
    })),
  ]

  for (const mutation of mutations) {
    await t.test(mutation.name, () => {
      const candidate = structuredClone(contract)
      mutation.mutate(candidate)

      const result = runGuard(candidate)

      assert.notEqual(result.status, 0, result.stdout)
      assert.match(result.stderr, mutation.expected)
    })
  }
})

test('aligns migrated collection filters with the domain APIs', () => {
  const cases = [
    {
      path: '/customers',
      names: ['page', 'per_page', 'search', 'is_active'],
      uuidNames: [],
      search: /name and customer_number/i,
    },
    {
      path: '/sites',
      names: [
        'page',
        'per_page',
        'search',
        'customer_id',
        'establishment_id',
        'type',
        'is_active',
      ],
      uuidNames: ['customer_id', 'establishment_id'],
      search: /name and site_number/i,
    },
    {
      path: '/employees',
      names: ['page', 'per_page', 'status', 'search', 'establishment_id'],
      uuidNames: ['establishment_id'],
      search: /exact.*employee email or employee number.*authorized/i,
    },
  ]

  for (const { path, names, uuidNames, search } of cases) {
    const parameters = paths[path].get.parameters.map((parameter) =>
      resolveParameter(contract, parameter)
    )
    assert.deepEqual(
      parameters.map(({ name }) => name),
      names,
      `${path} filters`
    )
    for (const name of uuidNames) {
      const parameter = parameters.find((candidate) => candidate.name === name)
      assert.equal(parameter.schema.type, 'string')
      assert.equal(parameter.schema.format, 'uuid')
    }
    assert.match(
      parameters.find(({ name }) => name === 'search').description,
      search
    )
  }
})

test('retains supported customer and site business identifier inputs', () => {
  for (const [schemaName, propertyName] of [
    ['CustomerCreateRequest', 'customer_number'],
    ['SiteCreateRequest', 'site_number'],
  ]) {
    const schema = schemas[schemaName]
    assert.deepEqual(schema.properties[propertyName].type, ['string', 'null'])
    assert.equal(schema.properties[propertyName].maxLength, 50)
    assert.equal(schema.required?.includes(propertyName) ?? false, false)
  }

  assert.equal(schemas.SiteUpdateRequest.properties.site_number.type, 'string')
  assert.equal(schemas.SiteUpdateRequest.properties.site_number.maxLength, 50)
  assert.equal(
    schemas.SiteUpdateRequest.required?.includes('site_number') ?? false,
    false
  )

  for (const schemaName of ['CustomerCreateRequest', 'SiteCreateRequest']) {
    assert.deepEqual(schemas[schemaName].properties.is_active.type, [
      'boolean',
      'null',
    ])
    assert.equal(schemas[schemaName].properties.is_active.default, true)
    assert.equal(
      schemas[schemaName].required?.includes('is_active') ?? false,
      false
    )
  }
  assert.deepEqual(schemas.SiteCreateRequest.properties.contact.anyOf, [
    { $ref: '#/components/schemas/Contact' },
    { type: 'null' },
  ])
  assert.match(
    paths['/customers'].post.description,
    /customer_number.*omitted or null.*generat(?:ed|es)/is
  )
  assert.match(
    paths['/sites'].post.description,
    /site_number.*omitted or null.*generat(?:ed|es)/is
  )
})

test('keeps employee creation audit examples free of hierarchy and assignment details', () => {
  const employeeCreationActivities = [
    paths['/activity-logs'].get.responses['200'].content['application/json']
      .examples.paginatedResponse.value.data[0],
    paths['/activity-logs/{activity}'].get.responses['200'].content[
      'application/json'
    ].examples.employeeCreation.value.data,
  ]

  for (const activity of employeeCreationActivities) {
    assert.equal(activity.subject_type, 'App\\Models\\Employee')
    assert.equal(activity.event, 'created')
    assert.equal(activity.log_name, 'employee_changes')
    assert.equal(activity.description, 'created')
    assert.equal(
      activity.subject?.name ?? null,
      null,
      'employee creation audit subjects must not expose a personal name'
    )
    for (const forbiddenField of [
      'organizational_unit_id',
      'legal_entity_id',
      'establishment_id',
      'name',
      'first_name',
      'last_name',
      'email',
      'phone',
    ]) {
      assert.equal(
        Object.hasOwn(activity.properties.attributes, forbiddenField),
        false,
        `employee audit attributes must not expose ${forbiddenField}`
      )
    }
  }
})

test('guard rejects unsupported or privacy-widened employee activity examples', () => {
  const supportedActivity =
    contract.paths['/activity-logs'].get.responses['200'].content[
      'application/json'
    ].examples.paginatedResponse.value.data[2]

  assert.equal(
    supportedActivity.properties,
    null,
    'automatic employee update diffs are not exposed through properties'
  )

  const unsupportedEvent = structuredClone(contract)
  const unsupportedActivity =
    unsupportedEvent.paths['/activity-logs'].get.responses['200'].content[
      'application/json'
    ].examples.paginatedResponse.value.data[2]

  unsupportedActivity.log_name = 'employee'
  unsupportedActivity.description = 'Viewed Employee "Jane Smith"'
  unsupportedActivity.event = 'accessed'
  unsupportedActivity.properties = {}

  const unsupportedResult = runGuard(unsupportedEvent)

  assert.equal(unsupportedResult.status, 1)
  assert.match(unsupportedResult.stderr, /employee activity examples/i)

  const privacyWidened = structuredClone(contract)
  privacyWidened.paths['/activity-logs'].get.responses['200'].content[
    'application/json'
  ].examples.paginatedResponse.value.data[2].properties = {
    name: 'Jane Smith',
  }

  const privacyResult = runGuard(privacyWidened)

  assert.equal(privacyResult.status, 1)
  assert.match(privacyResult.stderr, /employee activity examples/i)

  const privacyWidenedSubject = structuredClone(contract)
  privacyWidenedSubject.paths['/activity-logs'].get.responses['200'].content[
    'application/json'
  ].examples.paginatedResponse.value.data[2].subject = {
    first_name: 'Jane',
  }

  const privacySubjectResult = runGuard(privacyWidenedSubject)

  assert.equal(privacySubjectResult.status, 1)
  assert.match(privacySubjectResult.stderr, /employee activity examples/i)

  const misplacedAutomaticDiff = structuredClone(contract)
  misplacedAutomaticDiff.paths['/activity-logs'].get.responses['200'].content[
    'application/json'
  ].examples.paginatedResponse.value.data[2].properties = {
    attributes: { status: 'active' },
    old: { status: 'on_leave' },
  }

  const misplacedDiffResult = runGuard(misplacedAutomaticDiff)

  assert.equal(misplacedDiffResult.status, 1)
  assert.match(misplacedDiffResult.stderr, /employee activity examples/i)

  const missingExample = structuredClone(contract)
  missingExample.paths['/activity-logs'].get.responses['200'].content[
    'application/json'
  ].examples.paginatedResponse.value.data = []

  const missingExampleResult = runGuard(missingExample)

  assert.equal(missingExampleResult.status, 1)
  assert.match(missingExampleResult.stderr, /employee activity examples/i)
})

test('moves local customer data to a unique customer establishment contract', () => {
  assert.equal(Object.hasOwn(schemas.Customer.properties, 'contact'), false)
  assert.equal(Object.hasOwn(schemas.Customer.properties, 'notes'), false)
  assert.equal(Object.hasOwn(schemas.Customer.properties, 'metadata'), false)
  assert.equal(
    schemas.Customer.required.includes('customer_establishments'),
    false,
    'customer_establishments must be omitted unless the relationship is eager loaded'
  )
  assert.deepEqual(schemas.Customer.properties.customer_establishments, {
    $ref: '#/components/schemas/CustomerEstablishmentRelationship',
  })

  assert.deepEqual(schemas.CustomerEstablishment.required, [
    'id',
    'customer_id',
    'establishment_id',
    'created_at',
    'updated_at',
  ])
  assert.match(
    schemas.CustomerEstablishment.description,
    /unique.*customer_id.*establishment_id/i
  )
  for (const property of [
    'customer_id',
    'establishment_id',
    'contact_name',
    'phone',
    'email',
    'comments',
  ]) {
    assert.ok(schemas.CustomerEstablishment.properties[property], property)
  }
})

test('models every conditional customer and site resource field', () => {
  const conditionalFields = {
    Customer: {
      sites_count: 'NonNegativeRelationshipCount',
      sites: 'CustomerSitesRelationship',
      customer_establishments: 'CustomerEstablishmentRelationship',
    },
    Site: {
      customer: 'SiteCustomerRelationship',
      cost_centers_count: 'NonNegativeRelationshipCount',
    },
  }

  for (const [schemaName, fields] of Object.entries(conditionalFields)) {
    for (const [field, component] of Object.entries(fields)) {
      assert.deepEqual(schemas[schemaName].properties[field], {
        $ref: `#/components/schemas/${component}`,
      })
      assert.equal(
        schemas[schemaName].required.includes(field),
        false,
        `${schemaName}.${field} must remain optional`
      )
    }
  }

  assert.match(
    schemas.CustomerSitesRelationship.description,
    /eager loaded.*omitted otherwise/i
  )
  assert.match(
    schemas.CustomerEstablishmentRelationship.description,
    /visible to the current caller.*limited to a Site.*only authorized links/is
  )
  assert.match(
    schemas.SiteCustomerRelationship.description,
    /eager loaded.*omitted otherwise/i
  )
  assert.match(
    schemas.NonNegativeRelationshipCount.description,
    /counted.*omitted otherwise/i
  )
  for (const field of ['access_instructions', 'notes']) {
    assert.match(
      schemas.Site.properties[field].description,
      /authorized to update.*omitted/i
    )
    assert.equal(schemas.Site.required.includes(field), false)
  }
})

test('documents endpoint-specific customer and site relationship presence', () => {
  assert.match(
    paths['/customers'].get.description,
    /eager loads.*sites_count.*customer_establishments.*does not eager load.*sites/is
  )
  assert.match(
    paths['/customers'].post.description,
    /eager loads.*customer_establishments.*sites.*count.*omitted/is
  )
  assert.match(
    paths['/customers/{customer}'].patch.description,
    /eager loads.*customer_establishments.*sites.*count.*omitted/is
  )
  assert.match(
    paths['/customers/{customer}/sites'].get.description,
    /customer.*relationship.*counts.*omitted/is
  )

  const listExamples = Object.values(
    paths['/customers'].get.responses['200'].content['application/json']
      .examples
  )
  for (const example of listExamples) {
    for (const customer of example.value.data) {
      assert.equal(Object.hasOwn(customer, 'assignments'), false)
      assert.ok(Array.isArray(customer.customer_establishments))
      assert.equal(Object.hasOwn(customer, 'sites'), false)
    }
  }

  const detailExamples = Object.values(
    paths['/customers/{customer}'].get.responses['200'].content[
      'application/json'
    ].examples
  )
  for (const example of detailExamples) {
    const customer = example.value.data
    assert.equal(customer.sites.length, customer.sites_count)
  }

  assert.equal(
    paths['/sites/{site}'].get.parameters.some(
      (parameter) => parameter.name === 'include'
    ),
    false
  )
})

test('limits customer-establishment uniqueness to the relationship pair', () => {
  assert.deepEqual(schemas.CustomerEstablishment['x-unique-by'], [
    'customer_id',
    'establishment_id',
  ])
  assert.doesNotMatch(
    paths['/customer-establishments'].post.description,
    /local identifying data/i
  )

  const examples =
    schemas.CustomerEstablishmentCreateRequest['x-uniqueness-examples']
  const reusableContact = examples.accepted[0]
  assert.notEqual(
    reusableContact.existing.customer_id,
    reusableContact.value.customer_id
  )
  assert.equal(reusableContact.existing.email, reusableContact.value.email)

  const duplicatePair = examples.rejected[0]
  assert.equal(
    duplicatePair.existing.customer_id,
    duplicatePair.value.customer_id
  )
  assert.equal(
    duplicatePair.existing.establishment_id,
    duplicatePair.value.establishment_id
  )
  assert.notEqual(duplicatePair.existing.email, duplicatePair.value.email)
  assert.equal(duplicatePair.status, 409)
})

test('keeps linked-customer lookup rows minimal', () => {
  assert.deepEqual(Object.keys(schemas.CustomerLookup.properties), [
    'id',
    'name',
  ])
  assert.deepEqual(schemas.CustomerLookup.required, ['id', 'name'])
  assert.equal(schemas.CustomerLookup.additionalProperties, false)
})

test('uses one neutral duplicate response for every domain create operation', () => {
  assert.deepEqual(schemas.DuplicateResourceError.required, ['message', 'code'])
  assert.deepEqual(schemas.DuplicateResourceError.properties.code.enum, [
    'DUPLICATE_RESOURCE',
  ])

  for (const path of [
    '/customers',
    '/customer-establishments',
    '/sites',
    '/employees',
  ]) {
    assert.equal(
      contract.paths[path].post.responses['409'].$ref,
      '#/components/responses/DuplicateConflict',
      path
    )
  }
  assert.match(
    contract.components.responses.DuplicateConflict.description,
    /atomically.*same transaction/i
  )
})

test('keeps conditional customer fields reusable and documented', () => {
  assert.equal(schemas.Customer.additionalProperties, false)
  assert.deepEqual(schemas.Customer.properties.sites_count, {
    $ref: '#/components/schemas/NonNegativeRelationshipCount',
  })
  assert.match(
    paths['/customers/{customer}'].get.description,
    /eager loads.*sites.*customer_establishments/is
  )
})

test('uses an approved example domain for customer establishment contacts', () => {
  assert.equal(
    schemas.CustomerEstablishment.properties.email.example,
    'max.mustermann@secpal.dev'
  )
})

test('defines the customer establishment path parameter once', () => {
  const pathItem = paths['/customer-establishments/{customer_establishment}']

  assert.deepEqual(pathItem.parameters, [
    {
      name: 'customer_establishment',
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    },
  ])
  for (const operation of ['get', 'patch', 'delete']) {
    assert.equal(pathItem[operation].parameters, undefined, operation)
  }
})

test('models pagination links for customer establishment collections', () => {
  assert.deepEqual(schemas.CustomerEstablishmentCollectionResponse.required, [
    'data',
    'links',
    'meta',
  ])
  assert.equal(
    schemas.CustomerEstablishmentCollectionResponse.properties.links.$ref,
    '#/components/schemas/PaginationLinks'
  )
})

test('documents evidence for every relationship-writing workflow', () => {
  for (const schemaName of [
    'ContractCreateRequest',
    'ContractUpdateRequest',
    'ServiceBookingCreateRequest',
    'CustomerEstablishmentCreateRequest',
    'SiteCreateRequest',
    'SiteUpdateRequest',
    'EmploymentPeriodCreateRequest',
    'EmployeeEstablishmentAssignmentCreateRequest',
  ]) {
    const examples = schemas[schemaName]['x-validation-examples']
    assert.ok(examples?.accepted?.length > 0, `${schemaName} accepted evidence`)
    assert.ok(examples?.rejected?.length > 0, `${schemaName} rejected evidence`)
  }

  for (const [schemaName, relationshipFields] of [
    ['ContractUpdateRequest', ['customer_id']],
    ['SiteUpdateRequest', ['customer_id', 'establishment_id']],
  ]) {
    const examples = schemas[schemaName]['x-validation-examples']
    for (const example of [examples.accepted[0], examples.rejected[0]]) {
      assert.ok(
        relationshipFields.some((field) => Object.hasOwn(example.value, field)),
        `${schemaName} must mutate a relationship field`
      )
      assert.deepEqual(
        relationshipFields.filter((field) =>
          Object.hasOwn(example.resulting, field)
        ),
        relationshipFields,
        `${schemaName} resulting state`
      )
    }
  }
})

test('documents concealed Contract customer-association failures', () => {
  const createExamples = schemas.ContractCreateRequest['x-validation-examples']
  const updateExamples = schemas.ContractUpdateRequest['x-validation-examples']

  assert.equal(createExamples.rejected[0].status, 404)
  assert.equal(updateExamples.rejected[0].status, 404)
  assert.equal(updateExamples.rejected[1].status, 409)
})

test('documents concealed Service Booking Contract-association failures', () => {
  const examples = schemas.ServiceBookingCreateRequest['x-validation-examples']

  assert.equal(examples.rejected[0].status, 404)
})

test('documents tenant-consistent customer establishment links', () => {
  const examples =
    schemas.CustomerEstablishmentCreateRequest['x-validation-examples']

  assert.ok(examples?.accepted?.length > 0)
  assert.ok(examples?.rejected?.length > 0)
  assert.equal(examples.rejected[0].status, 422)
})

test('names the link-management permission', () => {
  assert.match(
    paths['/customer-establishments'].post.description,
    /customers\.update/i
  )
})

test('blocks deletion of domain records that still have dependents', () => {
  const customerUpdate = paths['/customers/{customer}'].patch
  assert.equal(
    customerUpdate.responses['409'].$ref,
    '#/components/responses/Conflict'
  )

  const customerDelete = paths['/customers/{customer}'].delete
  assert.match(
    customerDelete.description,
    /customer-establishment links or sites/i
  )
  assert.equal(
    customerDelete.responses['409'].$ref,
    '#/components/responses/Conflict'
  )
})

test('guard rejects reopened writes and weakened final-state or deletion rules', () => {
  const candidate = structuredClone(contract)
  delete candidate.components.schemas.EmployeeUpdateRequest.additionalProperties
  candidate.components.schemas.SiteUpdateRequest.description = 'Partial update.'
  candidate.paths['/customers/{customer}'].delete.responses['409'] = undefined

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /EmployeeUpdateRequest/)
  assert.match(result.stderr, /PATCH site relationships/)
  assert.match(result.stderr, /DELETE customers/)
})

test('guard rejects restored OU fields and list filters', () => {
  const candidate = structuredClone(contract)
  candidate.components.schemas.Employee.properties.organizational_unit_id = {
    type: 'string',
    format: 'uuid',
  }
  candidate.paths['/sites'].get.parameters.push({
    name: 'organizational_unit_id',
    in: 'query',
    required: false,
    schema: { type: 'string', format: 'uuid' },
  })

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /organizational_unit_id/)
})

test('guard rejects incomplete or unsupported migrated list filters', () => {
  const candidate = structuredClone(contract)
  candidate.paths['/employees'].get.parameters = candidate.paths[
    '/employees'
  ].get.parameters.filter(
    (parameter) =>
      resolveParameter(candidate, parameter)?.name !== 'establishment_id'
  )
  candidate.paths['/sites'].get.parameters.push({
    name: 'currently_valid',
    in: 'query',
    schema: { type: 'boolean' },
  })

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /GET \/employees collection filters/)
  assert.match(result.stderr, /GET \/sites collection filters/)
})

test('guard reports unresolved employee parameter components cleanly', () => {
  const candidate = structuredClone(contract)
  delete candidate.components.parameters.EmployeeEstablishmentFilter

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /GET \/employees collection filters/)
  assert.doesNotMatch(result.stderr, /TypeError/)
})

test('guard rejects dropped customer or site business identifier inputs', () => {
  const candidate = structuredClone(contract)
  delete candidate.components.schemas.CustomerCreateRequest.properties
    .customer_number
  delete candidate.components.schemas.SiteCreateRequest.properties.site_number
  delete candidate.components.schemas.CustomerCreateRequest.properties.is_active
  delete candidate.components.schemas.SiteCreateRequest.properties.is_active
  delete candidate.components.schemas.SiteUpdateRequest.properties.site_number
  candidate.components.schemas.SiteCreateRequest.properties.contact = {
    $ref: '#/components/schemas/Contact',
  }

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /CustomerCreateRequest\.customer_number/)
  assert.match(result.stderr, /SiteCreateRequest\.site_number/)
  assert.match(result.stderr, /CustomerCreateRequest\.is_active/)
  assert.match(result.stderr, /SiteCreateRequest\.is_active/)
  assert.match(result.stderr, /SiteCreateRequest\.contact/)
  assert.match(result.stderr, /SiteUpdateRequest\.site_number/)
})

test('guard rejects stale or privacy-widened employee creation audit examples', () => {
  const candidate = structuredClone(contract)
  const detailActivity =
    candidate.paths['/activity-logs/{activity}'].get.responses['200'].content[
      'application/json'
    ].examples.employeeCreation.value.data

  detailActivity.subject.name = 'John Doe'

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /employee creation audit examples/)
})

test('guard rejects optionalized domain relationships', () => {
  const candidate = structuredClone(contract)
  candidate.components.schemas.Site.required =
    candidate.components.schemas.Site.required.filter(
      (property) => property !== 'establishment_id'
    )

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /Site\.establishment_id/)
})

test('guard rejects widened lookup data', () => {
  const candidate = structuredClone(contract)
  candidate.components.schemas.CustomerLookup.properties.customer_number = {
    type: 'string',
  }

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /CustomerLookup/)
})

test('guard rejects weakened lookup and permission invariants', () => {
  const candidate = structuredClone(contract)
  candidate.paths[
    '/lookups/establishments/{establishment}/customers'
  ].get.description = 'Returns authorized customer options.'
  candidate.paths['/customer-establishments'].post.description =
    'Creates a customer-establishment link.'
  candidate.paths[
    '/customer-establishments/{customer_establishment}'
  ].patch.description = 'Updates local contact data.'
  candidate.paths[
    '/customer-establishments/{customer_establishment}'
  ].delete.description = 'Deletes a link when unused.'
  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /GET linked customer lookups/)
  assert.match(result.stderr, /POST customer-establishment links/)
  assert.match(result.stderr, /PATCH customer-establishment links/)
  assert.match(result.stderr, /DELETE customer-establishment links/)
})

test('guard derives lookup permissions and conflict responses from workflows', () => {
  const candidate = structuredClone(contract)
  candidate.paths[
    '/lookups/establishments/{establishment}/customers'
  ].get.description = candidate.paths[
    '/lookups/establishments/{establishment}/customers'
  ].get.description.replace(' or `sites.update`', '')
  delete candidate.paths['/customers/{customer}'].delete.responses['409']

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /GET linked customer lookups.*sites\.update/)
  assert.match(result.stderr, /DELETE customers.*Conflict.*409/)
})

test('guard rejects relationship-writing operations missing from the workflow model', () => {
  const candidate = structuredClone(contract)
  candidate.paths['/sites/{site}/domain-copy'] = {
    patch: {
      description: 'Requires sites.update.',
      requestBody: {
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                establishment_id: { type: 'string', format: 'uuid' },
              },
            },
          },
        },
      },
      responses: {},
    },
  }

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(
    result.stderr,
    /PATCH \/sites\/\{site\}\/domain-copy.*workflow model/
  )
})

test('guard rejects widened relationship uniqueness and missing evidence', () => {
  const candidate = structuredClone(contract)
  candidate.components.schemas.CustomerEstablishment['x-unique-by'].push(
    'email'
  )
  delete candidate.components.schemas.CustomerEstablishmentCreateRequest[
    'x-uniqueness-examples'
  ]
  candidate.paths['/customer-establishments'].post.description =
    'Duplicate identification includes local identifying data.'

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /CustomerEstablishment uniqueness/)
})

test('guard rejects incomplete customer-establishment read authorization', () => {
  const candidate = structuredClone(contract)
  candidate.paths['/customer-establishments'].get.description =
    'Lists authorized assignments.'
  delete candidate.paths['/customer-establishments/{customer_establishment}']
    .get.responses['403']

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /GET customer-establishment collections/)
  assert.match(result.stderr, /GET customer-establishment links/)
})

test('guard rejects OU-entitled customer and site record reads', () => {
  const candidate = structuredClone(contract)
  candidate.paths['/customers'].get.description =
    'Organizational scopes grant access to customer records.'
  candidate.paths['/customers/{customer}'].get.description =
    'Organizational scopes grant access to this customer.'
  candidate.paths['/sites'].get.description =
    'Organizational scopes grant access to site records.'
  candidate.paths['/sites/{site}'].get.description =
    'Organizational scopes grant access to this site.'

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /GET customer collections/)
  assert.match(result.stderr, /GET customer records/)
  assert.match(result.stderr, /GET site collections/)
  assert.match(result.stderr, /GET site records/)
})

test('guard rejects OU-entitled customer or site domain mutations', () => {
  const candidate = structuredClone(contract)
  const domainMutations = [
    candidate.paths['/customers'].post,
    candidate.paths['/customers/{customer}'].patch,
    candidate.paths['/customers/{customer}'].delete,
    candidate.paths['/customer-establishments'].post,
    candidate.paths['/customer-establishments/{customer_establishment}'].patch,
    candidate.paths['/customer-establishments/{customer_establishment}'].delete,
    candidate.paths['/sites'].post,
    candidate.paths['/sites/{site}'].patch,
    candidate.paths['/sites/{site}'].delete,
  ]
  for (const operation of domainMutations) {
    operation.description = 'Organizational scope alone grants this write.'
  }
  candidate.paths['/customers/{customer}/archive'] = {
    post: {
      operationId: 'archiveCustomer',
      tags: ['Customers'],
      description:
        'Requires customers.update. Callers with organizational scopes receive 403.',
      responses: {
        403: { $ref: '#/components/responses/Forbidden' },
      },
    },
  }

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  for (const label of [
    'POST customers',
    'PATCH customers',
    'DELETE customers',
    'POST customer-establishment links',
    'PATCH customer-establishment links',
    'DELETE customer-establishment links',
    'POST sites',
    'PATCH sites',
    'DELETE sites',
  ]) {
    assert.match(result.stderr, new RegExp(label))
  }
  assert.match(
    result.stderr,
    /POST \/customers\/\{customer\}\/archive.*scoped domain mutation model/
  )
})

test('guard rejects stale OU-based employee subresource access', () => {
  const candidate = structuredClone(contract)
  candidate.paths['/employees/{employee}/qualifications'].post.description =
    'Users with organizational scopes see employees in their allowed units.'
  candidate.paths['/employees/{employee}/personnel-evidence'].get.description =
    'Scoped managers see employee documents.'

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /employee qualification authorization/)
  assert.match(result.stderr, /personnel evidence authorization/)
})

test('guard rejects missing or invented employee self-service exceptions', () => {
  const candidate = structuredClone(contract)
  candidate.paths['/employees/{employee}/personnel-evidence'].get.description =
    candidate.paths[
      '/employees/{employee}/personnel-evidence'
    ].get.description.replace(
      'with an explicit own-metadata grant',
      'through their job title'
    )
  candidate.paths['/employees/{employee}/qualifications'].post.description +=
    '\n\n**Self-service:** requires an explicitly granted permission with effective linked Employee scope.'

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /employee qualification authorization/)
  assert.match(result.stderr, /personnel evidence authorization/)
})

test('guard rejects unmodeled employee subresource operations', () => {
  const candidate = structuredClone(contract)
  candidate.paths['/employees/{employee}/qualifications'].put = structuredClone(
    candidate.paths['/employees/{employee}/qualifications'].post
  )
  candidate.paths['/employee-qualifications'] = {
    post: structuredClone(
      candidate.paths['/employees/{employee}/qualifications'].post
    ),
  }

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.equal(
    result.stderr.match(/unmodeled employee qualification operation/g)?.length,
    2
  )
})

test('guard rejects missing assignment workflow evidence', () => {
  for (const [schemaName, diagnostic] of [
    ['SiteUpdateRequest', /PATCH site assignments.*workflow evidence/],
    [
      'ContractUpdateRequest',
      /PATCH Contract customer association.*workflow evidence/,
    ],
  ]) {
    const candidate = structuredClone(contract)
    delete candidate.components.schemas[schemaName]['x-validation-examples']

    const result = runGuard(candidate)

    assert.notEqual(result.status, 0, result.stdout)
    assert.match(result.stderr, diagnostic)
  }
})

test('guard rejects distinguishable duplicate responses', () => {
  const candidate = structuredClone(contract)
  candidate.components.schemas.DuplicateResourceError.properties.message.enum =
    ['This email address already exists.']

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /neutral fixed shape/)
})

test('guard rejects a missing customer or site resource field', () => {
  const candidate = structuredClone(contract)
  delete candidate.components.schemas.Customer.properties.sites
  delete candidate.components.schemas.Site.properties.metadata

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /Customer\.sites/)
  assert.match(result.stderr, /Site must inventory every field/)
})

test('guard rejects a closed customer response without its visible site count', () => {
  const candidate = structuredClone(contract)
  delete candidate.components.schemas.Customer.properties.sites_count

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /Customer\.sites_count/)
})

test('guard rejects weakened conditional relationship and sensitive-field documentation', () => {
  const candidate = structuredClone(contract)
  candidate.components.schemas.CustomerEstablishmentRelationship.description =
    'Customer-to-establishment assignments.'
  candidate.components.schemas.Site.properties.access_instructions.description =
    'Instructions for accessing the site.'

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /CustomerEstablishmentRelationship/)
  assert.match(result.stderr, /Site\.access_instructions/)
})

test('guard rejects weakened conditional count and relationship schemas', () => {
  const candidate = structuredClone(contract)
  candidate.components.schemas.NonNegativeRelationshipCount.minimum = -1
  candidate.components.schemas.CustomerEstablishmentRelationship.items = {
    type: 'string',
  }

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /NonNegativeRelationshipCount/)
  assert.match(result.stderr, /CustomerEstablishmentRelationship/)
})

test('guard rejects restored legacy access assignment fields on Customer and Site', () => {
  const candidate = structuredClone(contract)
  candidate.components.schemas.Customer.properties.assignments = {
    type: 'array',
  }
  candidate.components.schemas.Site.properties.assigned_users_count = {
    $ref: '#/components/schemas/NonNegativeRelationshipCount',
  }

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /Customer must inventory every field/)
  assert.match(result.stderr, /Site must inventory every field/)
})

test('guard rejects customer endpoint presence and example drift', () => {
  const candidate = structuredClone(contract)
  candidate.paths['/customers'].get.description =
    'Retrieve a paginated list of customers.'
  const listCustomer =
    candidate.paths['/customers'].get.responses['200'].content[
      'application/json'
    ].examples.withVisibleSitesCount.value.data[0]
  listCustomer.customer_establishments[0].customer_id =
    '550e8400-e29b-41d4-a716-446655440001'
  const detailCustomer =
    candidate.paths['/customers/{customer}'].get.responses['200'].content[
      'application/json'
    ].examples.withExpandedRelationships.value.data
  detailCustomer.sites_count = detailCustomer.sites.length + 1

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /GET \/customers relationship presence/)
  assert.match(result.stderr, /GET \/customers response examples/)
  assert.match(result.stderr, /GET \/customers\/{customer} response examples/)
})

test('guard rejects restored unsupported site includes', () => {
  const candidate = structuredClone(contract)
  candidate.paths['/sites/{site}'].get.parameters.push({
    name: 'include',
    in: 'query',
    schema: {
      type: 'string',
      enum: ['customer', 'assignments'],
    },
  })
  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /GET \/sites\/{site} must not expose include/)
})

test('guard rejects unapproved contact example domains', () => {
  const candidate = structuredClone(contract)
  candidate.components.schemas.CustomerEstablishment.properties.email.example =
    'max.mustermann@example.com'

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /secpal\.dev/)
})

test('guard rejects duplicated customer establishment path parameters', () => {
  const candidate = structuredClone(contract)
  const pathItem =
    candidate.paths['/customer-establishments/{customer_establishment}']
  pathItem.get.parameters = structuredClone(pathItem.parameters)

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /path-level UUID parameter/)
})

test('guard rejects incomplete pagination and domain-assignment examples', () => {
  const candidate = structuredClone(contract)
  delete candidate.components.schemas.CustomerEstablishmentCollectionResponse
    .properties.links
  candidate.components.schemas.CustomerEstablishmentCollectionResponse.required =
    ['data', 'meta']
  delete candidate.components.schemas.EmploymentPeriodCreateRequest[
    'x-validation-examples'
  ].rejected

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /pagination links/)
  assert.match(result.stderr, /POST employment periods/)
})

test('guard rejects malformed UUIDs in domain-assignment examples', () => {
  const candidate = structuredClone(contract)
  candidate.components.schemas.SiteCreateRequest[
    'x-validation-examples'
  ].accepted[0].value.establishment_id = 'not-a-uuid'

  const result = runGuard(candidate)

  assert.notEqual(result.status, 0, result.stdout)
  assert.match(result.stderr, /POST site assignments/)
})

test('requires separate same-Tenant and concealed foreign evidence for the expected transfer assignment', () => {
  const candidate = structuredClone(contract)
  const examples =
    candidate.components.schemas.EmployeeEstablishmentAssignmentCreateRequest[
      'x-validation-examples'
    ]
  examples.rejected = examples.rejected.filter(
    (example) => example.target_field !== 'replaces_assignment_id'
  )

  const missing = runGuard(candidate)
  assert.notEqual(missing.status, 0, missing.stdout)
  assert.match(missing.stderr, /POST establishment transfer.*workflow evidence/)

  const accepted = examples.accepted.find(
    (example) => example.target_field === 'replaces_assignment_id'
  )
  examples.rejected.push({ ...accepted, status: 404 })

  const sameTenant = runGuard(candidate)
  assert.notEqual(sameTenant.status, 0, sameTenant.stdout)
  assert.match(
    sameTenant.stderr,
    /POST establishment transfer.*workflow evidence/
  )
})

test('binds UI authorization to the selected credential without projecting resource inventories', () => {
  const summary = paths['/auth/membership-context/ui-authorization']?.get
  const resource =
    paths[
      '/auth/membership-context/ui-authorization/{resourceKind}/{resourceId}'
    ]?.get
  for (const operation of [summary, resource]) {
    assert.ok(operation)
    assert.deepEqual(operation.security, [
      { BearerAuth: [] },
      { SessionAuth: [] },
    ])
    assert.equal(
      operation.responses['200'].headers['Cache-Control'].$ref,
      '#/components/headers/UiAuthorizationNoStore'
    )
    assert.ok(operation.responses['401'])
  }
  const cacheControl = new RegExp(
    contract.components.headers.UiAuthorizationNoStore.schema.pattern,
    'u'
  )
  assert.match('must-revalidate, no-cache, no-store, private', cacheControl)
  assert.match('private, no-store', cacheControl)
  assert.doesNotMatch('public, no-store, private', cacheControl)
  assert.doesNotMatch('private, no-cache', cacheControl)
  assert.equal(summary.parameters, undefined)
  assert.ok(schemas.UiTargetlessAction.enum.includes('memberships.invite'))
  assert.match(schemas.UiTargetlessAction.description, /memberships\.invite/)
  assert.match(schemas.UiTargetlessAction.description, /Tenant-wide/)
  assert.deepEqual(
    resource.parameters.map((parameter) => [parameter.name, parameter.in]),
    [
      ['resourceKind', 'path'],
      ['resourceId', 'path'],
    ]
  )

  assert.deepEqual(schemas.UiAuthorizationCoverage.enum, [
    'none',
    'scoped',
    'tenant',
  ])
  assert.deepEqual(Object.keys(schemas.MembershipUiAuthorization.properties), [
    'context',
    'collections',
    'targetless_actions',
    'administration',
  ])
  assert.deepEqual(Object.keys(schemas.ResourceUiAuthorization.properties), [
    'context',
    'actions',
  ])
  for (const name of [
    'UiAuthorizationContext',
    'MembershipUiAuthorization',
    'ResourceUiAuthorization',
    'MembershipUiAuthorizationResponse',
    'ResourceUiAuthorizationResponse',
  ]) {
    assert.equal(schemas[name].additionalProperties, false)
    assert.deepEqual(
      schemas[name].required,
      Object.keys(schemas[name].properties)
    )
  }
  assert.deepEqual(Object.keys(schemas.UiAuthorizationContext.properties), [
    'membership_id',
    'checked_at',
    'expires_at',
  ])
  assert.deepEqual(Object.keys(schemas.GlobalIdentity.properties), [
    'id',
    'name',
    'email',
    'emailVerified',
  ])
})

test('invitation issuance uses disjoint, closed request variants for generated clients', () => {
  const operation = paths['/invitations'].post
  const request = operation.requestBody.content['application/json']
  assert.equal(request.schema.$ref, '#/components/schemas/InviteMemberRequest')
  const variants = schemas.InviteMemberRequest.oneOf
  assert.equal(variants?.length, 2)
  const [employee, external] = variants
  for (const schema of variants) {
    assert.equal(schema.type, 'object')
    assert.equal(schema.additionalProperties, false)
    assert.deepEqual(schema.required, Object.keys(schema.properties))
  }
  assert.deepEqual(employee.required, ['email', 'employee_id', 'grants'])
  assert.deepEqual(external.required, ['email', 'grants'])
  assert.equal(
    employee.properties.grants.$ref,
    '#/components/schemas/InvitationGrants'
  )
  assert.equal(
    external.properties.grants.$ref,
    '#/components/schemas/InvitationGrants'
  )
  assert.equal(external.properties.grants.minItems, 1)
  assert.equal(schemas.InvitationGrants.uniqueItems, true)
  assert.equal(
    schemas.InvitationGrants.items.$ref,
    '#/components/schemas/AccessGrant'
  )
  assert.deepEqual(request.examples.employeeInvitation.value.grants, [])
  assert.ok(request.examples.employeeInvitationWithGrant.value.employee_id)
  assert.equal(
    request.examples.employeeInvitationWithGrant.value.grants.length,
    1
  )
  assert.equal(request.examples.ordinaryInvitation.value.employee_id, undefined)
  assert.equal(request.examples.ordinaryInvitation.value.grants.length, 1)
})

test('projects exactly the authoritative contract start status for the linked onboarding employee', () => {
  const operation = paths['/onboarding/steps'].get
  assert.match(operation.description, /onboarding\.self\.read/)
  assert.match(operation.description, /linked_employee/)
  assert.deepEqual(operation.security, [
    { BearerAuth: [] },
    { SessionAuth: [] },
  ])
  assert.equal(operation.parameters, undefined)

  const progress = schemas.OnboardingStepsResponse.properties.data
  assert.ok(progress.required.includes('employment_start'))
  assert.equal(
    progress.properties.employment_start.$ref,
    '#/components/schemas/OnboardingEmploymentStart'
  )
  const [available, unavailable] = schemas.OnboardingEmploymentStart.oneOf
  for (const state of [available, unavailable]) {
    assert.equal(state.additionalProperties, false)
    assert.deepEqual(state.required, ['status', 'date'])
    assert.deepEqual(Object.keys(state.properties), ['status', 'date'])
  }
  assert.equal(available.properties.status.const, 'available')
  assert.deepEqual(available.properties.date, {
    type: 'string',
    format: 'date',
  })
  assert.deepEqual(unavailable.properties.status.enum, ['missing', 'ambiguous'])
  assert.equal(unavailable.properties.date.type, 'null')
  const examples =
    operation.responses['200'].content['application/json'].examples
  assert.deepEqual(examples.available.value.data.employment_start, {
    status: 'available',
    date: '2026-12-01',
  })
  for (const status of ['missing', 'ambiguous']) {
    assert.deepEqual(examples[status].value.data.employment_start, {
      status,
      date: null,
    })
  }
})

test('binds minimal access recipients to explicit scope before filtering or paging', () => {
  const operation = paths['/access-administration/recipients']?.get
  assert.ok(operation, 'missing the access recipient selection operation')
  assert.equal(operation['x-activation-issue'], 'SecPal/api#3192')
  assert.deepEqual(operation.security, [
    { BearerAuth: [] },
    { SessionAuth: [] },
  ])
  assert.deepEqual(
    operation.parameters.map(({ name, in: location }) => [name, location]),
    [
      ['search', 'query'],
      ['after', 'query'],
    ]
  )
  assert.match(operation.description, /access_assignments\.discover_recipients/)
  assert.match(operation.description, /recipient_membership/)
  assert.match(operation.description, /before search and pagination/)
  const success = operation.responses['200']
  assert.equal(
    success.headers['Cache-Control'].$ref,
    '#/components/headers/UiAuthorizationNoStore'
  )
  assert.equal(
    success.content['application/json'].schema.$ref,
    '#/components/schemas/AccessRecipientPage'
  )
  for (const [name, keys] of [
    ['AccessRecipient', ['membership_id', 'display_name', 'status']],
    ['AccessRecipientPage', ['active_membership_id', 'data', 'next_cursor']],
  ]) {
    assert.deepEqual(Object.keys(schemas[name].properties), keys)
    assert.deepEqual(schemas[name].required, keys)
    assert.equal(schemas[name].additionalProperties, false)
  }
  assert.deepEqual(schemas.AccessRecipient.properties.status.enum, [
    'active',
    'planned',
    'suspended',
  ])
  assert.deepEqual(
    Object.keys(schemas.AccessRecipient.properties.display_name),
    ['type', 'minLength', 'maxLength', 'pattern', 'description']
  )
  assert.equal(schemas.AccessRecipientPage.properties.data.maxItems, 25)
  const assignments = paths['/memberships/{membershipId}/access-assignments']
  for (const request of [
    operation,
    assignments.get,
    assignments.post,
    paths['/memberships/{membershipId}/access-assignments/{assignmentId}']
      .delete,
  ]) {
    assert.equal(
      request.responses['409'].$ref,
      '#/components/responses/AccessAdministrationConflict'
    )
  }
  assert.match(assignments.post.description, /Recheck recipient eligibility/)
  assert.equal(
    schemas.AccessAssignmentList.properties.data.items.$ref,
    '#/components/schemas/AccessAssignmentListEntry'
  )
  assert.deepEqual(schemas.AccessAssignmentListEntry.required, [
    'id',
    'grant',
    'revoked_at',
    'revocable',
  ])
  assert.equal(
    schemas.AccessAssignmentListEntry.properties.revocable.type,
    'boolean'
  )
  assert.ok(
    schemas.AccessScope.oneOf[1].properties.kind.enum.includes(
      'recipient_membership'
    )
  )
})
