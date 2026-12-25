-- Daily snapshots contain only operation counts, timestamps and public source names.
-- Separate from the immutable digest and from the queue being monitored.
CREATE TABLE daily_cloud_reviews (
 review_day date PRIMARY KEY,
 checked_at timestamptz NOT NULL,
 mode text NOT NULL CHECK(mode IN ('cron','catchup','manual')),
 status text NOT NULL CHECK(status IN ('ok','warning','error')),
 report jsonb NOT NULL CHECK(jsonb_typeof(report)='object' AND report ?& ARRAY['queue','dispatch','digest','sources','issues']),
 CHECK (review_day=(checked_at AT TIME ZONE 'Asia/Shanghai')::date),
 CHECK (report->>'day'=to_char(review_day,'YYYY-MM-DD') AND report->>'mode'=mode AND report->>'status'=status)
);
