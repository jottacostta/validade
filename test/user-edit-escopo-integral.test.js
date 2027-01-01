const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const root = path.join(__dirname,'..');
const load = p => fs.readFileSync(path.join(root,p),'utf8');
const sql = p => load('supabase/migrations/'+p+'.sql');
const u = n => '00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const ADMIN=u(1), GERENTE=u(2), TARGET=u(3), ANALISTA=u(4), ASSISTENTE=u(5), OTHER=u(6), MULTI=u(7);
const A=u(11), B=u(12), C=u(13), RESERVA=u(99);
let db;
before(async () => {
  db=new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth; create schema private;
    create table auth.users(id uuid primary key,email text,created_at timestamptz default now());
    create table public.perfis(id uuid primary key references auth.users(id) on delete cascade,nome text,papel text,
      constraint perfis_papel_check check(papel in ('operador','assistente','analista','gerente','admin')));
    create table public.lojas(id uuid primary key,nome text);
    create table public.loja_membros(loja_id uuid,user_id uuid references auth.users(id) on delete cascade,primary key(loja_id,user_id));
    create table public.papel_permissoes(papel text,permissao text,permitido boolean,atualizado_em timestamptz not null default now(),atualizado_por uuid references auth.users(id) on delete set null,primary key(papel,permissao));
    create table public.auditoria(user_id uuid,usuario text,papel text,acao text,detalhe jsonb);
    create function auth.role() returns text language sql stable as $$select current_setting('test.role',true)$$;
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('test.uid',true),'')::uuid$$;
    create function private.meu_papel() returns text language sql stable security definer set search_path='' as $$select papel from public.perfis where id=auth.uid()$$;
    create function private.permissao_padrao(p_papel text,p_permissao text) returns boolean language sql as $$select p_papel in ('admin','analista','gerente','assistente') and p_permissao in ('usuarios_gerenciar','usuarios_excluir')$$;
    create function public.papel_tem_permissao(p_papel text,p_permissao text) returns boolean language sql as $$select private.permissao_padrao(p_papel,p_permissao)$$;
    create function private.tem_permissao(p_permissao text) returns boolean language sql stable security definer set search_path='' as $$select public.papel_tem_permissao(private.meu_papel(),p_permissao)$$;
    create function private.usuario_no_escopo(uuid) returns boolean language sql stable security definer set search_path='' as $$select exists(select 1 from public.loja_membros a join public.loja_membros t on a.loja_id=t.loja_id where a.user_id=auth.uid() and t.user_id=$1)$$;
    create function public.enviar_alerta_personalizado(text,text,uuid,text) returns boolean language sql as $$select $4 in ('operador','assistente','analista','gerente','admin')$$;
    create function public.salvar_foto_catalogo(text,uuid,text,uuid,text) returns boolean language sql as $$select $5 in ('operador','assistente','analista','gerente','admin')$$;
    alter table public.perfis enable row level security;
    create policy perfis_sel on public.perfis for select to authenticated using(true);
    create policy perfis_upd on public.perfis for update to authenticated using(true) with check(true);
    grant usage on schema public,private,auth to anon,authenticated,service_role;
    grant select,update on public.perfis to authenticated;
    insert into auth.users(id,email) select id::uuid,'ficticio@example.invalid' from unnest(array['${ADMIN}','${GERENTE}','${TARGET}','${ANALISTA}','${ASSISTENTE}','${OTHER}','${MULTI}']) id;
    insert into public.perfis values
      ('${ADMIN}','Admin','admin'),('${GERENTE}','Gerente','gerente'),('${TARGET}','Alvo','operador'),
      ('${ANALISTA}','Analista','analista'),('${ASSISTENTE}','Assistente','assistente'),
      ('${OTHER}','Outra','operador'),('${MULTI}','Gestor integral','gerente');
    insert into public.lojas values('${A}','A'),('${B}','B'),('${C}','C');
    insert into public.loja_membros values
       ('${A}','${GERENTE}'),('${A}','${TARGET}'),('${B}','${TARGET}'),('${A}','${ANALISTA}'),
       ('${A}','${ASSISTENTE}'),('${A}','${OTHER}'),('${A}','${MULTI}'),('${B}','${MULTI}');
  `);
  for(const m of ['20261112120000_edicao_usuarios_atomica','20261112150000_hierarquia_promocao_usuarios',
                  '20261112160000_hierarquia_assistente_operador','20261114093337_perfil_promotor','20261114103700_setor_perfil'])
    await db.exec(sql(m));
  // Reproduz a alteração de escopo das assinaturas efetuada pela migration
  // 20261116180000, sem incorporar tabelas alheias ao fixture.
  const escopo=sql('20261116180000_escopo_lojas_atribuidas');
  const escopoRpc=escopo.slice(escopo.indexOf('do $$',escopo.indexOf('-- 3.')),escopo.indexOf('-- 4.'));
  await db.exec(escopoRpc);
  await db.exec(sql('20270101015000_escopo_integral_edicao_usuario'));
  await db.exec("set test.role='service_role'");
});
after(async()=>{if(db)await db.close();});
async function edit(actor,target,options={}) {
 const {nome=null,papel=null,lojas=null,senha=false,empresa=null,setor=null,reserva=null}=options;
 return (await db.query('select public.editar_usuario_atomico($1,$2,$3,$4,$5,$6,$7,$8,$9) data',
 [actor,target,nome,papel,lojas,senha,empresa,setor,reserva])).rows[0].data;
}
async function row(query,params=[]) {return (await db.query(query,params)).rows[0];}
test('escopo integral: gerente, analista e assistente não alteram dados globais de alvo com vínculo de outra filial',async()=>{
 for(const ator of [GERENTE,ANALISTA,ASSISTENTE]) {
  for(const opts of [{nome:'Nome novo'},{papel:'assistente'},{setor:'Frente de loja'},{senha:true,reserva:RESERVA}])
   await assert.rejects(edit(ator,TARGET,opts),/todos os vínculos/);
 }
 assert.equal((await row('select nome from public.perfis where id=$1',[TARGET])).nome,'Alvo');
 assert.equal((await row('select count(*)::int n from public.auditoria')).n,0);
 assert.equal((await row('select count(*)::int n from private.reservas_gestao_usuario')).n,0);
});
test('edição exclusivamente local preserva os vínculos de outras filiais, inclusive cliente antigo',async()=>{
 const result=await edit(GERENTE,TARGET,{nome:'Alvo',papel:'operador',lojas:[A]});
 assert.deepEqual(result.lojas,[A,B]);
 assert.equal((await row('select count(*)::int n from public.loja_membros where user_id=$1',[TARGET])).n,2);
 await assert.rejects(edit(GERENTE,TARGET,{lojas:[B]}),/fora do escopo/);
});
test('gestor integral continua autorizado, validação de hierarquia e admin global permanecem',async()=>{
 assert.equal((await edit(MULTI,TARGET,{nome:'Nome autorizado'})).ok,true);
 await assert.rejects(edit(ANALISTA,GERENTE,{nome:'Não'}),/papel|vínculos/);
 assert.equal((await edit(ADMIN,TARGET,{nome:'Alvo'})).ok,true);
});
test('assinaturas antigas não permitem alterar globalmente fora do escopo ou iniciar senha sem reserva',async()=>{
 for(const query of [
   'select public.editar_usuario_atomico($1,$2,$3,null,null,false)',
   'select public.editar_usuario_atomico($1,$2,$3,null,null,false,null)',
   'select public.editar_usuario_atomico($1,$2,$3,null,null,false,null,null)'
 ]) await assert.rejects(db.query(query,[GERENTE,TARGET,'Nome fora']),/todos os vínculos/);
 await assert.rejects(db.query('select public.editar_usuario_atomico($1,$2,null,null,null,true)',[ADMIN,TARGET]),/exige reserva/);
 assert.equal((await row("select has_function_privilege('service_role','private.editar_usuario_atomico_impl(uuid,uuid,text,text,uuid[],boolean,text,text)','EXECUTE') ok")).ok,false);
 await db.exec('set role authenticated');
 try {
   await assert.rejects(db.query('select public.editar_usuario_atomico($1,$2,null,null,null,true,null,null,$3)',[ADMIN,TARGET,RESERVA]),/permission denied/);
   await assert.rejects(db.query('select public.liberar_reserva_gestao_usuario($1)',[RESERVA]),/permission denied/);
 } finally { await db.exec('reset role'); }
});
test('RLS de UPDATE direto: gestores devem usar RPC auditada; admin permanece autorizado',async()=>{
 await db.query("select set_config('test.uid',$1,false)",[GERENTE]); await db.exec("set test.role='authenticated'; set role authenticated");
 try {
   assert.equal((await db.query("update public.perfis set nome='Proibido' where id=$1 returning id",[TARGET])).rows.length,0);
 } finally {await db.exec('reset role');}
 await db.query("select set_config('test.uid',$1,false)",[MULTI]); await db.exec('set role authenticated');
 try {
   assert.equal((await db.query("update public.perfis set nome='Proibido direto' where id=$1 returning id",[TARGET])).rows.length,0);
   // A permissão legítima do gestor integral é preservada na RPC acima.
 } finally {await db.exec('reset role');}
 await db.query("select set_config('test.uid',$1,false)",[ADMIN]); await db.exec('set role authenticated');
 try {
   assert.equal((await db.query("update public.perfis set nome='Autorizado admin' where id=$1 returning id",[TARGET])).rows.length,1);
 } finally {await db.exec("reset role; set test.role='service_role'");}
});
test('senha-only: reserva criada na transação e mantém escopo estável até resposta Auth',async()=>{
 const result=await edit(GERENTE,OTHER,{senha:true,reserva:RESERVA});
 assert.equal(result.ok,true);
 assert.equal((await row('select count(*)::int n from private.reservas_gestao_usuario where id=$1',[RESERVA])).n,1);
 // Alterações tentadas enquanto a chamada externa está pendente.
 await assert.rejects(db.query('insert into public.loja_membros values($1,$2)',[B,OTHER]),/Gestão de conta/);
 await assert.rejects(db.query('delete from public.loja_membros where user_id=$1',[GERENTE]),/Gestão de conta/);
 await assert.rejects(db.query("update public.perfis set papel='assistente' where id=$1",[GERENTE]),/Gestão de conta/);
 await assert.rejects(db.query("insert into public.papel_permissoes values('gerente','usuarios_gerenciar',false)"),/temporariamente protegidas/);
 await assert.rejects(edit(GERENTE,OTHER,{senha:true,reserva:u(98)}),/Gestão de conta/);
 // Outra conta/filial não fica bloqueada.
 await db.query("update public.perfis set nome='Outro nome' where id=$1",[ASSISTENTE]);
 assert.equal((await row('select public.liberar_reserva_gestao_usuario($1) ok',[RESERVA])).ok,true);
 await db.query('insert into public.loja_membros values($1,$2)',[B,OTHER]);
 await assert.rejects(edit(GERENTE,OTHER,{senha:true,reserva:RESERVA}),/todos os vínculos/);
});
test('reserva e auditoria são revertidas juntas na falha do cadastro',async()=>{
 await db.exec("create function private.falha_audit() returns trigger language plpgsql as $$begin raise exception 'falha teste'; end;$$; create trigger falha_audit before insert on public.auditoria for each row execute function private.falha_audit()");
 try {
   await assert.rejects(edit(ADMIN,TARGET,{nome:'Sem commit',senha:true,reserva:RESERVA}),/falha teste/);
   assert.equal((await row('select count(*)::int n from private.reservas_gestao_usuario')).n,0);
   assert.notEqual((await row('select nome from public.perfis where id=$1',[TARGET])).nome,'Sem commit');
 } finally {await db.exec('drop trigger falha_audit on public.auditoria');}
});
test('Edge: autorização de escopo é executada antes da RPC e resultado incerto preserva reserva',()=>{
 const source=load('supabase/functions/gerir-usuarios/scope.ts').replace(/\bexport\s+/g,'');
 const guarda=new Function(source+'\nreturn validarEscopoEdicao;')();
 assert.equal(guarda([{loja_id:A},{loja_id:B}],new Set([A]),true),false);
 assert.equal(guarda([{loja_id:A},{loja_id:B}],new Set([A]),false),true);
 assert.equal(guarda([{loja_id:A}],new Set([A]),true),true);
 assert.equal(guarda([],new Set([A]),true),false);
 const edge=load('supabase/functions/gerir-usuarios/index.ts');
 const edit=edge.slice(edge.indexOf('if (acao === "editar")'),edge.indexOf('if (acao === "excluir")'));
 assert.ok(edit.indexOf('validarEscopoEdicao')<edit.indexOf('editar_usuario_atomico'));
 assert.ok(edit.indexOf('editar_usuario_atomico')<edit.indexOf('auth.admin.updateUserById'));
 assert.match(edit,/if \(resultadoConhecido\) \{[\s\S]*?liberar_reserva_gestao_usuario/);
 assert.match(edit,/reserva_pendente: !reservaLiberada/);
});
test('Edge: resposta Auth e liberação de reserva são verificadas; falha incerta nunca libera', async()=>{
 const edge=load('supabase/functions/gerir-usuarios/index.ts');
 const start=edge.indexOf('let serr:');
 const end=edge.indexOf('\n    }\n\n    if (acao === "excluir")',start);
 assert.ok(start>=0 && end>start);
 const trecho=edge.slice(start,end).replace('let serr: { status?: number } | null','let serr');
 const run=new Function('admin','id','senha','appMeta','exigirTroca','reservaSenha','cadastroVisivel','json','return (async()=>{'+trecho+'})()');
 const mock=async(auth,liberacao=true)=>{
   let chamadas=0;
   const admin={auth:{admin:{updateUserById:auth,getUserById:async()=>({data:{user:{id:TARGET,app_metadata:{preservado:true}}}})}},rpc:async()=>{chamadas++;return {data:liberacao,error:null};}};
   const r=await run(admin,TARGET,'Ficticio!123',{},false,RESERVA,{},x=>x);
   return {...r,chamadas};
 };
 const sucesso=await mock(async(id,payload)=>{assert.equal(id,TARGET);assert.deepEqual(payload.app_metadata,{force_password_change:false});return {error:null,data:{user:{id:TARGET}}};});
 assert.equal(sucesso.senha_atualizada,true); assert.equal(sucesso.parcial,false); assert.equal(sucesso.chamadas,1);
 const rejeitada=await mock(async()=>({error:{status:422},data:null}));
 assert.equal(rejeitada.senha_atualizada,false); assert.equal(rejeitada.parcial,true); assert.equal(rejeitada.reserva_pendente,false); assert.equal(rejeitada.chamadas,1);
 for(const erro of [async()=>({error:{status:503}}),async()=>({error:{status:408}}),async()=>{throw Error('rede');},async()=>({error:null,data:{user:null}})]) {
   const incerto=await mock(erro);
   assert.equal(incerto.senha_atualizada,false); assert.equal(incerto.reserva_pendente,true); assert.equal(incerto.chamadas,0);
 }
 const falhaLiberar=await mock(async()=>({error:null,data:{user:{id:TARGET}}}),false);
 assert.equal(falhaLiberar.senha_atualizada,true); assert.equal(falhaLiberar.parcial,true); assert.equal(falhaLiberar.reserva_pendente,true);
});
test('exclusão: escopo integral, hierarquia e reserva; somente cascade Auth do alvo é permitido',async()=>{
  const reserva=async(ator,alvo,id=RESERVA)=>(await row('select public.reservar_exclusao_usuario($1,$2,$3) ok',[ator,alvo,id])).ok;
  await assert.rejects(reserva(GERENTE,TARGET),/todos os vínculos/);
  await assert.rejects(reserva(ANALISTA,GERENTE),/não pode excluir/);
  await assert.rejects(reserva(ADMIN,ADMIN),/própria conta/);
  assert.equal(await reserva(MULTI,TARGET),true);
  assert.equal((await row('select acao from private.reservas_gestao_usuario where id=$1',[RESERVA])).acao,'exclusao');
  await assert.rejects(db.query('delete from public.perfis where id=$1',[TARGET]),/Gestão de conta/);
  await assert.rejects(db.query('delete from public.loja_membros where user_id=$1',[TARGET]),/Gestão de conta/);
  await assert.rejects(db.query('delete from auth.users where id=$1',[MULTI]),/Gestão de conta/);
  await assert.rejects(db.query('insert into public.loja_membros values($1,$2)',[C,TARGET]),/Gestão de conta/);
  await assert.rejects(db.query("insert into public.papel_permissoes values('gerente','usuarios_excluir',false)"),/temporariamente protegidas/);
  // Reproduz em PostgreSQL a cascata do hard-delete executado pelo Auth;
  // perfil e vínculos do alvo são eliminados, sem apagar o ator.
  await db.query('delete from auth.users where id=$1',[TARGET]);
  assert.equal((await row('select count(*)::int n from public.perfis where id=$1',[TARGET])).n,0);
  assert.equal((await row('select count(*)::int n from public.loja_membros where user_id=$1',[TARGET])).n,0);
  assert.equal((await row('select count(*)::int n from public.perfis where id=$1',[MULTI])).n,1);
  assert.equal((await row('select public.liberar_reserva_gestao_usuario($1) ok',[RESERVA])).ok,true);
  await db.exec('set role authenticated');
  try {await assert.rejects(reserva(ADMIN,OTHER),/permission denied/);}
  finally {await db.exec('reset role');}
});
test('Edge: exclusão verifica reserva antes do Auth e confirma ausência antes de liberar',async()=>{
 const edge=load('supabase/functions/gerir-usuarios/index.ts');
 const exclusao=edge.slice(edge.indexOf('if (acao === "excluir")'));
 assert.ok(exclusao.indexOf('reservar_exclusao_usuario')<exclusao.indexOf('auth.admin.deleteUser'));
 const trecho=exclusao.slice(exclusao.indexOf('let exclusaoConfirmada'),exclusao.indexOf('\n    }\n\n    return json'));
 const run=new Function('admin','id','reservaExclusao','nomeAlvo','audit','json','return (async()=>{'+trecho+'})()');
 const mock=async(del,get,release=true)=>{
   let chamadas=0,audits=0;
   const admin={auth:{admin:{deleteUser:del,getUserById:get}},rpc:async()=>{chamadas++;return {data:release,error:null};}};
   const r=await run(admin,TARGET,RESERVA,'ficticio',async()=>{audits++;},(body,status=200)=>({body,status}));
   return {...r,chamadas,audits};
 };
 const removido=await mock(async()=>({error:null}),async()=>({error:{status:404}}));
 assert.equal(removido.body.ok,true);assert.equal(removido.chamadas,1);assert.equal(removido.audits,1);
 const recusado=await mock(async()=>({error:{status:403}}),async()=>{throw Error('não consultar');});
 assert.equal(recusado.status,400);assert.equal(recusado.chamadas,1);assert.equal(recusado.audits,0);
 for(const [del,get] of [[async()=>({error:null}),async()=>({error:{status:503}})],[async()=>({error:null}),async()=>({data:{user:{id:TARGET}}})],[async()=>{throw Error('rede');},async()=>({error:{status:404}})]]) {
   const incerto=await mock(del,get);
   assert.equal(incerto.status,503);assert.equal(incerto.chamadas,0);assert.equal(incerto.audits,0);
 }
});
test('último administrador e exclusão concorrente: ator protegido até cascata autorizada', async()=>{
 const ADMIN2=u(21), token=u(91);
 await db.query('insert into auth.users(id,email) values($1,$2)',[ADMIN2,'admin2@loja.validade']);
 await db.query("insert into public.perfis(id,nome,papel) values($1,'Admin 2','admin')",[ADMIN2]);
 assert.equal((await row('select public.reservar_exclusao_usuario($1,$2,$3) ok',[ADMIN,ADMIN2,token])).ok,true);
 await assert.rejects(db.query('select public.reservar_exclusao_usuario($1,$2,$3)',[ADMIN2,ADMIN,u(92)]),/Gestão de conta/);
 await assert.rejects(db.query("update public.perfis set papel='gerente' where id=$1",[ADMIN]),/Gestão de conta/);
 await assert.rejects(db.query('delete from auth.users where id=$1',[ADMIN]),/Gestão de conta/);
 await db.query('delete from auth.users where id=$1',[ADMIN2]);
 assert.equal((await row("select count(*)::int n from public.perfis where papel='admin'")).n,1);
 assert.equal((await row('select public.liberar_reserva_gestao_usuario($1) ok',[token])).ok,true);
 await assert.rejects(db.query('delete from auth.users where id=$1',[ADMIN]),/último admin/);
});
test('criação: revalida ator/loja/hierarquia, vincula nova identidade e audita em um commit',async()=>{
 const token=u(93), novo=u(22), login='operador.novo';
 const reservar=async(ator,lojas,papel='operador')=>(await row('select public.reservar_criacao_usuario($1,$2,$3,$4,$5) ok',[ator,token,login,papel,lojas])).ok;
 await assert.rejects(reservar(GERENTE,[C]),/Lojas fora/);
 await assert.rejects(reservar(ASSISTENTE,[A],'analista'),/não pode criar/);
 assert.equal(await reservar(GERENTE,[A]),true);
 await assert.rejects(db.query('delete from public.loja_membros where user_id=$1',[GERENTE]),/Gestão de conta/);
 await assert.rejects(db.query("insert into public.papel_permissoes values('gerente','usuarios_gerenciar',false)"),/temporariamente protegidas/);
 await db.query('insert into auth.users(id,email) values($1,$2)',[novo,login+'@loja.validade']);
 await assert.rejects(db.query('select public.finalizar_criacao_usuario($1,$2,$3,null,null)',[token,OTHER,'Operador Novo']),/não corresponde/);
 assert.equal((await row('select public.finalizar_criacao_usuario($1,$2,$3,null,$4) ok',[token,novo,'Operador Novo','Mercearia'])).ok,true);
 assert.equal((await row('select nome from public.perfis where id=$1',[novo])).nome,'Operador Novo');
 assert.equal((await row('select loja_id from public.loja_membros where user_id=$1',[novo])).loja_id,A);
 assert.equal((await row('select fase from private.reservas_gestao_usuario where id=$1',[token])).fase,'finalizada');
 assert.equal((await row("select count(*)::int n from public.auditoria where acao='criou_usuario' and detalhe->>'usuario'=$1",[login])).n,1);
 // Repetição após resposta perdida não duplica registro nem auditoria.
 assert.equal((await row('select public.finalizar_criacao_usuario($1,$2,$3,null,$4) ok',[token,novo,'Operador Novo','Mercearia'])).ok,true);
 assert.equal((await row("select count(*)::int n from public.auditoria where acao='criou_usuario' and detalhe->>'usuario'=$1",[login])).n,1);
 assert.equal((await row('select public.liberar_reserva_gestao_usuario($1) ok',[token])).ok,true);
});
test('criação: erro auditável reverte perfil e vínculos, mantém reserva até compensar Auth',async()=>{
 const token=u(94), novo=u(23), login='compensar.novo';
 assert.equal((await row('select public.reservar_criacao_usuario($1,$2,$3,$4,$5) ok',[GERENTE,token,login,'operador',[A]])).ok,true);
 await db.query('insert into auth.users(id,email) values($1,$2)',[novo,login+'@loja.validade']);
 await db.exec("create function private.falha_criacao_audit() returns trigger language plpgsql as $$begin raise exception 'falha teste'; end;$$; create trigger falha_criacao_audit before insert on public.auditoria for each row execute function private.falha_criacao_audit()");
 try {
   await assert.rejects(db.query('select public.finalizar_criacao_usuario($1,$2,$3,null,null)',[token,novo,'Nome']),/falha teste/);
   assert.equal((await row('select count(*)::int n from public.perfis where id=$1',[novo])).n,0);
   assert.equal((await row('select count(*)::int n from public.loja_membros where user_id=$1',[novo])).n,0);
   assert.equal((await row('select fase from private.reservas_gestao_usuario where id=$1',[token])).fase,'reservada');
 } finally {await db.exec('drop trigger falha_criacao_audit on public.auditoria');}
 assert.equal((await row('select public.reservar_compensacao_criacao($1,$2,$3) ok',[token,novo,'Nome'])).ok,true);
 assert.equal((await row('select fase from private.reservas_gestao_usuario where id=$1',[token])).fase,'compensacao');
 await assert.rejects(db.query('insert into public.loja_membros values($1,$2)',[B,novo]),/Gestão de conta/);
 await db.query('delete from auth.users where id=$1',[novo]);
 assert.equal((await row('select public.liberar_reserva_gestao_usuario($1) ok',[token])).ok,true);
});
test('vínculos REST diretos revalidam permissão e lojas após lock de statement',async()=>{
 const novo=u(24);
 await db.query('insert into auth.users(id,email) values($1,$2)',[novo,'vinculo@loja.validade']);
 await db.query("insert into public.perfis(id,nome,papel) values($1,'Operador','operador')",[novo]);
 await db.exec("grant select,insert,update,delete on public.loja_membros to authenticated; insert into public.papel_permissoes values('gerente','lojas_gerenciar',true)");
 await db.query("select set_config('test.uid',$1,false)",[GERENTE]);
 await db.exec("set test.role='authenticated'; set role authenticated");
 try {
   await assert.rejects(db.query('insert into public.loja_membros values($1,$2)',[B,novo]),/Vínculo fora/);
   await db.query('insert into public.loja_membros values($1,$2)',[A,novo]);
   await assert.rejects(db.query('update public.loja_membros set loja_id=$1 where user_id=$2',[B,novo]),/Vínculo fora/);
 } finally {await db.exec("reset role; set test.role='service_role'");}
});
test('Edge: criação só chama Auth após reserva, compensa rollback conhecido e preserva resultado perdido', async()=>{
 const edge=load('supabase/functions/gerir-usuarios/index.ts');
 const inicio=edge.indexOf('const reservaCriacao =');
 const fim=edge.indexOf('\n    }\n\n    if (acao === "trocar_senha_primeiro_acesso")',inicio);
 assert.ok(inicio>=0 && fim>inicio);
 const trecho=edge.slice(inicio,fim).replace('let uid: string | null','let uid');
 const run=new Function('admin','caller','usuario','papel','lojas','email','senha','nome','exigirTrocaSenha','empresa','setor','json','return (async()=>{'+trecho+'})()');
 const mock=async(reserva,finalizacao,authRet={error:null,data:{user:{id:u(30)}}},compensacao=true)=>{
   let auth=0,exclusoes=0,liberacoes=0;
   const admin={rpc:async nome=>{
     if(nome==='reservar_criacao_usuario')return reserva;
     if(nome==='finalizar_criacao_usuario')return finalizacao;
     if(nome==='reservar_compensacao_criacao')return {data:compensacao};
     liberacoes++;return {data:true,error:null};
   },auth:{admin:{createUser:async()=>{auth++;return authRet;},deleteUser:async()=>{exclusoes++;return {error:null};},getUserById:async()=>({error:{status:404}})}}};
   const r=await run(admin,{id:GERENTE},'novo','operador',[A],'novo@loja.validade','Ficticio!1','Nome',false,null,null,(body,status=200)=>({body,status}));
   return {...r,auth,exclusoes,liberacoes};
 };
 const negado=await mock({error:{code:'42501'}},null);
 assert.equal(negado.status,403); assert.equal(negado.auth,0);
 const reservaPerdida=await mock({error:{code:'FETCH_ERROR'}},null);
 assert.equal(reservaPerdida.status,503);assert.equal(reservaPerdida.auth,0);assert.equal(reservaPerdida.liberacoes,0);
 assert.match(reservaPerdida.body.referencia,/^[0-9a-f]{8}$/);
 const ok=await mock({data:true},{data:true});
 assert.equal(ok.body.ok,true);assert.equal(ok.auth,1);assert.equal(ok.liberacoes,1);assert.equal(ok.exclusoes,0);
 const rollback=await mock({data:true},{error:{code:'23503'}});
 assert.equal(rollback.status,500);assert.equal(rollback.exclusoes,1);assert.equal(rollback.liberacoes,1);
 const adotado=await mock({data:true},{error:{code:'42501'}},{error:null,data:{user:{id:u(31)}}},false);
 assert.equal(adotado.status,503);assert.equal(adotado.exclusoes,0);assert.equal(adotado.liberacoes,0);
 const perdido=await mock({data:true},{error:{code:'FETCH_ERROR'}});
 assert.equal(perdido.status,503);assert.equal(perdido.exclusoes,0);assert.equal(perdido.liberacoes,0);
});
test('conta nova já vinculada por outro fluxo: não finalizar, não autorizar compensação, preservar dados',async()=>{
 for(const [token,novo,login,alterar] of [[u(95),u(25),'vinculo.estranho','vinculo'],[u(96),u(26),'perfil.alterado','perfil']]) {
   assert.equal((await row('select public.reservar_criacao_usuario($1,$2,$3,$4,$5) ok',[GERENTE,token,login,'operador',[A]])).ok,true);
   await db.query('insert into auth.users(id,email) values($1,$2)',[novo,login+'@loja.validade']);
   // Reproduz um fluxo administrativo independente entre createUser e finalização.
   await db.query("insert into public.perfis(id,nome,papel) values($1,$2,'operador')",[novo,alterar==='perfil'?'Nome alterado':'Nome original']);
   if(alterar==='vinculo')await db.query('insert into public.loja_membros values($1,$2)',[B,novo]);
   await assert.rejects(db.query('select public.finalizar_criacao_usuario($1,$2,$3,null,null)',[token,novo,'Nome original']),/foi modificada/);
   assert.equal((await row('select public.reservar_compensacao_criacao($1,$2,$3) ok',[token,novo,'Nome original'])).ok,false);
   assert.equal((await row('select fase from private.reservas_gestao_usuario where id=$1',[token])).fase,'reservada');
   assert.equal((await row('select count(*)::int n from auth.users where id=$1',[novo])).n,1);
   if(alterar==='vinculo')assert.equal((await row('select loja_id from public.loja_membros where user_id=$1',[novo])).loja_id,B);
   else assert.equal((await row('select nome from public.perfis where id=$1',[novo])).nome,'Nome alterado');
   // Somente o DBA resolve a pendência, sem apagar identidade adotada.
   assert.equal((await row('select public.liberar_reserva_gestao_usuario($1) ok',[token])).ok,true);
 }
});
test('admin direto revalidado depois do lock, inclusive escrita da RPC de permissões',async()=>{
 await db.exec("grant insert,update,delete on public.papel_permissoes to authenticated");
 await db.query("select set_config('test.uid',$1,false)",[GERENTE]);
 await db.exec("set test.role='authenticated'; set role authenticated");
 try {
   await assert.rejects(db.query("insert into public.papel_permissoes values('analista','usuarios_gerenciar',false)"),/exige Administrador/);
 } finally { await db.exec('reset role'); }
 // Simula uma linha inicialmente autorizada pela política, mas revogada antes
 // de o gatilho executado sob o lock revalidar o ator.
 await db.exec('alter policy perfis_upd on public.perfis using(true) with check(true); set role authenticated');
 try {
   await assert.rejects(db.query("update public.perfis set nome='Nome proibido' where id=$1",[OTHER]),/exige Administrador/);
 } finally {await db.exec('reset role; alter policy perfis_upd on public.perfis using(private.meu_papel()=\'admin\') with check(private.meu_papel()=\'admin\')');}
 await db.query("select set_config('test.uid',$1,false)",[ADMIN]);
 await db.exec('set role authenticated');
 try {
   await db.query("insert into public.papel_permissoes values('analista','usuarios_gerenciar',true)");
 } finally {await db.exec("reset role; set test.role='service_role'");}
});
test('cascade Auth de ex-admin não altera a autorização: FK atualizado_por pode ficar nula durante exclusão',async()=>{
 const exAdmin=u(27), ref=u(97);
 await db.query('insert into auth.users(id,email) values($1,$2)',[exAdmin,'exadmin-ficticio@loja.validade']);
 await db.query("insert into public.perfis(id,nome,papel) values($1,'Ex-admin fictício','operador')",[exAdmin]);
 await db.query('insert into public.loja_membros values($1,$2)',[A,exAdmin]);
 // Um antigo administrador pode ser o autor histórico de permissão cujo
 // papel hoje está gerindo a sua conta. A FK real elimina só a referência.
 await db.query("insert into public.papel_permissoes(papel,permissao,permitido,atualizado_por) values('gerente','usuarios_excluir',true,$1)",[exAdmin]);
 assert.equal((await row('select public.reservar_exclusao_usuario($1,$2,$3) ok',[GERENTE,exAdmin,ref])).ok,true);
 // Modificação real da autorização continua proibida durante a reserva.
 await assert.rejects(db.query("update public.papel_permissoes set permitido=false where papel='gerente' and permissao='usuarios_excluir'"),/temporariamente protegidas/);
 // Apenas metadados de auditoria podem mudar enquanto a mesma autorização é preservada.
 await db.query("update public.papel_permissoes set atualizado_em=clock_timestamp() where papel='gerente' and permissao='usuarios_excluir'");
 // Exclusão Auth autorizada deve permitir a cascata ON DELETE SET NULL,
 // que preserva papel, permissão e valor.
 await db.query('delete from auth.users where id=$1',[exAdmin]);
 const perm=await row("select permitido,atualizado_por from public.papel_permissoes where papel='gerente' and permissao='usuarios_excluir'");
 assert.equal(perm.permitido,true);
 assert.equal(perm.atualizado_por,null);
 assert.equal((await row('select count(*)::int n from public.perfis where id=$1',[exAdmin])).n,0);
 assert.equal((await row('select public.liberar_reserva_gestao_usuario($1) ok',[ref])).ok,true);
});
