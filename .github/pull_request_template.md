## Summary

<!-- What changed and why, in a few lines. Link the issue: "Closes #123". -->

## Test plan

<!-- Tick what you ran; delete what does not apply. -->

- [ ] `npm test`
- [ ] `npm run typecheck`
- [ ] `npm run build`
- [ ] `npm run check:links` (docs changes)
- [ ] `npm run e2e` (UI, input or online changes; not run in PR CI)
- [ ] `npm run sim -- --gates` (simulation or AI changes)
- [ ] Played it in the browser (`npm run dev` or `npm run preview`)

## Screenshots

<!-- Only for changes a player can see: 2 to 4 images at 1280x720, before (main) and after (this branch).
     Delete this section otherwise. See docs/pr-screenshots.md. -->

## Determinism

<!-- For changes under src/game/, src/net/ or src/sim/. Delete otherwise. -->

- [ ] No new `Math.sin/cos/tan/atan2/hypot/pow/exp/log/cbrt`, `**`, `Math.random` or clocks in simulation code
- [ ] Golden hashes in `src/game/ai.test.ts` unchanged, or re-recorded on purpose (say why above)

## Checklist

- [ ] One focused change; title follows Conventional Commits (`feat(ui): ...`, `fix(sim): ...`, `docs: ...`)
- [ ] All code, text and assets are our own (nothing copied from other games)
- [ ] Docs updated if behaviour, controls or commands changed
