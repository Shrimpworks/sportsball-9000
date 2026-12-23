// Compile-time DEV MODE flag (vite.config.ts `define`): true in `npm run dev` and VITE_DEV_MODE=1 builds (staging),
// the literal `false` in production builds, so `if (__DEV_MODE__)` code is removed from them. See docs/dev-mode.md.
declare const __DEV_MODE__: boolean;
