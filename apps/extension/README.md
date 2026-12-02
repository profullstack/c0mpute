# c0mpute browser extension

The c0mpute network in your browser's side panel (click the toolbar icon), for TronBrowser and any Chromium
browser. Two modes:

- **user**: ask models on the c0mpute network, see your remote browser sessions
  (open them in c0mpute.com/browse) and your earnings.
- **operator**: your node fleet. Online/offline, version, jobs and earnings per
  node; pause, resume, update or restart the nodes you tick (signed, run on each
  node's next poll); fleet earnings.

## Sign in

- **Sign in with c0mpute** or **Sign in with CoinPay**: OAuth 2.1 (CoinPay starts at coinpayportal.com and comes back to c0mpute consent). The extension registers itself
  (dynamic client registration), then runs the authorization code flow with PKCE
  S256 through `chrome.identity`. You sign in at c0mpute.com (CoinPay, passkey or
  password). The key it gets is scoped to the c0mpute MCP endpoint and nothing else.
- **Sign in with a CLI code**: the same device login as `c0mpute chat login`.
  Approve a short code at c0mpute.com/cli/approve; you get a full API key. Use it
  where `chrome.identity` is missing.

Everything runs as tool calls on `https://c0mpute.com/api/mcp` (the same tools
Claude, ChatGPT and the CLI use): `whoami`, `chat`, `list_models`,
`list_rentals`, `my_earnings`, `fleet_list`, `fleet_action`, `fleet_earnings`.

## Install

- TronBrowser store: https://tronbrowser.dev/store/ (c0mpute).
- Or unpacked: download `c0mpute-extension.zip` from the latest `extension-v*`
  release, unzip, open `chrome://extensions`, turn on Developer mode, "Load
  unpacked".

## Develop

```sh
cd apps/extension
bun test             # helpers: PKCE, redirect checks, MCP parsing
bash scripts/pack.sh # dist/c0mpute-extension.zip
```

Release: bump `version` in manifest.json, tag `extension-vX.Y.Z`; the
`extension` workflow attaches the zip to that release.
