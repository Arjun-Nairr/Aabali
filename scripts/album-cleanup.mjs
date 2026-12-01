// Removing photo album fixture runs (verify:album teardown and album:fixtures --remove). Each run is removed in its own
// database transaction, by the ids of the dinners it created: its photos (image and record are one row), then its
// bookings' payments, bookings and dinners. If anything fails, that run's transaction rolls back (all its rows stay, for
// a retry), its id is reported, and the other runs still clean up. run: { id, dinners: [dinner ids] }.
export async function removeRuns(sql, runs) {
  const failed = [];
  for (const r of runs) {
    if (!r.dinners.length) continue;
    try {
      await sql.transaction((tx) => [
        tx.query("delete from guest_photos where dinner_id = any($1::uuid[])", [r.dinners]),
        tx.query("update bookings set confirmed_payment_id = null where dinner_id = any($1::uuid[])", [r.dinners]),
        tx.query("delete from payments where booking_id in (select id from bookings where dinner_id = any($1::uuid[]))", [r.dinners]),
        tx.query("delete from bookings where dinner_id = any($1::uuid[])", [r.dinners]),
        tx.query("delete from dinners where id = any($1::uuid[])", [r.dinners]),
      ]);
      r.dinners = [];
    } catch (e) {
      failed.push({ id: r.id, error: e.message });
    }
  }
  return failed;
}

export const recoveryNote = (failed) =>
  `Cleanup failed for run(s) ${failed.map((f) => `${f.id} (${f.error})`).join(", ")}. Each was rolled back, so its rows are all still there. ` +
  `To retry: npm run album:fixtures -- --remove ${failed.map((f) => f.id).join(",")}`;
