-- Ticket 01: dinners. Later tickets add holds, bookings, payments.
-- Prices are integer AED fils (1 AED = 100 fils). Times are stored as timestamptz; the host enters Dubai local time.
create table if not exists dinners (
  id              uuid primary key default gen_random_uuid(),
  starts_at       timestamptz not null,
  venue           text not null default '' check (length(venue) <= 200),
  capacity        integer not null check (capacity between 1 and 500),
  price_fils      integer not null check (price_fils between 100 and 10000000),
  arrival_details text not null default '' check (length(arrival_details) <= 4000),
  status          text not null default 'draft' check (status in ('draft', 'published')),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index if not exists dinners_public_idx on dinners (starts_at) where status = 'published';

-- Ticket 02: bookings start life as 15-minute seat holds. Ticket 03 adds payment and confirmation.
-- A hold counts against capacity while status = 'held' and hold_expires_at is in the future, so an expired hold
-- releases its seats by time alone (no cleanup job needed for correctness). 'confirmed' is set by Ticket 03.
create table if not exists bookings (
  id               uuid primary key default gen_random_uuid(),
  dinner_id        uuid not null references dinners(id),
  seats            integer not null check (seats between 1 and 6),
  unit_price_fils  integer not null check (unit_price_fils > 0),
  status           text not null default 'held' check (status in ('held', 'released', 'confirmed')),
  hold_expires_at  timestamptz not null,
  token_hash       text not null,
  booker_name      text check (length(booker_name) <= 100),
  booker_email     text check (length(booker_email) <= 254),
  booker_phone     text check (length(booker_phone) <= 30),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index if not exists bookings_dinner_idx on bookings (dinner_id) where status in ('held', 'confirmed');

-- One named block per seat. The booker may or may not be one of the guests.
create table if not exists booking_guests (
  booking_id  uuid not null references bookings(id) on delete cascade,
  seat_no     integer not null check (seat_no between 1 and 6),
  name        text not null check (length(name) between 1 and 100),
  allergies   text[] not null default '{}'
              check (allergies <@ array['Nuts', 'Dairy', 'Gluten', 'Shellfish', 'Egg', 'Sesame']),
  diet        text not null check (diet in ('No restriction', 'Vegetarian', 'Vegan', 'Pescatarian', 'Halal only', 'Other (add a note)')),
  notes       text not null default '' check (length(notes) <= 300),
  primary key (booking_id, seat_no)
);

-- Ticket 03: Ziina payments. A booking is confirmed only from a payment status read back from Ziina by the server
-- (webhook, return page and scheduled check all trigger that read; none trusts what it was sent).
alter table bookings add column if not exists confirmed_at timestamptz;
alter table bookings add column if not exists confirmed_payment_id uuid;

create table if not exists payments (
  id            uuid primary key default gen_random_uuid(),
  booking_id    uuid not null references bookings(id),
  ziina_id      text unique, -- null until Ziina accepts the payment intent
  amount_fils   integer not null check (amount_fils >= 200), -- Ziina's minimum is AED 2
  test          boolean not null,
  status        text not null default 'creating' check (status in
                  ('creating', 'requires_payment_instrument', 'requires_user_action', 'pending', 'completed', 'failed', 'canceled')),
  redirect_url  text,
  -- Set once, when a completed payment is resolved: it confirmed the booking, or it needs a refund
  -- (hold released, group no longer fits, amount mismatch, or the booking was already paid).
  resolution    text check (resolution in ('confirmed', 'refund_needed')),
  note          text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
-- At most one payment in flight per booking, so a buyer can't be sent to two payable checkouts at once.
create unique index if not exists payments_one_open on payments (booking_id)
  where status in ('creating', 'requires_payment_instrument', 'requires_user_action', 'pending');
create index if not exists payments_unresolved_idx on payments (created_at) where resolution is null;

-- Ticket 04: per-dinner menu rows (the host edits them in Ticket 05). Until the host marks a menu confirmed, the
-- public page labels it "Sample menu".
alter table dinners add column if not exists menu_confirmed boolean not null default false;
create table if not exists menu_items (
  dinner_id    uuid not null references dinners(id) on delete cascade,
  position     integer not null check (position between 1 and 20),
  course       text not null default '' check (length(course) <= 40),
  name         text not null check (length(name) between 1 and 120),
  description  text not null default '' check (length(description) <= 300),
  primary key (dinner_id, position)
);

-- Ticket 05: the photo album shown in the homepage's "The evening" sequence, chosen from the supplied library
-- (PHOTO_LIBRARY in src/worker.js). The public sees the first 8 eligible photos in album order: published, and, for
-- photos showing guests or team members, only while their permission is approved.
create table if not exists album_photos (
  position   integer primary key check (position between 1 and 12),
  file       text not null unique check (file ~ '^dsc[0-9]{5}$'),
  caption    text not null default '' check (length(caption) <= 80),
  alt        text not null check (length(alt) between 1 and 200),
  published  boolean not null default false
);
-- Permission is per photo, not per album row: it also governs the fixed homepage photos and the image files
-- themselves (/photos/* is served only while approved, except to the signed-in host).
create table if not exists photo_permissions (
  file        text primary key check (file ~ '^dsc[0-9]{5}$'),
  approved    boolean not null default false,
  updated_at  timestamptz not null default now()
);
-- One row. Every album save must name the version it was edited from; a save from a stale copy is refused.
create table if not exists album_meta (
  id       boolean primary key default true check (id),
  version  integer not null default 0,
  save_id  text
);
insert into album_meta (id) values (true) on conflict (id) do nothing;
-- Earlier Ticket 05 build kept people/approval flags on album rows. People flags now come from the library and
-- approvals from photo_permissions (no approvals had been granted, so nothing needs migrating).
alter table album_photos drop column if exists shows_guests;
alter table album_photos drop column if exists guests_approved;

-- Ticket 07: one delivery record per booking and email kind. The row is claimed before sending, and every retry
-- reuses the same Resend idempotency key, so repeat triggers and retries never send a second email.
-- status: sending (claimed, or the provider's answer was lost), sent (Resend accepted it), failed (Resend refused it).
create table if not exists email_deliveries (
  booking_id   uuid not null references bookings(id) on delete cascade,
  kind         text not null check (kind in ('confirmation')),
  status       text not null default 'sending' check (status in ('sending', 'sent', 'failed')),
  attempts     integer not null default 1,
  provider_id  text,
  last_error   text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  sent_at      timestamptz,
  primary key (booking_id, kind)
);
-- Keep the exact request only while acceptance is unresolved or a retry is in flight.
alter table email_deliveries add column if not exists request_body text;
alter table email_deliveries add column if not exists retrying_uncertain boolean not null default false;

-- Ticket 08: guest cancellation of the whole booking through Manage Booking, and its refund.
-- A cancelled booking no longer counts against capacity (TAKEN counts confirmed and live holds only), so its seats
-- return to sale the moment the status changes. Booking status and refund status are kept separately.
alter table bookings drop constraint if exists bookings_status_check;
alter table bookings add constraint bookings_status_check check (status in ('held', 'released', 'confirmed', 'cancelled'));
alter table bookings add column if not exists cancelled_at timestamptz;
alter table bookings add column if not exists cancelled_by text check (cancelled_by in ('buyer'));
-- One refund per booking: the unique booking_id makes a repeated cancellation unable to create a second one.
-- The amount is the original charge. simulated, provider_id, attempts and last_error are left from the automatic-refund
-- trial (Nov-Dec 2026): new rows set simulated = false, and only
-- scripts/preview-audit.mjs still reads it (to find leftover simulated rows).
create table if not exists refunds (
  id             uuid primary key default gen_random_uuid(),
  booking_id     uuid not null unique references bookings(id) on delete cascade,
  payment_id     uuid references payments(id),
  amount_fils    integer not null check (amount_fils > 0),
  seats_released integer not null check (seats_released between 1 and 6),
  status         text not null default 'pending' check (status in ('pending', 'completed', 'failed')),
  simulated      boolean not null,
  provider_id    text,
  last_error     text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  completed_at   timestamptz
);
create index if not exists refunds_pending_idx on refunds (created_at) where status = 'pending';
-- The allowed email kinds are set once, at the end of this file (Ticket 10), so re-running the schema never
-- re-applies a narrower list that existing reminder or feedback records would break.

-- Ticket 09: 24-hour reminder, one per booking (same delivery record and retry rules as the other emails).

-- Ticket 09 fix: whether the confirmation that was sent carried the arrival details. Set from the stored request (so
-- a retry that repeats the first request keeps the first answer). Null for older records: the reminder then goes out.
alter table email_deliveries add column if not exists arrival_included boolean;

-- Test activity is identifiable by payments.test = true (refunds join through payment_id), so Expenses keeps it out of
-- live totals.
alter table refunds add column if not exists attempts integer not null default 0;

-- Ticket 11: the host's expenses for a dinner (description and AED amount), corrected in place. They belong to one
-- dinner and go with it. The dinner cash balance is computed from payments, refunds and these rows; it is a dinner
-- summary, not a Ziina payout.
create table if not exists expenses (
  id          uuid primary key default gen_random_uuid(),
  dinner_id   uuid not null references dinners(id) on delete cascade,
  description text not null check (char_length(description) between 1 and 120),
  amount_fils integer not null check (amount_fils between 1 and 100000000),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists expenses_dinner_idx on expenses (dinner_id);
-- Ticket 11 correction: bumped by every expense write, returned with the cash summary, so the dashboard never
-- replaces a newer summary with an older response.
alter table dinners add column if not exists cash_version integer not null default 0;

-- Ticket 10: post-dinner feedback. The host marks a whole-group no-show (nobody from the booking came); it only stops
-- the survey email. One response per booking, from the private survey link; quote permission is opt-in.
alter table bookings add column if not exists no_show_at timestamptz;
create table if not exists feedback (
  booking_id uuid primary key references bookings(id) on delete cascade,
  rating     smallint not null check (rating between 1 and 5),
  stood_out  text not null default '' check (char_length(stood_out) <= 600),
  improve    text not null default '' check (char_length(improve) <= 600),
  quote_ok   boolean not null default false,
  created_at timestamptz not null default now()
);
alter table email_deliveries drop constraint if exists email_deliveries_kind_check;
alter table email_deliveries add constraint email_deliveries_kind_check check (kind in ('confirmation', 'host_cancellation', 'reminder', 'feedback', 'refund_sent', 'payment_owed_host', 'payment_owed_guest'));

-- Ticket 12: venue is now the public label (venue name or area); address is the private exact address. Carry
-- forward, once (address is null only on the first run): the old venue text was the address the reminders sent, so it
-- moves to address and the public label keeps the part before the first comma ('Mishka, Al Quds Street, Dubai' becomes
-- 'Mishka'). The host should confirm each label before launch.
alter table dinners add column if not exists address text;
update dinners set address = venue, venue = btrim(split_part(venue, ',', 1)) where address is null;
alter table dinners alter column address set default '';
alter table dinners alter column address set not null;

-- Refunds sent by hand (Dec 2026): the host can also cancel a booking, and marks a refund once she has sent it in Ziina.
-- marked_by is the host's sign-in email; completed_at is when.
alter table bookings drop constraint if exists bookings_cancelled_by_check;
alter table bookings add constraint bookings_cancelled_by_check check (cancelled_by in ('buyer', 'host'));
alter table refunds add column if not exists marked_by text;
-- The same mark for a late or extra payment (resolution refund_needed): owed until refunded_at is set.
alter table payments add column if not exists refunded_at timestamptz;
alter table payments add column if not exists refunded_by text;

-- Before launch (Dec 2026). client_key: a keyed hash of the network address a hold came from, for the cap on seats one
-- connection can hold; removed a day after the hold ends. details_cleared_at: when the automatic delete removed this
-- booking's private details (src/worker.js deleteOldDetails).
alter table bookings add column if not exists client_key text;
alter table bookings add column if not exists details_cleared_at timestamptz;
-- Part of what a booking's private links are signed over. Raised when the host corrects the guest's email address, so the
-- links in the message that went to the wrong address stop working.
alter table bookings add column if not exists link_version integer not null default 0;
-- Bumped when an email is deliberately sent again (a corrected address), so Resend gets a new idempotency key.
alter table email_deliveries add column if not exists generation integer not null default 0;


-- The private dinner photo album tables are in db/album.sql (applied on its own: npm run db:setup -- --album).
