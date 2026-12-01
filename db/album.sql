-- Private dinner photo album: the album-only migration (owner approval before applying to the shared database).
-- Apply alone: npm run db:setup -- --album   (runs this whole file as one transaction: all of it or none of it)

-- 1. From the R2 design to the Neon design. The R2-era tables (applied 30 Nov 2026) never held a real photo: the R2
-- bucket was never created. They are dropped only if the attempt table exists and both tables are empty; otherwise this
-- raises an error and nothing changes. On a database that never had them, nothing happens here.
do $$
begin
  if to_regclass('public.guest_photo_attempts') is not null then
    lock table guest_photos, guest_photo_attempts in access exclusive mode;
    if exists (select 1 from guest_photos) or exists (select 1 from guest_photo_attempts) then
      raise exception 'guest_photos or guest_photo_attempts has rows: nothing was changed';
    end if;
    drop table guest_photo_attempts;
    drop table guest_photos;
  end if;
end $$;

-- 2. Guest photos, stored in Neon: the compressed image (data) and its album record in one row.
-- One photo per booking (unique booking_id), at most 512 KB each. The Worker also keeps all guest photos together under
-- 100 MB, under a lock so overlapping uploads can't pass it. A photo expires 30 days after upload: from then on it is
-- never shown or served. Cleanup then deletes the image (data null, bytes 0) and keeps the record while the dinner's
-- upload window is open, so the booking's one upload stays used; once the window has closed it deletes the record.
-- status: pending (awaiting the host), approved (in the dinner's private album), rejected (not added), removed (taken
-- out of the album by the host).
-- Public use is separate from the private album: public_ok is the uploader's choice (unticked by default),
-- people_cleared is the host's record that recognisable people agreed, and public_selected (the host's pick) needs both.
-- No cascades: a booking or dinner with a photo can't be deleted until its photo is.
create table if not exists guest_photos (
  id              uuid primary key,
  dinner_id       uuid not null references dinners(id),
  booking_id      uuid not null references bookings(id),
  status          text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'removed')),
  content_type    text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp')),
  bytes           integer not null check (bytes between 0 and 524288),
  data            bytea check (octet_length(data) = bytes),
  public_ok       boolean not null default false,
  people_cleared  boolean not null default false,
  public_selected boolean not null default false,
  uploaded_at     timestamptz not null default now(),
  reviewed_at     timestamptz,
  check (not public_selected or (public_ok and people_cleared)),
  check ((data is null) = (bytes = 0))
);
create unique index if not exists guest_photos_booking_key on guest_photos (booking_id);
create index if not exists guest_photos_dinner_idx on guest_photos (dinner_id, status);
create index if not exists guest_photos_uploaded_idx on guest_photos (uploaded_at);
