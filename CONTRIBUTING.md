# Contributing

Bug reports and fixes are welcome.

## Setup

```sh
npm ci
npm test
```

Node 22 or 24. Tests stub the DeepSeek Harness host modules (`test/stub-loader.mjs`), so the host does not need to be installed.

## Pull requests

- Add or update a test under `test/` for every behavior change. Do not call live services from tests.
- Never commit tokens, API keys, account IDs or captured traffic. Use obviously fake values in tests.
- Keep the files under `lib/opencode/assets/` byte-identical to upstream OpenCode. Regenerate them as a set from the pinned tag instead of editing them.
- When you bring in code from another project, check its license first and add it to `THIRD_PARTY_NOTICES`. Do not vendor `@cursor/sdk`: it is an external dependency under its own non-MIT license; keep it in `dependencies` and record any version change in the notices.
- Update both `README.md` and `README.zh.md` when behavior a user sees changes.

By contributing you agree that your contribution is licensed under the MIT License.
