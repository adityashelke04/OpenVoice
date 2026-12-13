// Writes latest.json, the manifest the installed app's updater fetches.
//
//   node scripts/update-manifest.mjs --tag v1.2.3 --repo owner/name \
//     --installer path/OpenVoice_1.2.3_x64-setup.exe --out path/latest.json
//
// The signature is read from `<installer>.sig`. `notes` is the CHANGELOG.md
// section for the version as plain text, because the app shows it to users.

import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const MAX_NOTES = 2000

function releaseNotes(changelog, version, link) {
  const fallback = `See the release notes at ${link}`
  const lines = changelog.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`))
  if (start < 0) return fallback

  const out = []
  const headings = new Set()
  for (const line of lines.slice(start + 1)) {
    // The next version, or the link references at the foot of the file.
    if (/^## |^\[[^\]]+\]:/.test(line)) break
    const heading = /^#{3,}\s+(.*)/.exec(line)
    if (heading) {
      if (out.length && out.at(-1)) out.push('')
      headings.add(heading[1])
      out.push(heading[1])
    } else if (!line.trim()) {
      // One blank between blocks, none under a heading.
      if (out.length && out.at(-1) && !headings.has(out.at(-1))) out.push('')
    } else if (!/^\s*([-*]|\d+\.)\s/.test(line) && out.at(-1) && !headings.has(out.at(-1))) {
      out[out.length - 1] += ` ${line.trim()}` // a hard-wrapped line
    } else {
      out.push(line.trimEnd())
    }
  }

  let text = out
    .join('\n')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?![\w*])/gm, '$1$2')
    .replace(/`([^`]*)`/g, '$1')
    .trim()
  if (!text) return fallback
  if (text.length <= MAX_NOTES) return text

  // Too long: drop whole lines from the end and say where the rest is.
  const more = `\n\nMore: ${link}`
  const kept = text.slice(0, text.lastIndexOf('\n', MAX_NOTES - more.length) + 1).trimEnd().split('\n')
  while (kept.length && (!kept.at(-1) || headings.has(kept.at(-1)))) kept.pop()
  return kept.length ? kept.join('\n') + more : fallback
}

function main() {
  const { values } = parseArgs({
    options: {
      tag: { type: 'string' },
      repo: { type: 'string' },
      installer: { type: 'string' },
      out: { type: 'string' },
      changelog: { type: 'string', default: fileURLToPath(new URL('../CHANGELOG.md', import.meta.url)) },
    },
  })
  for (const name of ['tag', 'repo', 'installer', 'out']) {
    if (!values[name]) throw new Error(`missing --${name}`)
  }
  const { tag, repo, installer, out, changelog } = values

  const version = tag.replace(/^v/, '')
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`not a version tag: ${tag}`)

  // Throws if the installer is not there.
  statSync(installer)
  const name = basename(installer)
  if (!name.includes(`_${version}_`)) {
    throw new Error(`version mismatch: tag ${tag} but the built installer is ${name}`)
  }

  let signature
  try {
    signature = readFileSync(`${installer}.sig`, 'utf8').trim()
  } catch {
    throw new Error(`no .sig beside ${name}; the signing key did not reach tauri build`)
  }
  if (!signature) throw new Error(`${name}.sig is empty`)

  const link = `https://github.com/${repo}/releases/tag/${tag}`
  const manifest = {
    version,
    pub_date: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), // RFC 3339
    notes: releaseNotes(readFileSync(changelog, 'utf8'), version, link),
    platforms: {
      'windows-x86_64': {
        signature,
        url: `https://github.com/${repo}/releases/download/${tag}/${name}`,
      },
    },
  }
  // Node writes UTF-8 without a BOM, which is what the updater's parser needs.
  writeFileSync(out, JSON.stringify(manifest, null, 2), 'utf8')
  console.log(`wrote ${out} for version ${version}; notes:\n${manifest.notes}`)
}

try {
  main()
} catch (error) {
  console.error(`update-manifest: ${error.message}`)
  process.exit(1)
}
