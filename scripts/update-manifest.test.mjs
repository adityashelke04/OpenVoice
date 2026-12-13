// node --test scripts/update-manifest.test.mjs

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('update-manifest.mjs', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'ota-manifest-'))
after(() => rmSync(dir, { recursive: true, force: true }))

const installer = join(dir, 'OpenVoice_1.3.3_x64-setup.exe')
const out = join(dir, 'latest.json')
writeFileSync(installer, 'exe')
writeFileSync(`${installer}.sig`, 'c2lnbmF0dXJl\n')

const link = 'https://github.com/o/r/releases/tag/v1.3.3'
const base = { tag: 'v1.3.3', repo: 'o/r', installer, out }

function run(overrides = {}) {
  const args = Object.entries({ ...base, ...overrides })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `--${key}=${value}`)
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
}

function manifestFor(changelog) {
  const path = join(dir, 'CHANGELOG.md')
  writeFileSync(path, changelog)
  const result = run({ changelog: path })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(readFileSync(out, 'utf8'))
}

test('the manifest is what the updater reads, in UTF-8 without a BOM', () => {
  const manifest = manifestFor('## [1.3.3] - 2026-01-01\r\n\r\n### Fixed\r\n\r\n- Naïve “quotes”.\r\n')
  assert.equal(readFileSync(out)[0], '{'.charCodeAt(0))
  assert.equal(manifest.version, '1.3.3')
  assert.match(manifest.pub_date, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
  assert.equal(manifest.notes, 'Fixed\n- Naïve “quotes”.')
  assert.deepEqual(manifest.platforms['windows-x86_64'], {
    signature: 'c2lnbmF0dXJl',
    url: 'https://github.com/o/r/releases/download/v1.3.3/OpenVoice_1.3.3_x64-setup.exe',
  })
})

test('notes are plain text and stop at the next version', () => {
  const { notes } = manifestFor(
    '## [1.3.3]\n\nA **big** one.\n\n### Added\n\n- `ov` has a [flag](http://x),\n  and *wraps*.\n\n## [1.3.2]\n\n- old\n',
  )
  assert.equal(notes, 'A big one.\n\nAdded\n- ov has a flag, and wraps.')
})

test('no section, or an empty one, falls back to the link', () => {
  for (const changelog of ['## [1.3.2]\n- old\n', '## [1.3.3]\n\n## [1.3.2]\n- old\n']) {
    assert.equal(manifestFor(changelog).notes, `See the release notes at ${link}`)
  }
})

test('long notes are cut at a whole line and end with the link', () => {
  const bullet = `- ${'word '.repeat(40)}end.`
  const { notes } = manifestFor(`## [1.3.3]\n### Fixed\n${`${bullet}\n`.repeat(9)}### Added\n${bullet}\n`)
  assert.ok(notes.length <= 2000)
  assert.ok(notes.endsWith(`end.\n\nMore: ${link}`), notes.slice(-200))
})

test('the real CHANGELOG.md gives readable notes', () => {
  assert.equal(run().status, 0)
  const { notes } = JSON.parse(readFileSync(out, 'utf8'))
  assert.match(notes, /^Fixed\n- Dictation works after copying a screenshot/)
  assert.doesNotMatch(notes, /##|\*\*|`|\r/)
})

test('it fails loudly on bad inputs and writes nothing', () => {
  const unsigned = join(dir, 'OpenVoice_1.3.3_arm64-setup.exe')
  writeFileSync(unsigned, 'exe')
  const cases = [
    [{ installer: unsigned }, /no \.sig/],
    [{ tag: 'v1.4.0' }, /version mismatch/],
    [{ tag: 'updater' }, /not a version tag/],
    [{ installer: join(dir, 'gone_1.3.3_.exe') }, /ENOENT/],
    [{ repo: undefined }, /missing --repo/],
    [{ changelog: join(dir, 'none.md') }, /ENOENT/],
  ]
  for (const [overrides, message] of cases) {
    rmSync(out, { force: true })
    const result = run(overrides)
    assert.equal(result.status, 1, JSON.stringify(overrides))
    assert.match(result.stderr, message)
    assert.throws(() => readFileSync(out))
  }
})
