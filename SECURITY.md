# Security policy

Sportsball 9000 is a hobby project with one maintainer. Security reports are very welcome and handled on a best-effort basis.

## Supported versions

Security fixes target the latest code on `main`.

## Reporting a vulnerability

Please **do not open a public issue** for a security problem.

Report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability** (GitHub private vulnerability reporting). Include:

- what you found and where (URL, endpoint or file),
- steps to reproduce, and
- the impact you expect.

Please do not include real players' data, and test only against your own rooms and connections.

## What to expect

This is a best-effort hobby project, so there is no formal service level. The aim is to acknowledge a report within a week, keep you posted while it is investigated, and credit you in the fix if you would like that. Please give a reasonable amount of time to fix an issue before disclosing it publicly.

## Scope

In scope:

- **The online relay** (`server/`, a Cloudflare Worker with Durable Objects): ways to use it as a general-purpose relay, to join, read or disrupt other people's rooms, to impersonate a seat or reuse a reconnect token, or to send messages that crash or wedge a room.
- **Origin checks**: getting another website to open WebSocket connections to the relay, or bypassing the exact-Origin rule in `server/src/config.ts`.
- **Rate and abuse limits**: bypassing the per-address limits (connections, live rooms, room creations, invalid room codes), the per-connection message limits or the daily match cap with a small number of requests, for example through header spoofing or a logic error.
- **The static site**: injection into the page (for example through a room code or an invite link) or other client-side issues in the game.
- **Secrets** accidentally committed to the repository.

Out of scope:

- **Denial of service by volume** against the free-tier Cloudflare plan (flooding the relay or the site with traffic). The limits exist to keep the free tier usable, and they are expected to refuse new matches under load.
- Gameplay exploits that only affect your own match against the computer.
- Reports from automated scanners without a demonstrated impact.
- Vulnerabilities in third-party services or dependencies that are already public and tracked upstream (a pointer is still welcome if a fix needs an upgrade here).
