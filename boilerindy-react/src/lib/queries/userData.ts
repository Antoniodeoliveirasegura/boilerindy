import { queryOptions, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useAuth } from '../../context/AuthContext'
import { authRequest, type ApiRequestError } from '../authApi'
import { applyFollow, normalizeClubFollows, organizationKeyOf, type Club, type ClubFollows } from '../clubs'
import { listPasskeys } from '../supabase'
import { shouldRetry } from '../queryClient'

// The signed-in reads that several pages repeat, through the query cache
// (issue #327): the calendar window, the class list, the calendar categories,
// the task metadata, the blocked users (issue #192) and the Purdue email
// verification status (issue #181). Every key carries the user id, so two
// accounts on one browser never see each other's rows, and nothing under
// ['me', ...] is ever written to storage (queryClient.ts excludes it;
// AuthContext clears the client on sign-out). The fetcher is authRequest, so a
// 401 still sends the browser to sign in. docs/client-cache.md has the map.

/**
 * `shared` asks for the shared campus events too (issue #30), which the server
 * adds while its feed is on. Only the Events and Free Food window asks, so they
 * never reach Assignments or Home, where a row can be marked done.
 */
export type CalendarParams = { categories?: string; limit?: number; from?: string; shared?: boolean }

/** The window the Events and Free Food pages both read: one entry for the two of them. */
export const CAMPUS_EVENTS_CALENDAR: CalendarParams = { categories: 'campus_event,event,deadline', limit: 500, shared: true }
export type ClassesParams = { limit?: number; mode?: string }

export type Completion = { calendar_item_id?: string; completed_at?: string }
export type ManualTaskRow = {
  id: string
  title?: string
  startTime?: string | null
  completedAt?: string | null
  [key: string]: unknown
}
export type TaskMeta = {
  completions: Completion[]
  manualTasks: ManualTaskRow[]
  /** The server has no task tables yet (a 503 in disguise): the page falls back to the device store. */
  unavailable?: boolean
  local?: boolean
}
/** One completion toggle: the item, whether it is a manual task, and the state it should have next. */
export type ToggleInput = { id: string; isManual: boolean; completed: boolean }
/** A row of GET /api/me/blocks: someone the student blocked. */
export type BlockedUser = { userId: string; displayName: string; createdAt: string }
/** GET /api/me/purdue-email/status: the link, and the code waiting to be typed, if any. */
export type PurdueEmailStatus = {
  linked: boolean
  purdueEmail: string | null
  pending: { email: string; expiresAt: string; attemptsLeft: number } | null
}

/**
 * Midnight at the start of the local day `daysAgo` days back, as an ISO
 * instant. A "now minus 14 days" computed at call time is a new value on
 * every mount, which would give every mount its own cache entry; rounding to
 * the day keeps the key stable until the next local midnight.
 */
export function startOfLocalDayIso(daysAgo = 0, now: Date = new Date()): string {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).toISOString()
}

function normalizeCalendarParams(params: CalendarParams) {
  return { categories: params.categories ?? '', limit: params.limit ?? 0, from: params.from ?? '', shared: params.shared ?? false }
}

function normalizeClassesParams(params: ClassesParams) {
  return { limit: params.limit ?? 0, mode: params.mode ?? '' }
}

export function calendarUrl(params: CalendarParams): string {
  const search = new URLSearchParams()
  if (params.categories) search.set('categories', params.categories)
  if (params.limit) search.set('limit', String(params.limit))
  if (params.from) search.set('from', params.from)
  if (params.shared) search.set('shared', '1')
  const query = search.toString()
  return `/api/me/calendar${query ? `?${query}` : ''}`
}

export function classesUrl(params: ClassesParams): string {
  const search = new URLSearchParams()
  if (params.limit) search.set('limit', String(params.limit))
  if (params.mode) search.set('mode', params.mode)
  const query = search.toString()
  return `/api/me/classes${query ? `?${query}` : ''}`
}

/** Every per-user key starts with ['me', userId], which is what keeps it out of storage and lets sign-out drop it. */
export const userKeys = {
  root: (userId: string) => ['me', userId] as const,
  calendar: (userId: string, params: CalendarParams) => ['me', userId, 'calendar', normalizeCalendarParams(params)] as const,
  classes: (userId: string, params: ClassesParams) => ['me', userId, 'classes', normalizeClassesParams(params)] as const,
  calendarCategories: (userId: string) => ['me', userId, 'calendar-categories'] as const,
  taskMeta: (userId: string) => ['me', userId, 'tasks', 'meta'] as const,
  blocks: (userId: string) => ['me', userId, 'blocks'] as const,
  purdueEmail: (userId: string) => ['me', userId, 'purdue-email'] as const,
  diningFavorites: (userId: string) => ['me', userId, 'dining-favorites'] as const,
  clubFollows: (userId: string) => ['me', userId, 'club-follows'] as const,
  passkeys: (userId: string) => ['me', userId, 'passkeys'] as const,
  /** Every calendar window, whatever its params: the prefix a follow invalidates. */
  calendars: (userId: string) => ['me', userId, 'calendar'] as const,
}

export function myCalendarQuery<T>(userId: string | null, params: CalendarParams) {
  return queryOptions({
    queryKey: userKeys.calendar(userId ?? '', params),
    queryFn: ({ signal }) => authRequest(calendarUrl(params), { signal }) as Promise<{ items?: T[] }>,
    enabled: Boolean(userId),
  })
}

export function myClassesQuery<T, M = { totalInTerm?: number; selectedTermLabel?: string }>(
  userId: string | null,
  params: ClassesParams,
) {
  return queryOptions({
    queryKey: userKeys.classes(userId ?? '', params),
    queryFn: ({ signal }) => authRequest(classesUrl(params), { signal }) as Promise<{ items?: T[]; meta?: M }>,
    enabled: Boolean(userId),
  })
}

export function myCalendarCategoriesQuery<T>(userId: string | null) {
  return queryOptions({
    queryKey: userKeys.calendarCategories(userId ?? ''),
    queryFn: ({ signal }) => authRequest('/api/me/calendar/categories', { signal }) as Promise<{ categories?: T[] }>,
    enabled: Boolean(userId),
  })
}

/**
 * GET /api/me/tasks/meta, normalized to the shape the Tasks page works with.
 * The arrays are copied so the cached snapshot owns its rows: TanStack keeps
 * the old object when a refetch is deep-equal to it, so a caller that mutated
 * the arrays it was handed could otherwise hide a change from every observer.
 */
export async function fetchTaskMeta(signal?: AbortSignal): Promise<TaskMeta> {
  const meta = (await authRequest('/api/me/tasks/meta', { signal })) as Partial<TaskMeta> | null
  return {
    completions: Array.isArray(meta?.completions) ? meta.completions.map((c) => ({ ...c })) : [],
    manualTasks: Array.isArray(meta?.manualTasks) ? meta.manualTasks.map((t) => ({ ...t })) : [],
    unavailable: meta?.unavailable === true,
    local: false,
  }
}

export function taskMetaQuery(userId: string | null) {
  return queryOptions({
    queryKey: userKeys.taskMeta(userId ?? ''),
    queryFn: ({ signal }) => fetchTaskMeta(signal),
    enabled: Boolean(userId),
    // Retried like the other per-user reads. Only the server's own "no task
    // tables" answer (unavailable) sends the Tasks page to the device store; a
    // failed read used to do the same, which hid every task on the account
    // after one blip, so a blip is now ridden out and a lasting failure is
    // shown with a way to try again.
  })
}

/**
 * GET /api/me/blocks: the users the student blocked, newest first. Blocks made
 * by other people take effect but are never listed. Both block routes and
 * unblocking call invalidateUserQueries, which refreshes it.
 */
export function myBlocksQuery(userId: string | null) {
  return queryOptions({
    queryKey: userKeys.blocks(userId ?? ''),
    queryFn: async ({ signal }) => {
      const data = (await authRequest('/api/me/blocks', { signal })) as { blocks?: BlockedUser[] } | null
      return Array.isArray(data?.blocks) ? data.blocks : []
    },
    enabled: Boolean(userId),
  })
}

/**
 * The account's passkeys, for the Passkeys card in Settings (issue #446).
 * Read from Supabase Auth with this browser's Supabase session, not from the
 * API, so a 401 does not send the browser to sign in. No retries: without a
 * Supabase session every try fails the same way.
 */
export function myPasskeysQuery(userId: string | null) {
  return queryOptions({
    queryKey: userKeys.passkeys(userId ?? ''),
    queryFn: listPasskeys,
    enabled: Boolean(userId),
    retry: false,
  })
}

/** The status answer with every field defined, whatever the server left out. */
export function normalizePurdueEmailStatus(data: unknown): PurdueEmailStatus {
  const d = (data ?? {}) as Partial<PurdueEmailStatus>
  const p = d.pending
  return {
    linked: d.linked === true,
    purdueEmail: typeof d.purdueEmail === 'string' && d.purdueEmail ? d.purdueEmail : null,
    pending:
      p && typeof p.email === 'string'
        ? { email: p.email, expiresAt: String(p.expiresAt ?? ''), attemptsLeft: Number(p.attemptsLeft) || 0 }
        : null,
  }
}

/**
 * GET /api/me/purdue-email/status, for the Purdue email card (issue #181):
 * it resumes a code sent before a reload. The code request and the check
 * both invalidate it. No retries: the card works without it (it offers to
 * send a code), and three retries of a 503 would hold it on a spinner.
 */
export function purdueEmailStatusQuery(userId: string | null) {
  return queryOptions({
    queryKey: userKeys.purdueEmail(userId ?? ''),
    queryFn: async ({ signal }) => normalizePurdueEmailStatus(await authRequest('/api/me/purdue-email/status', { signal })),
    enabled: Boolean(userId),
    retry: false,
  })
}

/**
 * GET /api/me/dining/favorites, as the normalized names the server stores, for
 * Home's favorite-dish alert (issue #469). The Dining page keeps its own copy
 * for the stars. No retries: the alert is a nicety, and the route already
 * answers an empty list when the table is missing.
 */
export function myDiningFavoritesQuery(userId: string | null) {
  return queryOptions({
    queryKey: userKeys.diningFavorites(userId ?? ''),
    queryFn: async ({ signal }) => {
      const data = (await authRequest('/api/me/dining/favorites', { signal })) as { favorites?: unknown } | null
      return Array.isArray(data?.favorites) ? data.favorites.filter((f): f is string => typeof f === 'string') : []
    },
    enabled: Boolean(userId),
    retry: false,
  })
}

/** A `*_schema_missing` answer is the server saying the feature is not set up yet: retrying cannot fix it. */
export function retryUnlessSchemaMissing(failureCount: number, error: unknown): boolean {
  const code = (error as ApiRequestError | null)?.code
  if (typeof code === 'string' && code.endsWith('_schema_missing')) return false
  return shouldRetry(failureCount, error)
}

/**
 * GET /api/me/club-follows (issue #16): the clubs the student follows, for
 * the Follow toggles and the Following view on /clubs. Before README step 48
 * it fails at once with `club_follows_schema_missing`, and the page then
 * offers no follow UI at all.
 */
export function myClubFollowsQuery(userId: string | null) {
  return queryOptions({
    queryKey: userKeys.clubFollows(userId ?? ''),
    queryFn: async ({ signal }) => normalizeClubFollows(await authRequest('/api/me/club-follows', { signal })),
    enabled: Boolean(userId),
    retry: retryUnlessSchemaMissing,
  })
}

/** What one Follow toggle asks for: the club, and whether it should be followed after. */
export type ClubFollowInput = { club: Club; following: boolean }

/**
 * Follow or unfollow one club. The toggle flips in the cached follows at once
 * (after cancelling a follows fetch in flight), then PUT or DELETE
 * /api/me/club-follows/:organizationKey runs; a failure flips that club back
 * alone, so a second toggle that landed meanwhile keeps its own change. Either
 * way the follows are refetched, and so is every calendar window, whose
 * shared rows say which clubs are followed (the Events and Free Food pill).
 */
export function useToggleClubFollow(userId: string | null) {
  const queryClient = useQueryClient()
  const queryKey = userKeys.clubFollows(userId ?? '')
  return useMutation({
    mutationFn: async ({ club, following }: ClubFollowInput) => {
      await authRequest(`/api/me/club-follows/${encodeURIComponent(organizationKeyOf(club))}`, { method: following ? 'PUT' : 'DELETE' })
    },
    onMutate: async ({ club, following }) => {
      await queryClient.cancelQueries({ queryKey })
      const previous = queryClient.getQueryData<ClubFollows>(queryKey)
      if (previous) queryClient.setQueryData<ClubFollows>(queryKey, applyFollow(previous, club, following))
      return { previous }
    },
    onError: (_error, { club, following }, context) => {
      if (!context?.previous) return
      queryClient.setQueryData<ClubFollows>(queryKey, (current) => (current ? applyFollow(current, club, !following) : current))
    },
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey }),
        queryClient.invalidateQueries({ queryKey: userKeys.calendars(userId ?? '') }),
      ]),
  })
}

/** Mark every per-user row stale after a write that changes them elsewhere (a feed link, a sync, a source deletion, a block, a Purdue link). */
export function invalidateUserQueries(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: ['me'] })
}

/**
 * Forget every per-user row (sign-out, a session that ended elsewhere) and
 * abort their fetches, leaving the public entries and the persisted snapshot
 * they feed alone.
 */
export function dropUserQueries(queryClient: QueryClient): void {
  void queryClient.cancelQueries({ queryKey: ['me'] })
  queryClient.removeQueries({ queryKey: ['me'] })
}

/** The signed-in user's id from the auth context, or null while signed out. */
export function useUserId(): string | null {
  const { user } = useAuth()
  return (user?.id as string | undefined) ?? null
}

/**
 * `enabled: false` holds the read even with a user, for a page signed-out
 * visitors can open (lib/publicPreview.ts): it waits until auth has settled,
 * since a read while a cold load re-mints the cookie would 401 and send a
 * signed-in student to /login.
 */
export function useMyCalendar<T = Record<string, unknown>>(params: CalendarParams, { enabled = true }: { enabled?: boolean } = {}) {
  const userId = useUserId()
  return useQuery({ ...myCalendarQuery<T>(userId, params), enabled: enabled && Boolean(userId) })
}

export function useMyClasses<T = Record<string, unknown>, M = { totalInTerm?: number; selectedTermLabel?: string }>(
  params: ClassesParams,
) {
  return useQuery(myClassesQuery<T, M>(useUserId(), params))
}

export function useMyCalendarCategories<T = { id: string; label?: string; count?: number }>() {
  return useQuery(myCalendarCategoriesQuery<T>(useUserId()))
}

export function useTaskMeta() {
  return useQuery(taskMetaQuery(useUserId()))
}

export function useMyBlocks() {
  return useQuery(myBlocksQuery(useUserId()))
}

export function useMyPasskeys({ enabled = true }: { enabled?: boolean } = {}) {
  const userId = useUserId()
  return useQuery({ ...myPasskeysQuery(userId), enabled: enabled && Boolean(userId) })
}

export function usePurdueEmailStatus() {
  return useQuery(purdueEmailStatusQuery(useUserId()))
}

export function useMyDiningFavorites() {
  return useQuery(myDiningFavoritesQuery(useUserId()))
}

export function useMyClubFollows() {
  return useQuery(myClubFollowsQuery(useUserId()))
}

/** The task metadata with one toggle applied, the way the server will store it. */
export function applyToggleToMeta(meta: TaskMeta, input: ToggleInput, now: string = new Date().toISOString()): TaskMeta {
  if (input.isManual) {
    return {
      ...meta,
      manualTasks: (meta.manualTasks || []).map((t) => (t.id === input.id ? { ...t, completedAt: input.completed ? now : null } : t)),
    }
  }
  const completions = (meta.completions || []).filter((c) => c.calendar_item_id !== input.id)
  if (input.completed) completions.push({ calendar_item_id: input.id, completed_at: now })
  return { ...meta, completions }
}

/**
 * Optimistic task completion. The tick lands in the cached metadata at once
 * (onMutate, after cancelling any metadata fetch in flight so it cannot land
 * on top), then the server call runs. Any failure undoes the tick: a refusal
 * (the user-write limiter's 429, a 404 for an item a sync removed), no
 * response, or a 5xx. The page shows why. A tick kept after a failed call
 * used to be saved on this device alone, which switched the page to the
 * device store and kept every later tick off the account. Either way the
 * metadata is invalidated afterwards, so the cache ends on the server's truth.
 */
export function useToggleTaskCompletion(userId: string | null) {
  const queryClient = useQueryClient()
  const queryKey = userKeys.taskMeta(userId ?? '')
  return useMutation({
    mutationFn: async (input: ToggleInput) => {
      if (input.isManual) {
        await authRequest(`/api/me/tasks/manual/${input.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ completed: input.completed }),
        })
      } else {
        await authRequest('/api/me/tasks/calendar/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ calendarItemId: input.id, completed: input.completed }),
        })
      }
    },
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey })
      const previous = queryClient.getQueryData<TaskMeta>(queryKey)
      if (previous) queryClient.setQueryData<TaskMeta>(queryKey, applyToggleToMeta(previous, input))
      return { previous }
    },
    onError: (_error, input, context) => {
      // Undo this toggle alone, on whatever the cache holds now, so a second
      // tick that landed while this one was in flight keeps its own patch;
      // restoring the snapshot would wipe it until its own refetch.
      if (!context?.previous) return
      queryClient.setQueryData<TaskMeta>(queryKey, (current) =>
        current ? applyToggleToMeta(current, { ...input, completed: !input.completed }) : current,
      )
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  })
}
