-- Phase 3 prerequisite: a separate registration-fee payment for a promoted enrollment.
-- This enum addition is intentionally outside a transaction; run it before 180002.
ALTER TYPE public.payment_purpose ADD VALUE IF NOT EXISTS 'promotion_registration';
