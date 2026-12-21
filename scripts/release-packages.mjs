#!/usr/bin/env node
/**
 * Print publishable workspace packages in dependency order (one dir name per line).
 * Used by release, package checks, and rehearsals so there is one source of truth.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const packagesDir = join(root, 'packages')

const pkgs = []
for (const dir of readdirSync(packagesDir)) {
  const path = join(packagesDir, dir, 'package.json')
  let pkg
  try {
    pkg = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    continue
  }
  if (pkg.private) continue
  pkgs.push({ dir, name: pkg.name, deps: { ...(pkg.dependencies ?? {}), ...(pkg.peerDependencies ?? {}) } })
}

const byName = new Map(pkgs.map((p) => [p.name, p]))
for (const p of pkgs) {
  for (const dep of Object.keys(p.deps)) {
    const depPkg = byName.get(dep)
    if (!depPkg) {
      // workspace dep on a private package?
      const depPath = join(packagesDir, dep.replace(/^@nostro-labs\//, ''), 'package.json')
      try {
        const d = JSON.parse(readFileSync(depPath, 'utf8'))
        if (d.private) {
          console.error(`${p.name} depends on private package ${d.name}; publish order is impossible`)
          process.exit(1)
        }
      } catch {
        /* external dep */
      }
    }
  }
}

const order = []
const seen = new Set()
const visiting = new Set()
function visit(p) {
  if (seen.has(p.dir)) return
  if (visiting.has(p.dir)) {
    console.error(`cycle involving ${p.name}`)
    process.exit(1)
  }
  visiting.add(p.dir)
  for (const dep of Object.keys(p.deps)) {
    const d = byName.get(dep)
    if (d) visit(d)
  }
  visiting.delete(p.dir)
  seen.add(p.dir)
  order.push(p.dir)
}
for (const p of [...pkgs].sort((a, b) => a.dir.localeCompare(b.dir))) visit(p)

process.stdout.write(order.join('\n') + '\n')
