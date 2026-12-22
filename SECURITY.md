# Security Policy

## Supported Versions

Only the current active release line receives security updates:

| Version | Supported          |
| ------- | ------------------ |
| 1.1.x   | :white_check_mark: |
| < 1.1   | :x:                |

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Report vulnerabilities privately using either of these channels:
- **Email:** [bhagatsejal08@gmail.com](mailto:bhagatsejal08@gmail.com) (include `[ShramFlow Security]` in the subject line)
- **GitHub Private Vulnerability Reporting:** via [ShramFlow-Labour-management-system](https://github.com/SejalBhagat03/ShramFlow-Labour-management-system) (if enabled in repository settings)

Please include:
1. A clear description of the issue and affected endpoint, file, or flow.
2. Steps or a proof-of-concept to reproduce it.
3. Potential impact (e.g., cross-tenant data access, privilege escalation, payment tampering).

## Response Expectations

- **Acknowledgement:** within 3 business days.
- **Triage & fix plan:** shared once verified, prioritized by severity (critical auth/payment/tenant-isolation issues first).
- **Secrets handling:** never commit `.env` files or API keys to version control; rotate any exposed credentials immediately.
