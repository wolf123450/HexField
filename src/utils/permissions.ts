/**
 * Permission model (spec 11): built-in roles, permission flags, role levels and
 * `hasPermission`. Pure functions, no store access — the caller supplies the
 * member, the server owner and (optionally) a channel-override lookup, so the
 * same code runs on the receive path (`mutationAuth`) and in the UI.
 */

export type PermissionFlag =
  | 'VIEW_CHANNELS'
  | 'SEND_MESSAGES'
  | 'ATTACH_FILES'
  | 'ADD_REACTIONS'
  | 'UPLOAD_EMOJI'
  | 'CREATE_INVITE'
  | 'MANAGE_MESSAGES'
  | 'MANAGE_CHANNELS'
  | 'MANAGE_MEMBERS'
  | 'MANAGE_SERVER'
  | 'BAN_MEMBERS'
  | 'ADMINISTRATOR'

export type BuiltInRole = 'owner' | 'admin' | 'moderator' | 'member'

const MEMBER_PERMISSIONS: readonly PermissionFlag[] = [
  'VIEW_CHANNELS', 'SEND_MESSAGES', 'ATTACH_FILES', 'ADD_REACTIONS', 'UPLOAD_EMOJI', 'CREATE_INVITE',
]

/** Level orders roles for "can only act on roles below your own" (spec 11 §3). */
const BUILT_IN_ROLES: Record<BuiltInRole, { level: number; permissions: readonly PermissionFlag[] }> = {
  owner:     { level: 100, permissions: ['ADMINISTRATOR'] },
  admin:     { level: 80,  permissions: ['ADMINISTRATOR'] },
  moderator: { level: 50,  permissions: [...MEMBER_PERMISSIONS, 'MANAGE_MESSAGES', 'MANAGE_MEMBERS'] },
  member:    { level: 10,  permissions: MEMBER_PERMISSIONS },
}

export function isBuiltInRole(role: string): role is BuiltInRole {
  return Object.prototype.hasOwnProperty.call(BUILT_IN_ROLES, role)
}

/** Permissions of a role. Unknown roles grant nothing (custom roles are not implemented). */
export function getRolePermissions(role: string): readonly PermissionFlag[] {
  return isBuiltInRole(role) ? BUILT_IN_ROLES[role].permissions : []
}

/** Level of a role; unknown roles are 0 (below `member`). */
export function getRoleLevel(role: string): number {
  return isBuiltInRole(role) ? BUILT_IN_ROLES[role].level : 0
}

/** The member a permission is evaluated for. */
export interface PermissionSubject {
  userId: string
  roles:  readonly string[]
}

export type OverrideEffect = 'allow' | 'deny'

export interface PermissionContext {
  /** Owner of the server. The owner holds the `owner` role whatever its member record says. */
  ownerId?: string | null
  /** Channel-level override for any of `roles` (spec 11 §2), or null for "inherit". */
  channelOverride?: (channelId: string, roles: readonly string[], permission: PermissionFlag) => OverrideEffect | null
}

/** Roles of a subject, with `owner` added for the server owner. */
export function effectiveRoles(member: PermissionSubject, ctx: PermissionContext = {}): string[] {
  const roles = [...member.roles]
  if (ctx.ownerId && member.userId === ctx.ownerId && !roles.includes('owner')) roles.push('owner')
  return roles
}

export function getHighestRoleLevel(roles: readonly string[]): number {
  return roles.reduce((max, r) => Math.max(max, getRoleLevel(r)), 0)
}

/**
 * Spec 11 §2 resolution order: ADMINISTRATOR → channel deny → channel allow →
 * server-level role permission → deny.
 */
export function hasPermission(
  member: PermissionSubject,
  permission: PermissionFlag,
  channelId?: string,
  ctx: PermissionContext = {},
): boolean {
  const roles = effectiveRoles(member, ctx)
  if (roles.some(r => getRolePermissions(r).includes('ADMINISTRATOR'))) return true
  if (channelId && ctx.channelOverride) {
    const override = ctx.channelOverride(channelId, roles, permission)
    if (override === 'deny') return false
    if (override === 'allow') return true
  }
  return roles.some(r => getRolePermissions(r).includes(permission))
}

/** True when `actor`'s highest role is strictly above `target`'s (the owner is never outranked). */
export function outranks(actor: PermissionSubject, target: PermissionSubject, ctx: PermissionContext = {}): boolean {
  return getHighestRoleLevel(effectiveRoles(actor, ctx)) > getHighestRoleLevel(effectiveRoles(target, ctx))
}

/**
 * May `assigner` assign or revoke `roleName`? Needs MANAGE_MEMBERS and a role
 * strictly above the one being assigned. `owner` is never assignable: ownership
 * transfer is a separate flow (not implemented), so no role mutation can create
 * a second owner. Unknown roles are refused.
 */
export function canAssignRole(assigner: PermissionSubject, roleName: string, ctx: PermissionContext = {}): boolean {
  if (roleName === 'owner' || !isBuiltInRole(roleName)) return false
  return hasPermission(assigner, 'MANAGE_MEMBERS', undefined, ctx) &&
    getHighestRoleLevel(effectiveRoles(assigner, ctx)) > getRoleLevel(roleName)
}
