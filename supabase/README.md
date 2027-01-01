# Banco de dados no Supabase (sincronização entre aparelhos e lojas)

Hoje os dados ficam só no aparelho (`localStorage`) e o nome do produto vem do Cosmos.
Com o Supabase, tudo passa a **sincronizar** entre aparelhos e lojas, e vocês têm um
**catálogo próprio** de produtos — que complementa o Cosmos (não substitui).

## Como funciona o acesso

- **Operador** faz login com **usuário + senha** (o app usa `<usuario>@loja.validade` por baixo;
  o operador só vê usuário e senha).
- Depois, **escolhe a loja** onde está atuando. Aparecem só as lojas às quais ele tem acesso.
  Um operador pode ter acesso a mais de uma loja.
- **Isolamento:** cada loja só enxerga os próprios dados (garantido por RLS, pelo vínculo
  operador↔loja). O **catálogo** (EAN → nome/marca/imagem) é único e compartilhado.

## Tabelas

| Tabela | O que guarda |
|---|---|
| `lojas` | as lojas (nome) |
| `loja_membros` | vínculo: quais operadores acessam quais lojas |
| `catalogo` | cadastro global, uma linha por EAN: nome/marca/imagem |
| `produtos` | associação de presença: uma linha por loja + EAN, sem atributos repetidos |
| `lotes` | lotes/quantidades/validade, por loja e EAN |
| `pere_itens` / `pere_regs` | códigos de balança e registros de perecíveis, por loja |
| `ajustes` | configuração da loja (dígitos, valor, dias, OCR, token do Cosmos…) |

Cada linha tem `updated_at` (puxa "o que mudou depois da última vez") e `deleted_at`
(exclusão suave, para apagar também sincronizar). Conflito = quem salvou por último vence.

Offline-first: o `localStorage` continua sendo a cópia de trabalho; o app sincroniza quando
há internet. Sem rede, tudo funciona igual. Busca do nome: **catálogo → Cosmos → Open Food Facts → digitar**.

## Passo a passo (você faz uma vez)

1. Crie conta e projeto em https://supabase.com (plano **Free** serve). Região: **South America (São Paulo)**.
2. **Authentication → Providers → Email:** deixe **Enabled** e **desligue "Confirm email"**.
3. **SQL Editor → New query:** cole o conteúdo de [`schema.sql`](./schema.sql) e clique **Run**
   (deve aparecer *Success*; se der erro em vermelho, me mande o texto).
4. **Crie as lojas** (SQL Editor):
   ```sql
   insert into public.lojas (nome) values ('Bangu'), ('Campo Grande');
   select id, nome from public.lojas;   -- anote os id de cada loja
   ```
5. **Crie os operadores:** Authentication → Users → **Add user** → e-mail `usuario@loja.validade`
   (ex.: `joao@loja.validade`) + senha. Anote o **UID** de cada usuário (aparece na lista de Users).
6. **Vincule operador ↔ loja** (SQL Editor), um insert por acesso:
   ```sql
   insert into public.loja_membros (loja_id, user_id)
   values ('<id-da-loja>', '<uid-do-usuario>');
   ```
7. **Project Settings → API:** copie a **Project URL** e a **chave pública** (**anon**/**publishable**).

### Atualizar projeto existente

Para uma base já instalada, publique primeiro a versão nova do aplicativo (ela usa apenas
`loja_id`/`ean` em `produtos` e envia os atributos ao catálogo). Depois aplique a migração
[`20261107120000_produtos_como_associacao.sql`](./migrations/20261107120000_produtos_como_associacao.sql)
no SQL Editor. Ela preenche `catalogo` com descrições legadas que ainda não existam e só então
remove `nome`, `marca` e `img` de `produtos`. Faça backup antes. Não aplique essa migração
enquanto versões antigas do app ainda estiverem em uso: elas consultam as colunas antigas.

Me passe a **Project URL** e a **chave pública**. ⚠️ A `service_role`/`secret` **nunca** — é privada.

## Segurança (resumo)

- Só a chave **pública** (anon/publishable) vai no app. A `service_role` fica só no painel.
- **RLS ligado** em todas as tabelas: cada operador só acessa as lojas em que tem vínculo;
  o catálogo é compartilhado entre operadores logados. Sem login, não acessa nada.
- Criar lojas/usuários/vínculos é feito por você no painel (role de serviço). O app só lê/grava
  dados das lojas a que o operador tem acesso.

## Próximo passo (depois do projeto criado)

A camada no app: tela de **login (usuário + senha)**, tela de **escolher a loja**, e a
**sincronização** (enviar/receber mudanças, conflito por `updated_at`). Faço assim que você me
passar a **Project URL** + a **chave pública**, testando por partes.

### Escopo de edição global de usuários e reserva de redefinição de senha

A migration `20270101015000_escopo_integral_edicao_usuario.sql` separa dois casos:
gestores autorizados podem atualizar os vínculos locais e preservar os demais,
mas só alteram nome, papel, setor, empresa ou senha quando **todos** os vínculos
do alvo pertencem ao seu escopo. O Administrador continua global e a hierarquia
anterior permanece. Escrita REST direta em perfis fica restrita ao Administrador;
a edição por gestor utiliza a Edge Function e RPC auditada.

A redefinição por gestor (inclusive só de senha) agora cria uma reserva no mesmo
commit que valida o cadastro. Alterações de perfil, vínculos e a permissão de
gestão relevante são serializadas e recusadas enquanto a reserva protege o
ator/alvo. A função libera a reserva apenas quando o Auth confirma sucesso ou
rejeição conhecida. Falhas de rede/resultado incerto ou erro de liberação mantêm
a reserva sem prazo de expiração automático, para evitar uma janela insegura.
A troca da própria senha permanece independente.

A exclusão de conta de terceiro usa a mesma reserva e revalida escopo integral,
hierarquia e permissão de excluir. O trigger só abre exceção para a cascata do
alvo cuja linha pai em auth.users já foi removida na transação Auth. DELETE
direto de perfil/vínculo com a conta Auth existente continua recusado. A
confirmação de ausência no Auth é obrigatória antes de confirmar a exclusão.

**Publicação (depois da homologação isolada):** aplicar migration, publicar
`gerir-usuarios`, atualizar o frontend e testar com contas/filiais fictícias
autorizadas. As assinaturas de RPC antigas ainda editam cadastros, mas não
permitem redefinições sem reserva; portanto, a redefinição antiga ficará
temporariamente indisponível até a função atualizada. Não reverter a migration
para código de autorização vulnerável; se houver problema, suspender a
redefinição de terceiros e corrigir para frente.

**Conciliação de incidente Auth:** o DBA autorizado pode consultar somente as
reservas pendentes em `private.reservas_gestao_usuario`; nunca contém senha.
A referência de oito caracteres exibida ao usuário deve ser confrontada com
a linha única, ação, fase, data, ator/alvo e, para criação, login reservado.
Se o gestor precisar perder acesso imediatamente, suspenda a conta pela API
Admin de Auth (banimento) e revogue sessões pelo mecanismo administrativo
autorizado; não remova a reserva para contornar o bloqueio. A suspensão do
Auth não cancela uma requisição já enviada e JWTs existentes podem continuar
válidos até expirarem; confirme o desfecho antes de liberar.
Confirmar nos registros do Auth e da função que a requisição anterior terminou,
avaliar se houve alteração e somente então remover a reserva específica em
uma transação controlada, usando o mesmo advisory lock (72741601). Não remover
reservas apenas por idade, não repetir senha durante a pendência e não liberar
em massa. A reserva bloqueia apenas operações de gestão do ator/alvo e alteração
da permissão de gestão/exclusão do papel relevante; o restante do app continua operando.

Testes: `node --test test/user-edit-escopo-integral.test.js` (PostgreSQL PGlite
com dados fictícios e resposta do Auth simulada); no ambiente de homologação,
validar também chamada Auth real, cascata de Auth, compensação, suspensão e
concorrência com duas conexões PostgreSQL em contas de teste. PGlite confirma
a sequência de transações e gatilhos, mas não substitui teste de concorrência
entre conexões nem valida os efeitos de uma chamada GoTrue de produção.

### Recuperação de senha sem e-mail

O login usa `usuario@loja.validade`, endereço interno; não enviamos e-mail.
No cadastro de usuário, somente Administrador autenticado gera ou revoga um
código individual. Confirme a identidade do funcionário antes de entregá-lo
por um canal reservado; ele vale 1 hora, tem 128 bits aleatórios, é exibido
somente ao emitir, e uma nova emissão invalida a anterior. O banco guarda
somente SHA-256 do código, nunca seu conteúdo; a auditoria não registra o código
nem a nova senha. A opção "Esqueci minha senha" solicita usuário, código e nova
senha com confirmação. Nenhum usuário recebe acesso ou sessão automaticamente.

Publicação **somente após autorização e CI verde**, depois da migration de
gestão integral (#112), em três etapas:

1. Aplicar `20270101022815_recuperacao_senha_codigo_admin.sql` no Supabase.
2. Publicar a Edge Function `recuperar-senha` com `index.ts` e `handler.mjs`.
   A recuperação deve funcionar sem sessão, portanto usar `verify_jwt=false`;
   a própria função exige `auth.getUser(jwt)` na emissão/revogação e a RPC
   revalida Admin sob o lock. As quatro RPCs só concedem EXECUTE ao service_role.
   Nunca embutir secret/service_role no cliente.
3. Publicar o frontend com `node build.js`, confirmar em homologação isolada
   (código válido, expirado, já usado, revogado e de outro usuário; recusa de
   emissão por não-admin; duas tentativas simultâneas; limpar dados fictícios).

A validação do código é genérica (não revela existência de conta), com limite
de 8 pedidos por usuário/minuto e 300 por minuto no total; o limite global
também limita a criação de buckets. Uma tentativa válida consome o código
antes de chamar Auth e reserva o alvo/emissor no mesmo lock de gestão de
usuários. Senha alterada desde a emissão, mudança de papel do alvo, conta
suspensa ou demissão do emissor invalidam o código. Mesmo que Auth recuse a
senha, o código consumido não volta a valer; solicite outro. Se houver
timeout/resultado incerto, o código permanece consumido e a reserva bloqueia
nova gestão da conta até conciliação, como a regra de #112. O código e a senha
não são salvos na sessão nem em localStorage do navegador. A nova senha é
definida por Auth Admin e não exige troca no primeiro acesso. GoTrue
`UpdatePassword(tx,nil)` revoga as sessões de atualização do usuário, mas
JWTs existentes podem continuar válidos até sua expiração. Não prometer
revogação instantânea de JWT. O endpoint não reativa contas suspensas.

Referência oficial do comportamento Auth: [GoTrue adminUserUpdate](https://github.com/supabase/auth/blob/v2.201.0/internal/api/admin.go) e [UpdatePassword](https://github.com/supabase/auth/blob/v2.201.0/internal/models/user.go), [sessões](https://supabase.com/docs/guides/auth/sessions).
Os fluxos normais de troca de senha com sessão não dependem de código; como o
Auth é um serviço externo, uma alteração direta do Auth fora dos fluxos
reservados não é bloqueada por um lock de gestão da aplicação.

Testes locais: `node --test test/recuperacao-senha.test.js` (PGlite e Auth
simulado), `node --test --test-name-pattern='recuperação:' test/app.test.js`
(Playwright) e a suíte completa `npm test`. Nenhuma identidade real ou
serviço externo usado nesses testes.

Validação real isolada e opcional (Linux x86-64, Node 20+, sem credenciais
de produção): instale `embedded-postgres@17.12.0-beta.19` e `pg@8.16.3`
localmente com `npm install --no-save --package-lock=false`; execute:

- `node --test test/integration/recuperacao-pg.cjs` (duas conexões reais).
- Baixe o GoTrue oficial v2.201.0, artefato `auth-v2.201.0-amd64.tar.xz`,
  confira SHA-256 `6a2110cdb80b5931993e9def0c01c0e844d4aa5eef70753343d336c1dd87e63c`
  no [release oficial](https://github.com/supabase/auth/releases/tag/v2.201.0)
  e extraia em pasta de teste. Execute
  `GOTRUE_TEST_BIN_DIR=/caminho/extraido node --test test/integration/recuperacao-auth.cjs`.

Os dois roteiros criam bancos descartáveis vinculados somente a 127.0.0.1
(portas 55483-55485), usam identidades fictícias e removem os dados temporários.
O segundo testa Admin JWT real, troca efetiva da senha, recusa da senha e
do refresh token antigos, preservação de metadados e proteção contra replay.
