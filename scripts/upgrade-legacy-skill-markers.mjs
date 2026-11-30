#!/usr/bin/env node
/**
 * Upgrade pre-v2 `.agorax-platform-skill` markers (literal `1`) under
 * `<hermes-home>/platform-skills/library` to v2 `{version, skillId, baseHash}`.
 *
 * Usage:
 *   pnpm exec tsx scripts/upgrade-legacy-skill-markers.mjs
 *   pnpm exec tsx scripts/upgrade-legacy-skill-markers.mjs --dry-run
 *   HERMES_HOME=/path/to/.hermes pnpm exec tsx scripts/upgrade-legacy-skill-markers.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  isLegacyPlatformSkillMarker,
  PLATFORM_MARKER,
  upgradeLegacySkillMarkersInLibrary,
} from '../src/server/platform-skills/skill-tree.ts'

const dryRun = process.argv.includes('--dry-run')
const hermesHome =
  process.env.HERMES_HOME?.trim() || path.join(os.homedir(), '.hermes')
const libraryRoot = path.join(hermesHome, 'platform-skills', 'library')

function countLegacy(root) {
  let legacy = 0
  let total = 0
  if (!fs.existsSync(root)) return { legacy, total }
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    total += 1
    const markerPath = path.join(root, entry.name, PLATFORM_MARKER)
    try {
      if (isLegacyPlatformSkillMarker(fs.readFileSync(markerPath, 'utf8')))
        legacy += 1
    } catch {
      /* missing marker */
    }
  }
  return { legacy, total }
}

const before = countLegacy(libraryRoot)
console.log(
  `[upgrade-legacy-skill-markers] library=${libraryRoot} total=${before.total} legacy=${before.legacy}${dryRun ? ' dry-run' : ''}`,
)

if (dryRun) {
  process.exit(before.legacy > 0 ? 0 : 0)
}

const summary = upgradeLegacySkillMarkersInLibrary(libraryRoot)
console.log(
  `[upgrade-legacy-skill-markers] upgraded=${summary.upgraded.length} skipped=${summary.skipped.length} failed=${summary.failed.length}`,
)
for (const failure of summary.failed) {
  console.error(`  fail ${failure.directory}: ${failure.error}`)
}
const after = countLegacy(libraryRoot)
console.log(
  `[upgrade-legacy-skill-markers] remaining_legacy=${after.legacy}`,
)
process.exit(summary.failed.length > 0 || after.legacy > 0 ? 1 : 0)
