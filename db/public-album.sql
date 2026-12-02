-- Photo Album and Past dinners: one public collection (owner approval before applying to the shared database).
-- Apply alone: npm run db:setup -- --public-album   (runs this whole file as one transaction: all of it or none of it)
-- Safe to run again: a second run changes nothing.

-- 1. When each photo was last published. Past dinners on the homepage shows the four most recent; the Worker keeps the
-- date while a photo stays published and clears it when the photo is unpublished. Photos without a date fall back to
-- album order.
alter table album_photos add column if not exists published_at timestamptz;

-- 2. The development starting album, row for row (order, file, caption, alt text, published), as db:setup --seed made it.
create temp table album_seed on commit drop as select * from (values
  (1, 'dsc05402', 'Places set, candles lit', 'A place setting with a printed card on the plate, candles and glasses', true),
  (2, 'dsc05394', 'Every plate goes out together', 'The host plating baked pasta onto rows of white plates', true),
  (3, 'dsc05418', 'The table fills and gets louder', 'Guests talking along the candlelit table under strung lights', true),
  (4, 'dsc05437', 'And then something sweet', 'Plates of crisp pastry rolls with pomegranate seeds', true)
) as a(position, file, caption, alt, published);

-- 3. The Photo Album's starting order: the seven photos the album page showed before, none of them with guests, so no
-- permission is needed. DSC05418 (guests) stays in the album, published, and appears once its permission is confirmed.
-- The four newest (smallest age) are the Past dinners prints; the hero (DSC05399), the menu photo (DSC05413) and the
-- host's plates (DSC05390) are older, so the homepage doesn't repeat a nearby shot.
create temp table album_start on commit drop as select * from (values
  (1, 'dsc05399', '', 'A long candlelit table set for dinner, seen through an arch under strings of lights', true, interval '1 day'),
  (2, 'dsc05402', 'Places set, candles lit', 'A place setting with a printed card on the plate, candles and glasses', true, interval '1 minute'),
  (3, 'dsc05410', '', 'The long dinner table under strung lights, candles lit before guests arrive', true, interval '0'),
  (4, 'dsc05394', 'Every plate goes out together', 'The host plating baked pasta onto rows of white plates', true, interval '2 minutes'),
  (5, 'dsc05413', '', 'Rows of plates of stuffed vine leaves with lemon and pomegranate', true, interval '1 day 1 minute'),
  (6, 'dsc05390', '', 'The host smiling in her apron, holding two plates of baked pasta', true, interval '1 day 2 minutes'),
  (7, 'dsc05437', 'And then something sweet', 'Plates of crisp pastry rolls with pomegranate seeds', true, interval '3 minutes'),
  (8, 'dsc05418', 'The table fills and gets louder', 'Guests talking along the candlelit table under strung lights', true, interval '1 day 3 minutes')
) as a(position, file, caption, alt, published, age);

-- 4. Replace the album only while it is exactly the development starting album. If the host has changed anything (a
-- photo, the order, a caption, alt text or what is published), or this already ran, the album is left as it is.
do $$
declare
  now_rows jsonb;
begin
  lock table album_photos, album_meta in exclusive mode;
  select coalesce(jsonb_agg(jsonb_build_array(position, file, caption, alt, published) order by position), '[]')
    into now_rows from album_photos;
  if now_rows = (select jsonb_agg(jsonb_build_array(position, file, caption, alt, published) order by position) from album_seed) then
    delete from album_photos;
    insert into album_photos (position, file, caption, alt, published, published_at)
      select position, file, caption, alt, published, now() - age from album_start;
    update album_meta set version = version + 1, save_id = null where id; -- an admin tab opened before this must reload
    raise notice 'Photo Album starting order applied.';
  elsif now_rows = (select jsonb_agg(jsonb_build_array(position, file, caption, alt, published) order by position) from album_start) then
    raise notice 'Photo Album starting order already applied: nothing changed.';
  else
    raise notice 'The host has changed the album: it was left as it is.';
  end if;
end $$;
