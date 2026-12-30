import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TRACKS, main, manifest, releaseFiles } from './release.mjs'

function fixture(t, branch, trackName = 'fnos', options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tvlab-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const track = TRACKS[trackName]
  const fnosVersion = options.fnosVersion || '1.2.3'
  const tvVersion = options.tvVersion || '1.2.3'
  const version = trackName === 'fnos' ? fnosVersion : tvVersion
  const tag = track.tagPrefix + version
  const tagRef = 'refs/tags/' + tag
  const ref = 'refs/heads/' + branch
  const sha = 'a'.repeat(40)
  const source = 'b'.repeat(40)
  const pairs = releaseFiles(trackName, version)
  const assets = join(dir, 'release-assets')
  mkdirSync(assets)
  mkdirSync(join(dir, 'tvplayer'), { recursive: true })
  writeFileSync(join(dir, 'VERSION'), fnosVersion)
  writeFileSync(join(dir, 'tvplayer/VERSION'), tvVersion)
  writeFileSync(join(dir, 'CHANGELOG.md'), `## ${tag}\n\n### 修复\n\n- Test\n`)
  for (const [name] of pairs) writeFileSync(join(assets, name), name)

  const currentRelease = options.absent ? null : {
    id: 1,
    tag_name: tag,
    draft: false,
    prerelease: true,
    assets: pairs.flat(),
    body: manifest(assets, pairs, source, true, track.stampPrefix),
    ...options.release
  }
  const extraReleases = options.otherReleases || []
  const env = {
    GITHUB_REF: ref,
    GITHUB_SHA: sha,
    BASE_SHA: options.baseSha ?? 'c'.repeat(40),
    GITHUB_EVENT_NAME: options.event || 'push',
    GITHUB_OUTPUT: join(dir, 'output'),
    GITHUB_REPOSITORY: 'example/repo',
    RUNNER_TEMP: dir
  }
  const writes = []
  let lookups = 0
  function exec(tool, cmd, ...args) {
    const op = tool + ' ' + cmd
    if (op === 'gh api') {
      if (options.offline) throw Error('offline')
      if (++lookups > 1 && options.raced && currentRelease) currentRelease.prerelease = false
      const list = [...(currentRelease ? [currentRelease] : []), ...extraReleases]
      return JSON.stringify(list)
    }
    if (op === 'git cat-file') {
      if (options.missingBase) throw Error('missing base')
      return ''
    }
    if (op === 'git rev-parse') return source
    if (op === 'git diff') {
      const pathArgs = args.slice(args.indexOf('--') + 1)
      if (typeof options.changedPaths === 'function') return options.changedPaths(pathArgs)
      return options.changed ? (pathArgs[0] || 'public/app.js') : ''
    }
    if (op === 'git ls-remote') {
      return (options.stale ? source : sha) + '\t' + ref +
        (options.absent ? '' : '\n' + source + '\t' + tagRef)
    }
    if (op === 'git merge-base') return ''
    if (op === 'gh release' && args[0] === 'download') {
      const dest = args[args.indexOf('--dir') + 1]
      for (const [name] of pairs) writeFileSync(join(dest, name), name)
      manifest(dest, pairs, source, true, track.stampPrefix)
      if (options.corrupt) writeFileSync(join(dest, pairs[0][0]), 'corrupted')
      return
    }
    writes.push([op, ...args])
  }
  return {
    tag,
    writes,
    call: (mode, tr = trackName) => main(mode, tr, exec, env, dir),
    output: () => readFileSync(env.GITHUB_OUTPUT, 'utf8')
  }
}

test('plan separates fnOS and TV build/publish decisions by changed paths', t => {
  const tvOnly = fixture(t, 'dev', 'tv', {
    fnosVersion: '1.0.5',
    tvVersion: '1.0.5',
    otherReleases: [{ id: 2, tag_name: 'v1.0.5', draft: false, prerelease: false, assets: [] }],
    changedPaths: paths => paths.includes('tvplayer') ? 'tvplayer/VERSION' : ''
  })
  tvOnly.call('plan')
  const tvOut = tvOnly.output()
  assert.match(tvOut, /fnos_publish=false/)
  assert.match(tvOut, /fnos_build=false/)
  assert.match(tvOut, /tv_publish=true/)
  assert.match(tvOut, /tv_build=true/)

  const fnosOnly = fixture(t, 'dev', 'fnos', {
    fnosVersion: '1.0.6',
    tvVersion: '1.0.5',
    otherReleases: [{ id: 2, tag_name: 'tv-v1.0.5', draft: false, prerelease: false, assets: [] }],
    changedPaths: paths => paths.includes('internal') ? 'internal/server/fusion.go' : ''
  })
  fnosOnly.call('plan')
  const fnosOut = fnosOnly.output()
  assert.match(fnosOut, /fnos_publish=true/)
  assert.match(fnosOut, /fnos_build=true/)
  assert.match(fnosOut, /tv_publish=false/)
  assert.match(fnosOut, /tv_build=false/)
})

test('PR does not request publication or promotion', t => {
  const f = fixture(t, 'dev', 'fnos', { event: 'pull_request', changed: true })
  f.call('plan')
  assert.match(f.output(), /fnos_publish=false/)
  assert.match(f.output(), /tv_publish=false/)
  assert.match(f.output(), /fnos_promote=false/)
  assert.match(f.output(), /tv_promote=false/)
  assert.deepEqual(f.writes, [])
})

test('main plan skips already-stable track and promotes pending track', t => {
  const f = fixture(t, 'main', 'fnos', {
    otherReleases: [{ id: 2, tag_name: 'tv-v1.2.3', draft: false, prerelease: false, assets: [] }]
  })
  f.call('plan')
  assert.match(f.output(), /fnos_promote=true/)
  assert.match(f.output(), /tv_promote=false/)
})

for (const trackName of ['fnos', 'tv']) {
  for (const branch of ['dev', 'main']) {
    test(`${trackName} ${branch} leaves stable releases untouched`, t => {
      const f = fixture(t, branch, trackName, { changed: true, release: { prerelease: false, assets: [] } })
      f.call(branch === 'dev' ? 'publish' : 'promote')
      assert.deepEqual(f.writes, [])
    })
  }
}

for (const [name, options] of Object.entries({
  missing: { absent: true },
  'API failure': { offline: true },
  'source diff': { changed: true },
  'missing assets': { release: { assets: [] } },
  'extra assets': { release: { assets: ['TVLab-1.2.3-fnOS.fpk', 'TVLab-v1.2.3-fnOS.fpk.sha256', 'TVLab-TV.apk'] } },
  'bad checksum': { corrupt: true },
  'mixed builds': { release: { body: 'different' } },
  draft: { release: { draft: true } },
  'branch moved': { stale: true },
  'became stable': { raced: true }
})) {
  test('main stops before any write on ' + name, t => {
    const f = fixture(t, 'main', 'fnos', options)
    assert.throws(() => f.call('promote'))
    assert.deepEqual(f.writes, [])
  })
}

test('main promotes fnOS as latest and prunes only older v* releases', t => {
  const f = fixture(t, 'main', 'fnos', {
    otherReleases: [
      { id: 2, tag_name: 'v1.0.4', draft: false, prerelease: false, assets: [] },
      { id: 3, tag_name: 'v1.0.2', draft: false, prerelease: false, assets: [] },
      { id: 4, tag_name: 'tv-v1.2.3', draft: false, prerelease: false, assets: [] },
      { id: 5, tag_name: 'tv-v1.0.4', draft: false, prerelease: false, assets: [] }
    ]
  })
  f.call('promote')
  assert.deepEqual(f.writes[0].slice(0, 5), ['gh release', 'edit', 'v1.2.3', '--prerelease=false', '--latest'])
  const deleted = f.writes.filter(w => w[0] === 'gh release' && w[1] === 'delete').map(w => w[2])
  assert.deepEqual(deleted, ['v1.0.4', 'v1.0.2'])
})

test('main promotes TV with --latest=false and prunes only older tv-v* releases', t => {
  const f = fixture(t, 'main', 'tv', {
    otherReleases: [
      { id: 2, tag_name: 'tv-v1.0.4', draft: false, prerelease: false, assets: [] },
      { id: 3, tag_name: 'v1.2.3', draft: false, prerelease: false, assets: [] },
      { id: 4, tag_name: 'v1.0.4', draft: false, prerelease: false, assets: [] }
    ]
  })
  f.call('promote')
  assert.deepEqual(f.writes[0].slice(0, 5), ['gh release', 'edit', 'tv-v1.2.3', '--prerelease=false', '--latest=false'])
  const deleted = f.writes.filter(w => w[0] === 'gh release' && w[1] === 'delete').map(w => w[2])
  assert.deepEqual(deleted, ['tv-v1.0.4'])
})

test('dev publish creates, verifies reruns, updates with lease and deletes stale extra assets', t => {
  const fresh = fixture(t, 'dev', 'tv', { absent: true })
  fresh.call('publish')
  assert.equal(fresh.writes.length, 1)
  assert.equal(fresh.writes[0][2], 'tv-v1.2.3')
  assert.ok(fresh.writes[0].includes('--prerelease'))

  const rerun = fixture(t, 'dev', 'tv')
  rerun.call('publish')
  assert.deepEqual(rerun.writes, [])

  const migrated = fixture(t, 'dev', 'fnos', {
    release: { assets: ['TVLab-1.2.3-fnOS.fpk', 'TVLab-v1.2.3-fnOS.fpk.sha256', 'TVLab-TV.apk', 'TVLab-v1.2.3-TV.apk.sha256'] }
  })
  migrated.call('publish')
  const deletedAssets = migrated.writes.filter(w => w[0] === 'gh release' && w[1] === 'delete-asset').map(w => w[3])
  assert.deepEqual(deletedAssets, ['TVLab-TV.apk', 'TVLab-v1.2.3-TV.apk.sha256'])
  const leasePush = migrated.writes.find(w => w[0] === 'git push')
  assert.match(leasePush.at(-1), /^--force-with-lease=refs\/tags\/v1\.2\.3:b{40}$/)

  const raced = fixture(t, 'dev', 'fnos', { changed: true, raced: true })
  assert.throws(() => raced.call('publish'))
  assert.deepEqual(raced.writes, [])
})
