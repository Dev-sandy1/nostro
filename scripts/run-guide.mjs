#!/usr/bin/env node
/**
 * Extracts marked command blocks (`<!-- guide:<name> -->`) from docs/operations.md,
 * verifies every FindingCode in packages/core/src/invariants/types.ts is documented,
 * and optionally executes each step in order.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = process.cwd()
const guidePath = resolve(root, 'docs/operations.md')
const typesPath = resolve(root, 'packages/core/src/invariants/types.ts')

function fail(message) {
  console.error(`run-guide: ${message}`)
  process.exit(1)
}

function parseFindingCodes(typesSource) {
  const match = typesSource.match(/export type FindingCode =\s*([\s\S]*?)\n\n/)
  if (!match) fail('could not locate FindingCode union in packages/core/src/invariants/types.ts')
  return [...match[1].matchAll(/\|\s*'([a-z0-9_]+)'/g)].map((m) => m[1])
}

function extractGuideSteps(markdown) {
  const pattern = /<!--\s*guide:([a-z0-9_-]+)\s*-->\s*```(?:sh|bash)\n([\s\S]*?)```/g
  const steps = []
  const seen = new Set()
  for (const match of markdown.matchAll(pattern)) {
    const name = match[1]
    if (seen.has(name)) {
      fail(`duplicate guide step name "${name}" in docs/operations.md`)
    }
    seen.add(name)
    steps.push({ name, script: match[2].trim() })
  }
  return steps
}

function parseStepFilter(argv) {
  const idx = argv.indexOf('--step')
  if (idx === -1) return null
  const value = argv[idx + 1]
  if (!value || value.startsWith('--')) {
    fail('--step requires a step name')
  }
  return value
}

function verifyFindingCoverage(markdown, codes) {
  const missing = codes.filter((code) => !markdown.includes(`\`${code}\``))
  if (missing.length > 0) {
    fail(`undocumented FindingCode(s) in docs/operations.md: ${missing.join(', ')}`)
  }
}

function runStep(step) {
  console.log(`==> running guide step: ${step.name}`)
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', step.script], {
    cwd: root,
    env: process.env,
    stdio: 'inherit',
  })
  if (result.status !== 0) {
    fail(`step "${step.name}" exited with status ${result.status ?? 1}`)
  }
}

function main() {
  const argv = process.argv.slice(2)
  const args = new Set(argv)
  const listOnly = args.has('--list')
  const checkOnly = args.has('--check') || args.has('--dry-run')
  const stepFilter = parseStepFilter(argv)

  const guide = readFileSync(guidePath, 'utf8')
  const typesSource = readFileSync(typesPath, 'utf8')

  const codes = parseFindingCodes(typesSource)
  verifyFindingCoverage(guide, codes)

  const allSteps = extractGuideSteps(guide)
  if (allSteps.length === 0) {
    fail('no <!-- guide:<name> --> blocks found in docs/operations.md')
  }

  const steps = stepFilter ? allSteps.filter((s) => s.name === stepFilter) : allSteps
  if (stepFilter && steps.length === 0) {
    fail(`unknown guide step "${stepFilter}"`)
  }

  if (listOnly || checkOnly) {
    console.log(
      `run-guide: verified ${codes.length} finding codes and ${steps.length} guide step(s): ${steps.map((s) => s.name).join(', ')}`,
    )
    return
  }

  for (const step of steps) {
    runStep(step)
  }
  console.log(`run-guide: completed ${steps.length} step(s)`)
}

main()
