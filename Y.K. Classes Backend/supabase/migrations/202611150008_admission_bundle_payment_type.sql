-- Separate enum migration: PostgreSQL requires a newly added enum value to be committed
-- before a later migration can use it in table constraints or inserts.
ALTER TYPE public.payment_purpose ADD VALUE IF NOT EXISTS 'admission_bundle';
