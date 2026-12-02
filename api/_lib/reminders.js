// Pure helpers for scheduling reminder emails in each organiser's own timezone.
// No database or network access here, so these can be unit tested on their own.

export const DEFAULT_TIMEZONE = 'Australia/Melbourne' // what old events/profiles fell back to
export const DEFAULT_REMINDER_TIME = '09:00'
export const DEFAULT_DAYS_BEFORE = 2
// How late a reminder may still go out if a scheduled run was missed (e.g. cron outage).
export const CATCH_UP_HOURS = 36

// Email reminders are a paid feature: Free accounts (or no plan) don't get them.
export function planHasReminders(plan) {
  return !!plan && plan !== 'free'
}

export function isValidTimezone(tz) {
  if (!tz || typeof tz !== 'string') return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

// Offset (ms) of `tz` from UTC at the given instant. Positive east of UTC.
function tzOffsetMs(date, tz) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(date).map(p => [p.type, p.value])
  )
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second)
  return asUtc - Math.floor(date.getTime() / 1000) * 1000
}

// Converts a wall-clock date + time in `tz` to the real UTC instant.
// DST-safe: a time skipped by a spring-forward is moved forward by the gap,
// and an ambiguous time during fall-back uses the first occurrence.
export function zonedDateTimeToUtc(dateStr, timeStr, tz) {
  const [y, mo, d] = String(dateStr).split('-').map(Number)
  const [h, mi] = String(timeStr || '00:00').split(':').map(Number)
  if (![y, mo, d, h, mi].every(Number.isFinite)) return null
  const wallAsUtc = Date.UTC(y, mo - 1, d, h, mi)
  const offsetA = tzOffsetMs(new Date(wallAsUtc), tz)
  let guess = wallAsUtc - offsetA
  const offsetB = tzOffsetMs(new Date(guess), tz)
  if (offsetB !== offsetA) {
    const alt = wallAsUtc - offsetB
    // Prefer the candidate that maps back to the requested wall time.
    guess = tzOffsetMs(new Date(alt), tz) === offsetB ? Math.min(alt, guess) : guess
  }
  return new Date(guess)
}

// Subtracts whole calendar days from a YYYY-MM-DD string.
export function shiftDate(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d - days))
  return dt.toISOString().slice(0, 10)
}

function normaliseTime(t) {
  if (!t || typeof t !== 'string') return null
  const m = t.match(/^(\d{1,2}):(\d{2})/)
  if (!m) return null
  const h = +m[1], mi = +m[2]
  if (h > 23 || mi > 59) return null
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`
}

// Works out the reminder settings for an event, tolerating events created
// before the reminder columns existed (they get the old behaviour: 9am, 2 days before).
// The timezone is the organiser's account timezone (set once in Settings).
export function reminderSettings(event, profileTimezone) {
  const tz = isValidTimezone(profileTimezone) ? profileTimezone : DEFAULT_TIMEZONE
  const days = Number.isInteger(event.reminder_days_before) && event.reminder_days_before >= 0 && event.reminder_days_before <= 14
    ? event.reminder_days_before
    : DEFAULT_DAYS_BEFORE
  const time = normaliseTime(event.reminder_time) || DEFAULT_REMINDER_TIME
  const enabled = event.reminder_enabled !== false
  return { timezone: tz, daysBefore: days, time, enabled }
}

// When the event starts, as a UTC instant (midnight local time if no start time is set).
export function eventStartUtc(event, timezone) {
  if (!event.event_date) return null
  const t = normaliseTime(event.event_time) || '00:00'
  return zonedDateTimeToUtc(event.event_date, t, timezone)
}

// The UTC instant the reminder should go out, or null if the event has no date.
export function reminderDueAt(event, settings) {
  if (!event.event_date) return null
  return zonedDateTimeToUtc(shiftDate(event.event_date, settings.daysBefore), settings.time, settings.timezone)
}

// Decides whether a scheduled run at `now` should send this event's reminder.
// Returns { send: boolean, dueAt: Date|null, reason: string }.
export function shouldSendReminder(event, profileTimezone, now = new Date()) {
  const settings = reminderSettings(event, profileTimezone)
  if (!settings.enabled) return { send: false, dueAt: null, reason: 'disabled', settings }
  const dueAt = reminderDueAt(event, settings)
  if (!dueAt) return { send: false, dueAt: null, reason: 'no-date', settings }
  if (now < dueAt) return { send: false, dueAt, reason: 'not-yet', settings }
  if (now - dueAt > CATCH_UP_HOURS * 3600 * 1000) return { send: false, dueAt, reason: 'too-late', settings }
  // An event with no start time counts as starting at the end of its day.
  const start = event.event_time
    ? eventStartUtc(event, settings.timezone)
    : zonedDateTimeToUtc(shiftDate(event.event_date, -1), '00:00', settings.timezone)
  if (start && now >= start) return { send: false, dueAt, reason: 'event-started', settings }
  if (event.reminder_sent_for && new Date(event.reminder_sent_for).getTime() === dueAt.getTime()) {
    return { send: false, dueAt, reason: 'already-sent', settings }
  }
  return { send: true, dueAt, reason: 'due', settings }
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

// "Saturday 14 December 2026" style, computed from the plain date (no timezone shift).
export function formatEventDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-AU', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC'
  })
}

export function formatEventTime(timeStr) {
  const t = normaliseTime(timeStr)
  if (!t) return ''
  const [h, m] = t.split(':').map(Number)
  const suffix = h >= 12 ? 'pm' : 'am'
  const h12 = h % 12 === 0 ? 12 : h % 12
  return `${h12}:${String(m).padStart(2, '0')}${suffix}`
}

export function daysLabel(n) {
  if (n === 0) return 'today'
  if (n === 1) return 'tomorrow'
  return `in ${n} days`
}
