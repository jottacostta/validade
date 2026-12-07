import { createClient } from "jsr:@supabase/supabase-js@2";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return json({ error: "Método não permitido." }, 405);
  const token = (req.headers.get("Authorization") ?? "").match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return json({ error: "Entre no Validade primeiro." }, 401);

  try {
    const validade = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: auth, error: authError } = await validade.auth.getUser(token);
    if (authError || !auth?.user || auth.user.is_anonymous) return json({ error: "Sessão inválida." }, 401);
    const { data: perfil, error: perfilError } = await validade.from("perfis").select("papel").eq("id", auth.user.id).maybeSingle();
    if (perfilError || perfil?.papel !== "admin" || auth.user.app_metadata?.force_password_change === true) {
      return json({ error: "Esta área é reservada ao administrador do Validade." }, 403);
    }

    const body = await req.json().catch(() => null);
    const acao = body?.acao;
    const filial = acao === "listar" ? null : typeof body?.filial === "string" ? body.filial.trim().replace(/^0+/, "") : "";
    const acaoPin = acao === "pin-definir" ? "definir" : acao === "pin-revogar" ? "revogar" : null;
    if ((!acaoPin && !["listar", "emitir", "revogar"].includes(acao)) || (acao !== "listar" && !/^[1-9][0-9]{0,5}$/.test(filial ?? ""))) {
      return json({ error: "Escolha uma ação e informe o número da filial." }, 400);
    }

    const pin = acaoPin === "definir" && typeof body?.pin === "string" ? body.pin.trim() : "";
    if (acaoPin === "definir" && !/^[0-9]{6,12}$/.test(pin)) {
      return json({ error: "Digite um PIN de 6 a 12 números." }, 400);
    }

    const secret = Deno.env.get("SETORES_PONTE_HMAC") ?? "";
    const dest = Deno.env.get("SETORES_SUPABASE_URL") ?? "";
    const apikey = Deno.env.get("SETORES_SUPABASE_PUBLISHABLE_KEY") ?? "";
    if (!/^[0-9a-f]{64}$/.test(secret) || !/^https:\/\/[a-z0-9]+\.supabase\.co\/?$/.test(dest) || !apikey.startsWith("sb_publishable_")) {
      return json({ error: "A conexão com o Setores ainda não foi configurada." }, 503);
    }

    const now = Math.floor(Date.now() / 1000);
    const nonce = crypto.randomUUID().toLowerCase();
    const ator = auth.user.id.toLowerCase();
    const msg = (acaoPin
      ? ["setores-pin-v1", acaoPin, filial, pin, ator, now, nonce]
      : ["setores-codigos-v1", acao, filial ?? "", ator, now, nonce]).join("|");
    const key = await crypto.subtle.importKey("raw", Uint8Array.from(secret.match(/../g)!, (x) => parseInt(x, 16)),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)))]
      .map((v) => v.toString(16).padStart(2, "0")).join("");
    const rpc = acaoPin ? "definir_pin_setores" : "ponte_codigos_validade";
    const r = await fetch(dest.replace(/\/$/, "") + "/rest/v1/rpc/" + rpc, {
      method: "POST",
      headers: { apikey, "Content-Type": "application/json" },
      body: JSON.stringify({
        p_acao: acaoPin ?? acao, p_filial: filial, p_ator: ator, p_ts: now, p_nonce: nonce, p_assinatura: signature,
        ...(acaoPin ? { p_pin: pin } : {}),
      }),
      signal: AbortSignal.timeout(8000),
    });
    const resultado = await r.json().catch(() => null);
    return r.ok && resultado?.status === "valido"
      ? json(acaoPin ? { status: "valido" } : resultado)
      : json({ error: "Não foi possível concluir a ação no Setores." }, 503);
  } catch {
    return json({ error: "Não foi possível concluir a ação agora." }, 503);
  }
});
