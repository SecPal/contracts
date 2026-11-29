<!--
SPDX-FileCopyrightText: 2025-2026 SecPal
SPDX-License-Identifier: CC0-1.0
-->

# SecPal Contracts

SecPal develops open-source software for professional security operations. This
repository owns the public HTTP API contract shared by the SecPal server and
its clients. [SecPal project overview](https://github.com/SecPal)

The OpenAPI 3.1 specification defines the public endpoints, schemas, and
security declarations. The API repository owns runtime behavior and
enforcement. Reconcile discrepancies in the owning contract and implementation
work. [OpenAPI specification](docs/openapi.yaml) · [API implementation](https://github.com/SecPal/api)

## Personnel evidence cutover

The target contract for purpose-bound personnel evidence, manual BWR
observations and evidenced employment ends is marked with the activation
issue in OpenAPI. The Contracts checks qualify the declarations and examples.
SecPal/api#3115 owns route registration and integrated authorization evidence.
[Activation issue](https://github.com/SecPal/api/issues/3115)

At activation, clients replace the old Employee document routes with the
separate metadata, content, download and authorized decision operations. They
submit separately justified work-authorization copies through purpose-approved
personnel evidence. Agreement self-service depends on a server-authorized
release and an explicit linked-Employee grant. Update clients to remove
caller-controlled document visibility and raw document deletion.

Record manual BWR upload, the operator's destruction declaration and register
status separately. The generic Employee update no longer records the BWR
report date. The generic onboarding attachment endpoint is retired. Approved
structured onboarding forms and review still have their own operations.

The coordinated activation also retires the standalone onboarding account
bootstrap and the invitation flag on Employee creation. Issue invitations
through `POST /invitations`. Use the canonical acceptance or registration
operation and submit `employee_proof` only when establishing a new Employee
linkage. The intended existing User must authenticate before accepting. The
server evaluates the proof against the Employee bound to the invitation.

The old Customer, Site and self-service assignment routes and embedded grant
projections are retired. Read and manage explicit Access Assignments through
the membership operations. Customer-establishment relationships remain
available under their own authorization. Personnel content and download
responses require `Cache-Control: no-store` and may also include `private`.

The Activity list, detail and verification declarations share the same
activation issue. Keep Activity and Tenant identifiers as decimal strings in
JavaScript and pass Activity identifiers unchanged in request paths. This
preserves the complete PostgreSQL BIGINT range. The server derives the Tenant
from the authenticated active membership and checks effective resource scope.

## Validate locally

With Node.js 26 and npm:

```bash
npm ci
npm run validate
```

The validation runs Redocly, contract and policy checks, and formatting.
[Contributor guide](CONTRIBUTING.md)

## Security

The OpenAPI Lint workflow requires a successful CLEAN read-only Trivy scan of
the exact checkout before installing dependencies and validating the contract.
The shared scanner owns scan scope, policy, and evidence retention.
[Workflow](.github/workflows/local-openapi-lint.yml) · [Repository scanning](https://github.com/SecPal/.github/blob/main/docs/trivy-repository-scanning.md)

To report a vulnerability, follow the [Security policy](SECURITY.md).

## License

Repository-owned code, where applicable, uses AGPL-3.0-or-later. File-level SPDX
and REUSE metadata identify the applicable licenses.
[License](LICENSE) · [REUSE metadata](REUSE.toml)
