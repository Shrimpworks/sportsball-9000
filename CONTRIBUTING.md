# Contributing to Sportsball 9000

Thanks for taking a look. Sportsball 9000 is a small hobby project with one maintainer, so reviews are best effort and the scope is deliberately narrow. Bug reports, playtest notes and small, focused pull requests are the most useful contributions. For anything bigger than a bug fix, please open an issue first so we can agree on the direction before you spend time on it.

## Ground rules

- **Write your own code and assets.** Sportsball 9000 is inspired by Crunchball 3000, but it is built from scratch. Never copy code, art, sound, music, text, team or player names, logos or any other asset from Crunchball, Speedball or any other game. Keep other games' names out of player-facing text, page titles and metadata; the README credit and non-affiliation notice is the one place they appear.
- **Inbound = outbound.** The code is released under the [MIT License](LICENSE). By opening a pull request you agree that your contribution is licensed under the same MIT terms. The name "Sportsball 9000" and its branding are not part of that license (see the [README](README.md#license)).
- **Be kind.** This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- **Security issues go through private reporting**, not public issues. See [SECURITY.md](SECURITY.md).

For dependency updates, check the versions and licenses in [third-party notices](THIRD_PARTY_NOTICES.md) against both lockfiles. For any proposed recording, include the source, terms and changes in [credits.json](src/audio/credits.json) and preserve the license evidence in [docs/audio-licences/](docs/audio-licences/).

## Getting set up

Use npm and Node.js `^22.22.2 || ^24.15.0 || >=26.0.0` (see [package.json](package.json)). CI uses the latest Node 22 patch. Run commands from the repository root.

```sh
npm ci                 # install locked dependencies
npm run dev            # local dev server (Vite) at http://localhost:5173
```

Stop the dev server or use another terminal for checks.

```sh
npm test               # unit tests (Vitest): game, AI, net, server and scripts
npm run typecheck      # tsc --noEmit
npm run build          # static production build into dist/
npm run preview        # serve the production build
npm run check:links    # check relative links in the Markdown docs
```

After building the site, follow the [local relay instructions](server/README.md#run-it-locally) for online play. Use `npm ci --prefix server` and `npm run typecheck --prefix server` for relay checks. No Cloudflare account is needed for local work.

### Headless simulation

`npm run sim` runs AI-vs-AI matches without a browser and prints reports. `npm run sim -- --quick` is a fast smoke run; `npm run sim -- --gates` runs the balance gates (about a minute) and is worth running for any change to the simulation or the AI. See the header of [scripts/sim.ts](scripts/sim.ts) for every flag.

### End-to-end tests

The Playwright suite in `e2e/` drives the real app. First time: `npm ci --prefix server` and `npx playwright install chromium` (add `webkit firefox` for the cross-browser and determinism projects).

```sh
npm run e2e               # Chromium: solo, spectate, device gate, layout and online play against a local relay
npm run e2e:browsers      # the same specs in WebKit and Firefox, plus online play across engine pairs
npm run e2e:determinism   # golden replay across Node, Chromium, WebKit and Firefox; no servers needed
```

CI runs typecheck, unit tests, build, link check and the server checks on every pull request. The end-to-end suite runs on pushes to `main`, not on pull requests, so please run `npm run e2e` locally when you touch the UI, input or online code.

## How the code fits together

- `src/game/` is the simulation: rules, state, tuning and the AI. It is the single source of truth and advances on fixed 60 Hz ticks from intents only.
- The AI (`src/game/ai.ts`) emits the same intents a human player produces. The view (`src/ui/`, Phaser 4) only reads state and never changes it.
- `src/net/` and `src/online/` hold the rollback netcode and the online app; `server/` is the relay.

More detail is in the [README](README.md#how-it-works) and the [docs index](docs/README.md).

## Determinism rules (important)

Online play runs the full simulation in both browsers and rewinds and replays it, so the simulation must give bit-identical results in every JavaScript engine (V8, JavaScriptCore and SpiderMonkey). In `src/game/` and the code it calls:

- Use only `+ - * /`, `Math.sqrt` and `Math.imul` for arithmetic. Comparisons, `Math.abs`, `Math.min`, `Math.max`, `Math.floor`, `Math.ceil`, `Math.round` and `Math.sign` are exact too. Do **not** use `Math.sin`, `cos`, `tan`, `atan2`, `hypot`, `pow`, `**`, `exp`, `log`, `cbrt` or `fround`: engines may differ in the last digit.
- No `Math.random`, `Date.now`, `performance.now` or other clocks. Randomness comes from the match seed.
- The AI follows the same rules and is engine-deterministic: the same snapshot gives the same intents in every engine, because online both browsers run it for the computer teammates.

The checks that enforce this:

- `src/game/ai.test.ts` fails if a forbidden `Math` call, `**`, `Math.random` or a clock appears in the AI source, and compares the AI's intent stream against recorded golden hashes. A change to AI or simulation behaviour that changes those hashes must be deliberate: re-record them in the same PR and explain why in the PR description.
- `npm run e2e:determinism` replays seeded matches and a recorded two-player input log in Node, Chromium, WebKit and Firefox and requires identical state hashes ([docs/net-golden.md](docs/net-golden.md)).

## Branches, commits and pull requests

- Branch from `main` and open a pull request against `main`. Keep each PR to one change.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit and PR titles, with a scope where it helps: `feat(online): ...`, `fix(sim): ...`, `docs: ...`, `ci(e2e): ...`, `chore: ...`. PRs are squash-merged.
- Fill in the pull request template: what changed, the commands you ran, and anything a reviewer should look at.
- CI must pass before merge.

### Screenshots for visible changes

A PR that changes what a player sees (layout, copy, new screens or overlays, visual cues) carries before/after screenshots under a `## Screenshots` heading in its description: 2 to 4 images at 1280x720, before from `main` and after from your branch. Outside contributors can simply drag the images into the PR description.

## Reporting bugs and giving feedback

Use the issue forms for bug reports, feature ideas and playtest feedback. Include reproduction steps, browser version and operating system. Remove private details, invite links and room codes.
