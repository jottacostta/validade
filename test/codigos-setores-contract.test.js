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
