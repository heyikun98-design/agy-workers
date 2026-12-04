# Contributing

Thanks for helping improve agy-workers. Keep changes focused, explain the user problem they solve, and avoid including credentials, private prompts, personal paths, or unredacted logs.

## Development and verification

- Use Node.js 20 or later and Git.
- Keep worker behavior consistent across the Codex and dsh implementations when a change applies to both.
- Run `node tests/verify.mjs` before submitting a pull request and report the result. Add or update verification coverage for behavior changes.
- Review the final diff for accidental files, secrets, and personal machine paths.

## Agent design

Maintain the zero custom Agent policy: do not add custom Agent definitions or make custom Agents a prerequisite. Workers should use the platform's native Swarm behavior and preserve the standard 1x quota. Keep invocation explicit and document any change to this contract.

## Pull requests

Describe the problem, summarize the behavior change, list verification performed, and call out compatibility or privacy implications. Keep documentation aligned with actual behavior.
