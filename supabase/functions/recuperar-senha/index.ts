import { createClient } from "jsr:@supabase/supabase-js@2";
import { criarHandler } from "./handler.mjs";
const admin=createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,{auth:{persistSession:false,autoRefreshToken:false}});
Deno.serve(criarHandler(admin));

