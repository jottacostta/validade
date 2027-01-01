-- A interseção de lojas só autoriza gerir vínculos locais. O cadastro e a senha
-- são globais. Protege também o intervalo entre a transação e a chamada ao Auth.
begin;

create table private.reservas_gestao_usuario (
  id uuid primary key,
  ator_id uuid not null,
  alvo_id uuid not null,
  acao text not null default 'senha' check (acao in ('senha','exclusao','criacao')),
  usuario_criacao text,
  papel_criacao text,
  lojas_criacao uuid[],
  fase text not null default 'reservada' check (fase in ('reservada','finalizada','compensacao')),
  criado_em timestamptz not null default now()
);
alter table private.reservas_gestao_usuario enable row level security;
revoke all on private.reservas_gestao_usuario from public, anon, authenticated, service_role;

-- Serializa o começo de uma reserva e as alterações de escopo. Os triggers
-- de linha impedem alterações relevantes enquanto a operação externa é incerta.
create function private.serializar_escopo_usuario()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(72741601);
  return null;
end;
$$;

create function private.proteger_reserva_gestao_usuario()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  anterior uuid;
  novo uuid;
  permissao_anterior text;
  permissao_nova text;
  papel_anterior text;
  papel_novo text;
begin
  if tg_table_name = 'papel_permissoes' then
    -- A FK atualizado_por da conta excluída usa ON DELETE SET NULL.
    -- Alteração exclusiva dos metadados de auditoria não muda autorização.
    -- Comparar todas as demais colunas evita liberar um futuro campo de acesso.
    if tg_op = 'UPDATE' and
       (to_jsonb(old) - array['atualizado_por','atualizado_em']) is not distinct from
       (to_jsonb(new) - array['atualizado_por','atualizado_em']) then
      return new;
    end if;
    if tg_op <> 'INSERT' then permissao_anterior := old.permissao; papel_anterior := old.papel; end if;
    if tg_op <> 'DELETE' then permissao_nova := new.permissao; papel_novo := new.papel; end if;
    if exists (
      select 1 from private.reservas_gestao_usuario r join public.perfis p on p.id=r.ator_id
      where (permissao_anterior = case r.acao when 'exclusao' then 'usuarios_excluir' else 'usuarios_gerenciar' end and p.papel=papel_anterior)
         or (permissao_nova = case r.acao when 'exclusao' then 'usuarios_excluir' else 'usuarios_gerenciar' end and p.papel=papel_novo)
    ) then
      raise exception 'Gestão de conta em andamento; permissões temporariamente protegidas' using errcode='55000';
    end if;
  else
    if tg_table_name = 'perfis' then
      if tg_op <> 'INSERT' then anterior := old.id; end if;
      if tg_op <> 'DELETE' then novo := new.id; end if;
    else
      if tg_op <> 'INSERT' then anterior := old.user_id; end if;
      if tg_op <> 'DELETE' then novo := new.user_id; end if;
    end if;
    if exists (
      select 1 from private.reservas_gestao_usuario r
      where (r.ator_id in (anterior, novo) or r.alvo_id in (anterior, novo))
        -- A exclusão Auth autorizada é hard-delete. No cascade o registro
        -- pai em auth.users já não existe. Não libera DELETE de perfil ou
        -- vínculo diretamente, nem a exclusão do ator que autorizou.
        and not (
          tg_op='DELETE' and (r.acao='exclusao' or (r.acao='criacao' and r.fase='compensacao')) and r.alvo_id=anterior
          and r.ator_id is distinct from anterior
          and not exists (select 1 from auth.users where id=anterior)
        )
    ) then
      raise exception 'Gestão de conta em andamento ou pendente de conciliação' using errcode='55000';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

revoke all on function private.serializar_escopo_usuario(), private.proteger_reserva_gestao_usuario()
  from public, anon, authenticated, service_role;

do $$
declare tabela text;
begin
  foreach tabela in array array['perfis','loja_membros','papel_permissoes'] loop
    execute format('create trigger serializar_escopo_usuario before insert or update or delete on public.%I for each statement execute function private.serializar_escopo_usuario()', tabela);
    execute format('create trigger proteger_reserva_gestao_usuario before insert or update or delete on public.%I for each row execute function private.proteger_reserva_gestao_usuario()', tabela);
  end loop;
end;
$$;

-- A política RLS pode ter sido avaliada antes de aguardar o lock de statement.
-- Revalida o vínculo direto no snapshot fresco da função VOLATILE depois do lock,
-- preservando as regras de lojas_gerenciar e o caminho service_role da RPC.
create function private.revalidar_membership_usuario()
returns trigger language plpgsql volatile security definer set search_path='' as $$
declare
  ator uuid := auth.uid();
  ator_papel text;
  registro public.loja_membros%rowtype;
  alvo_papel text;
begin
  if coalesce(auth.role(),'')='authenticated' then
    select p.papel into ator_papel from public.perfis p where p.id=ator;
    if ator_papel is distinct from 'admin' then
      if ator_papel is null or not coalesce(public.papel_tem_permissao(ator_papel,'lojas_gerenciar'),false)
         or (ator_papel='assistente' and (select count(*) from public.loja_membros where user_id=ator)<>1) then
        raise exception 'Vínculo fora da gestão autorizada' using errcode='42501';
      end if;
      for registro in select * from (
        select old.* where tg_op <> 'INSERT'
        union all select new.* where tg_op <> 'DELETE'
      ) registros loop
        select papel into alvo_papel from public.perfis where id=registro.user_id;
        if alvo_papel is null
           or not exists (select 1 from public.loja_membros where loja_id=registro.loja_id and user_id=ator)
           or (ator_papel='gerente' and alvo_papel not in ('operador','promotor','assistente'))
           or (ator_papel<>'gerente' and alvo_papel in ('gerente','admin')) then
          raise exception 'Vínculo fora da gestão autorizada' using errcode='42501';
        end if;
      end loop;
    end if;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function private.revalidar_membership_usuario() from public,anon,authenticated,service_role;
create trigger revalidar_membership_usuario before insert or update or delete on public.loja_membros
  for each row execute function private.revalidar_membership_usuario();

-- As escritas de perfil e definição de permissões autorizadas pela política
-- (inclusive o RPC existente de admin) também revalidam o admin sob o lock,
-- para que uma despromoção concorrente não use uma leitura anterior.
create function private.revalidar_admin_gestao_usuario()
returns trigger language plpgsql volatile security definer set search_path='' as $$
declare papel_atual text;
begin
  if coalesce(auth.role(),'')='authenticated' then
    select papel into papel_atual from public.perfis where id=auth.uid();
    if papel_atual is distinct from 'admin' then
      raise exception 'Gestão direta exige Administrador autorizado' using errcode='42501';
    end if;
  end if;
  if tg_table_name='perfis' and tg_op<>'INSERT' then
    if old.papel='admin' and (tg_op='DELETE' or new.papel is distinct from 'admin')
       and not exists(select 1 from public.perfis where papel='admin' and id<>old.id) then
      raise exception 'Não é possível remover ou rebaixar o último admin' using errcode='22023';
    end if;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function private.revalidar_admin_gestao_usuario() from public,anon,authenticated,service_role;
create trigger revalidar_admin_gestao_usuario before insert or update or delete on public.perfis
  for each row execute function private.revalidar_admin_gestao_usuario();
create trigger revalidar_admin_gestao_usuario before insert or update or delete on public.papel_permissoes
  for each row execute function private.revalidar_admin_gestao_usuario();

create function private.escopo_integral_usuario(p_ator uuid, p_alvo uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select exists (select 1 from public.loja_membros m where m.user_id=p_alvo)
    and not exists (
      select 1 from public.loja_membros alvo where alvo.user_id=p_alvo
        and not exists (
          select 1 from public.loja_membros ator
          where ator.user_id=p_ator and ator.loja_id=alvo.loja_id
        )
    );
$$;
revoke all on function private.escopo_integral_usuario(uuid,uuid)
  from public, anon, authenticated, service_role;

-- Campos do perfil são globais; gestores continuam com a edição autorizada pela
-- RPC, mas não podem contornar o lock e a auditoria por UPDATE REST direto.
alter policy perfis_upd on public.perfis
  using (private.meu_papel() = 'admin')
  with check (private.meu_papel() = 'admin');

-- Mantém as validações e a auditoria do código já testado. Permite edição só
-- de senha (a reserva externa não altera nenhum campo do cadastro por si só).
do $$
declare
  definicao text := pg_get_functiondef('public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text,text)'::regprocedure);
  nova text;
begin
  nova := replace(definicao,
    'p_nome is null and p_papel is null and p_lojas is null and p_empresa is null and p_setor is null then',
    'p_nome is null and p_papel is null and p_lojas is null and p_empresa is null and p_setor is null and p_senha_solicitada is distinct from true then');
  if nova = definicao then raise exception 'Não foi possível identificar a validação de edição de usuário'; end if;
  execute nova;
end;
$$;

-- Não deixe nenhuma assinatura antiga exposta que ignore a nova proteção.
alter function public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text,text) set schema private;
alter function private.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text,text) rename to editar_usuario_atomico_impl;
revoke all on function private.editar_usuario_atomico_impl(uuid,uuid,text,text,uuid[],boolean,text,text)
  from public, anon, authenticated, service_role;

create function public.editar_usuario_atomico(
  p_actor_id uuid, p_target_id uuid, p_nome text, p_papel text, p_lojas uuid[],
  p_senha_solicitada boolean, p_empresa text, p_setor text, p_reserva_senha uuid
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  ator_papel text;
  alvo public.perfis%rowtype;
  global boolean;
  resultado jsonb;
begin
  if coalesce(auth.role(),'') <> 'service_role' then
    raise exception 'Somente service_role pode editar usuários' using errcode='42501';
  end if;
  if p_senha_solicitada is null or (p_senha_solicitada is distinct from (p_reserva_senha is not null)) then
    raise exception 'Redefinição exige reserva de segurança' using errcode='22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(72741601);
  select papel into ator_papel from public.perfis where id=p_actor_id;
  select * into alvo from public.perfis where id=p_target_id for update;
  if ator_papel is null or alvo.id is null then
    raise exception 'Ator ou usuário alvo não encontrado' using errcode='42501';
  end if;
  global := p_senha_solicitada
    or (p_nome is not null and btrim(regexp_replace(p_nome, '\s+', ' ', 'g')) is distinct from alvo.nome)
    or (p_papel is not null and p_papel is distinct from alvo.papel)
    or (p_empresa is not null and btrim(p_empresa) is distinct from alvo.empresa)
    or (p_setor is not null and nullif(btrim(p_setor),'') is distinct from alvo.setor);
  if ator_papel <> 'admin' and not exists (
    select 1 from public.loja_membros t
      join public.loja_membros a on a.loja_id=t.loja_id
      where t.user_id=p_target_id and a.user_id=p_actor_id
  ) then
    raise exception 'Usuário alvo fora do escopo do ator' using errcode='42501';
  end if;
  if ator_papel <> 'admin' and p_lojas is not null and exists (
    select 1 from unnest(p_lojas) loja(id)
      where not exists (select 1 from public.loja_membros m where m.user_id=p_actor_id and m.loja_id=loja.id)
  ) then
    raise exception 'Loja fora do escopo do ator' using errcode='42501';
  end if;
  if ator_papel <> 'admin' and global
     and not private.escopo_integral_usuario(p_actor_id,p_target_id) then
    raise exception 'Alteração global exige acesso a todos os vínculos do usuário' using errcode='42501';
  end if;
  if p_senha_solicitada and exists (
    select 1 from private.reservas_gestao_usuario
    where ator_id in (p_actor_id,p_target_id) or alvo_id in (p_actor_id,p_target_id)
  ) then
    raise exception 'Gestão de conta em andamento ou pendente de conciliação' using errcode='55000';
  end if;
  -- A implementação valida hierarquia, permissão, escopo local, campos,
  -- preservação de vínculos externos e auditoria.
  resultado := private.editar_usuario_atomico_impl(p_actor_id,p_target_id,p_nome,p_papel,p_lojas,p_senha_solicitada,p_empresa,p_setor);
  if p_senha_solicitada then
    -- Inclusive depois da edição: a conta não pode ganhar vínculo estrangeiro.
    if ator_papel <> 'admin' and not private.escopo_integral_usuario(p_actor_id,p_target_id) then
      raise exception 'Alteração global exige acesso a todos os vínculos do usuário' using errcode='42501';
    end if;
    insert into private.reservas_gestao_usuario(id,ator_id,alvo_id)
      values(p_reserva_senha,p_actor_id,p_target_id);
  end if;
  return resultado;
end;
$$;

create function public.editar_usuario_atomico(
  p_actor_id uuid, p_target_id uuid, p_nome text, p_papel text, p_lojas uuid[],
  p_senha_solicitada boolean, p_empresa text, p_setor text
) returns jsonb language sql security invoker set search_path='' as $$
  select public.editar_usuario_atomico(p_actor_id,p_target_id,p_nome,p_papel,p_lojas,p_senha_solicitada,p_empresa,p_setor,null::uuid);
$$;
create or replace function public.editar_usuario_atomico(
  p_actor_id uuid, p_target_id uuid, p_nome text, p_papel text, p_lojas uuid[],
  p_senha_solicitada boolean, p_empresa text
) returns jsonb language sql security invoker set search_path='' as $$
  select public.editar_usuario_atomico(p_actor_id,p_target_id,p_nome,p_papel,p_lojas,p_senha_solicitada,p_empresa,null::text,null::uuid);
$$;
create or replace function public.editar_usuario_atomico(
  p_actor_id uuid, p_target_id uuid, p_nome text default null, p_papel text default null,
  p_lojas uuid[] default null, p_senha_solicitada boolean default false
) returns jsonb language sql security invoker set search_path='' as $$
  select public.editar_usuario_atomico(p_actor_id,p_target_id,p_nome,p_papel,p_lojas,p_senha_solicitada,null::text,null::text,null::uuid);
$$;

-- Exclusão também termina em serviço externo. Valida de novo no banco,
-- reserva o escopo e só permite a cascata da identidade Auth removida.
create function public.reservar_exclusao_usuario(p_actor_id uuid, p_target_id uuid, p_reserva_id uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  ator_papel text;
  alvo_papel text;
  nome_ator text;
  teto integer;
  nivel integer;
begin
  if coalesce(auth.role(),'') <> 'service_role' then
    raise exception 'Somente service_role pode reservar a exclusão' using errcode='42501';
  end if;
  if p_actor_id is null or p_target_id is null or p_reserva_id is null or p_actor_id=p_target_id then
    raise exception 'Ator, alvo e reserva válidos são obrigatórios; não exclua a própria conta' using errcode='22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(72741601);
  select papel,nome into ator_papel,nome_ator from public.perfis where id=p_actor_id;
  select papel into alvo_papel from public.perfis where id=p_target_id for update;
  teto := case ator_papel when 'admin' then 5 when 'gerente' then 3 when 'analista' then 2 when 'assistente' then 1 else 0 end;
  nivel := case alvo_papel when 'admin' then 5 when 'gerente' then 4 when 'analista' then 3 when 'assistente' then 2 when 'operador' then 1 when 'promotor' then 1 end;
  if teto=0 or nivel is null or nivel>teto then
    raise exception 'Ator não pode excluir este papel' using errcode='42501';
  end if;
  if ator_papel <> 'admin' then
    if not coalesce(public.papel_tem_permissao(ator_papel,'usuarios_excluir'),false)
       or not private.escopo_integral_usuario(p_actor_id,p_target_id) then
      raise exception 'Exclusão exige permissão e acesso a todos os vínculos do usuário' using errcode='42501';
    end if;
  end if;
  if alvo_papel='admin' and (select count(*) from public.perfis where papel='admin')<=1 then
    raise exception 'Não é possível excluir o último admin' using errcode='22023';
  end if;
  if exists (
    select 1 from private.reservas_gestao_usuario
    where ator_id in (p_actor_id,p_target_id) or alvo_id in (p_actor_id,p_target_id)
  ) then
    raise exception 'Gestão de conta em andamento ou pendente de conciliação' using errcode='55000';
  end if;
  insert into private.reservas_gestao_usuario(id,ator_id,alvo_id,acao)
    values(p_reserva_id,p_actor_id,p_target_id,'exclusao');
  insert into public.auditoria(user_id,usuario,papel,acao,detalhe)
    values(p_actor_id,coalesce(nome_ator,p_actor_id::text),ator_papel,'solicitou_exclusao_usuario',
      jsonb_build_object('alvo_id',p_target_id,'referencia',left(p_reserva_id::text,8)));
  return true;
end;
$$;

-- Criação com conta ainda inexistente: protege o ator e grava apenas login,
-- papel e lojas pretendidos (nunca senha). A finalização vincula exatamente
-- a nova identidade retornada pelo Auth em uma única transação.
create function public.reservar_criacao_usuario(p_actor_id uuid,p_reserva_id uuid,p_usuario text,p_papel text,p_lojas uuid[])
returns boolean language plpgsql security definer set search_path='' as $$
declare
  ator_papel text;
  teto int;
  nivel int;
begin
  if coalesce(auth.role(),'') <> 'service_role' then
    raise exception 'Somente service_role pode reservar a criação' using errcode='42501';
  end if;
  if p_actor_id is null or p_reserva_id is null or p_usuario is null
     or p_usuario !~ '^[a-z0-9._-]{3,30}$' or p_lojas is null or cardinality(p_lojas)=0
     or exists(select 1 from unnest(p_lojas) l(id) where l.id is null)
     or (select count(distinct id) from unnest(p_lojas) l(id))<>cardinality(p_lojas)
     or (p_papel='assistente' and cardinality(p_lojas)<>1) then
    raise exception 'Dados da reserva de criação inválidos' using errcode='22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(72741601);
  select papel into ator_papel from public.perfis where id=p_actor_id;
  teto := case ator_papel when 'admin' then 5 when 'gerente' then 3 when 'analista' then 2 when 'assistente' then 1 else 0 end;
  nivel := case p_papel when 'admin' then 5 when 'gerente' then 4 when 'analista' then 3 when 'assistente' then 2 when 'operador' then 1 when 'promotor' then 1 end;
  if teto=0 or nivel is null or nivel>teto
     or (ator_papel not in ('admin','assistente') and not coalesce(public.papel_tem_permissao(ator_papel,'usuarios_gerenciar'),false)) then
    raise exception 'Ator não pode criar este papel' using errcode='42501';
  end if;
  if exists(select 1 from unnest(p_lojas) l(id) where not exists(select 1 from public.lojas where id=l.id))
     or (ator_papel <> 'admin' and exists (
       select 1 from unnest(p_lojas) l(id) where not exists (
         select 1 from public.loja_membros m where m.user_id=p_actor_id and m.loja_id=l.id
       )
     ))
     or (ator_papel='assistente' and (cardinality(p_lojas)<>1 or (select count(*) from public.loja_membros where user_id=p_actor_id)<>1)) then
    raise exception 'Lojas fora da gestão autorizada' using errcode='42501';
  end if;
  if exists (select 1 from private.reservas_gestao_usuario where ator_id=p_actor_id or alvo_id=p_actor_id) then
    raise exception 'Gestão de conta em andamento ou pendente de conciliação' using errcode='55000';
  end if;
  insert into private.reservas_gestao_usuario(id,ator_id,alvo_id,acao,usuario_criacao,papel_criacao,lojas_criacao)
    values(p_reserva_id,p_actor_id,p_actor_id,'criacao',p_usuario,p_papel,p_lojas);
  return true;
end;
$$;

-- Sem identidade intacta, não substituir o que outro operador já alterou e
-- nunca apagar a conta automaticamente. Avaliado sob o mesmo lock de gestão.
create function private.identidade_criacao_intacta(p_target_id uuid, p_usuario text, p_criado_em timestamptz, p_nome text)
returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from auth.users u where u.id=p_target_id
      and u.email=p_usuario||'@loja.validade' and u.created_at>=p_criado_em)
    and not exists(select 1 from public.loja_membros where user_id=p_target_id)
    and not exists(select 1 from public.perfis pf where pf.id=p_target_id
      and (pf.papel is distinct from 'operador' or pf.empresa is not null or pf.setor is not null
        or pf.nome is distinct from btrim(p_nome)));
$$;
revoke all on function private.identidade_criacao_intacta(uuid,text,timestamptz,text)
  from public, anon, authenticated, service_role;

create function public.finalizar_criacao_usuario(p_reserva_id uuid,p_target_id uuid,p_nome text,p_empresa text,p_setor text)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  r private.reservas_gestao_usuario%rowtype;
  nome_ator text;
  papel_ator text;
begin
  if coalesce(auth.role(),'') <> 'service_role' then
    raise exception 'Somente service_role pode finalizar a criação' using errcode='42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(72741601);
  select * into r from private.reservas_gestao_usuario where id=p_reserva_id and acao='criacao' for update;
  if not found then raise exception 'Reserva de criação não encontrada' using errcode='42501'; end if;
  if r.fase='finalizada' then
    return r.alvo_id=p_target_id;
  end if;
  if r.fase <> 'reservada' or p_target_id is null or p_target_id=r.ator_id
     or not private.identidade_criacao_intacta(p_target_id,r.usuario_criacao,r.criado_em,p_nome) then
    raise exception 'Identidade nova do Auth não corresponde à reserva ou foi modificada' using errcode='42501';
  end if;
  if p_nome is null or btrim(p_nome)='' or char_length(btrim(p_nome))>120 or p_nome ~ '[[:cntrl:]]'
     or (r.papel_criacao='promotor' and (p_empresa is null or btrim(p_empresa)=''))
     or (r.papel_criacao<>'promotor' and p_empresa is not null) then
    raise exception 'Dados do perfil inválidos' using errcode='22023';
  end if;
  select nome,papel into nome_ator,papel_ator from public.perfis where id=r.ator_id;
  insert into public.perfis(id,nome,papel,empresa,setor)
    values(p_target_id,btrim(p_nome),r.papel_criacao,p_empresa,nullif(btrim(p_setor),''))
    on conflict(id) do update set nome=excluded.nome,papel=excluded.papel,empresa=excluded.empresa,setor=excluded.setor;
  insert into public.loja_membros(user_id,loja_id)
    select p_target_id,l.id from unnest(r.lojas_criacao) l(id);
  insert into public.auditoria(user_id,usuario,papel,acao,detalhe)
    values(r.ator_id,coalesce(nome_ator,r.ator_id::text),papel_ator,'criou_usuario',
      jsonb_build_object('usuario',r.usuario_criacao,'papel',r.papel_criacao,'lojas',cardinality(r.lojas_criacao)));
  update private.reservas_gestao_usuario set alvo_id=p_target_id,fase='finalizada' where id=r.id;
  return true;
end;
$$;

-- Uma falha SQL não autoriza automaticamente apagar a conta: o alvo pode
-- ter sido assumido por outro cadastro. Só reserve a compensação se a mesma
-- identidade recente ainda estiver intacta; depois, proteja também o alvo.
create function public.reservar_compensacao_criacao(p_reserva_id uuid,p_target_id uuid,p_nome text)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  r private.reservas_gestao_usuario%rowtype;
begin
  if coalesce(auth.role(),'') <> 'service_role' then
    raise exception 'Somente service_role pode reservar a compensação' using errcode='42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(72741601);
  select * into r from private.reservas_gestao_usuario
    where id=p_reserva_id and acao='criacao' and fase='reservada' for update;
  if not found or p_target_id is null or p_target_id=r.ator_id
     or not private.identidade_criacao_intacta(p_target_id,r.usuario_criacao,r.criado_em,p_nome)
     or exists(select 1 from private.reservas_gestao_usuario outra where outra.id<>r.id
       and p_target_id in (outra.ator_id,outra.alvo_id)) then
    return false;
  end if;
  update private.reservas_gestao_usuario set alvo_id=p_target_id,fase='compensacao' where id=r.id;
  return true;
end;
$$;

create function public.liberar_reserva_gestao_usuario(p_reserva_id uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  if coalesce(auth.role(),'') <> 'service_role' then
    raise exception 'Somente service_role libera a reserva de gestão' using errcode='42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(72741601);
  delete from private.reservas_gestao_usuario where id=p_reserva_id;
  return found;
end;
$$;

revoke all on function public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text,text,uuid),
  public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text,text),
  public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text),
  public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean),
  public.reservar_exclusao_usuario(uuid,uuid,uuid),
  public.reservar_criacao_usuario(uuid,uuid,text,text,uuid[]),
  public.finalizar_criacao_usuario(uuid,uuid,text,text,text),
  public.reservar_compensacao_criacao(uuid,uuid,text),
  public.liberar_reserva_gestao_usuario(uuid) from public, anon, authenticated;
grant execute on function public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text,text,uuid),
  public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text,text),
  public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text),
  public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean),
  public.reservar_exclusao_usuario(uuid,uuid,uuid),
  public.reservar_criacao_usuario(uuid,uuid,text,text,uuid[]),
  public.finalizar_criacao_usuario(uuid,uuid,text,text,text),
  public.reservar_compensacao_criacao(uuid,uuid,text),
  public.liberar_reserva_gestao_usuario(uuid) to service_role;

notify pgrst, 'reload schema';
commit;
