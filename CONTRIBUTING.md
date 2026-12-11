# Contributing to Epoch

Thank you for your interest in contributing to Epoch!

## Development Setup

```bash
git clone https://github.com/KyaniteLabs/Epoch.git
cd Epoch
pnpm install
pnpm run build
pnpm test
```

## Pull Request Process

1. Fork the repository and create a feature branch
2. Make your changes with tests
3. Ensure `pnpm run typecheck` and `pnpm test` pass
4. Submit a PR with a clear description

## Commit Convention

We use [Conventional Commits](https://www.conventionalcommits.org/):
- `feat:` new features
- `fix:` bug fixes
- `docs:` documentation changes
- `refactor:` code restructuring
- `test:` test additions/changes
- `chore:` build, tooling, or CI changes

## Code Requirements

- TypeScript strict mode with `noUncheckedIndexedAccess`
- All new tools must have Zod schemas with `.describe()` on every field
- Co-located test files (`*.test.ts`) with vitest
- Zero `any` types

## Community Data

See [CONTRIBUTING-data.md](./CONTRIBUTING-data.md) for guidelines on contributing estimation data.

## Contribution terms

By submitting content to this project — in an issue, a pull request, or any other channel — you agree:

1. **Licence.** You grant Kyanite Labs and everyone who receives this software a perpetual, worldwide, royalty-free, irrevocable licence to use, reproduce, modify, adapt, publish, distribute, sublicense and otherwise deal in your content as part of the software and its documentation, under this repository's licence. This includes any patent rights you own or control that are necessarily infringed by your content as part of the software. You keep copyright in what you submit; no signature is required.
2. **Certification.** You certify that your submission complies with the Developer Certificate of Origin version 1.1 (https://developercertificate.org): you created it or have the right to submit it under this licence, and any third-party material in it is available under a compatible licence. A human must make this certification — do not add a `Signed-off-by` line on behalf of anyone else or of an AI tool. Where this repository runs a DCO check, each commit in a pull request carries a `Signed-off-by:` trailer (`git commit -s`).
3. **AI-assisted content.** Content produced with AI tools is welcome under the same terms. You are responsible for reviewing it, for ensuring the tool's terms of use do not conflict with this licence, and for the certification above.
