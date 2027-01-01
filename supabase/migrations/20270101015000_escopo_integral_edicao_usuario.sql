-- A interseção de lojas só autoriza gerir vínculos locais. O cadastro e a senha
-- são globais. Protege também o intervalo entre a transação e a chamada ao Auth.
begin;

create table private.reservas_senha_usuario (
  id uuid primary key,
  ator_id uuid not null,
  alvo_id uuid not null,
  criado_em timestamptz not null default now()
);
alter table private.reservas_senha_usuario enable row level security;
revoke all on private.reservas_senha_usuario from public, anon, authenticated, service_role;

-- Serializa o começo de uma reserva e as alterações de escopo. Os triggers
-- de linha impedem alterações relevantes enquanto a operação externa é incerta.
create function private.serializar_escopo_usuario()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(72741601);
  return null;
end;
$$;

create function private.proteger_reserva_senha_usuario()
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
    if tg_op <> 'INSERT' then permissao_anterior := old.permissao; papel_anterior := old.papel; end if;
    if tg_op <> 'DELETE' then permissao_nova := new.permissao; papel_novo := new.papel; end if;
    if exists (
      select 1 from private.reservas_senha_usuario r join public.perfis p on p.id=r.ator_id
      where (permissao_anterior = 'usuarios_gerenciar' and p.papel=papel_anterior)
         or (permissao_nova = 'usuarios_gerenciar' and p.papel=papel_novo)
    ) then
      raise exception 'Redefinição de senha em andamento; permissões temporariamente protegidas' using errcode='55000';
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
      select 1 from private.reservas_senha_usuario r
      where r.ator_id in (anterior, novo) or r.alvo_id in (anterior, novo)
    ) then
      raise exception 'Redefinição de senha em andamento ou pendente de conciliação' using errcode='55000';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

revoke all on function private.serializar_escopo_usuario(), private.proteger_reserva_senha_usuario()
  from public, anon, authenticated, service_role;

do $$
declare tabela text;
begin
  foreach tabela in array array['perfis','loja_membros','papel_permissoes'] loop
    execute format('create trigger serializar_escopo_usuario before insert or update or delete on public.%I for each statement execute function private.serializar_escopo_usuario()', tabela);
    execute format('create trigger proteger_reserva_senha_usuario before insert or update or delete on public.%I for each row execute function private.proteger_reserva_senha_usuario()', tabela);
  end loop;
end;
$$;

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
    select 1 from private.reservas_senha_usuario
    where ator_id in (p_actor_id,p_target_id) or alvo_id in (p_actor_id,p_target_id)
  ) then
    raise exception 'Redefinição de senha em andamento ou pendente de conciliação' using errcode='55000';
  end if;
  -- A implementação valida hierarquia, permissão, escopo local, campos,
  -- preservação de vínculos externos e auditoria.
  resultado := private.editar_usuario_atomico_impl(p_actor_id,p_target_id,p_nome,p_papel,p_lojas,p_senha_solicitada,p_empresa,p_setor);
  if p_senha_solicitada then
    -- Inclusive depois da edição: a conta não pode ganhar vínculo estrangeiro.
    if ator_papel <> 'admin' and not private.escopo_integral_usuario(p_actor_id,p_target_id) then
      raise exception 'Alteração global exige acesso a todos os vínculos do usuário' using errcode='42501';
    end if;
    insert into private.reservas_senha_usuario(id,ator_id,alvo_id)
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

create function public.liberar_reserva_senha_usuario(p_reserva_id uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  if coalesce(auth.role(),'') <> 'service_role' then
    raise exception 'Somente service_role libera a reserva' using errcode='42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(72741601);
  delete from private.reservas_senha_usuario where id=p_reserva_id;
  return found;
end;
$$;

revoke all on function public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text,text,uuid),
  public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text,text),
  public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text),
  public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean),
  public.liberar_reserva_senha_usuario(uuid) from public, anon, authenticated;
grant execute on function public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text,text,uuid),
  public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text,text),
  public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean,text),
  public.editar_usuario_atomico(uuid,uuid,text,text,uuid[],boolean),
  public.liberar_reserva_senha_usuario(uuid) to service_role;

notify pgrst, 'reload schema';
commit;
