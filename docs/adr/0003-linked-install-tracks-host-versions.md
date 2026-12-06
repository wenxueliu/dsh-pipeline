# A linked development install tracks the host's package versions

During development the plugin is installed into a profile with `link:`, so Node resolves its imports from the checkout. Its `@deepseek-ai/*` packages therefore come from the plugin's own `node_modules`, not from the profile: the profile sets `autoInstallPeers: false` and never installs the plugin's peer dependencies. The plugin pins those development copies to the running dsh release (currently `0.2.2-rc.5`) so the checkout runs against the same code the host is running, and accepts duplicate module instances because Cordis addresses its protocol through `Symbol.for` symbols rather than class or module identity. Upgrading the host means bumping those pins with it.

**Consequences**

- `pnpm` still warns that a linked package does not resolve its peer dependencies. That warning is expected for this install shape and is not a version mismatch.
- The checkout's copies are what the plugin loads even on a host at a different version; peer ranges alone cannot prevent skew.
- A published or `file:`-installed package would need a different answer — profile-provided or bundled copies — because the checkout's `node_modules` would no longer exist at runtime.
