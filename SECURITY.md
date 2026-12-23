# Security policy

## Reporting a vulnerability

Please report it privately through [GitHub's private vulnerability reporting](https://github.com/ganeshmantravadi19/deepseek-deepcode/security/advisories/new), not in a public issue. Include the version (`deepcode --version`), your operating system, and the steps to reproduce it.

## Supported versions

Fixes go into the newest release only.

## How releases are made

- Both packages are built, tested and published by GitHub Actions from a version tag. Publishing uses short-lived credentials (Trusted Publishing).
- The npm package has no runtime dependencies and no install scripts. To check its build provenance, run `npm audit signatures` in a project that has it installed.
