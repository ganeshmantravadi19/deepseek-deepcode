# Security policy

## Reporting a vulnerability

Please report it privately through [GitHub's private vulnerability reporting](https://github.com/ganeshmantravadi19/deepseek-deepcode/security/advisories/new), not in a public issue. Include the version (`deepcode --version`), your operating system, and the steps to reproduce it.

## Supported versions

Fixes go into the newest release only.

## What deepcode protects against, and what it does not

- Opening a project runs none of its code: its plugins load only after you trust them, and files, links and imports cannot lead out of the project folder.
- Every file change, command and outgoing message is shown in full and needs your approval, unless you use `--auto-approve`.
- It is not a sandbox. What you approve runs with your rights. Text in files and web pages can try to mislead the model, so read each approval.

## How releases are made

- Both packages are built, tested and published by GitHub Actions from a version tag. Publishing uses short-lived credentials (Trusted Publishing).
- The npm package has no runtime dependencies and no install scripts. To check its build provenance, run `npm audit signatures` in a project that has it installed.
