# Notes for coding agents

## Sharing the local app

Use this when asked to share, expose or "tunnel" the app so someone else can open it. Setup and caveats are in the README under "Share your local app".

- Start: `pnpm share` (login required). This is the default; use it unless asked otherwise.
- "Send them a link" / no login: `pnpm share --link --for 30m`, then give the user the printed link.
- `--open` removes all protection. Only use it when the user asks for exactly that, and keep `--for` short.
- Stop: `pnpm unshare`. Do this when the user is done, and check with `pnpm share:status`.
- `pnpm share` refuses to start if its port is busy. Don't work around that by changing the port to a running dev server: `pnpm dev` has a passwordless admin login.
- Never print or commit `CF_API_TOKEN`, `CF_TUNNEL_TOKEN` or `CF_LINK_SECRET`.
- If setup is missing, ask the user for the values; don't create a Cloudflare token or run `pnpm share:init` without being asked.
