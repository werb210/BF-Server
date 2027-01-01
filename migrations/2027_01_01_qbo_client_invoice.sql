-- BF_SERVER_QBO_CLIENT_INVOICE_v1 - the client fee invoice is emailed by QuickBooks at funding and paid by wire: when it
-- was sent and to whom, the reminder and the overdue task, the due date, the balance read back and when it was paid. Idempotent.
ALTER TABLE qbo_fee_invoices ADD COLUMN IF NOT EXISTS balance numeric(14,2);
ALTER TABLE qbo_fee_invoices ADD COLUMN IF NOT EXISTS sent_at timestamptz;
ALTER TABLE qbo_fee_invoices ADD COLUMN IF NOT EXISTS sent_to text;
ALTER TABLE qbo_fee_invoices ADD COLUMN IF NOT EXISTS reminded_at timestamptz;
ALTER TABLE qbo_fee_invoices ADD COLUMN IF NOT EXISTS overdue_task_at timestamptz;
ALTER TABLE qbo_fee_invoices ADD COLUMN IF NOT EXISTS due_date date;
ALTER TABLE qbo_fee_invoices ADD COLUMN IF NOT EXISTS paid_at timestamptz;
ALTER TABLE qbo_fee_invoices ADD COLUMN IF NOT EXISTS checked_at timestamptz;
CREATE INDEX IF NOT EXISTS qbo_fee_invoices_open_idx ON qbo_fee_invoices (status, checked_at);
