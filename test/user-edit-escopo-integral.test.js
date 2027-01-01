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
    create table auth.users(id uuid primary key,email text);
    create table public.perfis(id uuid primary key references auth.users(id),nome text,papel text,
      constraint perfis_papel_check check(papel in ('operador','assistente','analista','gerente','admin')));
    create table public.lojas(id uuid primary key,nome text);
    create table public.loja_membros(loja_id uuid,user_id uuid,primary key(loja_id,user_id));
    create table public.papel_permissoes(papel text,permissao text,permitido boolean,primary key(papel,permissao));
    create table public.auditoria(user_id uuid,usuario text,papel text,acao text,detalhe jsonb);
    create function auth.role() returns text language sql stable as $$select current_setting('test.role',true)$$;
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('test.uid',true),'')::uuid$$;
    create function private.meu_papel() returns text language sql stable security definer set search_path='' as $$select papel from public.perfis where id=auth.uid()$$;
    create function private.permissao_padrao(p_papel text,p_permissao text) returns boolean language sql as $$select p_papel in ('admin','analista','gerente','assistente') and p_permissao='usuarios_gerenciar'$$;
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
    insert into auth.users select id::uuid,'ficticio@example.invalid' from unnest(array['${ADMIN}','${GERENTE}','${TARGET}','${ANALISTA}','${ASSISTENTE}','${OTHER}','${MULTI}']) id;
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
 assert.equal((await row('select count(*)::int n from private.reservas_senha_usuario')).n,0);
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
   await assert.rejects(db.query('select public.liberar_reserva_senha_usuario($1)',[RESERVA]),/permission denied/);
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
 assert.equal((await row('select count(*)::int n from private.reservas_senha_usuario where id=$1',[RESERVA])).n,1);
 // Alterações tentadas enquanto a chamada externa está pendente.
 await assert.rejects(db.query('insert into public.loja_membros values($1,$2)',[B,OTHER]),/Redefinição de senha/);
 await assert.rejects(db.query('delete from public.loja_membros where user_id=$1',[GERENTE]),/Redefinição de senha/);
 await assert.rejects(db.query("update public.perfis set papel='assistente' where id=$1",[GERENTE]),/Redefinição de senha/);
 await assert.rejects(db.query("insert into public.papel_permissoes values('gerente','usuarios_gerenciar',false)"),/temporariamente protegidas/);
 await assert.rejects(edit(GERENTE,OTHER,{senha:true,reserva:u(98)}),/Redefinição de senha/);
 // Outra conta/filial não fica bloqueada.
 await db.query("update public.perfis set nome='Outro nome' where id=$1",[ASSISTENTE]);
 assert.equal((await row('select public.liberar_reserva_senha_usuario($1) ok',[RESERVA])).ok,true);
 await db.query('insert into public.loja_membros values($1,$2)',[B,OTHER]);
 await assert.rejects(edit(GERENTE,OTHER,{senha:true,reserva:RESERVA}),/todos os vínculos/);
});
test('reserva e auditoria são revertidas juntas na falha do cadastro',async()=>{
 await db.exec("create function private.falha_audit() returns trigger language plpgsql as $$begin raise exception 'falha teste'; end;$$; create trigger falha_audit before insert on public.auditoria for each row execute function private.falha_audit()");
 try {
   await assert.rejects(edit(ADMIN,TARGET,{nome:'Sem commit',senha:true,reserva:RESERVA}),/falha teste/);
   assert.equal((await row('select count(*)::int n from private.reservas_senha_usuario')).n,0);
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
 assert.match(edit,/if \(resultadoConhecido\) \{[\s\S]*?liberar_reserva_senha_usuario/);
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
   const admin={auth:{admin:{updateUserById:auth}},rpc:async()=>{chamadas++;return {data:liberacao,error:null};}};
   const r=await run(admin,TARGET,'Ficticio!123',{},false,RESERVA,{},x=>x);
   return {...r,chamadas};
 };
 const sucesso=await mock(async()=>({error:null,data:{user:{id:TARGET}}}));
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
