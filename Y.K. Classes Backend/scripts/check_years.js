import dotenv from "dotenv";
import { getSupabaseAdmin } from "../shared/supabaseAdmin.js";
dotenv.config();

const supabase = getSupabaseAdmin();

async function checkCols() {
    const { data, error } = await supabase.from("students").select("*").limit(1);
    if (data && data[0]) {
        console.log("Students columns:", Object.keys(data[0]));
    } else {
        console.log("Error or no data:", error);
    }
}
checkCols().catch(console.error);
