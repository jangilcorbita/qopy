UPDATE jobs
SET status = 'expired',
    updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE status = 'awaiting_payment'
  AND updated_at < (CAST(strftime('%s', 'now') AS INTEGER) * 1000 - 1800000);

CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_active_centavos
  ON jobs(kiosk_id, amount_centavos)
  WHERE status = 'awaiting_payment' AND amount_centavos > 0;

PRAGMA optimize;