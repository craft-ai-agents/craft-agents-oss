/**
 * usePageGroups / usePageGroupCommands
 *
 * `usePageGroups` loads the workspace's page groups into `pageGroupsAtom` and
 * keeps them in sync with the `pages:groupsChanged` push. Mount it once (next
 * to `usePages`); everything else reads the atom.
 *
 * `usePageGroupCommands` applies a command. Moves, renames and deletes show at
 * once: the same pure function the server runs (`applyPageGroupCommand`) is
 * applied to the atom, then the server's answer replaces it. While commands
 * are in flight, pushes and earlier answers are ignored, so the echo of an
 * earlier command cannot undo a later one on screen; the answer to the last
 * command is the state the server ended up with.
 */

import { useCallback, useEffect } from 'react'
import { useSetAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'
import { pageGroupsAtom, pageGroupsSupportedAtom, pagesAtom } from '@/atoms/pages'
import { applyPageGroupCommand, PageGroupCommandError } from '@craft-agent/shared/pages/groups'
import type { PageGroup, PageGroupCommand } from '@craft-agent/shared/pages/types'

/** Commands sent and not yet answered, per workspace (shared by the hook's users). */
const inFlightCommands = new Map<string, number>()

function isBusy(workspaceId: string): boolean {
  return (inFlightCommands.get(workspaceId) ?? 0) > 0
}

async function fetchGroups(workspaceId: string): Promise<PageGroup[]> {
  const groups = await window.electronAPI.getPageGroups(workspaceId)
  return Array.isArray(groups) ? groups : []
}

export function usePageGroups(activeWorkspaceId: string | null | undefined): void {
  const setGroups = useSetAtom(pageGroupsAtom)
  const setSupported = useSetAtom(pageGroupsSupportedAtom)

  const refresh = useCallback(async () => {
    if (!activeWorkspaceId) {
      setGroups([])
      setSupported(false)
      return
    }
    try {
      const groups = await fetchGroups(activeWorkspaceId)
      if (isBusy(activeWorkspaceId)) return
      setGroups(groups)
      setSupported(true)
    } catch {
      // A server from before page groups rejects the unknown channel.
      setGroups([])
      setSupported(false)
    }
  }, [activeWorkspaceId, setGroups, setSupported])

  useEffect(() => {
    setGroups([])
    setSupported(false)
    void refresh()
  }, [refresh, setGroups, setSupported])

  useEffect(() => {
    if (!activeWorkspaceId) return
    const off = window.electronAPI.onPageGroupsChanged((workspaceId, groups) => {
      if (isBusy(activeWorkspaceId)) return
      // Watcher pushes carry the config workspace id while the Web UI knows its
      // workspace by slug: on a mismatch re-read instead of dropping (as usePages does).
      if (workspaceId === activeWorkspaceId && Array.isArray(groups)) {
        setGroups(groups)
        setSupported(true)
      } else {
        void refresh()
      }
    })
    return () => {
      if (typeof off === 'function') off()
    }
  }, [activeWorkspaceId, setGroups, setSupported, refresh])
}

export interface PageGroupCommands {
  /** Apply one command. Resolves with the new groups, or null when it was refused or failed (a toast says so). */
  run: (command: PageGroupCommand) => Promise<PageGroup[] | null>
}

export function usePageGroupCommands(activeWorkspaceId: string | null | undefined): PageGroupCommands {
  const store = useStore()
  const { t } = useTranslation()

  const run = useCallback(
    async (command: PageGroupCommand): Promise<PageGroup[] | null> => {
      if (!activeWorkspaceId) return null
      const workspaceId = activeWorkspaceId

      // A new group gets its id from the server, so `create` waits for the answer;
      // everything else is shown at once.
      if (command.type !== 'create') {
        try {
          const optimistic = applyPageGroupCommand(
            { schemaVersion: 1, groups: store.get(pageGroupsAtom) },
            command,
            {
              existingPageIds: store.get(pagesAtom).map(page => page.config.id),
              newGroup: { id: '', createdAt: 0 },
            },
          )
          store.set(pageGroupsAtom, optimistic.groups)
        } catch (error) {
          if (!(error instanceof PageGroupCommandError)) throw error
          // The server refuses it for the same reason; ask it, so its message is the one shown.
        }
      }

      inFlightCommands.set(workspaceId, (inFlightCommands.get(workspaceId) ?? 0) + 1)
      let result: PageGroup[] | null = null
      let failure: unknown = null
      try {
        result = await window.electronAPI.pageGroupCommand(workspaceId, command)
      } catch (error) {
        failure = error
      }
      const remaining = (inFlightCommands.get(workspaceId) ?? 1) - 1
      if (remaining > 0) inFlightCommands.set(workspaceId, remaining)
      else inFlightCommands.delete(workspaceId)

      if (failure !== null) {
        toast.error(t('toast.pageGroupFailed'), {
          description: failure instanceof Error ? failure.message : String(failure),
        })
      }
      // Settle on the server's state once nothing is in flight: the last answer,
      // or a fresh read when the last command failed.
      if (remaining === 0) {
        if (result) {
          store.set(pageGroupsAtom, result)
        } else {
          try {
            store.set(pageGroupsAtom, await fetchGroups(workspaceId))
          } catch {
            // Keep what is shown; the next push or reload corrects it.
          }
        }
      }
      return result
    },
    [activeWorkspaceId, store, t],
  )

  return { run }
}
