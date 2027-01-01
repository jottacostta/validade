// Recuperação por código administrativo, sem e-mail. Nenhum segredo em logs.
const COMUNS = new Set(["123456","1234567","12345678","123456789","senha","password","qwerty","111111","000000","abc123","admin123","guanabara"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USER = /^[a-z0-9._-]{3,30}$/;
const CODE = /^[0-9a-f]{32}$/;
const GENERICO = "Não foi possível recuperar a senha. Confira o código ou solicite outro ao Administrador.";
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS", "Cache-Control": "no-store" };
const json = (obj, status=200) => new Response(JSON.stringify(obj),{status,headers:{...cors,"Content-Type":"application/json"}});
const hex = bytes => Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
const hash = async codigo => hex(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(codigo))));
const code = () => hex(crypto.getRandomValues(new Uint8Array(16)));
const known = err => !!err && [400,401,403,404,409,422,429].includes(err.status);
function senhaValida(s,usuario) {
  return typeof s==="string" && s.length>=6 && new TextEncoder().encode(s).length<=72
    && !COMUNS.has(s.toLowerCase()) && s.toLowerCase()!==usuario;
}
async function parse(req) {
  const reader=req.body?.getReader();
  if(!reader)return null;
  let total=0, raw="", decoder=new TextDecoder("utf-8",{fatal:true});
  try{
    while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;
      if(total>4096){await reader.cancel();return null;}raw+=decoder.decode(value,{stream:true});}
    raw+=decoder.decode();const body=JSON.parse(raw);
    return body && typeof body==="object" && !Array.isArray(body)?body:null;
  }catch{return null;}
}
export function criarHandler(admin) {
  return async req => {
    if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
    if(req.method!=="POST")return json({error:"Método não permitido"},405);
    const body=await parse(req);
    if(!body)return json({error:"Requisição inválida"},400);
    if(body.acao==="emitir"||body.acao==="revogar") {
      const m=(req.headers.get("Authorization")||"").match(/^Bearer ([^\s]+)$/i);
      if(!m)return json({error:"Não autenticado"},401);
      if(typeof body.id!=="string"||!UUID.test(body.id))return json({error:"Usuário inválido."},400);
      try{
        const {data,error}=await admin.auth.getUser(m[1]);if(error||!data?.user?.id)return json({error:"Sessão inválida"},401);
        // A RPC revalida papel atual sob lock e é inacessível à chave pública.
        if(body.acao==="revogar"){
          const result=await admin.rpc("revogar_codigo_recuperacao_senha",{p_ator:data.user.id,p_alvo:body.id});
          if(result.error||result.data!==true)return json({error:"Não foi possível revogar o código."},result.error?.code==="42501"?403:409);
          return json({ok:true});
        }
        const codigo=code();
        const result=await admin.rpc("emitir_codigo_recuperacao_senha",{p_ator:data.user.id,p_alvo:body.id,p_hash:await hash(codigo)});
        if(result.error||typeof result.data!=="string")return json({error:"Não foi possível gerar o código. Verifique sua autorização ou uma gestão pendente."},result.error?.code==="42501"?403:409);
        return json({ok:true,codigo,expira_em:result.data});
      }catch{return json({error:"Não foi possível concluir a operação."},503);}
    }
    if(body.acao!=="recuperar")return json({error:"Ação inválida"},400);
    const usuario=typeof body.usuario==="string"?body.usuario.trim().toLowerCase():"";
    const codigo=typeof body.codigo==="string"?body.codigo.trim().toLowerCase():"";
    if(!USER.test(usuario)||!CODE.test(codigo)||!senhaValida(body.senha,usuario))return json({error:GENERICO},400);
    const reserva=crypto.randomUUID();
    const pendencia=()=>json({error:"Não foi possível confirmar a recuperação. Não repita antes de consultar o Administrador. Ref. "+reserva.slice(0,8)},503);
    let alvo;
    try{
      const r=await admin.rpc("iniciar_recuperacao_senha",{p_usuario:usuario,p_hash:await hash(codigo),p_reserva:reserva});
      if(r.error)return pendencia();
      if(typeof r.data!=="string"||!UUID.test(r.data))return json({error:GENERICO},400);
      alvo=r.data;
    }catch{return pendencia();}
    try{
      // GoTrue Admin UpdatePassword revoga refresh sessions, mas JWTs já emitidos
      // podem seguir válidos até expiração. A senha foi escolhida pelo usuário,
      // portanto não é necessário exigir troca no primeiro acesso.
      const r=await admin.auth.admin.updateUserById(alvo,{password:body.senha,app_metadata:{force_password_change:false}});
      const sucesso=!r.error&&r.data?.user?.id===alvo;
      if(!sucesso&&!known(r.error))return pendencia();
      const fin=await admin.rpc("concluir_recuperacao_senha",{p_reserva:reserva,p_sucesso:sucesso});
      if(fin.error||fin.data!==true)return pendencia();
      if(!sucesso)return json({error:GENERICO},400);
      return json({ok:true});
    }catch{return pendencia();}
  };
}

