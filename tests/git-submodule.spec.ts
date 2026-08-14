import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  commit, diff, discard, isGitRepo, stage, status, statusWithSubmodules, submoduleList, submoduleStatusIn, unstage,
} from '../src/git.ts'

/**
 * Real-git fixture tests for the submodule support (issue #45): a top-level
 * repository with one direct submodule that itself carries a nested submodule.
 * The git binary is required (the plugin runs it at runtime too); the fixture
 * is thrown away after each test.
 */
describe('git submodule support', () => {
  let root: string
  /** Paths of the repos involved, top level first. */
  let repos: { top: string; sub: string; nested: string }

  /** Run git quietly in `cwd` (throws on failure). */
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  const initRepo = (dir: string): void => {
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'config', 'user.email', 'test@example.com')
    git(dir, 'config', 'user.name', 'Test')
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'dsh-submodule-'))
    const top = join(root, 'top')
    const subSrc = join(root, 'sub')
    const nestedSrc = join(root, 'nested')
    mkdirSync(nestedSrc, { recursive: true })
    mkdirSync(subSrc, { recursive: true })
    mkdirSync(top, { recursive: true })
    // Create nested source repo + content, then make it a submodule of sub.
    initRepo(nestedSrc)
    writeFileSync(join(nestedSrc, 'inner.txt'), 'inner v1\n')
    git(nestedSrc, 'add', '.')
    git(nestedSrc, 'commit', '-q', '-m', 'nested initial')
    // Create sub source repo + content, register nested as its submodule.
    initRepo(subSrc)
    writeFileSync(join(subSrc, 'file.txt'), 'v1\n')
    git(subSrc, 'add', '.')
    git(subSrc, 'commit', '-q', '-m', 'sub initial')
    git(subSrc, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', nestedSrc, 'nested')
    git(subSrc, 'commit', '-q', '-m', 'add nested submodule')
    // Create top repo, register sub as its submodule. All per-submodule
    // operations below run against the TRACKED worktrees (top/sub and
    // top/sub/nested) — the copies 'submodule add' checked out — because the
    // top-level status only ever compares those.
    initRepo(top)
    writeFileSync(join(top, 'readme.md'), 'top\n')
    git(top, 'add', '.')
    git(top, 'commit', '-q', '-m', 'top initial')
    git(top, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'sub')
    git(top, 'commit', '-q', '-m', 'add sub submodule')
    repos = { top, sub: join(top, 'sub'), nested: join(top, 'sub', 'nested') }
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('detects a clean submodule tree at every level', async () => {
    expect(await isGitRepo(repos.top)).toBe(true)
    const topStatus = await statusWithSubmodules(repos.top)
    expect(topStatus.isRepo).toBe(true)
    // Clean tree: the submodule entry appears as a gitlink, and '??' never.
    expect(topStatus.entries).toEqual([])

    const subs = await submoduleList(repos.top)
    expect([...subs.keys()]).toEqual(['sub'])
    const sub = subs.get('sub')!
    expect(sub.initialized).toBe(true)
    expect(sub.ahead).toBe(false)
    expect(sub.conflict).toBe(false)
  })

  it('reports the internal file change of a dirty submodule (the issue’s core)', async () => {
    writeFileSync(join(repos.sub, 'file.txt'), 'v2\n')

    // Top level: one gitlink row, dirty.
    const topStatus = await statusWithSubmodules(repos.top)
    const entry = topStatus.entries.find(e => e.path === 'sub')
    expect(entry).toBeDefined()
    expect(entry!.submodule).toBeDefined()
    expect(entry!.submodule!.initialized).toBe(true)
    // ' M' or ' m' — worktree dirty.
    expect(entry!.xy[1]).not.toBe(' ')

    // Submodule level: the real file change, porcelain ' M file.txt'.
    const subStatus = await statusWithSubmodules(repos.sub)
    expect(subStatus.isRepo).toBe(true)
    const fileEntry = subStatus.entries.find(e => e.path === 'file.txt')
    expect(fileEntry).toBeDefined()
    expect(fileEntry!.xy.trim()).toBe('M')

    // The diff inside the submodule shows the text change (not a gitlink).
    const text = await diff(repos.sub, join(repos.sub, 'file.txt'), false)
    expect(text).toContain('-v1')
    expect(text).toContain('+v2')
    expect(text).not.toContain('Subproject commit')
  })

  it('stages, unstages and commits inside the submodule; pointer moves to the top index', async () => {
    writeFileSync(join(repos.sub, 'file.txt'), 'v3\n')
    await stage(repos.sub, 'file.txt')
    const staged = await status(repos.sub)
    expect(staged.entries.find(e => e.path === 'file.txt')!.xy[0]).toBe('M')

    await commit(repos.sub, 'submodule change')
    const afterCommit = await status(repos.sub)
    expect(afterCommit.entries).toEqual([])

    // The top repository now sees the pointer as a WORKTREE change (' M',
    // porcelain's worktree column) and marks the submodule ahead of the
    // recorded pointer.
    const topStatus = await statusWithSubmodules(repos.top)
    const entry = topStatus.entries.find(e => e.path === 'sub')
    expect(entry).toBeDefined()
    expect(entry!.xy[1]).toBe('M')
    expect(entry!.submodule!.ahead).toBe(true)

    // Staging the pointer at the top level moves it to the INDEX ('M ').
    await stage(repos.top, 'sub')
    const stagedTop = await statusWithSubmodules(repos.top)
    const stagedEntry = stagedTop.entries.find(e => e.path === 'sub')
    expect(stagedEntry!.xy[0]).toBe('M')

    // Unstage moves it back to the worktree column.
    await unstage(repos.top, 'sub')
    const afterUnstage = await statusWithSubmodules(repos.top)
    const unstagedEntry = afterUnstage.entries.find(e => e.path === 'sub')
    expect(unstagedEntry!.xy[1]).toBe('M')
  })

  it('discards a change inside the submodule', async () => {
    writeFileSync(join(repos.sub, 'file.txt'), 'nope\n')
    await discard(repos.sub, join(repos.sub, 'file.txt'))
    expect(readFileSync(join(repos.sub, 'file.txt'), 'utf8')).toBe('v1\n')
    const subStatus = await status(repos.sub)
    expect(subStatus.entries).toEqual([])
  })

  it('nested submodules are discovered level by level', async () => {
    const topSubs = await submoduleList(repos.top)
    // Nested is NOT in the top-level direct list.
    expect([...topSubs.keys()]).toEqual(['sub'])

    const subSubs = await submoduleList(repos.sub)
    expect([...subSubs.keys()]).toEqual(['nested'])
    // Cloning the parent does NOT initialize nested submodules: the panel
    // degrades gracefully (uninitialized) until the standard init step runs.
    expect(subSubs.get('nested')!.initialized).toBe(false)

    git(repos.sub, 'submodule', 'update', '-q', '--init', 'nested')
    writeFileSync(join(repos.nested, 'inner.txt'), 'inner v2\n')

    // The nested repo's own status reports the change.
    const nestedStatus = await status(repos.nested)
    expect(nestedStatus.entries.find(e => e.path === 'inner.txt')).toBeDefined()
  })

  it('an uninitialized submodule degrades gracefully', async () => {
    git(repos.top, 'submodule', 'deinit', '-q', '-f', 'sub')

    const subs = await submoduleList(repos.top)
    const sub = subs.get('sub')!
    expect(sub.initialized).toBe(false)

    // The status inside the deinitialized dir is not a repo anymore
    // (submoduleStatusIn guards the empty dir that sits inside the parent
    // work tree, where plain `status` would report the PARENT repo).
    const subStatus = await submoduleStatusIn(join(repos.top, 'sub'))
    expect(subStatus.isRepo).toBe(false)

    // Top-level status still marks the row as a submodule (for the dimmed UI).
    const topStatus = await statusWithSubmodules(repos.top)
    const entry = topStatus.entries.find(e => e.path === 'sub')
    expect(entry).toBeDefined()
    expect(entry!.submodule).toBeDefined()
    expect(entry!.submodule!.initialized).toBe(false)
  })

  it('keeps the plain status result for non-submodule repositories', async () => {
    writeFileSync(join(repos.top, 'readme.md'), 'top v2\n')
    const plain = await status(repos.top)
    expect(plain.entries.find(e => e.path === 'readme.md')).toBeDefined()
    const withSubs = await statusWithSubmodules(repos.top)
    const readme = withSubs.entries.find(e => e.path === 'readme.md')
    expect(readme).toBeDefined()
    expect(readme!.submodule).toBeUndefined()
  })
})
