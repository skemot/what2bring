// Run with: node --experimental-default-type=module --test tests/*.test.js
import test from 'node:test'
import assert from 'node:assert/strict'
import { zonedDateTimeToUtc, shouldSendReminder, reminderSettings, shiftDate, formatEventDate } from '../api/_lib/reminders.js'

const iso = d => d.toISOString()

test('converts wall time to UTC in various zones', () => {
  assert.equal(iso(zonedDateTimeToUtc('2026-12-05', '10:00', 'America/New_York')), '2026-12-05T15:00:00.000Z')
  assert.equal(iso(zonedDateTimeToUtc('2026-12-05', '10:00', 'Australia/Sydney')), '2026-12-04T23:00:00.000Z') // AEDT +11
  assert.equal(iso(zonedDateTimeToUtc('2026-06-05', '10:00', 'Australia/Sydney')), '2026-06-05T00:00:00.000Z') // AEST +10
  assert.equal(iso(zonedDateTimeToUtc('2026-07-01', '10:00', 'Europe/London')), '2026-07-01T09:00:00.000Z')
  assert.equal(iso(zonedDateTimeToUtc('2026-12-05', '10:00', 'UTC')), '2026-12-05T10:00:00.000Z')
  assert.equal(iso(zonedDateTimeToUtc('2026-12-05', '10:00', 'Asia/Kolkata')), '2026-12-05T04:30:00.000Z')
  assert.equal(iso(zonedDateTimeToUtc('2026-12-05', '00:30', 'Pacific/Auckland')), '2026-12-04T11:30:00.000Z')
})

test('handles DST transitions', () => {
  // US spring forward 2026-03-08 02:00 -> 03:00; 02:30 does not exist, moves to 03:30 EDT
  assert.equal(iso(zonedDateTimeToUtc('2026-03-08', '02:30', 'America/New_York')), '2026-03-08T07:30:00.000Z')
  // Day before/after DST
  assert.equal(iso(zonedDateTimeToUtc('2026-03-07', '10:00', 'America/New_York')), '2026-03-07T15:00:00.000Z')
  assert.equal(iso(zonedDateTimeToUtc('2026-03-09', '10:00', 'America/New_York')), '2026-03-09T14:00:00.000Z')
  // US fall back 2026-11-01 01:30 happens twice; first occurrence (EDT) is used
  assert.equal(iso(zonedDateTimeToUtc('2026-11-01', '01:30', 'America/New_York')), '2026-11-01T05:30:00.000Z')
  // Sydney DST starts 2026-10-04
  assert.equal(iso(zonedDateTimeToUtc('2026-10-04', '09:00', 'Australia/Sydney')), '2026-10-03T22:00:00.000Z')
})

test('shiftDate crosses month and year boundaries', () => {
  assert.equal(shiftDate('2027-01-01', 2), '2026-12-30')
  assert.equal(shiftDate('2026-03-01', 1), '2026-02-28')
})

test('10am reminder for a user 5 hours behind UTC fires at their 10am, not Sydney 10am', () => {
  const event = { event_date: '2026-12-10', event_time: '18:00', timezone: 'America/New_York', reminder_time: '10:00', reminder_days_before: 2 }
  // 10:00 EST on 2026-12-08 = 15:00 UTC
  assert.equal(shouldSendReminder(event, null, new Date('2026-12-08T14:59:00Z')).send, false)
  const at = shouldSendReminder(event, null, new Date('2026-12-08T15:00:00Z'))
  assert.equal(at.send, true)
  assert.equal(iso(at.dueAt), '2026-12-08T15:00:00.000Z')
})

test('falls back to organiser profile timezone, then the old default', () => {
  const event = { event_date: '2026-12-10', reminder_time: '10:00', reminder_days_before: 1 }
  assert.equal(reminderSettings(event, 'Europe/London').timezone, 'Europe/London')
  assert.equal(reminderSettings(event, null).timezone, 'Australia/Melbourne')
  assert.equal(reminderSettings({ ...event, timezone: 'Not/AZone' }, 'Bad').timezone, 'Australia/Melbourne')
})

test('old events without reminder columns keep the old behaviour (9am, 2 days before)', () => {
  const event = { event_date: '2026-12-10' }
  const s = reminderSettings(event, 'Australia/Sydney')
  assert.deepEqual([s.time, s.daysBefore, s.enabled], ['09:00', 2, true])
  // 9am AEDT 2026-12-08 = 22:00 UTC 2026-12-07
  assert.equal(iso(shouldSendReminder(event, 'Australia/Sydney', new Date('2026-12-07T22:05:00Z')).dueAt), '2026-12-07T22:00:00.000Z')
})

test('does not resend, respects disabled, catch-up window and event start', () => {
  const base = { event_date: '2026-12-10', event_time: '12:00', timezone: 'UTC', reminder_time: '09:00', reminder_days_before: 2 }
  const due = new Date('2026-12-08T09:00:00Z')
  assert.equal(shouldSendReminder({ ...base, reminder_sent_for: '2026-12-08T09:00:00+00:00' }, null, due).reason, 'already-sent')
  // Rescheduled after sending: eligible again
  assert.equal(shouldSendReminder({ ...base, reminder_sent_for: '2026-12-07T09:00:00+00:00' }, null, due).send, true)
  assert.equal(shouldSendReminder({ ...base, reminder_enabled: false }, null, due).reason, 'disabled')
  assert.equal(shouldSendReminder(base, null, new Date('2026-12-09T22:00:00Z')).reason, 'too-late')
  // same-day reminder after event start
  const sameDay = { ...base, reminder_days_before: 0, reminder_time: '13:00' }
  assert.equal(shouldSendReminder(sameDay, null, new Date('2026-12-10T13:00:00Z')).reason, 'event-started')
  // no start time: event counts as running until end of day
  const noTime = { ...sameDay, event_time: null }
  assert.equal(shouldSendReminder(noTime, null, new Date('2026-12-10T13:00:00Z')).send, true)
})

test('formats event date without timezone drift', () => {
  assert.equal(formatEventDate('2026-12-10'), 'Thursday 10 December 2026')
})

test('only paid plans get reminders', async () => {
  const { planHasReminders } = await import('../api/_lib/reminders.js')
  assert.equal(planHasReminders('free'), false)
  assert.equal(planHasReminders(null), false)
  assert.equal(planHasReminders(undefined), false)
  assert.equal(planHasReminders('starter'), true)
  assert.equal(planHasReminders('pro'), true)
})
