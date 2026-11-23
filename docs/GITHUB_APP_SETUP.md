# Eva GitHub App setup

Eva uses **two** GitHub integrations:

1. **GitHub OAuth App** — identity only ("Sign in with GitHub"). See [OAUTH_SETUP.md](OAUTH_SETUP.md).
2. **Eva GitHub App** — repository access through short-lived installation tokens.

This document covers the GitHub App. The App private key exists only on the account server; never in the desktop app, the repo, or the database.

## 1. Create the App

GitHub → Settings → Developer settings → GitHub Apps → **New GitHub App**.

| Field | Value |
| --- | --- |
| Name | `Eva` (must be globally unique; the slug becomes `GITHUB_APP_SLUG`) |
| Homepage URL | your project or `EVA_PUBLIC_URL` |
| Setup URL | `${EVA_PUBLIC_URL}/v1/github/setup` |
| Redirect on update | enabled (recommended) |
| Webhook URL | `${EVA_PUBLIC_URL}/v1/github/webhooks` |
| Webhook secret | a long random value → `GITHUB_WEBHOOK_SECRET` |
| Where can it be installed | any account |

## 2. Permissions

Start with the minimum the implemented features need:

| Permission | Access | Used for |
| --- | --- | --- |
| Repository metadata | Read | list repositories, branches, default branch |
| Contents | Read & write | read files, create branches/commits through the API |
| Pull requests | Read & write | create and inspect PRs |
| Checks | Read | CI/check results on a PR |
| Issues | Read & write (optional) | only if issue workflows are enabled |

Subscribe to events: **Pull request**, **Check suite**, **Installation**, **Installation repositories**.

Eva does not request organization administration, actions, secrets or packages.

## 3. Private key

Generate a private key on the App page and store it outside the repository, e.g. `~/.config/eva/github-app.pem` with mode `600`.

Configure exactly one of:

```bash
GITHUB_APP_PRIVATE_KEY="$(cat ~/.config/eva/github-app.pem)"
# or
GITHUB_APP_PRIVATE_KEY_PATH=/home/you/.config/eva/github-app.pem
```

`GITHUB_APP_PRIVATE_KEY_PATH` is read at server startup only. Never commit the PEM; `.gitignore` excludes `*.pem`.

Also set `GITHUB_APP_ID` (numeric App ID) and `GITHUB_APP_SLUG` (from the App's public URL).

## 4. Install and connect

1. Start the API and desktop app; sign in with GitHub.
2. In Eva, **GitHub → Install Eva GitHub App**. The API creates a one-time state and redirects to the App installation page.
3. Choose repositories, confirm. GitHub redirects to `/v1/github/setup?installation_id=…&state=…`.
4. The API verifies the state, binds the installation to your Eva account and redirects to `eva://github/connected`.
5. Eva lists repositories visible to that installation.

Every remote operation checks that the installation belongs to the authenticated account before using it.

## 5. Verify

```bash
curl -s http://localhost:8787/healthz
curl -s -H "Authorization: Bearer $EVA_TOKEN" http://localhost:8787/v1/me
curl -s -H "Authorization: Bearer $EVA_TOKEN" http://localhost:8787/v1/github/repositories
```

A `403` from `/v1/github/repositories` means the App is not installed for that account; re-run the install flow.

## Rotating the key

Generate a new key, replace the file, restart the API, then delete the old key on GitHub. Installation tokens are cached in memory only and expire automatically.
