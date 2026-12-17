#!/usr/bin/env node
// Chooses which unit tests Martelo CI runs for a change.
//
// A pull request runs the tests of the workspace packages it touches, of the
// packages that depend on them directly, and of every packages/studio/*
// package. An upstream sync (a branch named sync/*, or any change under
// vendor/) and the nightly run use the whole suite. Root files such as the
// lockfile or tsconfig.base.json do not select packages by themselves.
//
// Usage: node .github/martelo/select-tests.mjs <base-ref> [--full]
// Writes `mode` (none | selected | full) and `paths` (space-separated directories,
// each ending in "/") to $GITHUB_OUTPUT when set, and prints them.

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const [baseRef = 'origin/master', ...flags] = process.argv.slice(2)
const forceFull = flags.includes('--full') || (process.env.HEAD_REF ?? '').startsWith('sync/')
/** More touched packages than this and the selection is no faster than the whole suite. */
const MAX_SELECTED = 40

function workspacePackages() {
  const found = []
  const scan = (dir, depth) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue
      const path = join(dir, entry)
      if (!statSync(path).isDirectory()) continue
      const manifest = join(path, 'package.json')
      if (existsSync(manifest)) {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
        const deps = new Set(Object.keys({
          ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies,
        }))
        found.push({ dir: path.slice(root.length + 1).replaceAll('\\', '/'), name: pkg.name, deps })
      } else if (depth > 0) {
        scan(path, depth - 1)
      }
    }
  }
  scan(join(root, 'packages'), 1)
  scan(join(root, 'apps'), 0)
  return found
}

function changedFiles() {
  const out = execFileSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], { encoding: 'utf8' })
  return out.split('\n').map(line => line.trim()).filter(Boolean)
}

function hasTests(dir) {
  return existsSync(join(root, dir, 'tests'))
}

function emit(mode, paths) {
  const line = paths.join(' ')
  console.log(`mode=${mode}`)
  console.log(`paths=${line}`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `mode=${mode}\npaths=${line}\n`)
}

const files = changedFiles()
if (forceFull || files.some(file => file.startsWith('vendor/'))) {
  emit('full', [])
} else {
  const packages = workspacePackages()
  const owners = new Set()
  const scriptSpecs = new Set()
  for (const file of files) {
    const owner = packages.find(pkg => file.startsWith(`${pkg.dir}/`))
    if (owner !== undefined) owners.add(owner)
    else if (file.startsWith('scripts/') && file.endsWith('.ts')) {
      const spec = file.replace(/(\.spec)?\.ts$/, '.spec.ts')
      if (existsSync(join(root, spec))) scriptSpecs.add(spec)
    }
  }
  const names = new Set([...owners].map(pkg => pkg.name))
  const selected = new Set(owners)
  for (const pkg of packages) {
    if (pkg.dir.startsWith('packages/studio/')) selected.add(pkg)
    else if ([...pkg.deps].some(dep => names.has(dep))) selected.add(pkg)
  }
  const dirs = [...selected].map(pkg => pkg.dir).filter(hasTests).sort()
  const paths = [...dirs.map(dir => `${dir}/`), ...[...scriptSpecs].sort()]
  if (dirs.length > MAX_SELECTED) emit('full', [])
  else if (paths.length === 0) emit('none', [])
  else emit('selected', paths)
}
