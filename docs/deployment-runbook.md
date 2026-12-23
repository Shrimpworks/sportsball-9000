# Worker operations

The [release workflow](../.github/workflows/deploy.yml) publishes the site and relay together. The [local configuration](../server/wrangler.jsonc) is for loopback development only. The [release configuration](../server/wrangler.release.json) disables workers.dev and preview URLs, routes only WebSocket, health and debug requests through the Worker, and retains the ASSETS, ROOM and GATE bindings and v1 SQLite migration. Only staging builds enable the developer menu. Staging diagnostics additionally require an independently provisioned Worker secret named `DEBUG_TOKEN`. Production disables diagnostics.

## Owner setup

Leave all flags unset until the following controls are in place. The workflows do not configure GitHub, create environments intentionally, provision accounts, manage Worker secrets or change infrastructure.

1. Protect `main` against direct pushes, deletion and force pushes. Require independent review of release code, workflows and dependency changes, passing CI, CodeQL and both OpenTofu validation jobs. Restrict release creation and tag changes to maintainers. Require read-only default Actions permissions, disable write tokens and secrets on fork PRs, and use GitHub-hosted runners.
2. Pre-create GitHub environments named `staging`, `production` and, for monitoring, `monitoring`. For each, select **Selected branches and tags**, allow the **branch** `main` only and no tags. Require independent reviewers for both deployments, prevent self-review and disallow admin bypass. Inspect the dispatch SHA and workflow diff before approval. A modified workflow on another branch can remove in-file guards. Environment restrictions are essential.
3. In each deployment environment set these **environment secrets**. Keep them out of repository and organization secrets, variables, artifacts and public logs. Remove any same-name fallback secrets before enabling. Use individual short-lived credentials scoped to the intended account and service where possible. Treat account-wide Worker edit access as capable of reaching both environments. Keep approval gates on staging too.
   - `APP_NAME` is the exact existing production Worker base name, 3–41 lowercase letters or digits starting with a letter. Staging adds `-staging`.
   - `ZONE_NAME` is the lowercase DNS zone without scheme, slash or trailing dot. Confirm the custom domain for each service is its Worker name followed by a dot and this zone.
   - `CLOUDFLARE_ACCOUNT_ID` identifies the existing account. `CLOUDFLARE_API_TOKEN` needs Worker script read and edit for existing deployments and assets. Keep DNS, state storage, account administration and infrastructure credentials out of Actions.
4. Give `monitoring` only `APP_NAME` and `ZONE_NAME`. Scheduled checks need unattended access to these two values. Never give this environment a deployment token.
5. Repository **variables** are separate switches. Set `DEPLOY_ENABLED=true` for staging and additionally `PRODUCTION_ENABLED=true` for production. Set `SMOKE_ENABLED=true` to enable staging monitoring and optionally `SMOKE_PRODUCTION=true` to include production. Disable each by unsetting it. Do not enable a switch until its target is ready.

## State handoff

[OpenTofu](../infra/tofu) owns the custom domain only. The staging and prod roots each look up the zone and retain the address `module.custom_domain.cloudflare_workers_custom_domain.app`. Wrangler owns Worker code, assets and Durable Objects. Keep DNS, Worker and Durable Object identities unchanged.

- Freeze competing writers and pending releases. Record the known-good Worker versions and build SHAs, domain mappings, provider version and lockfile, state lineage and serial in a restricted owner record. Verify a recoverable encrypted backup and independent access to the existing keys before any handoff.
- Keep the existing storage endpoint, bucket, **full object key**, workspace, lockfile and encryption inputs for each root. Never infer them from a checkout or copy staging values into prod. Use a separate least-privilege storage identity with object and lock access, scoped Cloudflare infrastructure credentials, and a private operator machine. Never put these into CI.
- With the correct existing PBKDF2 metadata alias in `STATE_METADATA_ALIAS`, run `infra/tofu/prepare.sh staging` or `infra/tofu/prepare.sh prod`. The returned directory is the working root. OpenTofu requires a literal alias. The script renders the backend and encryption template in a fresh private directory and copies only the module, root configuration and lockfile. Unprepared roots lack a required account variable declaration. Never initialize a source directory for live use.
- Supply the unchanged passphrase as `TF_VAR_state_encryption_passphrase` from secure storage, the account as `TF_VAR_cloudflare_account_id` and matching `TF_VAR_app_name` and `TF_VAR_zone_name`. Use the root's `backend.hcl.example` as a shape only. Supply the exact existing endpoint, bucket and key via a protected backend file. Keep credentials outside that file. PBKDF2 parameters, AES-GCM enforcement for state and plans, and S3 locking must remain intact. Never use the validation inputs with real storage.
- A separate authorized owner procedure must verify the existing state, exact resource address and identity and a no-change result before transferring write responsibility. Stop on a missing object, unexpected workspace, decryption failure, lock contention, different lineage, replacement or any proposed change. Do not migrate, initialize empty state, import, unlock, rename, rotate keys or recreate resources as a shortcut. Retain the previous control path until acceptance. Destroy temporary working copies securely after use.

## Cutover and rollback

1. Finish the owner checks, suspend other deployment paths, and ensure there is one writer. Run **Deploy** manually on protected `main` with `staging`. The callable [CI gate](../.github/workflows/ci.yml) checks the dispatch commit without secrets. After approval the job verifies that commit is still the main tip, validates the target, checks for existing Worker deployment history and publishes with the full commit as `BUILD_SHA`. If main advanced, dispatch again.
2. Confirm the staging build, presence of the developer menu, debug access restrictions and a two-player match. Check static assets and notices. Keep room codes, logs, hostnames, diagnostic tokens and usage data private.
3. For production publish a stable release tag at the **same tested main tip**. Use letters, digits, dots, underscores and hyphens starting with a letter or digit. Publishing alone cannot deploy. Dispatch **Deploy** on `main`, select `production`, enter that release tag and type `deploy production`. Review the exact commit and approve independently. Confirm the developer menu and debug routes are unavailable, static assets load and two-player play works.
4. Post-deploy [smoke](../scripts/smoke.mjs) retries propagation up to 12 times, requiring HTTP 200, correct environment and exact SHA, sane health fields and an HTML home page. Redirects fail. **A failed run may already have published.** Freeze further dispatches, cancel queued runs and inspect actual deployed versions privately.
5. For a regression, have the owner restore the last known-good compatible Worker version with its assets using Cloudflare's version rollback controls. Verify the expected previous SHA, environment, home page and online play again. Never reverse SQLite migrations or restore state just to roll back code. If bindings, secrets or migrations are incompatible, stop and ship a reviewed forward fix. For a durable rollback revert through a PR, retest staging and issue a new release on main. For a handoff failure, disable the new path, confirm no active writers, and return control to the previous owner with unchanged backend and state.

## Monitoring and local checks

[Relay health](../.github/workflows/smoke.yml) runs manually or every three hours when enabled. It retries three times, checks the environment, build shape, home page and counts, and fails on busy or at least 70% daily capacity. Monitor failures and recovery through Actions notifications or a private incident channel. Check notification routing and missing runs independently. The public result is pass/fail. There is no issue creation, deduplication, automatic closure, raw response publication or live match generation. Check capacity privately before raising limits. Distinguish a busy relay from an unavailable Gate, wrong build or broken assets.

After the two locked installs in [local setup](../server/README.md), use these checks without deployment credentials.

```sh
npm run typecheck
npm run typecheck --prefix server
npm test
npm run test:ops  # Ubuntu CI shell checks require Bash and jq
npm run check:links
export WRANGLER_SEND_METRICS=false
npm run build
npm run check:production --prefix server
VITE_DEV_MODE=1 npm run build
npm run check:staging --prefix server
actionlint
```

For an optional local rollback match, run the local relay in a separate terminal, then `npm run smoke:relay -- --rtt 80 --jitter 10 --rooms 1`. It uses loopback only, waits for both clients to receive relay confirmation and checks both final simulation hashes. Stop the local relay afterwards.

Use OpenTofu 1.12.5 and the committed provider locks. The [validation workflow](../.github/workflows/tofu-validate.yml) uses synthetic values, no secrets and no backend. For fully offline checks configure a local provider mirror first. Run in a clean shell with no real credentials.

```sh
export STATE_METADATA_ALIAS=validation-only
export TF_VAR_state_encryption_passphrase=validation-only-never-use-with-a-backend
tofu fmt -check -recursive infra/tofu
for target in staging prod; do
  root=$(infra/tofu/prepare.sh "$target") || exit 1
  tofu -chdir="$root" fmt -check || exit 1
  tofu -chdir="$root" init -backend=false -input=false -lockfile=readonly || exit 1
  tofu -chdir="$root" validate || exit 1
done
```

These checks do not prove backend access, permissions, DNS routing, asset propagation or rollback readiness. Keep live verification separate.
