import {
  DEFAULT_TIMEZONE,
  shouldSendReminder,
  reminderSettings,
  planHasReminders,
  escapeHtml,
  formatEventDate,
  formatEventTime,
  daysLabel
} from './_lib/reminders.js'

// Two ways in:
//  - Scheduled run (no eventId): sends every reminder that is due now in its event's own
//    timezone. Safe to call as often as you like (every 15 min / hourly / daily): each
//    reminder is claimed in the database before sending, so it goes out once.
//  - Manual "Send reminder" button (?eventId=...): the organiser's Supabase session token
//    must be sent as a Bearer token, and they must own the event.
export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  try {
    const { createClient } = await import('@supabase/supabase-js')

    const db = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    )

    const manualEventId = req.query.eventId || null
    const authHeader = req.headers.authorization || ''
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
    const now = new Date()

    if (manualEventId) {
      if (!bearer) return res.status(401).json({ error: 'Please sign in again to send reminders.' })
      const { data: userData, error: userErr } = await db.auth.getUser(bearer)
      if (userErr || !userData?.user) return res.status(401).json({ error: 'Please sign in again to send reminders.' })
      req.userId = userData.user.id
    } else if (process.env.CRON_SECRET) {
      // Vercel Cron sends this header automatically once CRON_SECRET is set.
      if (bearer !== process.env.CRON_SECRET) return res.status(401).json({ error: 'Unauthorized' })
    } else {
      console.warn('send-reminders: CRON_SECRET is not set, scheduled endpoint is unprotected')
    }

    let eventsQuery = db
      .from('events')
      .select(`*, signups(id, guest_name, guest_email, item_id), items(id, name)`)
      .eq('is_active', true)

    if (manualEventId) {
      eventsQuery = eventsQuery.eq('id', manualEventId)
    } else {
      // Only events within the reminder horizon (max 14 days ahead, 1 day of slack for timezones).
      const from = new Date(now.getTime() - 2 * 86400000).toISOString().slice(0, 10)
      const to = new Date(now.getTime() + 16 * 86400000).toISOString().slice(0, 10)
      eventsQuery = eventsQuery.gte('event_date', from).lte('event_date', to)
    }

    const { data: events, error } = await eventsQuery
    if (error) {
      console.error('Error fetching events:', error)
      return res.status(500).json({ error: error.message })
    }

    if (manualEventId && events?.[0] && events[0].organiser_id !== req.userId) {
      return res.status(403).json({ error: 'You can only send reminders for your own events.' })
    }

    if (!events?.length) {
      return res.status(200).json({ success: true, eventsChecked: 0, emailsSent: 0 })
    }

    // Batch-fetch organiser plans and timezones (timezone is the fallback when an
    // event has no timezone of its own).
    const organiserIds = [...new Set(events.map(e => e.organiser_id).filter(Boolean))]
    let tzByUser = {}
    let planByUser = {}
    if (organiserIds.length) {
      const { data: profiles, error: profErr } = await db.from('profiles').select('id, timezone, plan').in('id', organiserIds)
      if (profErr) {
        console.error('Error fetching profiles:', profErr)
        return res.status(500).json({ error: profErr.message })
      }
      tzByUser = Object.fromEntries((profiles || []).map(p => [p.id, p.timezone]))
      planByUser = Object.fromEntries((profiles || []).map(p => [p.id, p.plan]))
    }

    if (manualEventId && !planHasReminders(planByUser[events[0].organiser_id])) {
      return res.status(402).json({ error: 'Email reminders to guests are included in the Starter plan.' })
    }

    let emailsSent = 0
    let eventsChecked = 0
    const supportsSentMarker = events.length > 0 && 'reminder_sent_for' in events[0]

    for (const event of events) {
      // Free plan: no reminders. Not claimed either, so they start working if the organiser upgrades.
      if (!planHasReminders(planByUser[event.organiser_id])) continue
      const profileTz = tzByUser[event.organiser_id] || null
      let settings

      if (manualEventId) {
        settings = reminderSettings(event, profileTz)
      } else {
        const decision = shouldSendReminder(event, profileTz, now)
        if (!decision.send) continue
        settings = decision.settings

        if (supportsSentMarker) {
          // Claim the reminder atomically so overlapping runs can't double-send.
          const dueIso = decision.dueAt.toISOString()
          const { data: claimed, error: claimErr } = await db
            .from('events')
            .update({ reminder_sent_for: dueIso })
            .eq('id', event.id)
            .or(`reminder_sent_for.is.null,reminder_sent_for.neq."${dueIso}"`)
            .select('id')
          if (claimErr) { console.error(`Could not claim reminder for ${event.id}:`, claimErr); continue }
          if (!claimed?.length) continue
        } else {
          // Database migration not applied yet: fall back to the old once-a-day behaviour
          // (only a run in the same hour as the due time sends) to avoid repeats.
          if (now - decision.dueAt >= 3600 * 1000) continue
        }
      }

      eventsChecked++
      emailsSent += await sendEventReminders(event, settings, !!manualEventId, now)
    }

    return res.status(200).json({ success: true, eventsChecked, emailsSent })

  } catch (err) {
    console.error('Cron error:', err)
    return res.status(500).json({ error: err.message })
  }
}

async function sendEventReminders(event, settings, isManual, now) {
  // Collect unique guests with emails, grouping their items
  const guestsWithEmail = {}
  for (const signup of event.signups || []) {
    if (!signup.guest_email) continue
    const key = signup.guest_email.trim().toLowerCase()
    if (!guestsWithEmail[key]) {
      guestsWithEmail[key] = { name: signup.guest_name, email: signup.guest_email.trim(), items: [] }
    }
    const item = event.items?.find(i => i.id === signup.item_id)
    if (item) guestsWithEmail[key].items.push(item.name)
  }

  const eventName = escapeHtml(event.name)
  const eventDate = formatEventDate(event.event_date)
  const eventTime = formatEventTime(event.event_time)
  const when = daysLabel(settings.daysBefore)
  let sent = 0

  for (const guest of Object.values(guestsWithEmail)) {
    // 600ms delay between sends to stay within Resend's 2 req/sec rate limit
    await new Promise(resolve => setTimeout(resolve, 600))

    const itemList = guest.items.map(i => `<li><strong>${escapeHtml(i)}</strong></li>`).join('')
    const subject = isManual ? `Reminder: ${event.name}` : `Reminder: ${event.name} is ${when}!`
    const whenLine = isManual
      ? `Don't forget that <strong>${eventName}</strong> is coming up!`
      : `<strong>${eventName}</strong> is coming up ${when}!`

    const emailRes = await fetch('https://rucolysccqhtifdkronr.supabase.co/functions/v1/send-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: guest.email,
        subject,
        html: `
          <h2>Just a reminder! 👋</h2>
          <p>Hi ${escapeHtml(guest.name)},</p>
          <p>${whenLine}</p>
          ${itemList ? `<p>You signed up to bring:</p><ul>${itemList}</ul>` : ''}
          <p>📅 <strong>Date:</strong> ${eventDate}${eventTime ? ` at ${eventTime}` : ''}</p>
          ${event.location ? `<p>📍 <strong>Location:</strong> ${escapeHtml(event.location)}</p>` : ''}
          <p style="color:#888;font-size:12px;">Sent via What2Bring · <a href="https://what2bring.app">what2bring.app</a></p>
        `
      })
    })

    if (!emailRes.ok) {
      const errText = await emailRes.text()
      console.error(`Failed reminder to ${guest.email}: ${emailRes.status} ${errText}`)
    } else {
      sent++
    }
  }
  return sent
}
