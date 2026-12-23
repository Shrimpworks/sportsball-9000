# Sportsball 9000

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node versions](https://img.shields.io/badge/node-22%20%7C%2024%20%7C%2026%2B-339933.svg)](package.json)

*Short matches, long grudges.*

A quick, scrappy browser arcade sport. Two teams of five, one ball, two goals and a 90-second clock: grab the ball, pass, shoot, and knock the ball loose from whoever has it. Play the computer at five difficulty levels, watch two AI teams go at it, or play a friend online with a room code. Yes, the name is a joke. The game takes itself only slightly more seriously.

<p align="center">
  <img src="docs/images/match-1280x720.png" width="640" alt="A match in progress: the blue Tidewater Comets against the red Ember Forge on a dark court seen from above, with the score and clock at the top and the key legend at the bottom.">
</p>

## Play

Follow [Development](#development) to start the game locally. Use a desktop keyboard and a Chromium browser.


<p align="center">
  <img src="docs/images/landing-1280x720.png" width="480" alt="The start screen: the Sportsball 9000 title, an opponent level picker from Rookie to Legend, and the Start Match, Watch AI vs AI and Play Online buttons.">
</p>

## Where it comes from

Sportsball 9000 is an independent, fan-made arcade sport **inspired by Crunchball 3000**, the 2009 Flash game by Ben Olding (which in turn credits *Speedball 2: Brutal Deluxe* by The Bitmap Brothers). If you played Crunchball, the core loop will feel familiar on purpose: short matches, contested possession, one key to pass or switch. It is a game in the same style, built from scratch.

We wrote the game logic, designed the teams and drew the court, athletes and HUD with simple shapes. No code, art, sound, music or text from Crunchball or any other game is used.

> **Not affiliated.** Sportsball 9000 is an independent project. It is not affiliated with, authorized by or endorsed by the creators or rights holders of Crunchball 3000 or Speedball 2. All trademarks belong to their respective owners.

## How to play

Score more goals than the other side before the clock runs out. You attack to the right.

| Keys | Action |
| --- | --- |
| `W` `A` `S` `D` or arrows | move and aim |
| `Shift` | tap to toggle sprint, hold to sprint (sprinting drains stamina) |
| `Space` | pass with the ball, switch player without it |
| `J` | shoot with the ball, check (tackle) without it |
| `K` | pass |
| `L` | switch player |
| `Esc` or `P` | pause (solo only) |

When your keeper catches the ball, you control the keeper for a few seconds: aim, then pass or clear. The in-game **How to play** button has a few more tips.

## Features

- **Solo vs the computer.** Pick an opponent level: Rookie, Amateur (the default), Pro, All-Star or Legend. Rookie is gentle; Legend is not.
- **Watch AI vs AI.** Spectate a full match between two computer teams at 1x, 2x, 4x or 8x speed.
- **Play online (2 players).** One player hosts a room and shares the room code or invite link (`?join=CODE`); the other joins. Each of you runs one team (one controlled athlete at a time, switching as usual) alongside AI teammates whose level the host picks. No pause online, and a rematch swaps sides. There is no matchmaking: you play with someone you invite.
- **Same match on every engine.** The simulation is deterministic, so online play uses rollback netcode: each browser runs the full match and corrects itself when the other player's input arrives.
- **Match audio.** Web Audio generates music and effects. Three [CC0 crowd recordings](THIRD_PARTY_NOTICES.md#audio-assets) provide the stadium ambience, cheers and groans.

## Browser and device support

- **Desktop or laptop only.** The game needs a keyboard and a reasonably large screen. Phones and tablets get a short "not playable on this device yet" page instead (an invite link still shows its room code so you can open it on a computer).
- **Supported: Chromium browsers (Chrome and Edge)**, for solo, spectate and online play.
- **Safari and Firefox: not yet official.** The whole game, including online play between two different browsers, passes our automated tests in Playwright's WebKit (Safari's engine) and Firefox builds, but those are not the real browsers, and nobody has signed off a manual pass on real Safari or Firefox yet. They will probably work; tell us if they do not. Details, dates and the manual checklist: [browser support](docs/browser-support.md).

## Development

Use npm and Node.js `^22.22.2 || ^24.15.0 || >=26.0.0` (see [package.json](package.json)). CI uses the latest Node 22 patch. From the repository root, run the following commands for solo play.

```sh
npm ci                 # install locked dependencies
npm run dev            # local dev server (Vite)
```

For online play, follow the [local relay setup](server/README.md#run-it-locally). Stop Vite or open another terminal for checks.

```sh
npm test               # unit tests (Vitest)
npm run typecheck      # tsc --noEmit
npm run build          # static build into dist/
npm run preview        # serve the static build
npm run check:links    # relative links in the Markdown docs
npm run sim -- --quick # headless AI-vs-AI batch; see scripts/sim.ts for --gates, --novice and more
```

CI (`.github/workflows/ci.yml`) runs typecheck, unit tests, build, the docs link check and the relay checks on every pull request and on pushes to `main`. Run them locally before opening a PR. The heavier simulation gates (`npm run sim -- --gates`, about a minute) are not part of CI.

### End-to-end tests

A Playwright suite in `e2e/` drives the real app: solo play, spectate, the device gate, the legend layout at several window sizes, and online play between two browser contexts against a local relay. A separate `determinism` project replays seeded matches and a recorded two-player input log in Node, Chromium, WebKit and Firefox and requires identical state hashes. The same specs also run in WebKit and Firefox, plus an `online-engines` project that plays two-player matches across engine pairs (Chromium, WebKit and Firefox, same and mixed); those are non-blocking in CI (see [browser support](docs/browser-support.md)).

The suite runs on pushes to `main` and by manual dispatch of the `E2E` workflow, not on pull requests. To run it locally (first time: `npm ci --prefix server` and `npx playwright install chromium`; the determinism and cross-browser projects also need `webkit firefox`):

```sh
npm run e2e               # builds with a local relay URL, starts preview, dev server and wrangler dev --local, runs chromium
npm run e2e:browsers      # the same specs in webkit and firefox, plus online play across engine pairs
npm run e2e:determinism   # golden replay across engines; needs no servers
npm run e2e:ui            # same as e2e, in Playwright's interactive UI
```

On failure, open a trace with `npx playwright show-trace test-results/<test>/trace.zip` or the report with `npx playwright show-report`. QA can bypass the device gate with `?device=ignore`.

## How it works

- **Deterministic simulation.** `src/game/match.ts` is the single source of truth and advances on fixed 60 Hz ticks from intents only. The AI (`src/game/ai.ts`) emits intents like a player would; the view (`src/ui/`, Phaser 4) only reads state. Same seed and inputs give the same match on every engine.
- **Rollback netcode.** Online, each browser runs the full simulation, predicts the remote player's input, and rewinds and replays when the real input arrives (`src/net/`). See the [networking guide](docs/net-golden.md).
- **Cloudflare relay.** One Cloudflare Worker serves the static site and a small WebSocket relay; each room is a Durable Object that forwards inputs between the two players and does not run the game (`server/`).

Stack: TypeScript, Vite, Vitest, Phaser 4, Playwright (dev only), Cloudflare Workers. The [client lockfile](package-lock.json) and [relay lockfile](server/package-lock.json) record the installed versions.

### Project layout

| Path | What lives there |
| --- | --- |
| `src/game/` | The simulation: match rules and state (`match.ts`), tuning (`config.ts`), the AI (`ai.ts`), seeded randomness |
| `src/ui/` | Phaser court, HUD and HTML screens (landing, pause, result, lobby, How to play, device gate) |
| `src/audio/`, `public/audio/` | Music, sound effects, recording credits and crowd MP3s |
| `src/net/` | Rollback netcode, the wire protocol, transports and the golden replay fixture |
| `src/online/` | The online app: lobby, room session and the mirrored view for the away player |
| `src/sim/` | Headless match runner, reports and balance gates used by `npm run sim` |
| `src/dev/` | Dev-only pages and diagnostics, never in the production build |
| `src/main.ts`, `src/session.ts`, `src/input.ts` | App entry, the fixed-tick driver and keyboard input |
| `server/` | Cloudflare Worker: static site, WebSocket relay, rate limits ([server/README.md](server/README.md)) |
| `e2e/` | Playwright end-to-end and cross-engine determinism tests |
| `scripts/` | CLI tools: the `sim` batch runner, third-party notices, link check, simulation analysis |
| `analysis/mp/` | Simulation regression fixtures |
| `docs/` | Developer guides, screenshots and audio credits; start at the [docs index](docs/README.md) |
| `index.html` | The game page |
| `fixture.html`, `online.html` | Dev-only pages served by `npm run dev`: a static court fixture and the online prototype with network diagnostics. Not part of the production build. |

## Contributing

Bug reports, playtest notes and small focused pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first: it covers setup, the determinism rules for the simulation, PR conventions and the no-copying rule. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md). Report security problems privately as described in [SECURITY.md](SECURITY.md), never in a public issue.


## License

The code is released under the [MIT License](LICENSE), copyright (c) 2026 Shrimpworks.

The MIT License covers the code only. The name "Sportsball 9000" and any logo or other branding are not licensed for reuse: if you build something from this code, please give it its own name and look. The credit and non-affiliation notice above still apply: Sportsball 9000 is inspired by Crunchball 3000 and is not affiliated with or endorsed by its creators or rights holders.

For documentation and screenshots, check with the maintainers before reuse where no separate terms are stated. The [Code of Conduct](CODE_OF_CONDUCT.md#attribution) credits its upstream sources.

Sound effects and music are generated by our own code; the three crowd recordings are CC0 from Freesound contributors (ShangusBurger, habbis92), credited in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and [docs/audio.md](docs/audio.md). Third-party packages keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Every build also writes the full license texts of the packages in the game bundle to `dist/THIRD_PARTY_NOTICES.txt` (generated from `package-lock.json` by [scripts/third-party-notices.mjs](scripts/third-party-notices.mjs)), so the deployed site serves them at `/THIRD_PARTY_NOTICES.txt`. The build fails if a shipped package has an unknown or non-permissive license.
