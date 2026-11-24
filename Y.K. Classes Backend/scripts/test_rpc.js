import dotenv from "dotenv";
import { getSupabaseAdmin } from "../shared/supabaseAdmin.js";
dotenv.config();

async function testRpc() {
    const sb = getSupabaseAdmin();
    // Test if there's any sql execution rpc
    const { data, error } = await sb.rpc("exec_sql", { sql: "ALTER TABLE public.career_resumes ADD COLUMN IF NOT EXISTS subject text;" });
    console.log("exec_sql result:", { data, error });
}
testRpc();
