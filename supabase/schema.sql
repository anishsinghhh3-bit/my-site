-- Cluelessly & Outpost Isolated Auth + License Schema for Supabase Postgres
-- Run this once in Supabase Dashboard -> SQL Editor -> New Query -> Run

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- 1. Product-isolated accounts: Cluelessly and Outpost NEVER share sign-in/sign-up
CREATE TABLE IF NOT EXISTS public.product_accounts (
  product TEXT NOT NULL CHECK (product IN ('cluelessly', 'outpost')),
  email TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (product, email)
);

-- 2. Product-scoped sessions (token stored as SHA-256 hex hash)
CREATE TABLE IF NOT EXISTS public.product_sessions (
  token_hash TEXT PRIMARY KEY,
  product TEXT NOT NULL CHECK (product IN ('cluelessly', 'outpost')),
  email TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_session_account
    FOREIGN KEY (product, email)
    REFERENCES public.product_accounts (product, email)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_product_sessions_expires
  ON public.product_sessions (expires_at);

CREATE INDEX IF NOT EXISTS idx_product_sessions_account
  ON public.product_sessions (product, email);

-- 3. Issued license codes (code stored hashed + server-encrypted; payment_id is UNIQUE to block replay)
CREATE TABLE IF NOT EXISTS public.product_licenses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product TEXT NOT NULL CHECK (product IN ('cluelessly', 'outpost')),
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  code_masked TEXT NOT NULL,
  code_encrypted TEXT NOT NULL,
  payment_provider TEXT NOT NULL DEFAULT 'razorpay',
  payment_id TEXT UNIQUE,
  order_id TEXT,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'refunded')),
  max_activations INTEGER NOT NULL DEFAULT 2 CHECK (max_activations >= 1),
  activated_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_license_account
    FOREIGN KEY (product, email)
    REFERENCES public.product_accounts (product, email)
    ON DELETE CASCADE
);

ALTER TABLE public.product_licenses
  ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_product_licenses_owner
  ON public.product_licenses (product, email, created_at DESC);

-- 4. Device activations per license (prevents unlimited sharing of one code)
CREATE TABLE IF NOT EXISTS public.license_activations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  license_id UUID NOT NULL REFERENCES public.product_licenses (id) ON DELETE CASCADE,
  device_hash TEXT NOT NULL CHECK (length(device_hash) = 64),
  device_label TEXT NOT NULL DEFAULT 'Windows PC',
  activated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (license_id, device_hash)
);

CREATE INDEX IF NOT EXISTS idx_license_activations_license
  ON public.license_activations (license_id);

-- 5. Brute-force protection table for code verification attempts
CREATE TABLE IF NOT EXISTS public.activation_attempts (
  device_hash TEXT PRIMARY KEY,
  failed_count INTEGER NOT NULL DEFAULT 0,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until TIMESTAMPTZ
);

-- Enable RLS on all exposed tables and revoke direct anon/authenticated access
ALTER TABLE public.product_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_licenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.license_activations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activation_attempts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.product_accounts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.product_sessions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.product_licenses FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.license_activations FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.activation_attempts FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.product_accounts TO service_role;
GRANT ALL ON TABLE public.product_sessions TO service_role;
GRANT ALL ON TABLE public.product_licenses TO service_role;
GRANT ALL ON TABLE public.license_activations TO service_role;
GRANT ALL ON TABLE public.activation_attempts TO service_role;

-- 6. Hardened SECURITY DEFINER RPC callable by desktop apps (anon/publishable key only)
-- Never leaks codes, emails, or other rows; verifies product match, expiry, rate limit, and device cap.
CREATE OR REPLACE FUNCTION public.activate_license_code(
  p_product TEXT,
  p_code TEXT,
  p_device_hash TEXT,
  p_device_label TEXT DEFAULT 'Windows PC'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_product TEXT := lower(trim(coalesce(p_product, '')));
  v_code_norm TEXT := upper(regexp_replace(trim(coalesce(p_code, '')), '\s+', '', 'g'));
  v_device TEXT := lower(trim(coalesce(p_device_hash, '')));
  v_label TEXT := left(coalesce(nullif(trim(p_device_label), ''), 'Windows PC'), 80);
  v_code_hash TEXT;
  v_attempt RECORD;
  v_license RECORD;
  v_existing_activation UUID;
  v_activation_count INTEGER;
  v_now TIMESTAMPTZ := clock_timestamp();
  v_wrong_product BOOLEAN := false;
  v_wrong_product_name TEXT := '';
BEGIN
  IF v_product NOT IN ('cluelessly', 'outpost') THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'Invalid product identifier.');
  END IF;

  IF v_device !~ '^[a-f0-9]{64}$' THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'Invalid device fingerprint.');
  END IF;

  IF length(v_code_norm) < 12 OR length(v_code_norm) > 64 THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'Enter a valid activation code.');
  END IF;

  -- Check brute-force rate limit for this device
  SELECT * INTO v_attempt
  FROM public.activation_attempts
  WHERE device_hash = v_device;

  IF FOUND AND v_attempt.locked_until IS NOT NULL AND v_attempt.locked_until > v_now THEN
    RETURN jsonb_build_object(
      'valid', false,
      'reason', 'Too many invalid attempts. Wait 10 minutes before trying again.'
    );
  END IF;

  v_code_hash := encode(extensions.digest(convert_to(v_code_norm, 'UTF8'), 'sha256'), 'hex');

  SELECT * INTO v_license
  FROM public.product_licenses
  WHERE code_hash = v_code_hash
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND OR v_license.product <> v_product THEN
    IF FOUND AND v_license.product <> v_product THEN
      v_wrong_product := true;
      v_wrong_product_name := initcap(v_license.product);
    END IF;

    INSERT INTO public.activation_attempts (device_hash, failed_count, window_started_at, locked_until)
    VALUES (v_device, 1, v_now, NULL)
    ON CONFLICT (device_hash) DO UPDATE
    SET failed_count = CASE
          WHEN public.activation_attempts.window_started_at < v_now - interval '10 minutes' THEN 1
          ELSE public.activation_attempts.failed_count + 1
        END,
        window_started_at = CASE
          WHEN public.activation_attempts.window_started_at < v_now - interval '10 minutes' THEN v_now
          ELSE public.activation_attempts.window_started_at
        END,
        locked_until = CASE
          WHEN (
            CASE
              WHEN public.activation_attempts.window_started_at < v_now - interval '10 minutes' THEN 1
              ELSE public.activation_attempts.failed_count + 1
            END
          ) >= 8 THEN v_now + interval '10 minutes'
          ELSE NULL
        END;

    RETURN jsonb_build_object(
      'valid', false,
      'reason', CASE
        WHEN v_wrong_product
          THEN format('This code belongs to %s, not %s.', v_wrong_product_name, initcap(v_product))
        ELSE 'Activation code not found. Double-check your code or complete payment first.'
      END
    );
  END IF;

  IF v_license.status <> 'active' THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'This activation code has been revoked or refunded.');
  END IF;

  IF v_license.expires_at IS NOT NULL AND v_license.expires_at <= v_now THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'This 30-day Outpost code has expired. Enter a new code or buy another pass.');
  END IF;

  -- Clear brute-force counter on valid code
  DELETE FROM public.activation_attempts WHERE device_hash = v_device;

  -- Check if this device is already activated on this license
  SELECT id INTO v_existing_activation
  FROM public.license_activations
  WHERE license_id = v_license.id AND device_hash = v_device;

  IF FOUND THEN
    UPDATE public.license_activations
    SET last_verified_at = v_now, device_label = v_label
    WHERE id = v_existing_activation;
  ELSE
    SELECT count(*) INTO v_activation_count
    FROM public.license_activations
    WHERE license_id = v_license.id;

    IF v_activation_count >= v_license.max_activations THEN
      RETURN jsonb_build_object(
        'valid', false,
        'reason', format('Device limit reached (%s/%s PCs activated).', v_activation_count, v_license.max_activations)
      );
    END IF;

    INSERT INTO public.license_activations (license_id, device_hash, device_label)
    VALUES (v_license.id, v_device, v_label);
  END IF;

  -- Start 30-day Outpost timer strictly on first redemption; Cluelessly stays lifetime (expires_at NULL).
  IF v_license.product = 'outpost' AND v_license.expires_at IS NULL THEN
    UPDATE public.product_licenses
    SET activated_at = COALESCE(activated_at, v_now),
        expires_at = v_now + interval '30 days'
    WHERE id = v_license.id
    RETURNING * INTO v_license;
  ELSIF v_license.activated_at IS NULL THEN
    UPDATE public.product_licenses
    SET activated_at = v_now
    WHERE id = v_license.id
    RETURNING * INTO v_license;
  END IF;

  RETURN jsonb_build_object(
    'valid', true,
    'product', v_license.product,
    'masked_code', v_license.code_masked,
    'activated_at', v_license.activated_at,
    'expires_at', v_license.expires_at,
    'server_now', v_now
  );
END;
$$;

REVOKE ALL ON FUNCTION public.activate_license_code(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.activate_license_code(TEXT, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;
