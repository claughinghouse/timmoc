# Building `/unique` with AI

Notes from the session where the `/unique` endpoint was originally built on the `feat/unique-commits` branch with an AI coding assistant.

> **Note:** This is a historical log from that branch. Since then, `/generate` was removed and the Workers AI model changed from `@cf/meta/llama-3.2-1b-instruct` to `@cf/ibm-granite/granite-4.0-h-micro`.

## Initial goal

Keep `/` stateless and add an opt-in `/unique` route backed by a per-IP SQLite Durable Object. Serve unseen messages from `src/quotes.ts` first, fall back to Workers AI once an IP exhausts the list, and clean up history with a Durable Object alarm 365 days after the first request.

## Design changes along the way

- **Parameter-free `GET` routes:** An early draft proposed `GET /generate?messages=...`, which didn't fit a `curl`-based git alias. Switched to plain parameter-free `GET` endpoints where the Worker supplies the examples internally. (The standalone `/generate` route was later removed altogether.)
- **Rate limit AI only:** Instead of throttling all `/unique` traffic, limited only Workers AI calls to 5 attempts per rolling 60 seconds per IP. Serving unseen catalog quotes stays unlimited. Reservations are persisted before inference so retries and failed attempts count against the window, and requests/alarms are serialized inside the Durable Object.

## Local verification

Tests ran in local `workerd` with real SQLite-backed Durable Objects (covering catalog exhaustion, eviction, concurrency, rolling rate-limit windows, alarm cleanup, IP canonicalization, and input/output validation) with the AI binding stubbed out so no live Workers AI calls were made during testing.

## Fixing the Alchemy state-store 409

Running `alchemy dev` failed against the shared Cloudflare state store with `StateStoreError` / `DecodeError` (HTTP 409). Probing the store showed it was already on a newer version and intentionally rejected older Alchemy clients to avoid clobbering state-store secrets.

Updating Alchemy (`2.0.0-beta.83` → `2.0.0-beta.85`), adding the split-out `@alchemy.run/cloudflare` package, and bumping Effect (`4.0.5` → `4.1.2`) let the CLI adopt the existing state store and start `alchemy dev` cleanly.
