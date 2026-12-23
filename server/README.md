# Local online play

The Worker serves the built game and forwards inputs between two browser sessions in a room. Each client runs the simulation. No Cloudflare account is required.

## Run it locally

From the repository root, use the [supported Node versions](../README.md#development).

```sh
npm ci
npm run build
npm ci --prefix server
npm run dev --prefix server
```

Open http://127.0.0.1:8787 in two browser profiles. Host a room in one and join with its code in the other. For hot reload, run `npm run dev` in another terminal. Vite uses the local relay by default.

Use `npm run typecheck --prefix server` to check the Worker. The Playwright suite starts its own local servers, so stop manual servers before testing.

**Keep the local configuration private to your machine.** It enables debug routes and relaxes rate limits for multiple players on one address. Do not deploy it or expose it to public traffic.

For releases, see the [owner runbook](../docs/deployment-runbook.md).
