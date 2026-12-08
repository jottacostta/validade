'use strict';
const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs');
const root=require('node:path').join(__dirname,'..');
const app=fs.readFileSync(root+'/src/app.html','utf8');
const edge=fs.readFileSync(root+'/supabase/functions/codigos-setores/index.ts','utf8');
test('painel reaproveita o perfil do Validade e não abre para outros papéis',()=>{
  assert.match(app,/adminCodigosSetores'\)\.hidden=!admin/);
  assert.match(app,/papelAtual\(\)==='admin'/);
  assert.match(app,/\/functions\/v1\/codigos-setores/);
  assert.match(edge,/auth\.getUser\(token\)/);
  assert.match(edge,/from\("perfis"\)\.select\("papel"\)/);
  assert.match(edge,/perfil\?\.papel !== "admin"/);
  assert.match(edge,/"Cache-Control": "no-store"/);
});
test('o código é mostrado após emitir e é compartilhado com escolha de destinatário',()=>{
  assert.match(app,/válido até|Válido até/);
  assert.match(app,/navigator\.share\(\{text: texto\}\)/);
  assert.match(app,/Escolha o contato e cole/);
  assert.doesNotMatch(app,/wa\.me\/\?text=.*codigo/);
});

const vm=require('node:vm');
const {createHmac,webcrypto}=require('node:crypto');
const {chromium}=require('playwright');

const actor='a0b1c2d3-0000-4000-8000-000000000001';
const nonce='a0b1c2d3-0000-4000-8000-000000000002';
const fakeSecret=Buffer.alloc(32,0xab); // chave fictícia, só para conferir o formato da assinatura
const syntheticPin='042913';
const time=1800000000;
const codeSource=edge.replace(/^import .*;\n/,'')
  .replace('body: unknown','body')
  .replaceAll(')!,', '),');
function edgeHarness({role='admin',anonymous=false,forcePasswordChange=false,upstream}={}){
  let handle;
  const calls=[], logs=[];
  const testEnv={
    SETORES_PONTE_HMAC:fakeSecret.toString('hex'),
    SETORES_SUPABASE_URL:'https://servidorteste.supabase.co/',
    SETORES_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_teste_sem_rede',
  };
  vm.runInNewContext(codeSource,{
    Deno:{env:{get:n=>testEnv[n]},serve:fn=>{handle=fn;}},
    createClient:()=>({
      auth:{getUser:async()=>({data:{user:{id:actor.toUpperCase(),is_anonymous:anonymous,
        app_metadata:{force_password_change:forcePasswordChange}}}})},
      from:()=>({select:()=>({eq:()=>({maybeSingle:async()=>({data:{papel:role}})})})}),
    }),
    crypto:{subtle:webcrypto.subtle,randomUUID:()=>nonce.toUpperCase()},
    Date:{now:()=>time*1000},
    console:Object.fromEntries(['log','debug','warn','error','info','trace'].map(key=>[key,(...args)=>logs.push(args)])),
    TextEncoder,Response,AbortSignal,
    fetch:async(url,options)=>{
      calls.push({url,body:JSON.parse(options.body),options});
      if(upstream)return upstream();
      return Response.json({status:'valido',p_pin:syntheticPin});
    },
  },{filename:'codigos-setores/index.ts'});
  return {calls,logs,post:(body,token='Bearer login-ficticio')=>handle(new Request('https://validade.example.test/codigos-setores',{
    method:'POST',headers:{Authorization:token,'Content-Type':'application/json'},body:JSON.stringify(body),
  }))};
}

test('PIN: somente admin autenticado e sem troca pendente chega à ponte',async()=>{
  for(const [regra,status] of [[{anonymous:true},401],[{role:'gerente'},403],[{forcePasswordChange:true},403]]){
    const h=edgeHarness(regra);
    for(const acao of ['pin-definir','pin-revogar']){
      assert.equal((await h.post({acao,filial:'05',pin:syntheticPin})).status,status);
    }
    assert.equal(h.calls.length,0);
  }
  const h=edgeHarness();
  assert.equal((await h.post({acao:'pin-definir',filial:'05',pin:syntheticPin},'')).status,401);
  assert.equal(h.calls.length,0);
});

test('PIN: aceita só texto com exatamente 6 dígitos e filial válida',async()=>{
  const h=edgeHarness();
  for(const pin of ['',syntheticPin.slice(1),syntheticPin+'0',syntheticPin.repeat(2),syntheticPin.repeat(3),'12x456',123456,null]){
    const response=await h.post({acao:'pin-definir',filial:'05',pin});
    assert.equal(response.status,400);
    assert.deepEqual(await response.json(),{error:'Digite um PIN de 6 números.'});
  }
  for(const filial of ['000','-5','05|06','1234567']){
    assert.equal((await h.post({acao:'pin-definir',filial,pin:syntheticPin})).status,400);
  }
  assert.equal(h.calls.length,0);
});

test('PIN: a ponte recebe a assinatura canônica e a resposta pública não ecoa o PIN',async()=>{
  const h=edgeHarness();
  for(const acao of ['definir','revogar']){
    const pin=acao==='definir'?syntheticPin:'';
    const res=await h.post({acao:'pin-'+acao,filial:' 005 ',pin:' '+syntheticPin+' '});
    const assinatura=createHmac('sha256',fakeSecret).update(
      'setores-pin-v1|'+acao+'|5|'+pin+'|'+actor+'|'+time+'|'+nonce
    ).digest('hex');
    const c=h.calls.at(-1);
    assert.equal(c.url,'https://servidorteste.supabase.co/rest/v1/rpc/definir_pin_setores');
    assert.equal(c.options.method,'POST');
    assert.ok(c.options.signal instanceof AbortSignal);
    assert.deepEqual(c.body,{p_acao:acao,p_filial:'5',p_pin:pin,p_ator:actor,p_ts:time,p_nonce:nonce,p_assinatura:assinatura});
    assert.equal(res.status,200);
    assert.equal(res.headers.get('Cache-Control'),'no-store');
    assert.deepEqual(await res.json(),{status:'valido'});
  }
  assert.deepEqual(h.logs,[]);
});

test('PIN: erros do outro servidor e exceções de rede não revelam o PIN',async()=>{
  for(const upstream of [
    ()=>Response.json({error:syntheticPin},{status:500}),
    ()=>{throw Error(syntheticPin);},
  ]){
    const h=edgeHarness({upstream});
    const r=await h.post({acao:'pin-definir',filial:'05',pin:syntheticPin});
    assert.equal(r.status,503);
    assert.ok(!(await r.text()).includes(syntheticPin));
    assert.deepEqual(h.logs,[]);
  }
});

test('PIN: listar, emitir e revogar ainda usam o contrato anterior',async()=>{
  const h=edgeHarness({upstream:()=>Response.json({status:'valido',filiais:[]})});
  for(const acao of ['listar','emitir','revogar']){
    const r=await h.post({acao,filial:'05'});
    const c=h.calls.at(-1);
    assert.equal(c.url,'https://servidorteste.supabase.co/rest/v1/rpc/ponte_codigos_validade');
    assert.equal(c.body.p_acao,acao);
    assert.equal(c.body.p_filial,acao==='listar'?null:'5');
    assert.ok(!Object.hasOwn(c.body,'p_pin'));
    assert.deepEqual(await r.json(),{status:'valido',filiais:[]});
  }
});

test('Central Administrativa: valida, salva, apaga e limpa o PIN ao fechar',async()=>{
  const browser=await chromium.launch();
  try{
    const page=await browser.newPage();
    const logs=[], erros=[];
    page.on('console',msg=>logs.push(msg.text()));
    page.on('pageerror',err=>erros.push(err.message));
    const button=app.match(/<button[^>]*id="adminCodigosSetores"[^>]*>[\s\S]*?<\/button>/)[0].replace(/ hidden/,'');
    const modal=app.match(/<dialog id="codigosSetoresModal"[\s\S]*?<\/dialog>/)[0];
    const script=app.match(/\/\* Códigos temporários do Setores\.[\s\S]*?\n\}\)\(\);/)[0];
    await page.route('https://validade.example.test/pin-test',route=>route.fulfill({contentType:'text/html',body:button+modal}));
    await page.goto('https://validade.example.test/pin-test');
    await page.addScriptTag({content:`
      var SESS={}, papel='admin', pedidos=[], respostaPendente=null;
      const $=id=>document.getElementById(id), logado=()=>!!SESS, papelAtual=()=>papel;
      async function sbReq(path,{body}) {
        pedidos.push({acao:body.acao,filial:body.filial,pinConfirmado:body.pin===${JSON.stringify(syntheticPin)},
          enviouPin:Object.hasOwn(body,'pin')});
        if(body.acao==='pin-definir'){await new Promise(resolver=>{respostaPendente=resolver;});}
        return {ok:true,dados:{status:'valido',filiais:[]}};
      }
      `+script});
    const get=id=>page.locator('#'+id), open=get('adminCodigosSetores'), f=get('codigoSetoresFilial');
    const p=get('codigoSetoresPin'), q=get('codigoSetoresPinRepita'), status=get('codigoSetoresPinStatus');
    const save=get('codigoSetoresDefinirPin'), remove=get('codigoSetoresApagarPin');
    await open.click();
    assert.equal(await p.getAttribute('type'),'password');
    assert.equal(await q.getAttribute('autocomplete'),'new-password');
    for(const campo of [p,q]){
      assert.equal(await campo.getAttribute('minlength'),'6');
      assert.equal(await campo.getAttribute('maxlength'),'6');
    }
    await save.click();
    assert.match(await status.textContent(),/Informe o número/);
    await f.fill('05');
    for(const invalido of ['a',syntheticPin.slice(1),syntheticPin+'0',syntheticPin.repeat(2)]){
      // Atribuição direta para testar também a validação além do limite do campo.
      await p.evaluate((campo,v)=>{campo.value=v;},invalido);
      await save.click();
      assert.match(await status.textContent(),/6 números/);
    }
    await p.fill(syntheticPin);
    await q.fill(syntheticPin.slice(1)+'0');
    await save.click();
    assert.match(await status.textContent(),/precisam ser iguais/);
    await q.fill(syntheticPin);
    await save.click();
    assert.equal(await p.inputValue(),'');
    assert.equal(await q.inputValue(),'');
    await page.evaluate(()=>respostaPendente());
    await page.waitForFunction(()=>document.getElementById('codigoSetoresPinStatus').textContent.includes('salvo'));
    page.once('dialog',dialog=>dialog.dismiss());
    await remove.click();
    page.once('dialog',dialog=>dialog.accept());
    await remove.click();
    assert.match(await status.textContent(),/Filial 05 apagado|filial 05 apagado/);
    assert.deepEqual(await page.evaluate(()=>pedidos),[
      {acao:'listar',filial:null,pinConfirmado:false,enviouPin:false},
      {acao:'pin-definir',filial:'5',pinConfirmado:true,enviouPin:true},
      {acao:'pin-revogar',filial:'5',pinConfirmado:false,enviouPin:false},
    ]);
    await p.fill(syntheticPin);
    await q.fill(syntheticPin);
    await get('codigoSetoresFechar').click();
    assert.equal(await p.inputValue(),'');
    assert.equal(await q.inputValue(),'');
    assert.equal(await page.evaluate(()=>localStorage.length+sessionStorage.length),0);
    assert.ok(!logs.some(msg=>msg.includes(syntheticPin)));
    assert.deepEqual(erros,[]);
    await page.evaluate(()=>{papel='gerente';});
    await open.click();
    assert.equal(await get('codigosSetoresModal').evaluate(el=>el.open),false);
  }finally{await browser.close();}
});
