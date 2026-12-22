/**
 * Which archives to keep (RFC §7): restic's `--keep-daily/--keep-weekly/--keep-monthly`.
 *
 * Going from newest to oldest, an archive is kept when it is the newest one of a day (UTC) and
 * fewer than `daily` days have been kept so far; the same for ISO weeks and months. An archive
 * kept by any rule stays. The newest archive always stays, whatever the settings say, so `clean`
 * can never delete the last backup.
 *
 * Periods count only days (weeks, months) that **have** archives: a server that was off for a
 * month does not lose its older backups because the calendar moved on.
 *
 * @module
 */
import type { RetentionSettings } from './settings.ts'
import type { ArchiveInfo } from './storage.ts'

function day(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function month(date: Date): string {
  return date.toISOString().slice(0, 7)
}

/**
 * The ISO 8601 week of a date (`2026-W50`), in UTC.
 *
 * @example
 * isoWeek(new Date('2026-12-13T00:00:00Z')) // '2026-W50'
 */
export function isoWeek(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const weekday = d.getUTCDay() === 0 ? 7 : d.getUTCDay()
  d.setUTCDate(d.getUTCDate() + 4 - weekday) // the Thursday of this week decides its year
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1)
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

/**
 * Split archives into those to keep and those to delete.
 *
 * @example
 * const { keep, remove } = selectForDeletion(archives, { daily: 7, weekly: 4, monthly: 6 })
 */
export function selectForDeletion(
  archives: readonly ArchiveInfo[],
  retention: RetentionSettings,
): { readonly keep: readonly ArchiveInfo[]; readonly remove: readonly ArchiveInfo[] } {
  const newestFirst = [...archives].sort((a, b) => b.id.localeCompare(a.id))
  const rules: {
    readonly limit: number
    readonly period: (date: Date) => string
    readonly seen: Set<string>
  }[] = [
    { limit: retention.daily, period: day, seen: new Set() },
    { limit: retention.weekly, period: isoWeek, seen: new Set() },
    { limit: retention.monthly, period: month, seen: new Set() },
  ]
  const keep: ArchiveInfo[] = []
  const remove: ArchiveInfo[] = []
  newestFirst.forEach((archive, index) => {
    let kept = index === 0
    for (const rule of rules) {
      const period = rule.period(archive.createdAt)
      if (rule.seen.has(period) || rule.seen.size >= rule.limit) continue
      rule.seen.add(period)
      kept = true
    }
    ;(kept ? keep : remove).push(archive)
  })
  return { keep, remove }
}
