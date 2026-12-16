# Security Policy

## Reporting A Vulnerability

Do not open a public issue for vulnerabilities, exposed secrets, local file disclosure risks, path traversal, parser abuse, or local server access-control problems.

Use GitHub private vulnerability reporting from this repository's **Security** tab when available. Include:

- affected endpoint, file path, or adapter
- impact and prerequisites
- reproduction steps or proof-of-concept details
- whether provider logs, local paths, credentials, tokens, or private session content may be exposed

If private vulnerability reporting is unavailable, contact the maintainer through a private channel before sharing details publicly.

## Scope

In scope:

- `claudeville/server.js` HTTP and WebSocket behavior
- provider adapter parsing and path handling, including read-only access to T3 Code and Hobotnica state
- the loopback Hobotnica push bridge (`POST /api/ingest/hobotnica`), its bearer token and incoming telemetry
- the opt-in Illuminated Chronicle studio, including bring-your-own-key (BYOK) credentials (`CLAUDEVILLE_GEMINI_API_KEY` or the local `illuminator-key.json` file written with mode `0600`), generated plates, metadata and access through `/api/illuminator/*`
- outbound requests and the data sent to Claude, GLM and Antigravity quota endpoints, Open-Meteo forecasts for Real sky and Gemini image generation for Illuminated Chronicle
- local file disclosure or traversal risks
- repository automation and configuration

Out of scope:

- upstream CLI bugs or provider service outages
- reports requiring access to another person's machine or account
- denial-of-service testing without prior coordination
- screenshots, logs, or fixtures that expose private session content without a concrete vulnerability

## Handling

The maintainer will triage credible reports privately, prioritize fixes by severity, and publish public details only after a mitigation is available.

Supported version: the current `main` branch.
