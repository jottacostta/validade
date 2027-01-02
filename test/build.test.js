const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path');
const { montar, MARCADORES, zap, clarear } = require('../build');
const raiz = path.join(__dirname, '..');

test('substitui todos os marcadores', () => {
  const { html } = montar({ nome: 'Loja' });
  for (const m of MARCADORES) assert.ok(!html.includes(m), m);
  assert.match(html, /<title>Loja<\/title>/);
});
test('escapa o nome no HTML e no CFG', () => {
  const { html } = montar({ nome: '</script><b>"A&B\'' });
  assert.ok(html.includes('<title>&lt;/script&gt;&lt;b&gt;&quot;A&amp;B&#39;</title>'));
  assert.ok(!/var CFG=[^\n]*<\/script>/.test(html), 'CFG não pode fechar o <script>');
});
test('valores padrão e validação', () => {
  const { cfg } = montar({ cor: 'vermelho', dias: 'x', valor: 'outro' });
  assert.deepStrictEqual([cfg.dias, cfg.dig, cfg.valor, cfg.slogan], [30, 4, 'peso', '']);
  assert.ok(montar({ cor: 'vermelho' }).html.includes('--c:#0B6E4F'));
  assert.throws(() => montar({ dig: 7 }), /dig deve ser 4, 5 ou 6/);
  assert.strictEqual(montar({ dias: 0 }).cfg.dias, 30);
  assert.strictEqual(montar({ dias: -5 }).cfg.dias, 1);
});
test('WhatsApp ganha o 55 do Brasil', () => {
  assert.strictEqual(zap('(11) 98765-4321'), '5511987654321');
  assert.strictEqual(zap('5511987654321'), '5511987654321');
  assert.strictEqual(zap(''), '');
});
test('cores derivadas', () => {
  assert.strictEqual(clarear('#000000', 1), '#ffffff');
  assert.strictEqual(clarear('#0B6E4F', 0), '#0b6e4f');
});
test('APP_VALIDADE.js é o template sem configuração', () => {
  const { js } = montar({ nome: 'X' });
  const ctx = {}; require('vm').runInNewContext(js + ';this.A=APP_VALIDADE;this.L=LEITOR_EAN;', ctx);
  const expected = fs.readFileSync(path.join(raiz, 'src/app.html'), 'utf8')
    .replace('/*CHECKLIST_CSS*/', fs.readFileSync(path.join(raiz, 'src/checklist.css'), 'utf8'))
    .replace('/*CHECKLIST*/', fs.readFileSync(path.join(raiz, 'src/checklist.js'), 'utf8'))
    .replace('/*JCSOLUTIONS_LOGO*/', 'data:image/png;base64,' + fs.readFileSync(path.join(raiz, 'src/jcsolutions-logo-transparent.png')).toString('base64'));
  assert.strictEqual(ctx.A, expected);
  assert.strictEqual(ctx.L, fs.readFileSync(path.join(raiz, 'src/leitor-ean.js'), 'utf8'));
});

test('Checklist CSS e JavaScript são embutidos sem dependência externa no HTML final', () => {
  const { html } = montar({ nome: 'Loja' });
  assert.ok(html.includes(fs.readFileSync(path.join(raiz, 'src/checklist.css'), 'utf8')));
  assert.ok(html.includes(fs.readFileSync(path.join(raiz, 'src/checklist.js'), 'utf8')));
  assert.ok(!html.includes('/*CHECKLIST_CSS*/') && !html.includes('/*CHECKLIST*/'));
  assert.doesNotMatch(html, /<script[^>]+src=["'][^"']*checklist/i);
});
test('dist/ está em dia com src/ e config.json (rode node build.js)', () => {
  const { html, js } = montar(JSON.parse(fs.readFileSync(path.join(raiz, 'config.json'), 'utf8')));
  assert.strictEqual(fs.readFileSync(path.join(raiz, 'dist/validade.html'), 'utf8'), html);
  assert.strictEqual(fs.readFileSync(path.join(raiz, 'dist/APP_VALIDADE.js'), 'utf8'), js);
});

test('logo do cabeçalho: usa o PNG recortado (fundo transparente) quando src/logo.png existe', () => {
  const png = path.join(__dirname, '../src/logo.png');
  assert.ok(fs.existsSync(png), 'src/logo.png existe');
  const bytes = fs.readFileSync(png);
  assert.ok(bytes.length < 40000, 'logo embutido continua leve (' + bytes.length + ' bytes)');
  const { cfg } = montar({ nome: 'X' });
  assert.ok(cfg.logo.startsWith('data:image/png;base64,'), cfg.logo.slice(0, 30));
  assert.strictEqual(cfg.logo, 'data:image/png;base64,' + bytes.toString('base64'));
});

test('assinatura institucional JCSOLUTIONS mantém a imagem aprovada no HTML autônomo', () => {
  const bytes=fs.readFileSync(path.join(raiz,'src/jcsolutions-logo-transparent.png'));
  assert.strictEqual(require('node:crypto').createHash('sha256').update(bytes).digest('hex'),'d841f29a8fb933d9680c383f487c6e862822953ce55f735467e34071ef142ae4');
  const {html}=montar({nome:'Controle de Validade'});
  assert.ok(html.includes('src="data:image/png;base64,'+bytes.toString('base64')+'" alt="JCSOLUTIONS"'));
  assert.ok(!html.includes('/*JCSOLUTIONS_LOGO*/'));
  assert.strictEqual((html.match(/alt="JCSOLUTIONS"/g) || []).length, 1, 'assinatura não é duplicada');
  const about=html.slice(html.indexOf('id="aboutArea"'), html.indexOf('Informações Técnicas', html.indexOf('id="aboutArea"')));
  assert.match(about, /Desenvolvido por[\s\S]*?alt="JCSOLUTIONS"/, 'marca fica no card de autoria em Sobre');
  assert.ok(html.includes('id="bEsqueciSenha"'),'preserva recuperação de senha');
});
