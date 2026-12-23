# Development

Install dependencies:

`bun install`

Test:

`bun test`

Build the npm package output (`tsc -p tsconfig.build.json` into `dist/`, with
declarations) for usage as a
[dynamic-plugin-framework](https://github.com/flowscripter/dynamic-plugin-framework)
plugin:

`bun run build`

Format:

`bun fmt`

Format check:

`bun fmt --check`

Lint (warnings fail the check):

`bun lint --max-warnings=0 index.ts src/ tests/`

Formatting and linting use Bun's built-in `bun fmt` and `bun lint` with their default style and rules. Lint warnings fail the check, as they do in CI.

Generate HTML API documentation:

`bunx typedoc index.ts`

The tests serve every S3 request from an in-memory bucket, so they make no
network calls.
