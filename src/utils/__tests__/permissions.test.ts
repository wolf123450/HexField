import { describe, it, expect } from 'vitest'
import {
  hasPermission, canAssignRole, outranks, getRoleLevel, getRolePermissions, effectiveRoles,
} from '@/utils/permissions'

const owner = { userId: 'o', roles: ['owner', 'admin'] }
const admin = { userId: 'a', roles: ['admin'] }
const mod   = { userId: 'm', roles: ['moderator'] }
const member = { userId: 'u', roles: ['member'] }
const nobody = { userId: 'n', roles: [] }
const custom = { userId: 'c', roles: ['vip'] }

describe('hasPermission', () => {
  it('ADMINISTRATOR (owner, admin) grants everything', () => {
    for (const s of [owner, admin]) {
      expect(hasPermission(s, 'MANAGE_SERVER')).toBe(true)
      expect(hasPermission(s, 'BAN_MEMBERS')).toBe(true)
    }
  })

  it('moderator: messages and members, not channels / server / bans', () => {
    expect(hasPermission(mod, 'MANAGE_MESSAGES')).toBe(true)
    expect(hasPermission(mod, 'MANAGE_MEMBERS')).toBe(true)
    expect(hasPermission(mod, 'SEND_MESSAGES')).toBe(true)
    expect(hasPermission(mod, 'MANAGE_CHANNELS')).toBe(false)
    expect(hasPermission(mod, 'MANAGE_SERVER')).toBe(false)
    expect(hasPermission(mod, 'BAN_MEMBERS')).toBe(false)
  })

  it('member: day-to-day permissions only', () => {
    for (const f of ['VIEW_CHANNELS', 'SEND_MESSAGES', 'ATTACH_FILES', 'ADD_REACTIONS', 'UPLOAD_EMOJI', 'CREATE_INVITE'] as const) {
      expect(hasPermission(member, f)).toBe(true)
    }
    expect(hasPermission(member, 'MANAGE_MESSAGES')).toBe(false)
  })

  it('no roles or unknown roles grant nothing', () => {
    expect(hasPermission(nobody, 'SEND_MESSAGES')).toBe(false)
    expect(hasPermission(custom, 'SEND_MESSAGES')).toBe(false)
    expect(getRolePermissions('vip')).toEqual([])
    expect(getRoleLevel('vip')).toBe(0)
    // prototype keys are not roles
    expect(getRolePermissions('constructor')).toEqual([])
  })

  it('the server owner holds the owner role whatever its member record says', () => {
    const o = { userId: 'o', roles: ['member'] }
    expect(hasPermission(o, 'MANAGE_SERVER')).toBe(false)
    expect(hasPermission(o, 'MANAGE_SERVER', undefined, { ownerId: 'o' })).toBe(true)
    expect(effectiveRoles(o, { ownerId: 'o' })).toContain('owner')
  })

  it('channel overrides: deny beats the role, allow grants, ADMINISTRATOR beats both', () => {
    const deny = { channelOverride: () => 'deny' as const }
    const allow = { channelOverride: () => 'allow' as const }
    expect(hasPermission(member, 'SEND_MESSAGES', 'ch', deny)).toBe(false)
    expect(hasPermission(member, 'MANAGE_MESSAGES', 'ch', allow)).toBe(true)
    expect(hasPermission(admin, 'SEND_MESSAGES', 'ch', deny)).toBe(true)
    // no channel → overrides are not consulted
    expect(hasPermission(member, 'SEND_MESSAGES', undefined, deny)).toBe(true)
  })
})

describe('canAssignRole / outranks', () => {
  it('owner assigns admin and below, never owner', () => {
    expect(canAssignRole(owner, 'admin')).toBe(true)
    expect(canAssignRole(owner, 'moderator')).toBe(true)
    expect(canAssignRole(owner, 'owner')).toBe(false)
  })

  it('only roles strictly below the assigner', () => {
    expect(canAssignRole(admin, 'admin')).toBe(false)
    expect(canAssignRole(admin, 'moderator')).toBe(true)
    expect(canAssignRole(mod, 'moderator')).toBe(false)
    expect(canAssignRole(mod, 'member')).toBe(true)
    expect(canAssignRole(member, 'member')).toBe(false)
  })

  it('unknown roles are never assignable', () => {
    expect(canAssignRole(owner, 'vip')).toBe(false)
  })

  it('outranks compares highest roles; the owner is never outranked', () => {
    expect(outranks(admin, mod)).toBe(true)
    expect(outranks(mod, admin)).toBe(false)
    expect(outranks(mod, mod)).toBe(false)
    expect(outranks(member, nobody)).toBe(true)
    expect(outranks(admin, { userId: 'o', roles: ['member'] }, { ownerId: 'o' })).toBe(false)
  })
})
