import { defineConfig } from 'vitest/config'

/**
 * Render tests import the browser half, which imports the shipped UI primitives
 * package; that package imports its own CSS modules. Node's ESM loader rejects
 * `.css`, so the test config stubs every stylesheet — the tests assert structure
 * and copy, never styling.
 */
export default defineConfig({
  plugins: [
    {
      name: 'stub-css',
      enforce: 'pre',
      resolveId(id) {
        if (/\.css$/u.test(id)) return `\0stub-css:${id}`
        return null
      },
      load(id) {
        if (!id.startsWith('\0stub-css:')) return null
        // A default export covers `import styles from './x.css'`; the named
        // shape covers CSS-module class lookups.
        return 'export default new Proxy({}, { get: (_target, key) => typeof key === "string" ? key : undefined })'
      },
    },
  ],
  test: {
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    environment: 'node',
  },
})
