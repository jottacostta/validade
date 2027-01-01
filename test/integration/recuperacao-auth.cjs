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
let ADMIN, GERENTE, TARGET, ANALISTA, ASSISTENTE, OTHER, MULTI;
const A=u(11), B=u(12), C=u(13), RESERVA=u(99);
const gotrueDir=process.env.GOTRUE_TEST_BIN_DIR;
let db, authProcess, serviceToken, adminSession, oldSession;
const crypto = require('node:crypto');
const {spawn}=require('node:child_process');
const secret='local-testing-secret-not-production-'+crypto.randomBytes(32).toString('hex');
const base64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
const payload=base64({role:'service_role',iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+3600});
const header=base64({alg:'HS256',typ:'JWT'});
serviceToken=header+'.'+payload+'.'+crypto.createHmac('sha256',secret).update(header+'.'+payload).digest('base64url');
const endpoint='http://127.0.0.1:55484';
async function authReq(method,url,body,token){
 const r=await fetch(endpoint+url,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},...(body?{body:JSON.stringify(body)}:{})});
 return {status:r.status,data:await r.json()};
}
const OLD='Ficticia-Original-2027!', NEW='Nova-Ficticia-2027!';
async function login(usuario,senha){return authReq('POST','/token?grant_type=password',{email:usuario+'@loja.validade',password:senha});}
async function criar(usuario){const r=await authReq('POST','/admin/users',{email:usuario+'@loja.validade',password:OLD,email_confirm:true,app_metadata:{force_password_change:true,preservar:'sim'}},serviceToken);assert.equal(r.status,200,JSON.stringify({status:r.status,msg:r.data.msg}));return r.data.id;}
before(async () => {
  assert.ok(gotrueDir,'Defina GOTRUE_TEST_BIN_DIR com o diretório binário oficial verificado, apenas para o teste local.');
  const Embedded=(await import('embedded-postgres')).default;
  pg=new Embedded({databaseDir:path.join(scratch,'cluster'),port:55485,user:'postgres',password:'LocalRecoveryTest!42',persistent:false,autoRehydrateSymlinks:true,postgresFlags:['-h','127.0.0.1','-c','unix_socket_directories='],onLog:()=>{},onError:console.error});
  await pg.initialise();await pg.start();
  cliente=pg.getPgClient();await cliente.connect();
  await cliente.query('create schema auth; create role anon; create role authenticated; create role service_role;');
  const log=fs.openSync(path.join(scratch,'gotrue.log'),'w');
  const env={...process.env,GOTRUE_API_HOST:'127.0.0.1',GOTRUE_API_PORT:'55484',API_EXTERNAL_URL:endpoint,GOTRUE_DB_DRIVER:'postgres',GOTRUE_DB_DATABASE_URL:'postgres://postgres:LocalRecoveryTest!42@127.0.0.1:55485/postgres?sslmode=disable&search_path=auth',GOTRUE_DB_NAMESPACE:'auth',GOTRUE_SITE_URL:'http://localhost:55484',GOTRUE_JWT_SECRET:secret,GOTRUE_JWT_ADMIN_ROLES:'service_role',GOTRUE_JWT_AUD:'authenticated',GOTRUE_EXTERNAL_EMAIL_ENABLED:'true',GOTRUE_MAILER_AUTOCONFIRM:'true',GOTRUE_DB_MIGRATIONS_PATH:path.join(gotrueDir,'migrations')};
  const mig=require('node:child_process').spawnSync(path.join(gotrueDir,'auth'),['migrate'],{env,cwd:gotrueDir,encoding:'utf8'});assert.equal(mig.status,0,mig.stderr+ mig.stdout);
  authProcess=spawn(path.join(gotrueDir,'auth'),['serve'],{env,cwd:gotrueDir,stdio:['ignore',log,log]});
  let ready=false;
  for(let i=0;i<60;i++){try{if((await fetch(endpoint+'/health')).ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,250))}
  assert.ok(ready,'GoTrue health failed');
  [ADMIN,GERENTE,TARGET,ANALISTA,ASSISTENTE,OTHER,MULTI]=await Promise.all(['admin','gerente','funcionario','analista','assistente','outro','multi'].map(criar));
  db={exec:q=>cliente.query(q),query:(q,p)=>cliente.query(q,p),close:async()=>{await cliente.end();authProcess.kill();await new Promise(r=>authProcess.once('exit',r));await pg.stop();}};
  await db.exec(`
    create schema private;
    create table public.perfis(id uuid primary key references auth.users(id) on delete cascade,nome text,papel text,
      constraint perfis_papel_check check(papel in ('operador','assistente','analista','gerente','admin')));
    create table public.lojas(id uuid primary key,nome text);
    create table public.loja_membros(loja_id uuid,user_id uuid references auth.users(id) on delete cascade,primary key(loja_id,user_id));
    create table public.papel_permissoes(papel text,permissao text,permitido boolean,atualizado_em timestamptz not null default now(),atualizado_por uuid references auth.users(id) on delete set null,primary key(papel,permissao));
    create table public.auditoria(user_id uuid,usuario text,papel text,acao text,detalhe jsonb);
    create or replace function auth.role() returns text language sql stable as $$select current_setting('test.role',true)$$;
    create or replace function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('test.uid',true),'')::uuid$$;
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
after(async()=>{try{if(db)await db.close();else {if(authProcess)authProcess.kill();if(pg)await pg.stop()}}finally{fs.rmSync(scratch,{recursive:true,force:true})}});

test('GoTrue oficial: código administrativo recupera senha real, revoga refresh de sessão, preserva metadados e recusa replay',async()=>{
 const {criarHandler}=await import('../../supabase/functions/recuperar-senha/handler.mjs');
 const a=await login('admin',OLD);assert.equal(a.status,200);
 const o=await login('funcionario',OLD);assert.equal(o.status,200);
 let updates=0;
 const handler=criarHandler({
   auth:{
    getUser:async token=>{const r=await authReq('GET','/user',null,token);return r.status===200?{data:{user:r.data}}:{error:{status:r.status}}},
    admin:{updateUserById:async(id,body)=>{updates++;const r=await authReq('PUT','/admin/users/'+id,body,serviceToken);return r.status===200?{data:{user:r.data}}:{error:{status:r.status}}}}
   },
   rpc:async (name,args)=>{try{const r=await db.query('select public.'+name+'('+Object.keys(args).map((k,i)=>k+' => $'+(i+1)).join(',')+') data',Object.values(args));const data=r.rows[0].data;return {data:data instanceof Date?data.toISOString():data}}catch(error){return {error:{code:error.code}}}}
 });
 const call=async(body,token)=>{const r=await handler(new Request('http://localhost',{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)}));return {status:r.status,data:await r.json()}};
 const issued=await call({acao:'emitir',id:TARGET},a.data.access_token);assert.equal(issued.status,200,JSON.stringify({status:issued.status,error:issued.data.error}));assert.match(issued.data.codigo,/^[0-9a-f]{32}$/);
 const invalid=await call({acao:'recuperar',usuario:'outro',codigo:issued.data.codigo,senha:NEW});assert.equal(invalid.status,400);assert.equal(updates,0);
 const valid=await call({acao:'recuperar',usuario:'funcionario',codigo:issued.data.codigo,senha:NEW});assert.equal(valid.status,200,JSON.stringify(valid));assert.equal(updates,1);
 const replay=await call({acao:'recuperar',usuario:'funcionario',codigo:issued.data.codigo,senha:OLD});assert.equal(replay.status,400);assert.equal(updates,1);
 const old=await login('funcionario',OLD);assert.equal(old.status,400);
 const refresh=await authReq('POST','/token?grant_type=refresh_token',{refresh_token:o.data.refresh_token});assert.notEqual(refresh.status,200);
 const n=await login('funcionario',NEW);assert.equal(n.status,200);
 assert.equal(n.data.user.app_metadata.force_password_change,false);assert.equal(n.data.user.app_metadata.preservar,'sim');
 assert.equal((await db.query('select count(*)::int n from private.reservas_gestao_usuario')).rows[0].n,0);
});
