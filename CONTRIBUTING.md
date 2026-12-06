# Contributing to Gemini Mac MCP Hub

Thank you for your interest in contributing to **Gemini Mac MCP Hub**.

## Getting Started

1. Fork and clone the repository.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Copy `config.example.json` to `config.json` and replace placeholder secrets (`secretPath`, `bearerToken`, `publicDomain`).
4. Run verification checks before submitting changes:
   ```bash
   npm run verify
   ```

## Guidelines

- **Never commit secrets or personal data**: Keep `config.json`, `tunnel-config.yml`, `current-public-url.txt`, `data/`, and `logs/` out of version control.
- **Avoid hardcoded user paths**: Use `os.homedir()` / `$HOME` or configurable paths instead of machine-specific paths.
- **Security & sandboxing**: Preserve path sandboxing (`resolveSafePath`), authentication checks, and command safety guards unless you are intentionally improving security with tests.
- **Pull requests**: Keep changes focused, explain the motivation and test results clearly in the PR description.
