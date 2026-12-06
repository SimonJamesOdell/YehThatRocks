-- Covering index for the audience analytics queries (frequency distribution and
-- retention cohorts) which filter analytics_events by event_type + bot signals +
-- new-visitor flag over a rolling created_at window. These queries previously
-- ran as full scans on every admin dashboard request; they now run once per
-- maintenance tick (every 15 min) inside maintain-admin-dashboard-cache.mjs.
CREATE INDEX analytics_events_audience_idx
  ON analytics_events (event_type, is_suspected_bot, is_new_visitor, created_at);
