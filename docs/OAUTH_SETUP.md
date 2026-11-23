# GitHub OAuth setup (sign in with GitHub)

Eva accounts are created through GitHub OAuth. The desktop app never holds the OAuth client secret.

## 1. Create an OAuth App

GitHub → Settings → Developer settings → OAuth Apps → **New OAuth App**.

| Field | Value |
| --- | --- |
| Application name | `Eva` |
| Homepage URL | your project URL |
| Authorization callback URL | `${EVA_PUBLIC_URL}/v1/auth/github/callback` |

Then set:

```bash
GITHUB_OAUTH_CLIENT_ID=...
GITHUB_OAUTH_CLIENT_SECRET=...
EVA_PUBLIC_URL=https://your-eva-api.example
EVA_DESKTOP_REDIRECT=eva://auth/callback
```

The callback goes to the **API**, not to `localhost`. The API validates the callback, creates the session, then hands a one-time code to the desktop through the `eva://` deep link. This keeps the client secret server-side and avoids embedding an OAuth secret in the app.

## 2. Flow

```
Desktop                     API                          GitHub
  |  auth.begin               |                              |
  |-------------------------->| save state + PKCE challenge  |
  |  authorize URL            |                              |
  |--------------------------------------------------------->|
  |                           |<---- callback (?code&state)  |
  |                           | exchange code (client secret)|
  |                           | upsert user, issue one-time  |
  |<-- eva://auth/callback?code=…&state=… ------------------|
  |  auth.complete            |                              |
  |-------------------------->| verify PKCE, consume code,   |
  |<-- session + refresh -----| register device, issue tokens|
```

Properties:

- Authorization Code with **PKCE S256**; the verifier never leaves the runtime and the keyring.
- `state` is random (≥16 chars), stored server-side with a short TTL and required again at exchange.
- The desktop code is single-use, hashed at rest, and expires quickly.
- Access tokens are short-lived; refresh tokens rotate on every refresh and are revoked on logout.
- Refresh credentials live in the Linux keyring under service `eva-desktop`, key `auth.refresh`.
- A cloud outage does not invalidate a cached local session or block local coding.

## 3. Deep link registration on Linux

Tauri registers the `eva://` scheme through the bundled desktop file. In a packaged build this happens at install time. The shell includes `tauri-plugin-single-instance` (with its `deep-link` feature): Linux launches a second process for `eva://`, and that process forwards the URL to the running window instead of opening a duplicate app.

`EVA_DESKTOP_REDIRECT` must match on both sides: the API validates the `redirect_uri` sent by the runtime's `auth.begin`, and the runtime reads the value from its environment (default `eva://auth/callback`). A self-hosted API with a different redirect needs the same value set for the runtime. Chrome shows an “Open Eva?” prompt the first time; accepting it launches the packaged handler.

Login does not depend on the keyring. If no keyring daemon is available, Eva completes the session, warns that the refresh token could not be saved, and requires a new login after restart.

For development, the first `bun run desktop:tauri:dev` may need the scheme registered manually:

```bash
# Write a desktop entry that points eva:// at the dev binary (path from `which eva` or the bundle)
# then:
update-desktop-database ~/.local/share/applications
xdg-open 'eva://auth/callback?code=test&state=test'
```

Registration depends on the desktop environment; GNOME and KDE both support `xdg-open` scheme handling. Verify with `xdg-mime query default x-scheme-handler/eva`. If no handler appears, set it:

```bash
xdg-mime default eva.desktop x-scheme-handler/eva
```

## 4. Test without GitHub

The API tests use a fake GitHub service, so the whole flow (state validation, PKCE verification, single-use code, refresh rotation, logout) is covered without network access. For a live test you must supply real OAuth credentials; the server refuses to start without them, by design.

## 5. Logout and revocation

`POST /v1/auth/logout` revokes the current session. The desktop also deletes the refresh token from the keyring. Revoking the OAuth App authorization in GitHub invalidates future logins but does not touch local data or local coding.
