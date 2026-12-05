import { authRequest } from './authApi'
import type { ReportTargetType } from './reportReasons'

// Admin console API helpers (migrated to TypeScript, issue #20).

export function getAdminOverview(): Promise<unknown> {
  return authRequest('/api/admin/overview')
}

export function listAdminLeads(status = 'all'): Promise<unknown> {
  const query = status && status !== 'all' ? `?status=${encodeURIComponent(status)}` : ''
  return authRequest(`/api/admin/leads${query}`)
}

export function updateAdminLead(id: string, { status }: { status: string }): Promise<unknown> {
  return authRequest(`/api/admin/leads/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  })
}

export function listAdminCampaigns(status = 'all'): Promise<unknown> {
  const query = status && status !== 'all' ? `?status=${encodeURIComponent(status)}` : ''
  return authRequest(`/api/admin/campaigns${query}`)
}

/**
 * `updatedAt` is the campaign's own, as the list sent it: the server answers
 * 409 when the advertiser changed the campaign since, so an approval always
 * matches the creative the admin saw.
 */
export function updateAdminCampaign(id: string, { status, updatedAt }: { status: string; updatedAt: string }): Promise<unknown> {
  return authRequest(`/api/admin/campaigns/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status, updatedAt }),
  })
}

export function listAdminAdvertisers(): Promise<unknown> {
  return authRequest('/api/admin/advertisers')
}

export function createAdminAdvertiser(input: {
  email: string
  password: string
  companyName: string
  contactName: string
  leadId?: string | null
}): Promise<unknown> {
  return authRequest('/api/admin/advertisers', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function clearAdminPurdueLink(input: {
  purdueEmail?: string
  userId?: string
}): Promise<unknown> {
  return authRequest('/api/admin/purdue-links/clear', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

/** Campus Bord's one read a day, as the server sees it (campusBordStatus in src/routes/campusEvents.mjs). */
export type CampusBordStatus = {
  /** CAMPUS_EVENTS_CAMPUS_BORD */
  enabled: boolean
  /** The server's timer reads it daily (SCHEDULED_JOBS_IN_PROCESS). */
  scheduled: boolean
  /** On the campus clock, "11:15". */
  readAt: string
  nextReadAt: string | null
  /** When today's read succeeded, or null. */
  readTodayAt: string | null
  /** The server process's last read, which a restart forgets. */
  lastRead: { at: string; ok: boolean; listings: number; merged: number; rows: number; error: string | null } | null
  canRead: boolean
  /** Why Read now is off, or null. */
  blocked: string | null
}

export async function getAdminCampusBord(): Promise<CampusBordStatus> {
  const data = (await authRequest('/api/admin/campus-bord')) as { campusBord: CampusBordStatus }
  return data.campusBord
}

/** Reads Campus Bord now; the answer is the status after the read. */
export async function readAdminCampusBord(): Promise<CampusBordStatus> {
  const data = (await authRequest('/api/admin/campus-bord/read', { method: 'POST' })) as { campusBord: CampusBordStatus }
  return data.campusBord
}

// Soft-delete moderation: list content users soft-deleted, then restore it or
// permanently (hard) delete it. `type` must match the server whitelist.
export type DeletedContentType = 'board' | 'marketplace' | 'lost-found' | 'guide' | 'deals' | 'study-groups'

export function listDeletedItems(type: DeletedContentType): Promise<unknown> {
  return authRequest(`/api/admin/deleted/${type}`)
}

export function restoreDeletedItem(type: DeletedContentType, id: string): Promise<unknown> {
  return authRequest(`/api/admin/deleted/${type}/${encodeURIComponent(id)}/restore`, {
    method: 'POST',
  })
}

export function hardDeleteItem(type: DeletedContentType, id: string): Promise<unknown> {
  return authRequest(`/api/admin/deleted/${type}/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

// Live-content takedown (issue #195): preview a live row by id, then remove it
// through that type's own DELETE route, which lets admins past the owner check
// (deals are admin-only already). The row lands in the deleted list, so a
// takedown is a soft delete an admin can restore.
const TAKEDOWN_PATHS: Record<DeletedContentType, string> = {
  board: '/api/board/posts',
  marketplace: '/api/marketplace',
  'lost-found': '/api/lost-found',
  guide: '/api/guide',
  deals: '/api/deals',
  'study-groups': '/api/study-groups',
}

export function getLiveContent(type: DeletedContentType, id: string): Promise<unknown> {
  return authRequest(`/api/admin/content/${type}/${encodeURIComponent(id)}`)
}

export function takeDownContent(type: DeletedContentType, id: string): Promise<unknown> {
  return authRequest(`${TAKEDOWN_PATHS[type]}/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

// Auto-hidden marketplace listings (issue #204). Three distinct reports hide a
// listing on their own; these routes are the only way back out. Un-hiding also
// clears that listing's reports, so the same three cannot re-hide it, and a
// takedown soft-deletes it into the deleted list above.
export function listHiddenMarketplace(): Promise<unknown> {
  return authRequest('/api/admin/hidden/marketplace')
}

export function unhideMarketplaceListing(id: string): Promise<unknown> {
  return authRequest(`/api/admin/hidden/marketplace/${encodeURIComponent(id)}/unhide`, {
    method: 'POST',
  })
}

export function takeDownHiddenListing(id: string): Promise<unknown> {
  return authRequest(`/api/admin/hidden/marketplace/${encodeURIComponent(id)}/takedown`, {
    method: 'POST',
  })
}

// The report queue (issue #192): what students reported on board posts and
// replies, lost and found items, guide recommendations, study groups,
// marketplace listings and users. An admin opens the content, takes it down
// through the helpers above, and resolves or dismisses the report here.
export type ReportStatus = 'open' | 'resolved' | 'dismissed'
export type { ReportTargetType }

export type ContentReport = {
  id: string
  targetType: ReportTargetType
  targetId: string
  reason: string
  details: string
  status: ReportStatus
  createdAt: string
  reporter: { id: string; displayName: string | null }
  target: {
    title: string
    authorId: string | null
    authorName: string | null
    deleted: boolean
    hidden: boolean
  } | null
}

export function listReports(status: ReportStatus): Promise<unknown> {
  return authRequest(`/api/admin/reports?status=${encodeURIComponent(status)}`)
}

export function closeReport(id: string, status: 'resolved' | 'dismissed'): Promise<unknown> {
  return authRequest(`/api/admin/reports/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  })
}

// The photo queue (#504): marketplace listings whose photos wait for an admin
// before other students see them, from src/routes/adminPhotoReview.mjs.
// Approve and reject send back the listing's updatedAt from the queue, so a
// listing the seller edited since answers 409 instead of being decided on
// photos the admin did not see.
export type PhotoReviewListing = {
  id: string
  title: string
  description: string
  category: string
  status: string
  hidden: boolean
  createdAt: string
  updatedAt: string
  images: string[]
  seller: { id: string; displayName: string | null }
}

export function listPhotoReview(): Promise<unknown> {
  return authRequest('/api/admin/photo-review')
}

export function decideListingPhotos(id: string, decision: 'approve' | 'reject', updatedAt: string): Promise<unknown> {
  return authRequest(`/api/admin/photo-review/${encodeURIComponent(id)}/${decision}`, {
    method: 'POST',
    body: JSON.stringify({ updatedAt }),
  })
}
