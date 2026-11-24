import dotenv from "dotenv";
import { getSupabaseAdmin } from "../shared/supabaseAdmin.js";
dotenv.config();

async function check() {
    const sb = getSupabaseAdmin();
    const { data, error } = await sb.from("career_resumes").select("*").limit(1);
    if (error) {
        console.log("Error:", error);
    } else {
        console.log("Cols:", Object.keys(data[0] || {}));
    }
}
check();
