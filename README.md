# Validade

Sistema de **controle de validade** para supermercado: escaneia o código de barras, busca o nome do produto,
controla lotes, quantidades e validades, e tem uma área de **perecíveis** (código de balança, SIF e peso).
Cada registro informa se o lote está na **Área de Vendas** ou no **Depósito**; veja [a documentação da localização dos registros](docs/localizacao-registros.md).
O botão **Recolher** é configurável por perfil em Ajustes → Perfis de acesso do Administrador; veja [as regras de recolhimento](docs/permissao-recolhimento.md).
A central desktop de **Administrador e Gerente** reúne gráficos, indicadores, registros, solicitações, aprovações, relatórios e Ajustes, com filtro por filial ou todas as lojas permitidas. **Perfis de acesso** é exclusivo do Administrador; o Gerente só acessa as lojas atribuídas individualmente. O scanner permanece oculto; veja [a documentação da central de gestão](docs/ajustes-desktop-gestao.md).
O módulo **Rondas — Checklist do Açougue** apresenta a aba somente a usuários designados pelo Administrador para a filial ativa. A ronda diária congela o modelo, permite rascunho, exige 23 respostas e duas temperaturas para envio, e só é concluída após as validações autenticadas do Encarregado e do Subgerente de Perecíveis. Veja [o modelo e o fluxo](docs/checklist-operacional-acougue.md); a migration precisa ser aplicada antes de ativar em produção.
Na área de perecíveis também lê as etiquetas 2D (QR/DataMatrix GS1) das balanças, que já trazem peso e validade.
E, se o OCR estiver ligado, lê por foto a **descrição** do produto e o **lote** (que vai para o SIF) do texto da etiqueta.

Nasceu como o modelo pronto **📅 Controle de validade** do [ApkForja](https://github.com/jottacostta/APKFORJA)
(modelo v3, ApkForja V41) e agora evolui neste repositório próprio.

A assinatura institucional JCSOLUTIONS aparece em **Ajustes → Sobre o Sistema**, no card **Desenvolvido por**, preservando a identidade do Controle de Validade na tela de acesso.

## Estrutura

```
src/app.html         o app (HTML + CSS + JS) com marcadores de configuração
src/checklist.css   estilos responsivos do módulo de rondas (embutidos no build)
src/checklist.js    fluxo autenticado de configuração, preenchimento e validação
src/leitor-ean.js    leitor de código de barras (EAN-13/8, UPC) e de etiquetas 2D GS1 (QR/DataMatrix), em JavaScript puro
config.json          configuração da loja (nome, cor, dias de aviso, etiqueta da balança…)
build.js             monta o app final a partir do template + config
test/                testes (leitor, build e o app no navegador)
dist/validade.html   app pronto
dist/APP_VALIDADE.js template no formato que o ApkForja embute
docs/                notas técnicas
```

## Gerar o app

```bash
node build.js              # usa config.json
node build.js loja2.json   # outra loja
```

Abra `dist/validade.html` no navegador para testar, ou carregue no ApkForja (etapa **Arquivos**) para virar APK.

## Testes

```bash
npm ci                           # Playwright e PostgreSQL embarcado para os testes
npx playwright install chromium
npm test
```

Sem o Playwright, os testes do app no navegador são pulados e os do leitor e do build rodam assim mesmo.
O GitHub Actions roda tudo a cada push e confere se o `dist/` foi gerado de novo depois de mexer em `src/`.

## Configuração (`config.json`)

| Campo | O que é |
|---|---|
| `nome` | Nome da loja ou setor (título do app) |
| `slogan` | Frase abaixo do nome no cabeçalho (opcional) |
| `cor` | Cor principal (`#RRGGBB`) |
| `dias` | Avisar quando faltar quantos dias para vencer |
| `dig` | Etiqueta da balança: dígitos do código do produto (4, 5 ou 6) |
| `valor` | Valor impresso na etiqueta: `peso` (gramas) ou `preco` (centavos) |
| `whatsapp` | WhatsApp para relatórios (com DDD, opcional) |
| `cosmos` | Token do Cosmos/Bluesoft para buscar produtos brasileiros (opcional) |

## Devolver as melhorias ao ApkForja

1. `node build.js`
2. No ApkForja (as duas edições), troque as constantes `APP_VALIDADE` e `LEITOR_EAN` pelo conteúdo de `dist/APP_VALIDADE.js`.
3. Se os campos mudaram, ajuste o modelo `validade` em `MODELOS` e **suba a `versao`** — os apps dos clientes mostram "Há uma versão nova".
