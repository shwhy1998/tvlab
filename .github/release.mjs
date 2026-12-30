import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const run = (bin, ...args) => execFileSync(bin, args, { encoding: 'utf8' }).trim()
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

export const TRACKS = {
  fnos: {
    name: 'fnos',
    versionFile: 'VERSION',
    tagPrefix: 'v',
    tagRegex: /^v\d+\.\d+\.\d+$/,
    latest: true,
    title: v => 'TVLab v' + v,
    files: v => [[`TVLab-${v}-fnOS.fpk`, `TVLab-${v}-fnOS.fpk.sha256`]],
    diffPaths: [
      'VERSION', 'go.mod', 'go.sum', 'assets.go', 'cmd', 'internal', 'public',
      'logo', 'fnos', '.gitattributes', '.github', ':(exclude)fnos/README.md'
    ],
    stampPrefix: 'tvlab-fnos-build'
  },
  tv: {
    name: 'tv',
    versionFile: 'tvplayer/VERSION',
    tagPrefix: 'tv-v',
    tagRegex: /^tv-v\d+\.\d+\.\d+$/,
    latest: false,
    title: v => 'TVLab TV v' + v,
    files: v => [[`TVLab-${v}-TV.apk`, `TVLab-${v}-TV.apk.sha256`]],
    diffPaths: ['tvplayer', '.gitattributes', '.github'],
    stampPrefix: 'tvlab-tv-build'
  }
}

function getTrack(trackName) {
  const track = TRACKS[trackName]
  if (!track) throw Error('Invalid release track: ' + trackName)
  return track
}

function assertVersion(version, label = 'VERSION') {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid ' + label)
  return version
}

export function releaseFiles(trackName, version) {
  return getTrack(trackName).files(assertVersion(version))
}

export function decision(branch, release, sameSource) {
  if (release?.draft) throw Error('Resolve draft release first')
  if (release && !release.prerelease) return 'skip'
  if (branch === 'main') {
    if (!release || !sameSource) throw Error('Expected matching pre-release')
    return 'promote'
  }
  if (branch !== 'dev') throw Error('Invalid publish branch')
  if (!release) return 'create'
  return sameSource ? 'verify' : 'update'
}

// Bind each track package to its exact build commit. A partial upload must not promote.
export function manifest(dir, pairs, sha, generate = false, stampPrefix = 'tvlab-build') {
  const hashes = pairs.map(([name, sidecar]) => {
    const bytes = readFileSync(join(dir, name))
    if (!bytes.length) throw Error(`Empty asset: ${name}`)
    const hash = sha256(bytes)
    const expected = `${hash}  ${name}`
    const path = join(dir, sidecar)
    if (generate) writeFileSync(path, expected + '\n')
    if (readFileSync(path, 'utf8').trimEnd() !== expected) throw Error(`Invalid checksum: ${name}`)
    return hash
  })
  return `<!-- ${stampPrefix} ${sha} ${hashes.join(' ')} -->`
}

export function listTrackReleases(releases, track, keepTag) {
  return releases.filter(rel => !rel.draft && track.tagRegex.test(rel.tag_name) && rel.tag_name !== keepTag)
}

function readChangelog(base, tag, git) {
  const section = readFileSync(join(base, 'CHANGELOG.md'), 'utf8')
    .split(/^## /m)
    .find(item => item.split(/\s/)[0] === tag)
    ?.split('\n').slice(1).join('\n').trim()
  return section || git('log', '-10', '--no-merges', '--format=- %s (%h)')
}

export function main(mode, trackArg, exec = run, env = process.env, base = '.') {
  const {
    GITHUB_REF: ref,
    GITHUB_EVENT_NAME: event,
    GITHUB_SHA: sha,
    BASE_SHA: baseSha,
    GITHUB_OUTPUT,
    GITHUB_REPOSITORY: repo,
    RUNNER_TEMP
  } = env

  const gh = (...args) => exec('gh', ...args)
  const git = (...args) => exec('git', ...args)
  const dev = ref === 'refs/heads/dev' && event !== 'pull_request'
  const promote = ref === 'refs/heads/main' && event !== 'pull_request'

  function listReleases() {
    const json = gh('api', '--paginate', '--slurp', `repos/${repo}/releases?per_page=100`)
    if (!json) return []
    const parsed = JSON.parse(json)
    if (!Array.isArray(parsed)) throw Error('Unexpected releases response')
    // --slurp wraps each page array inside an outer array.
    return parsed.flat().map(rel => ({
      id: rel.id,
      tag_name: rel.tag_name,
      draft: Boolean(rel.draft),
      prerelease: Boolean(rel.prerelease),
      body: rel.body || '',
      assets: Array.isArray(rel.assets) ? rel.assets.map(a => typeof a === 'string' ? a : a.name) : []
    }))
  }

  function hasBaseCommit() {
    if (event === 'workflow_dispatch' || !baseSha || /^0+$/.test(baseSha)) return false
    try {
      git('cat-file', '-e', `${baseSha}^{commit}`)
      return true
    } catch {
      return false
    }
  }

  if (mode === 'plan') {
    const releases = listReleases()
    const canDiff = hasBaseCommit()
    const lines = []
    for (const track of Object.values(TRACKS)) {
      const version = assertVersion(readFileSync(join(base, track.versionFile), 'utf8').trim(), track.versionFile)
      const tag = track.tagPrefix + version
      const rel = releases.find(item => item.tag_name === tag) || null
      const publish = dev && decision('dev', rel, false) !== 'skip'
      const changed = canDiff ? Boolean(git('diff', '--name-only', baseSha, sha, '--', ...track.diffPaths)) : true
      const build = publish || changed
      const shouldPromote = promote && !(rel && !rel.prerelease)
      lines.push(
        `${track.name}_version=${version}`,
        `${track.name}_build=${build}`,
        `${track.name}_publish=${publish}`,
        `${track.name}_promote=${shouldPromote}`
      )
    }
    appendFileSync(GITHUB_OUTPUT, lines.join('\n') + '\n')
    return
  }

  const track = getTrack(trackArg)
  if (!(dev && mode === 'publish' || promote && mode === 'promote')) throw Error('Unexpected release ref')

  const version = assertVersion(readFileSync(join(base, track.versionFile), 'utf8').trim(), track.versionFile)
  const pairs = track.files(version)
  const files = pairs.flat()
  const tag = track.tagPrefix + version
  const tagRef = 'refs/tags/' + tag
  const title = track.title(version)

  const lookup = () => listReleases().find(item => item.tag_name === tag) || null
  const release = lookup()
  if (release?.draft) throw Error('Resolve draft release first')
  if (release && !release.prerelease) {
    console.log(`${tag} is stable and will not be modified.`)
    return
  }

  const source = release ? git('rev-parse', tagRef + '^{commit}') : ''
  const extraAssets = release ? (release.assets || []).filter(name => !files.includes(name)) : []
  const sameSource = Boolean(release) && extraAssets.length === 0 &&
    !git('diff', '--name-only', source, sha, '--', ...track.diffPaths)
  const action = decision(dev ? 'dev' : 'main', release, sameSource)

  const temp = mkdtempSync(join(RUNNER_TEMP, 'release-'))
  const notes = join(temp, 'notes.md')
  const changelog = readChangelog(base, tag, git)

  function guard() {
    const refs = new Map(git('ls-remote', '--refs', 'origin', ref, tagRef).split('\n')
      .filter(Boolean)
      .map(line => line.split('\t').reverse()))
    if (refs.get(ref) !== sha || (refs.get(tagRef) || '') !== source) throw Error('Branch or tag moved')
    const current = lookup()
    if (release ? current?.id !== release.id || !current.prerelease || current.draft : current) {
      throw Error('Release changed')
    }
  }

  if (action === 'promote' || action === 'verify') {
    if (files.some(file => !(release.assets || []).includes(file))) throw Error('Missing release asset')
    if (extraAssets.length > 0) throw Error('Unexpected extra release asset: ' + extraAssets.join(', '))
    gh('release', 'download', tag, '--dir', temp, ...files.flatMap(file => ['-p', file]))
    const stamp = manifest(temp, pairs, source, false, track.stampPrefix)
    if (!release.body?.includes(stamp)) throw Error('Packages do not match the recorded pre-release build')
    if (action === 'verify') return
    writeFileSync(notes, changelog + '\n')
    guard()
    gh('release', 'edit', tag, '--prerelease=false', track.latest ? '--latest' : '--latest=false',
      '--title', title, '--notes-file', notes)
    // Prune older releases on this track only; never touch the sibling track.
    for (const old of listTrackReleases(listReleases(), track, tag)) {
      console.log(`Pruning old ${track.name} release: ${old.tag_name}`)
      gh('release', 'delete', old.tag_name, '--yes', '--cleanup-tag')
    }
    return
  }

  const stamp = manifest(join(base, 'release-assets'), pairs, sha, true, track.stampPrefix)
  const paths = files.map(file => join(base, 'release-assets', file))
  const preTitle = title + '（预发布）'
  writeFileSync(notes, `> 预发布测试包（${sha.slice(0, 7)}）。真机验证通过后将原包转为正式版。\n\n${changelog}\n\n${stamp}\n`)
  guard()
  if (action === 'create') {
    gh('release', 'create', tag, ...paths, '--target', sha, '--title', preTitle, '--notes-file', notes, '--prerelease')
    return
  }

  // Only advance a pre-release tag to a descendant. Clean up stale extra assets from prior bundled layouts.
  git('merge-base', '--is-ancestor', source, sha)
  gh('release', 'upload', tag, ...paths, '--clobber')
  for (const extra of extraAssets) {
    gh('release', 'delete-asset', tag, extra, '-y')
  }
  guard()
  git('push', 'origin', `${sha}:${tagRef}`, `--force-with-lease=${tagRef}:${source}`)
  gh('release', 'edit', tag, '--title', preTitle, '--notes-file', notes)
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv[2], process.argv[3])
