-- Timezone-aware reminders.
-- Additive only: adds nullable/defaulted columns, never drops, renames or rewrites data.
-- Safe to run more than once. Existing events get the old behaviour (reminder on,
-- 9am, 2 days before) in the organiser's saved timezone.
-- Reminder times use the organiser's account timezone (profiles.timezone), set in Settings.

alter table public.events add column if not exists reminder_enabled boolean not null default true;
alter table public.events add column if not exists reminder_days_before smallint not null default 2;
alter table public.events add column if not exists reminder_time time not null default '09:00';
-- The UTC instant the last automatic reminder was sent for. Used so each reminder goes out
-- once; if the organiser moves the event or reminder time, it becomes due again.
alter table public.events add column if not exists reminder_sent_for timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'events_reminder_days_before_range') then
    alter table public.events
      add constraint events_reminder_days_before_range
      check (reminder_days_before between 0 and 14) not valid;
  end if;
end $$;

-- Organiser account timezone (already used by the Settings screen; no-op if present).
alter table public.profiles add column if not exists timezone text;

-- Helps the scheduled reminder query.
create index if not exists events_active_date_idx on public.events (event_date) where is_active;
