# Security policy

0x0 (`@0x0contact/c0x0`) is maintained by Tiida Tech. This repository is the source of the CLI and MCP server published to npm.

## Reporting a vulnerability

Email **security@0x0.contact** with a description, the affected version, and steps to reproduce. Please do not open a public issue for a vulnerability.

You can also use GitHub's private vulnerability reporting (Security → Report a vulnerability) on this repository.

We aim to reply within 3 business days and to ship a fix for confirmed issues as a new npm version. We credit reporters in the release notes unless you prefer otherwise.

## Supported versions

Only the latest published version on npm receives security fixes.

## Scope

In scope: this package (CLI, MCP server, local web UI, the P2P protocol it speaks), and the services it calls: the signaling service at `signal.0x0.contact` and the optional notification service.

Out of scope: denial of service by flooding the public Hyperswarm DHT, and issues that need an attacker who already controls the user's machine or account.
