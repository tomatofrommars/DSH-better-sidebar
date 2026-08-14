/**
 * The source-control panel: status list (staged vs unstaged), stage/unstage,
 * commit with a message box, branch switch, and a VSCode-like history — rows
 * carry branch decorations, author and relative time. Clicking a changed
 * file or a history row opens a dedicated diff TAB (see {@link DiffTab}),
 * placed below the git pane on first use. File rows and history rows open a
 * right-click context menu with advanced operations (open in editor, discard,
 * revert, cherry-pick, copy paths/hashes). Refresh is manual + on mount/
 * focus (no file watcher — KISS).
 *
 * Submodule support (issue #45): a gitlink row is expandable — clicking it
 * loads the submodule's OWN status and renders its internal staged/unstaged
 * lists recursively (nested submodules expand again). Internal files diff /
 * stage / unstage / discard / commit exactly like top-level ones; every
 * operation carries the submodule path chain so the host runs it inside that
 * repository. Uninitialized submodules render dimmed without expansion.
 * After a commit inside a submodule the top-level pointer row appears and a
 * hint offers a one-click pointer commit.
 */
import { Fragment, useCallback, useEffect, useState, type MouseEvent, type ReactNode } from 'react'
import {
  Button, IconBranchOutline16, IconCodeOutline16, IconCopyOutline16, IconRefreshOutline16,
  IconTrashOutline16, Input, Menu, Modal, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { GitLogEntry, GitStatusEntry, GitStatusResult, SessionScope } from './api.ts'
import { api } from './api.ts'
import { IconChevronRight16 } from './icons.tsx'
import { relativeTo } from './paths.ts'
import { relativeTime, t } from './locales.ts'
import type { SidebarTab } from './state.ts'
import css from './sidebar.module.css'

/** The XY status letters a row badge shows (X = index, Y = worktree). */
function badgeOf(entry: GitStatusEntry): string {
  const index = entry.xy[0]
  const worktree = entry.xy[1]
  if (index !== undefined && index !== ' ' && index !== '?') return index
  if (worktree !== undefined && worktree !== ' ' && worktree !== '?') return worktree
  return '?'
}

/** Whether the entry carries STAGED (index) changes — the X letter is set. */
function isStagedEntry(entry: GitStatusEntry): boolean {
  const index = entry.xy[0]
  return index !== undefined && index !== ' ' && index !== '?'
}

/** Whether the entry carries UNSTAGED (worktree) changes — the Y letter is set
 *  (untracked `??` counts as unstaged: it is a worktree-only change). A file
 *  with both letters set ('MM') lands in BOTH sections. */
function isUnstagedEntry(entry: GitStatusEntry): boolean {
  if (entry.xy === '??') return true
  const worktree = entry.xy[1]
  return worktree !== undefined && worktree !== ' ' && worktree !== '?'
}

/** Whether the entry is untracked (`??`): git diff never includes it. */
function isUntracked(entry: GitStatusEntry): boolean {
  return badgeOf(entry) === '?'
}

/** The last path segment (tab title for a file's diff). */
function baseName(path: string): string {
  const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return at === -1 ? path : path.slice(at + 1)
}

/** The ref names of one log row's decorations (`HEAD -> main` → `main`), deduped. */
function refNames(refs: string): string[] {
  return [...new Set(
    refs
      .split(',')
      .map(ref => ref.trim())
      .filter(ref => ref !== '')
      .map(ref => (ref.includes(' -> ') ? ref.slice(ref.indexOf(' -> ') + 4) : ref))
      .map(ref => (ref.startsWith('tag: ') ? ref.slice(5) : ref)),
  )]
}

/** The pending destructive action (discard / revert / cherry-pick), gated by a confirm modal. */
interface ConfirmState {
  title: string
  description: string
  confirmLabel: string
  onConfirm: () => Promise<unknown>
}

/** History batch size: the log loads lazily in pages so a long history never
 *  floods the panel at once (the end of the log is reached by paging). */
const LOG_BATCH = 20

/** The path shown to the user for one entry: submodule-relative files carry
 *  their submodule chain so names stay unambiguous across repositories. */
function displayPathOf(entry: GitStatusEntry, chain: string): string {
  return chain === '' ? entry.path : `${chain}/${entry.path}`
}

/**
 * Which of the two list occurrences of a submodule row (staged vs unstaged —
 * a submodule with new commits AND dirty content lands in both) owns the
 * expandable body. The unstaged occurrence wins for dirty submodules, so the
 * expansion nests under the row where the actual file changes live.
 */
function ownsExpansion(entry: GitStatusEntry, staged: boolean): boolean {
  if (isUnstagedEntry(entry)) return !staged
  return staged
}

/** The GitStatusResult value of a loaded submodule expansion (null = loading). */
type SubmoduleLoad = GitStatusResult | null | 'error'

export function GitView(props: {
  scope: SessionScope
  onOpenFile: (path: string) => void
  /** Open a diff tab (the shell places it below the git pane on first use). */
  onOpenDiff: (tab: SidebarTab) => void
}) {
  const { scope, onOpenFile, onOpenDiff } = props
  const [status, setStatus] = useState<GitStatusResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [branchNames, setBranchNames] = useState<string[]>([])
  const [logEntries, setLogEntries] = useState<GitLogEntry[]>([])
  const [commitMsg, setCommitMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const [commitError, setCommitError] = useState<string | null>(null)
  /** Whether the history was fully paged (a batch shorter than LOG_BATCH). */
  const [logEnded, setLogEnded] = useState(false)
  const [logLoadingMore, setLogLoadingMore] = useState(false)

  /** Expanded submodule chains ('' is the top level; 'a/b' is nested). */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  /** Cached submodule status per chain (undefined = not loaded yet). */
  const [subStatus, setSubStatus] = useState<Record<string, SubmoduleLoad>>({})
  /** Commit message per chain ('' key = the top-level box). */
  const [commitMsgByChain, setCommitMsgByChain] = useState<Record<string, string>>({})

  /** The open file-row context menu (cursor position for the portaled Menu). */
  const [fileMenu, setFileMenu] = useState<{ entry: GitStatusEntry; staged: boolean; submodule?: string; x: number; y: number } | null>(null)
  /** The open history-row context menu. */
  const [historyMenu, setHistoryMenu] = useState<{ entry: GitLogEntry; x: number; y: number } | null>(null)
  /** The pending destructive action awaiting confirmation. */
  const [confirm, setConfirm] = useState<ConfirmState | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const [statusResult, branchResult, logResult] = await Promise.all([
        api.gitStatus(scope),
        api.gitBranch(scope).catch(() => ({ current: '', names: [] as string[] })),
        // The first history page only; the rest arrives via "load more".
        api.gitLog(scope, LOG_BATCH, 0).catch(() => [] as GitLogEntry[]),
      ])
      setStatus(statusResult)
      setBranchNames(branchResult.names)
      setLogEntries(logResult)
      setLogEnded(logResult.length < LOG_BATCH)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }, [scope.sessionId, scope.cwd])

  useEffect(() => { void refresh() }, [refresh])

  /** Re-fetch the top-level status plus every currently expanded submodule. */
  const refreshAll = async (): Promise<void> => {
    try {
      const topResult = await api.gitStatus(scope)
      setStatus(topResult)
      const chains = [...expanded]
      if (chains.length > 0) {
        const results = await Promise.all(chains.map(async (chain) => {
          try {
            return { chain, result: await api.gitSubmoduleStatus(scope, chain) as SubmoduleLoad }
          } catch {
            return { chain, result: 'error' as SubmoduleLoad }
          }
        }))
        setSubStatus(prev => {
          const next = { ...prev }
          for (const { chain, result } of results) next[chain] = result
          return next
        })
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  /** Append the next history page (lazy: only when the user asks for more). */
  const loadMoreLog = async (): Promise<void> => {
    if (logLoadingMore || logEnded) return
    setLogLoadingMore(true)
    try {
      const next = await api.gitLog(scope, LOG_BATCH, logEntries.length)
      setLogEntries(entries => [...entries, ...next])
      if (next.length < LOG_BATCH) setLogEnded(true)
    } catch (reason) {
      setCommitError(`${t('historyLoadError')}: ${reason instanceof Error ? reason.message : String(reason)}`)
    } finally {
      setLogLoadingMore(false)
    }
  }

  /** The diff tab for one changed file (one tab per path+side; same id = focused). */
  const openWorktreeDiff = (entry: GitStatusEntry, staged: boolean, chain: string): void => {
    const displayPath = displayPathOf(entry, chain)
    onOpenDiff({
      id: `diff:w:${staged ? 's' : 'u'}:${displayPath}`,
      type: 'diff',
      title: chain === '' ? baseName(entry.path) : displayPath,
      diff: {
        kind: 'worktree',
        path: entry.path,
        staged,
        untracked: isUntracked(entry),
        ...(chain !== '' ? { submodule: chain } : {}),
      },
    })
  }

  /** The diff tab for one commit (one tab per commit). */
  const openCommitDiff = (entry: GitLogEntry): void => {
    onOpenDiff({
      id: `diff:c:${entry.hashFull}`,
      type: 'diff',
      title: `${entry.hash} ${entry.subject}`,
      diff: { kind: 'commit', hash: entry.hash, hashFull: entry.hashFull, subject: entry.subject },
    })
  }

  /** Refresh after an operation: submodule ops re-read every open chain too. */
  const refreshAfter = async (chain: string): Promise<void> => {
    if (chain === '') await refresh()
    else await refreshAll()
  }

  const stageEntry = async (entry: GitStatusEntry, staged: boolean, chain: string): Promise<void> => {
    setBusy(true)
    try {
      if (staged) await api.gitUnstage(scope, entry.path, chain === '' ? undefined : chain)
      else await api.gitStage(scope, entry.path, chain === '' ? undefined : chain)
      await refreshAfter(chain)
    } finally {
      setBusy(false)
    }
  }

  const stageAll = async (staged: boolean, chain: string): Promise<void> => {
    setBusy(true)
    try {
      if (staged) await api.gitUnstage(scope, undefined, chain === '' ? undefined : chain)
      else await api.gitStage(scope, undefined, chain === '' ? undefined : chain)
      await refreshAfter(chain)
    } finally {
      setBusy(false)
    }
  }

  /** Commit in the given repo ('' = top level, otherwise the submodule chain). */
  const commitIn = async (chain: string): Promise<void> => {
    const message = (commitMsgByChain[chain] ?? '').trim()
    if (message === '' || busy) return
    setBusy(true)
    setCommitError(null)
    try {
      await api.gitCommit(scope, message, chain === '' ? undefined : chain)
      setCommitMsgByChain(prev => ({ ...prev, [chain]: '' }))
      await refreshAfter(chain)
    } catch (reason) {
      setCommitError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  const checkout = async (branch: string): Promise<void> => {
    if (branch === status?.branch || busy) return
    setBusy(true)
    setCommitError(null)
    try {
      await api.gitCheckout(scope, branch)
      await refresh()
    } catch (reason) {
      setCommitError(`${t('checkoutError')}: ${reason instanceof Error ? reason.message : String(reason)}`)
    } finally {
      setBusy(false)
    }
  }

  /** Toggle one submodule expansion, loading its status on first open. */
  const toggleSubmodule = async (chain: string): Promise<void> => {
    const wasOpen = expanded.has(chain)
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(chain)) next.delete(chain)
      else next.add(chain)
      return next
    })
    if (!wasOpen && subStatus[chain] === undefined) {
      setSubStatus(prev => ({ ...prev, [chain]: null }))
      try {
        const result = await api.gitSubmoduleStatus(scope, chain)
        setSubStatus(prev => ({ ...prev, [chain]: result }))
      } catch {
        setSubStatus(prev => ({ ...prev, [chain]: 'error' }))
      }
    }
  }

  /** Commit the top-level pointer rows after submodule-internal commits. */
  const commitPointer = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setCommitError(null)
    try {
      await api.gitCommit(scope, 'chore: update submodule pointers')
      await refresh()
    } catch (reason) {
      setCommitError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  /** Run one destructive operation after the confirm modal, then refresh. */
  const runConfirmed = (confirmState: ConfirmState): void => {
    setConfirm({ ...confirmState, onConfirm: async () => {
      setBusy(true)
      setCommitError(null)
      try {
        await confirmState.onConfirm()
        await refresh()
      } catch (reason) {
        setCommitError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        setBusy(false)
      }
    } })
  }

  /** Copy `text` to the clipboard (best-effort; no visual feedback needed — the menu closes). */
  const copy = (text: string): void => {
    void writeClipboard(text)
  }

  const openFileMenu = (event: MouseEvent, entry: GitStatusEntry, staged: boolean, chain: string): void => {
    event.preventDefault()
    event.stopPropagation()
    setFileMenu({ entry, staged, submodule: chain === '' ? undefined : chain, x: event.clientX, y: event.clientY })
  }

  const openHistoryMenu = (event: MouseEvent, entry: GitLogEntry): void => {
    event.preventDefault()
    event.stopPropagation()
    setHistoryMenu({ entry, x: event.clientX, y: event.clientY })
  }

  /** One submodule row: chevron + expand toggle (owning list occurrence),
   *  pointer stage button, and — when expanded — the recursive inner status. */
  const renderSubmoduleRow = (entry: GitStatusEntry, staged: boolean, chain: string): ReactNode => {
    const info = entry.submodule!
    const fullChain = chain === '' ? entry.path : `${chain}/${entry.path}`
    const owns = ownsExpansion(entry, staged)
    const isOpen = expanded.has(fullChain)
    const uninitialized = !info.initialized
    return (
      <Fragment key={`sub:${fullChain}:${staged ? 's' : 'u'}`}>
        <div className={css.gitRow}>
          <button
            type="button"
            className={css.gitRowMain}
            title={uninitialized ? t('submoduleNotInitialized') : fullChain}
            disabled={uninitialized || !owns}
            onClick={() => { if (owns && !uninitialized) void toggleSubmodule(fullChain) }}
          >
            <span className={css.gitBadge}>
              {info.conflict ? 'U' : info.ahead ? 'M' : uninitialized ? '–' : badgeOf(entry)}
            </span>
            {!uninitialized && owns && (
              <IconChevronRight16
                size={12}
                className={isOpen ? `${css.gitChevron} ${css.gitChevronOpen}` : css.gitChevron}
              />
            )}
            <span className={uninitialized ? css.gitNameMuted : css.gitName}>{entry.path}</span>
            {uninitialized && <span className={css.gitSubUninit}>{t('submoduleUninitialized')}</span>}
          </button>
          {!uninitialized && (
            <button
              type="button"
              className={css.iconButton}
              aria-label={staged ? t('unstage') : t('stage')}
              title={staged ? t('unstage') : t('stage')}
              disabled={busy}
              onClick={() => { void stageEntry(entry, staged, chain) }}
            >
              {staged ? <IconTrashOutline16 /> : <IconBranchOutline16 />}
            </button>
          )}
        </div>
        {owns && isOpen && (
          <div className={css.gitSubInner}>
            {renderSubmoduleContent(fullChain)}
          </div>
        )}
      </Fragment>
    )
  }

  /** One changed-file row (diff on click, context menu, stage toggle). */
  const renderEntry = (entry: GitStatusEntry, staged: boolean, chain: string): ReactNode => {
    if (entry.submodule !== undefined) return renderSubmoduleRow(entry, staged, chain)
    const displayPath = displayPathOf(entry, chain)
    return (
      <div key={`${staged ? 's' : 'u'}:${chain}:${entry.path}`} className={css.gitRow}>
        <button
          type="button"
          className={css.gitRowMain}
          title={displayPath}
          onClick={() => { openWorktreeDiff(entry, staged, chain) }}
          onContextMenu={(event) => { openFileMenu(event, entry, staged, chain) }}
        >
          <span className={css.gitBadge}>{badgeOf(entry)}</span>
          <span className={css.gitName}>{entry.path}</span>
        </button>
        <button
          type="button"
          className={css.iconButton}
          aria-label={staged ? t('unstage') : t('stage')}
          title={staged ? t('unstage') : t('stage')}
          disabled={busy}
          onClick={() => { void stageEntry(entry, staged, chain) }}
        >
          {staged ? <IconTrashOutline16 /> : <IconBranchOutline16 />}
        </button>
      </div>
    )
  }

  /** The staged + unstaged sections of one repository (top level or a submodule). */
  const renderStatusLists = (result: GitStatusResult, chain: string): ReactNode => {
    const staged = result.entries.filter(isStagedEntry)
    const unstaged = result.entries.filter(isUnstagedEntry)
    // Uninitialized submodules (surfaced by the host with xy '  ').
    const uninitialized = result.entries.filter(entry => entry.submodule !== undefined && entry.xy === '  ')
    return (
      <>
        <div className={css.gitSection}>
          <div className={css.gitSectionHeader}>
            <span>{t('staged')} ({staged.length})</span>
            {staged.length > 0 && (
              <button type="button" className={css.gitLink} disabled={busy} onClick={() => { void stageAll(true, chain) }}>
                {t('unstageAll')}
              </button>
            )}
          </div>
          {staged.length === 0 && <div className={css.gitEmpty}>{t('noChanges')}</div>}
          {staged.map(entry => renderEntry(entry, true, chain))}
        </div>
        <div className={css.gitSection}>
          <div className={css.gitSectionHeader}>
            <span>{t('unstaged')} ({unstaged.length})</span>
            {unstaged.length > 0 && (
              <button type="button" className={css.gitLink} disabled={busy} onClick={() => { void stageAll(false, chain) }}>
                {t('stageAll')}
              </button>
            )}
          </div>
          {unstaged.length === 0 && <div className={css.gitEmpty}>{t('noChanges')}</div>}
          {unstaged.map(entry => renderEntry(entry, false, chain))}
        </div>
        {uninitialized.length > 0 && (
          <div className={css.gitSection}>
            <div className={css.gitSectionHeader}><span>{t('submodules')}</span></div>
            {uninitialized.map(entry => renderEntry(entry, false, chain))}
          </div>
        )}
      </>
    )
  }

  /** The body of one expanded submodule: header, inner lists, compact commit box. */
  const renderSubmoduleContent = (chain: string): ReactNode => {
    const loaded = subStatus[chain]
    if (loaded === 'error') return <div className={css.gitError}>{t('submoduleLoadError')}</div>
    if (loaded === null) return <div className={css.gitPlaceholder}>{t('loading')}</div>
    if (loaded === undefined) return null
    if (!loaded.isRepo) return <div className={css.gitEmpty}>{t('submoduleNotInitialized')}</div>
    const staged = loaded.entries.filter(isStagedEntry)
    const message = commitMsgByChain[chain] ?? ''
    return (
      <>
        <div className={css.gitSubHeader} title={chain}>{chain}</div>
        {renderStatusLists(loaded, chain)}
        <div className={css.gitSubCommit}>
          <Input
            className={css.gitCommitInput}
            placeholder={t('commitPlaceholder')}
            value={message}
            disabled={busy}
            onChange={(event) => {
              setCommitMsgByChain(prev => ({ ...prev, [chain]: event.target.value }))
              setCommitError(null)
            }}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') void commitIn(chain)
            }}
          />
          <button
            type="button"
            className={css.gitCommitButton}
            disabled={busy || message.trim() === '' || staged.length === 0}
            onClick={() => { void commitIn(chain) }}
          >
            {t('commit')}
          </button>
        </div>
      </>
    )
  }

  const stagedEntries = (status?.entries ?? []).filter(isStagedEntry)
  const unstagedEntries = (status?.entries ?? []).filter(isUnstagedEntry)
  /** Top-level submodule rows whose INDEX holds a new pointer (committed inside). */
  const pointerEntries = (status?.entries ?? []).filter(entry => entry.submodule !== undefined && entry.xy[0] === 'M')

  return (
    <div className={css.git}>
      <div className={css.gitHeader}>
        <select
          className={css.gitBranchSelect}
          value={status?.branch ?? ''}
          onChange={(event) => { void checkout(event.target.value) }}
          disabled={busy || (status !== null && !status.isRepo)}
        >
          {(status?.branch ?? '') !== '' && <option value={status!.branch}>{status!.branch}</option>}
          {branchNames.filter(name => name !== status?.branch).map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        <button
          type="button"
          className={css.iconButton}
          aria-label={t('refresh')}
          title={t('refresh')}
          onClick={() => { void refresh() }}
        >
          <IconRefreshOutline16 />
        </button>
      </div>

      {loading && <div className={css.gitPlaceholder}>{t('loading')}</div>}
      {!loading && error !== null && <div className={css.gitError}>{error}</div>}
      {!loading && status !== null && !status.isRepo && (
        <div className={css.gitPlaceholder}>{t('notRepo')}</div>
      )}

      {status !== null && status.isRepo && (
        <>
          {pointerEntries.length > 0 && (
            <div className={css.gitPointerHint}>
              <span className={css.gitPointerText}>{t('pointerChanged')}</span>
              <button
                type="button"
                className={css.gitLink}
                disabled={busy || stagedEntries.length !== pointerEntries.length}
                title={stagedEntries.length !== pointerEntries.length ? t('pointerBlockedTitle') : undefined}
                onClick={() => { void commitPointer() }}
              >
                {t('commitPointer')}
              </button>
            </div>
          )}

          {renderStatusLists(status, '')}

          <div className={css.gitCommit}>
            <Input
              className={css.gitCommitInput}
              placeholder={t('commitPlaceholder')}
              value={commitMsg}
              disabled={busy}
              onChange={(event) => { setCommitMsg(event.target.value); setCommitError(null) }}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') void commitIn('')
              }}
            />
            <button
              type="button"
              className={css.gitCommitButton}
              disabled={busy || commitMsg.trim() === '' || stagedEntries.length === 0}
              onClick={() => { void commitIn('') }}
            >
              {t('commit')}
            </button>
          </div>
          {commitError !== null && <div className={css.gitError}>{commitError}</div>}

          <div className={css.gitSection}>
            <div className={css.gitSectionHeader}><span>{t('history')}</span></div>
            {logEntries.map(entry => (
              <div
                key={entry.hashFull}
                role="button"
                tabIndex={0}
                className={css.gitLogRow}
                title={`${entry.author} · ${entry.date}\n${entry.hashFull}`}
                onClick={() => { openCommitDiff(entry) }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    openCommitDiff(entry)
                  }
                }}
                onContextMenu={(event) => { openHistoryMenu(event, entry) }}
              >
                <span className={css.gitLogLine1}>
                  <span className={css.gitLogHash}>{entry.hash}</span>
                  <span className={css.gitLogSubject}>{entry.subject}</span>
                </span>
                <span className={css.gitLogLine2}>
                  {refNames(entry.refs).map(ref => (
                    <span key={ref} className={css.gitLogRef}>{ref}</span>
                  ))}
                  <span className={css.gitLogMeta}>{entry.author} · {relativeTime(entry.date)}</span>
                </span>
              </div>
            ))}
            {!logEnded && (
              <button
                type="button"
                className={css.gitLogMore}
                disabled={logLoadingMore || busy}
                onClick={() => { void loadMoreLog() }}
              >
                {logLoadingMore ? t('loading') : t('loadMore')}
              </button>
            )}
          </div>

          {/*
            The one shared file-row context menu, positioned at the right-click
            cursor (portal so the panel's overflow clip cannot crop it).
          */}
          <Menu
            open={fileMenu !== null}
            onClose={() => { setFileMenu(null) }}
            items={[
              { id: 'open', label: t('openEditor'), icon: <IconCodeOutline16 size={14} /> },
              fileMenu?.staged === true
                ? { id: 'stage', label: t('unstage'), icon: <IconTrashOutline16 size={14} /> }
                : { id: 'stage', label: t('stage'), icon: <IconBranchOutline16 size={14} /> },
              ...(fileMenu !== null && !isUntracked(fileMenu.entry)
                ? [{ id: 'discard', label: t('discard'), icon: <IconTrashOutline16 size={14} />, danger: true }]
                : []),
              { type: 'separator', id: 'sep1' },
              { id: 'relative', label: t('copyRelative'), icon: <IconCopyOutline16 size={14} /> },
              { id: 'absolute', label: t('copyAbsolute'), icon: <IconCopyOutline16 size={14} /> },
            ]}
            onSelect={(id) => {
              const target = fileMenu
              if (target === null) return
              setFileMenu(null)
              const chain = target.submodule ?? ''
              const displayPath = displayPathOf(target.entry, chain)
              if (id === 'open') {
                onOpenFile(displayPath)
                return
              }
              if (id === 'stage') {
                void stageEntry(target.entry, target.staged, chain)
                return
              }
              if (id === 'discard') {
                runConfirmed({
                  title: t('discardTitle'),
                  description: t('discardDesc', { path: displayPath }),
                  confirmLabel: t('discard'),
                  onConfirm: () => api.gitDiscard(scope, target.entry.path, chain === '' ? undefined : chain),
                })
                return
              }
              if (id === 'relative') {
                copy(relativeTo(scope.cwd ?? '', displayPath))
                return
              }
              if (id === 'absolute') copy(displayPath)
            }}
            portal
            align="start"
            getAnchorRect={() => (fileMenu === null ? null : new DOMRect(fileMenu.x, fileMenu.y, 0, 0))}
            anchor={<span />}
          />

          {/* The shared history-row context menu. */}
          <Menu
            open={historyMenu !== null}
            onClose={() => { setHistoryMenu(null) }}
            items={[
              { id: 'view', label: t('viewCommitDiff') },
              { id: 'copyShort', label: t('copyShortHash'), icon: <IconCopyOutline16 size={14} /> },
              { id: 'copyFull', label: t('copyFullHash'), icon: <IconCopyOutline16 size={14} /> },
              { id: 'copySubject', label: t('copySubject'), icon: <IconCopyOutline16 size={14} /> },
              { type: 'separator', id: 'sep2' },
              { id: 'revert', label: t('revertCommit'), danger: true },
              { id: 'cherryPick', label: t('cherryPickCommit'), danger: true },
            ]}
            onSelect={(id) => {
              const target = historyMenu
              if (target === null) return
              setHistoryMenu(null)
              if (id === 'view') {
                openCommitDiff(target.entry)
                return
              }
              if (id === 'copyShort') {
                copy(target.entry.hash)
                return
              }
              if (id === 'copyFull') {
                copy(target.entry.hashFull)
                return
              }
              if (id === 'copySubject') {
                copy(target.entry.subject)
                return
              }
              if (id === 'revert') {
                runConfirmed({
                  title: t('revertTitle'),
                  description: t('revertDesc', { subject: target.entry.subject }),
                  confirmLabel: t('revertCommit'),
                  onConfirm: () => api.gitRevert(scope, target.entry.hashFull),
                })
                return
              }
              if (id === 'cherryPick') {
                runConfirmed({
                  title: t('cherryPickTitle'),
                  description: t('cherryPickDesc', { subject: target.entry.subject }),
                  confirmLabel: t('cherryPickCommit'),
                  onConfirm: () => api.gitCherryPick(scope, target.entry.hashFull),
                })
              }
            }}
            portal
            align="start"
            getAnchorRect={() => (historyMenu === null ? null : new DOMRect(historyMenu.x, historyMenu.y, 0, 0))}
            anchor={<span />}
          />

          {/* Destructive actions land here first: Cancel / Confirm. */}
          <Modal
            open={confirm !== null}
            onClose={() => { setConfirm(null) }}
            title={confirm?.title ?? ''}
            closeLabel={t('cancel')}
            footer={(
              <>
                <Button variant="outline" onClick={() => { setConfirm(null) }}>{t('cancel')}</Button>
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => {
                    const pending = confirm
                    if (pending === null) return
                    setConfirm(null)
                    void pending.onConfirm()
                  }}
                >
                  {confirm?.confirmLabel ?? ''}
                </Button>
              </>
            )}
          >
            <p className={css.gitConfirmDesc}>{confirm?.description}</p>
          </Modal>
        </>
      )}
    </div>
  )
}
