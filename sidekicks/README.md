# sidekicks

`build-wasm-package.mjs` builds `@bruits/satteri-wasm32-wasi` from this tree, with the license notices of everything compiled into its module. From the repository root, run `pnpm install --frozen-lockfile`, then `node sidekicks/build-wasm-package.mjs <output folder>`; the packed tarball lands in that folder.
