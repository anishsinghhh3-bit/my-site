-- Personal Owner Test Codes (single-PC max_activations = 1)
-- Run AFTER supabase/schema.sql in Supabase SQL Editor

INSERT INTO public.product_accounts (product, email, password_salt, password_hash) VALUES
  ('cluelessly', 'owner@cluelessly.local', 'owner-salt', 'disabled-owner-login'),
  ('outpost', 'owner@outpost.local', 'owner-salt', 'disabled-owner-login')
ON CONFLICT (product, email) DO NOTHING;

INSERT INTO public.product_licenses
  (product, email, code_hash, code_masked, code_encrypted, payment_provider, payment_id, amount_minor, currency, status, max_activations, expires_at)
VALUES
  ('cluelessly', 'owner@cluelessly.local', 'b5edd8c934fc3408913c15563c5b823db60b70e49f5cc97c2aed3812f3839e77', 'CLU-••••-••••-••••-5680', 'a9f083a0ca9ebbe53dd09b47.f186a95795944aa0efb710ee3bc8e35b.1c52c61d0299f96df5504efe7a314e7c2a1174f20a9d31f66631204c', 'owner_test', 'owner_test_cluelessly_1', 50000, 'INR', 'active', 1, NULL),
  ('outpost', 'owner@outpost.local', '41b0fccc78d66ceb90198636388ef80393a1aa3aef004c703ea4e9f27a5720be', 'OUT-••••-••••-••••-94F8', 'd0c634f449868c0f136caa9f.aa8198fe2859e08efad2bae3d9d6ad07.e577dee7f1127a0b775d3ea9694562dd9f97411ffd8f9bc8b5997ca2', 'owner_test', 'owner_test_outpost_1', 60000, 'INR', 'active', 1, NULL)
ON CONFLICT (payment_id) DO UPDATE SET
  code_hash = EXCLUDED.code_hash,
  code_masked = EXCLUDED.code_masked,
  code_encrypted = EXCLUDED.code_encrypted,
  status = 'active',
  activated_at = NULL,
  expires_at = NULL;
