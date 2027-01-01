const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
let pg,cliente;
const root = path.join(__dirname,'../..');
const scratch = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'validade-recuperacao-'));
const load = p => fs.readFileSync(path.join(root,p),'utf8');
const sql = p => load('supabase/migrations/'+p+'.sql');
const u = n => '00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const ADMIN=u(1), GERENTE=u(2), TARGET=u(3), ANALISTA=u(4), ASSISTENTE=u(5), OTHER=u(6), MULTI=u(7);
const A=u(11), B=u(12), C=u(13), RESERVA=u(99);
let db;
before(async () => {
  const Embedded=(await import('embedded-postgres')).default;
  pg=new Embedded({databaseDir:path.join(scratch,'cluster'),port:55483,user:'postgres',password:'LocalRecoveryTest!42',persistent:false,autoRehydrateSymlinks:true,postgresFlags:['-h','127.0.0.1','-c','unix_socket_directories='],onLog:console.log,onError:console.error});
  await pg.initialise();await pg.start();
  cliente=pg.getPgClient();await cliente.connect();
  db={exec:q=>cliente.query(q),query:(q,p)=>cliente.query(q,p),close:async()=>{await cliente.end();await pg.stop();}};
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth; create schema private;
    create table auth.users(id uuid primary key,email text,encrypted_password text,banned_until timestamptz,created_at timestamptz default now());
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
    insert into auth.users(id,email,encrypted_password) values
      ('${ADMIN}','admin@loja.validade','hash-ficticio-admin'),
      ('${GERENTE}','gerente@loja.validade','hash-ficticio-gerente'),
      ('${TARGET}','funcionario@loja.validade','hash-inicial'),
      ('${ANALISTA}','analista@loja.validade','hash-analista'),
      ('${ASSISTENTE}','assistente@loja.validade','hash-assistente'),
      ('${OTHER}','outro@loja.validade','hash-outro'),
      ('${MULTI}','multi@loja.validade','hash-multi');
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
  await db.exec(sql('20270101022815_recuperacao_senha_codigo_admin'));
  await db.exec("set test.role='service_role'");
});
after(async()=>{try{if(db)await db.close();else if(pg)await pg.stop();}finally{fs.rmSync(scratch,{recursive:true,force:true})}});
const crypto = require('node:crypto');
const digest = s => crypto.createHash('sha256').update(s).digest('hex');
const C1='1'.repeat(32), C2='2'.repeat(32), C3='3'.repeat(32);
let next=100;
const rid=()=>u(next++);
async function emitir(ator,alvo,codigo) {return (await db.query('select public.emitir_codigo_recuperacao_senha($1,$2,$3) data',[ator,alvo,digest(codigo)])).rows[0].data;}
async function tentar(usuario,codigo,reserva=rid()){return (await db.query('select public.iniciar_recuperacao_senha($1,$2,$3) data',[usuario,digest(codigo),reserva])).rows[0].data;}
async function concluir(reserva,sucesso=true){return (await db.query('select public.concluir_recuperacao_senha($1,$2) data',[reserva,sucesso])).rows[0].data;}
async function limparLimites(){await db.exec("delete from private.limites_recuperacao_senha");}
test('somente administrador emite, código revogado por nova emissão e sem plaintext',async()=>{
 await assert.rejects(emitir(GERENTE,TARGET,C1),/Somente administrador/);
 await emitir(ADMIN,TARGET,C1);
 const r=(await db.query('select * from private.codigos_recuperacao_senha')).rows[0];
 assert.equal(r.codigo_hash,digest(C1));assert.ok(!JSON.stringify(r).includes(C1));
 assert.ok(Math.abs(+new Date(r.expira_em)-Date.now()-3600000)<5000);
 await emitir(ADMIN,TARGET,C2);
 assert.equal(await tentar('funcionario',C1),null);
 assert.equal(await tentar('outro',C2),null);
 assert.equal(await tentar('naoexiste',C2),null);
 assert.equal(await tentar('funcionario',C3),null);
 const res=rid();assert.equal(await tentar('funcionario',C2,res),TARGET);
 assert.equal(await tentar('funcionario',C2),null);
 await assert.rejects(emitir(ADMIN,TARGET,C3),/Gestão em andamento/);
 await assert.rejects(db.query("update public.perfis set nome='Concorrente' where id=$1",[TARGET]),/pendente de conciliação/);
 assert.equal(await concluir(res),true);
 assert.equal(await concluir(res),false);
 assert.equal(await tentar('funcionario',C2),null);
 assert.ok(!JSON.stringify((await db.query("select detalhe from public.auditoria")).rows).includes(C2));
 await limparLimites();
});
test('expiração, alteração da senha e mudança de papel invalidam código',async()=>{
 await emitir(ADMIN,TARGET,C1);
 await db.query("update private.codigos_recuperacao_senha set expira_em=clock_timestamp()-interval '1 second' where alvo_id=$1",[TARGET]);
 assert.equal(await tentar('funcionario',C1),null);
 await emitir(ADMIN,TARGET,C2);
 await db.query("update auth.users set encrypted_password='novo-hash-ficticio' where id=$1",[TARGET]);
 assert.equal(await tentar('funcionario',C2),null);
 await emitir(ADMIN,TARGET,C3);
 await db.query("update public.perfis set papel='assistente' where id=$1",[TARGET]);
 assert.equal(await tentar('funcionario',C3),null);
 await db.query("update public.perfis set papel='operador' where id=$1",[TARGET]);
 await emitir(ADMIN,TARGET,C1);
 await db.query("update auth.users set banned_until=now()+interval '1 hour' where id=$1",[TARGET]);
 assert.equal(await tentar('funcionario',C1),null);
 await db.query("update auth.users set banned_until=null where id=$1",[TARGET]);
 await limparLimites();
});
test('limite resistente a enumeração e uso concorrente lógico',async()=>{
 await emitir(ADMIN,TARGET,C2);
 for(let i=0;i<8;i++) assert.equal(await tentar('funcionario',C3),null);
 assert.equal(await tentar('funcionario',C2),null);
 const limite=(await db.query("select tentativas from private.limites_recuperacao_senha where chave=$1",[digest('funcionario')])).rows[0];
 assert.equal(limite.tentativas,8);
 await limparLimites();
 const a=rid(),b=rid();
 const vals=await Promise.all([tentar('funcionario',C2,a),tentar('funcionario',C2,b)]);
 assert.equal(vals.filter(x=>x===TARGET).length,1);
 const vencedor=vals[0]===TARGET?a:b;
 assert.equal(await concluir(vencedor,false),true);
 assert.equal(await tentar('funcionario',C2),null);
 await limparLimites();
});
test('revogação somente administrador; anon/authenticated sem acesso a tabela ou RPC',async()=>{
 await emitir(ADMIN,TARGET,C1);
 await assert.rejects(db.query('select public.revogar_codigo_recuperacao_senha($1,$2)',[GERENTE,TARGET]),/Somente administrador/);
 await db.query('select public.revogar_codigo_recuperacao_senha($1,$2)',[ADMIN,TARGET]);
 assert.equal(await tentar('funcionario',C1),null);
 for(const role of ['anon','authenticated']){
  await db.exec('set role '+role);
  try{
    await assert.rejects(db.query('select * from private.codigos_recuperacao_senha'),/permission denied/);
    await assert.rejects(db.query('select * from private.limites_recuperacao_senha'),/permission denied/);
    await assert.rejects(db.query('select public.emitir_codigo_recuperacao_senha($1,$2,$3)',[ADMIN,TARGET,digest(C1)]),/permission denied/);
    await assert.rejects(db.query('select public.iniciar_recuperacao_senha($1,$2,$3)',['funcionario',digest(C1),rid()]),/permission denied/);
  }finally{await db.exec('reset role');}
 }
});
test('handler: não revela usuário inválido nem altera Auth sem reserva válida',async()=>{
 const {criarHandler}=await import('../../supabase/functions/recuperar-senha/handler.mjs');
 let calls=[],rpcData=null;
 const fake={auth:{admin:{updateUserById:async(...args)=>{calls.push(['auth',...args]);return{data:{user:{id:TARGET}}};}}},rpc:async(n,p)=>{calls.push([n,p]);return{data:rpcData};}};
 const handler=criarHandler(fake);
 const post=async(usuario,codigo=C1,senha='Senha!Ficticia42')=>handler(new Request('https://example.invalid',{method:'POST',body:JSON.stringify({acao:'recuperar',usuario,codigo,senha})}));
 const x=await post('funcionario'), y=await post('naoexiste');
 assert.equal(x.status,400);assert.equal(y.status,400);assert.deepEqual(await x.json(),await y.json());
 assert.ok(!calls.some(c=>c[0]==='auth'));
 assert.ok(calls.every(c=>!JSON.stringify(c).includes(C1)));
 calls=[];rpcData=TARGET;fake.rpc=async(n,p)=>{calls.push([n,p]);return{data:n==='iniciar_recuperacao_senha'?TARGET:true};};
 const ok=await post('funcionario');assert.equal(ok.status,200);
 assert.equal(calls[0][0],'iniciar_recuperacao_senha');assert.equal(calls[1][0],'auth');assert.equal(calls[1][1],TARGET);
 assert.deepEqual(calls[1][2].app_metadata,{force_password_change:false});assert.equal(calls[2][0],'concluir_recuperacao_senha');
 calls=[];fake.auth.admin.updateUserById=async()=>{throw new Error('timeout')};
 const falha=await post('funcionario');assert.equal(falha.status,503);
 assert.ok(!calls.some(c=>c[0]==='concluir_recuperacao_senha'));
});
test('handler: emissão autentica admin via JWT, retorna 128 bits e só envia hash à RPC',async()=>{
 const {criarHandler}=await import('../../supabase/functions/recuperar-senha/handler.mjs');
 let calls=[],fake={auth:{getUser:async(jwt)=>({data:{user:{id:ADMIN}}})},rpc:async(n,p)=>{calls.push([n,p]);return{data:new Date(Date.now()+3600000).toISOString()};}};
 const handler=criarHandler(fake),post=async(token)=>handler(new Request('https://example.invalid',{method:'POST',headers:token?{Authorization:'Bearer '+token}:{},body:JSON.stringify({acao:'emitir',id:TARGET})}));
 assert.equal((await post()).status,401);assert.equal(calls.length,0);
 const r=await post('jwt-ficticio'),j=await r.json();assert.equal(r.status,200);
 assert.match(j.codigo,/^[0-9a-f]{32}$/);assert.equal(calls[0][1].p_hash,digest(j.codigo));assert.equal(calls[0][1].p_ator,ADMIN);
 assert.ok(!JSON.stringify(calls).includes(j.codigo));assert.equal(r.headers.get('cache-control'),'no-store');
 fake.rpc=async()=>({error:{code:'42501'}});const neg=await post('jwt-ficticio');assert.equal(neg.status,403);assert.ok(!('codigo' in await neg.json()));
});

test('duas conexões PostgreSQL real: consumo concorrente só reserva uma vez',async()=>{
 await limparLimites();await emitir(ADMIN,TARGET,C3);
 const c2=pg.getPgClient();await c2.connect();await c2.query("set test.role='service_role'");
 const a=rid(),b=rid();
 try{
  await db.exec('begin');
  assert.equal(await tentar('funcionario',C3,a),TARGET);
  const segundo=c2.query('select public.iniciar_recuperacao_senha($1,$2,$3) data',['funcionario',digest(C3),b]);
  let bloqueado=false;for(let i=0;i<30;i++){
    const q=await db.query("select wait_event from pg_stat_activity where pid=$1",[c2.processID]);
    if(q.rows[0]?.wait_event==='advisory'){bloqueado=true;break;}await new Promise(r=>setTimeout(r,20));
  }
  assert.ok(bloqueado,'segunda conexão aguardou advisory lock');
  await db.exec('commit');assert.equal((await segundo).rows[0].data,null);
  assert.equal(await concluir(a,true),true);assert.equal(await tentar('funcionario',C3),null);
 }finally{await db.exec('rollback');await c2.end();}
});
