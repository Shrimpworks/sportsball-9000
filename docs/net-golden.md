# Multiplayer replay

Each browser predicts remote input and replays from an earlier snapshot when confirmed inputs differ. To check simulation determinism, run `npm run e2e:determinism` after installing Chromium, WebKit and Firefox with Playwright.

The [replay test](../e2e/determinism.spec.ts) compares state hashes across Node and the three browser engines using seeded matches and the [recorded input fixture](../src/net/golden/replay-1.json). Preserve that fixture when testing a simulation change.
