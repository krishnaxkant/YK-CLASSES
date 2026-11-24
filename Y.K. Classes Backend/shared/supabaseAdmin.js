import { createClient } from "@supabase/supabase-js";

let adminClient;

// Server-only helper. Import this only from Node/Express/Vercel API code.
// SUPABASE_SECRET_KEY is the newer key name; SERVICE_ROLE_KEY supports
// projects that still expose the legacy service_role key.
export function getSupabaseAdmin() {
  const url = process.env.SUPABASE_URL;
  const secretKey =
    process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !secretKey) {
    throw new Error(
      "Supabase backend is not configured. Set SUPABASE_URL and SUPABASE_SECRET_KEY."
    );
  }

  if (!adminClient) {
    adminClient = createClient(url, secretKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
    });
  }

  return adminClient;
}
