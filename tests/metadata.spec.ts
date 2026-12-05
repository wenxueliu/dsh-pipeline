import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const locales = join(root, 'locale')
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'))

const metaOf = (path: string): { title?: unknown; description?: unknown; detail?: unknown } => {
  const parsed = readJson(path) as { meta?: unknown }
  expect(parsed.meta).toBeTypeOf('object')
  return parsed.meta as { title?: unknown; description?: unknown; detail?: unknown }
}

describe('bundle display metadata', () => {
  it('titles and describes both rows in English and Chinese', () => {
    for (const file of ['en.json', 'zh.json']) {
      for (const dir of [locales, join(locales, 'tools')]) {
        const path = join(dir, file)
        expect(existsSync(path), `${path} must exist`).toBe(true)
        const meta = metaOf(path)
        expect(typeof meta.title).toBe('string')
        expect(typeof meta.description).toBe('string')
        expect(String(meta.title).trim()).not.toBe('')
        expect(String(meta.description).trim()).not.toBe('')
      }
    }
  })

  it('names a detail document that exists beside its image', () => {
    for (const file of ['en.json', 'zh.json']) {
      const meta = metaOf(join(locales, file))
      expect(typeof meta.detail).toBe('string')
      const detail = String(meta.detail)
      expect(detail).toMatch(/\.md$/u)
      const document = join(root, detail)
      expect(existsSync(document), `${document} must exist`).toBe(true)
      const image = /!\[[^\]]*\]\(([^)]+)\)/u.exec(readFileSync(document, 'utf8'))?.[1]
      expect(image).toBeTypeOf('string')
      expect(existsSync(join(dirname(document), String(image))), `${detail} must reference an existing image`).toBe(true)
    }
  })

  it('ships every locale, document, and icon in the exports map', () => {
    const manifest = readJson(join(root, 'package.json')) as { exports: Record<string, string>; files: string[] }
    expect(manifest.exports['./locale/*.json']).toBe('./locale/*.json')
    expect(manifest.exports['./tools/locale/*.json']).toBe('./locale/tools/*.json')
    expect(manifest.exports['./icon']).toBeTypeOf('string')
    expect(existsSync(join(root, manifest.exports['./icon'] as string))).toBe(true)
    expect(manifest.exports['./tools/icon']).toBeTypeOf('string')
    expect(existsSync(join(root, manifest.exports['./tools/icon'] as string))).toBe(true)
    for (const entry of ['docs', 'locale/*.json', 'locale/tools/*.json', 'icon.svg']) expect(manifest.files).toContain(entry)
    const docs = readdirSync(join(root, 'docs'))
    expect(docs).toEqual(expect.arrayContaining(['DETAIL.md', 'DETAIL.zh.md', 'preview.svg']))
  })
})
