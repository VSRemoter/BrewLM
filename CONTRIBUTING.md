# Contributing to BrewLM

Bug reports, ideas and pull requests are welcome. For anything large, open an issue first so we can agree on the approach before you write it.

## Code contributions need an agreement

Before we can merge code from someone new, we'll ask them to accept a short contributor agreement. You'd keep the copyright to your work and let the project use it under the AGPL and other licenses. We're still finalizing it, so pull requests may have to wait until it's ready. Bug reports and ideas don't need one.

## Before you open a pull request

- Run `npm run build` and `npm test`. For Rust changes, run `cargo test` in `src-tauri/`; for the sync server, `npm test` in `sync-server/`.
- If you change dependencies, run `npm run notices` and commit the result. New dependencies need a license that works with the AGPL-3.0 (MIT, BSD, ISC, Apache-2.0, MPL-2.0 and GPL-3.0 do).
- Only send code you wrote, or code whose license allows it. Say so in the pull request if any of it came from somewhere else.
