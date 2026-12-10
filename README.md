# AgentRouter Magpie bridge — P1/P2/P4 development

This workspace contains the P1 account-discovery core, versioned auth records, P2 Magpie Provider/Auth adapter, and the opt-in P4 fresh-login check-in hook. The isolated Magpie CLI previously loaded the direct entry and registered `agentrouter-bridge`, but the multi-account fixture launch stopped at `magpie: pipe: Access is denied.` before account login or model requests; actual host model filtering and A→B failover remain unverified. The adapter maps validated remaining `quota` to `windows[].balance` and preserves zero. The check-in hook uses separately stored username/password, one fresh login, strict account identity and `checked_in` evidence; real Magpie scheduling and real-account validation remain pending. All 141 offline fixtures pass.

## Current design

- Sites are selected explicitly: `air` = `https://ps.air-outer.com`; `org` = `https://agentrouter.org`.
- `GET /api/user/self` confirms the configured user and reads the group; `GET /api/user/models` is the account model list.
- Public `GET /api/pricing` only enriches metadata for models already present in that account's list. It never expands or replaces the account list.
- Site access tokens/cookies and model API keys have different purposes. The site client receives only site auth; model-key permissions stay `unknown` until separately verified.
- Magpie remains responsible for per-account model filtering, ordering/rotation, check-in scheduling, and pre-response failover.
- Daily check-in is an explicit second auth method: its credentials are separate from the model key and site token/cookie; authorization itself makes no login request. When Magpie invokes auth.checkin, the plugin performs one fresh POST /api/user/login. Only a success envelope, matching ID, and boolean checked_in can yield claimed/done; an explicit ID mismatch fails even with 2FA, while a missing-ID 2FA challenge maps only to captcha. A check-in 401 prompts updating separate login credentials without expiring site/model auth.

## Development installation

Keep the checkout together: the plugin entry imports its sibling modules. The direct file entry has been discovered by Magpie 0.1.6067:

```sh
magpie plugin add "E:/DSH Desktop WorkSpace/Magpie 网关/magpie-plugin.mjs"
magpie plugin login agentrouter-bridge
```

Choose the standard auth method for site, user ID, site token/cookie, and model API key. To enable daily check-in, explicitly choose the separate check-in method and enter that account's AgentRouter login username/password in Magpie's local auth prompt. The prompt only stores credentials; the fresh login happens later when Magpie schedules auth.checkin. Keep all real credentials out of command arguments, fixtures, repository files, and chat.

The package root exposes the default plugin, retains discovery helpers as named exports, and declares `./server` for plugin loaders. `npm pack --dry-run` succeeds, and the generated tarball installs into an isolated npm prefix with its `agentrouter-bridge` entry exports intact. Actual Magpie-host installation remains pending the host test gate. The package is private and has not been published. Its explicit file list excludes tests, research, downloaded tools, and isolated account state.

## Local checks

Requires Node.js >= 20.18.1. The offline suites use synthetic fixtures and mocked fetch; they make no requests to AgentRouter. Run all current suites with:

```sh
npm test
```

The package script runs five suites directly because this runner blocks Node test-worker subprocesses: site-client (24), account-models (23), auth-record (42), checkin-evidence (7), and magpie-plugin (45). Current result: 141/141 synthetic fixtures pass. The alternate test:workers script is available on runners that permit worker subprocesses.

## Roadmap

See [DESIGN.md](./DESIGN.md), [CONTRACT.md](./CONTRACT.md), [ROADMAP.md](./ROADMAP.md), and [INTEGRATION.md](./INTEGRATION.md). P2 adapts the core to a pinned Magpie host API; P3 begins only after user-provided test accounts are entered locally. No real credentials belong in repository files, fixtures, or chat.
