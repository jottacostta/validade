-- Recuperação sem e-mail: código aleatório emitido somente pelo Administrador.
-- Guardamos o digest, não o código; o Auth é o único serviço que altera senha.
begin;

create table private.codigos_recuperacao_senha (
  alvo_id uuid primary key references auth.users(id) on delete cascade,
  emissor_id uuid references auth.users(id) on delete cascade not null,
  codigo_hash text not null unique check (codigo_hash ~ '^[0-9a-f]{64}$'),
  senha_versao text not null check (senha_versao ~ '^[0-9a-f]{64}$'),
  papel_alvo text not null,
  criado_em timestamptz not null default now(),
  expira_em timestamptz not null,
  usado_em timestamptz,
  reserva_id uuid unique
);
alter table private.codigos_recuperacao_senha enable row level security;
revoke all on private.codigos_recuperacao_senha from public,anon,authenticated,service_role;

-- Buckets com TTL lógico; limite global impede criação ilimitada de buckets.
-- O identificador por usuário é hasheado inclusive para usuários inexistentes.
create table private.limites_recuperacao_senha (
  minuto timestamptz not null,
  chave text not null,
  tentativas integer not null check (tentativas between 1 and 300),
  primary key(minuto,chave)
);
alter table private.limites_recuperacao_senha enable row level security;
revoke all on private.limites_recuperacao_senha from public,anon,authenticated,service_role;

create function private.recuperacao_senha_tentar(p_usuario text)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  m timestamptz := date_trunc('minute',clock_timestamp());
  c text := encode(sha256(convert_to(p_usuario,'UTF8')),'hex');
  n integer;
begin
  -- Lock isolado, antes do lock da gestão de usuário; nenhum caminho inverte.
  perform pg_catalog.pg_advisory_xact_lock(72741602);
  delete from private.limites_recuperacao_senha where minuto < m - interval '1 hour';
  insert into private.limites_recuperacao_senha(minuto,chave,tentativas) values(m,'global',1)
    on conflict(minuto,chave) do update set tentativas=private.limites_recuperacao_senha.tentativas+1
      where private.limites_recuperacao_senha.tentativas<300
    returning tentativas into n;
  if not found then return false; end if;
  insert into private.limites_recuperacao_senha(minuto,chave,tentativas) values(m,c,1)
    on conflict(minuto,chave) do update set tentativas=private.limites_recuperacao_senha.tentativas+1
      where private.limites_recuperacao_senha.tentativas<8
    returning tentativas into n;
  return found;
end;
$$;
revoke all on function private.recuperacao_senha_tentar(text) from public,anon,authenticated,service_role;

-- Token de recuperação perde validade caso uma troca de senha ou mudança de
-- papel tenha ocorrido entre emissão e consumo. O fingerprint não é o hash Auth.
create function public.emitir_codigo_recuperacao_senha(p_ator uuid,p_alvo uuid,p_hash text)
returns timestamptz language plpgsql security definer set search_path='' as $$
declare a_nome text; a_papel text; t_papel text; versao text; validade timestamptz;
begin
  if coalesce(auth.role(),'') <> 'service_role' then raise exception 'Acesso negado' using errcode='42501'; end if;
  if p_hash is null or p_hash !~ '^[0-9a-f]{64}$' or p_alvo is null or p_ator is null then
    raise exception 'Dados inválidos' using errcode='22023'; end if;
  perform pg_catalog.pg_advisory_xact_lock(72741601);
  select p.nome,p.papel into a_nome,a_papel from public.perfis p join auth.users u on u.id=p.id
    where p.id=p_ator and (u.banned_until is null or u.banned_until<=clock_timestamp());
  if a_papel is distinct from 'admin' then raise exception 'Somente administrador autorizado' using errcode='42501'; end if;
  select p.papel,encode(sha256(convert_to(u.encrypted_password,'UTF8')),'hex') into t_papel,versao
    from public.perfis p join auth.users u on u.id=p.id
    where p.id=p_alvo and u.email ~ '^[a-z0-9._-]{3,30}@loja[.]validade$'
    and (u.banned_until is null or u.banned_until<=clock_timestamp());
  if t_papel is null or versao is null then raise exception 'Usuário não habilitado para esta recuperação' using errcode='22023'; end if;
  if exists(select 1 from private.reservas_gestao_usuario where ator_id in(p_ator,p_alvo) or alvo_id in(p_ator,p_alvo)) then
    raise exception 'Gestão em andamento; concilie antes de emitir outro código' using errcode='55000';
  end if;
  validade:=clock_timestamp()+interval '1 hour';
  insert into private.codigos_recuperacao_senha(alvo_id,emissor_id,codigo_hash,senha_versao,papel_alvo,criado_em,expira_em)
    values(p_alvo,p_ator,p_hash,versao,t_papel,clock_timestamp(),validade)
    on conflict(alvo_id) do update set emissor_id=excluded.emissor_id,codigo_hash=excluded.codigo_hash,
      senha_versao=excluded.senha_versao,papel_alvo=excluded.papel_alvo,criado_em=excluded.criado_em,
      expira_em=excluded.expira_em,usado_em=null,reserva_id=null;
  insert into public.auditoria(user_id,usuario,papel,acao,detalhe)
    values(p_ator,coalesce(a_nome,p_ator::text),'admin','emitiu_codigo_recuperacao_senha',
      jsonb_build_object('alvo_id',p_alvo,'expira_em',validade));
  return validade;
end;
$$;

create function public.revogar_codigo_recuperacao_senha(p_ator uuid,p_alvo uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare a_nome text; a_papel text;
begin
  if coalesce(auth.role(),'') <> 'service_role' then raise exception 'Acesso negado' using errcode='42501'; end if;
  perform pg_catalog.pg_advisory_xact_lock(72741601);
  select p.nome,p.papel into a_nome,a_papel from public.perfis p join auth.users u on u.id=p.id
    where p.id=p_ator and (u.banned_until is null or u.banned_until<=clock_timestamp());
  if a_papel is distinct from 'admin' then raise exception 'Somente administrador autorizado' using errcode='42501'; end if;
  if exists(select 1 from private.reservas_gestao_usuario where ator_id in(p_ator,p_alvo) or alvo_id in(p_ator,p_alvo)) then
    raise exception 'Gestão em andamento; concilie antes de revogar' using errcode='55000'; end if;
  delete from private.codigos_recuperacao_senha where alvo_id=p_alvo;
  insert into public.auditoria(user_id,usuario,papel,acao,detalhe)
    values(p_ator,coalesce(a_nome,p_ator::text),'admin','revogou_codigo_recuperacao_senha',jsonb_build_object('alvo_id',p_alvo));
  return true;
end;
$$;

-- Consome e reserva em uma transação. Código invalido/expirado/usado/bloqueado,
-- usuário inexistente ou mismatched são indistinguíveis (null, sem Auth).
create function public.iniciar_recuperacao_senha(p_usuario text,p_hash text,p_reserva uuid)
returns uuid language plpgsql security definer set search_path='' as $$
declare r private.codigos_recuperacao_senha%rowtype;
begin
  if coalesce(auth.role(),'') <> 'service_role' then raise exception 'Acesso negado' using errcode='42501'; end if;
  if p_usuario is null or p_usuario !~ '^[a-z0-9._-]{3,30}$' or p_hash is null or p_hash !~ '^[0-9a-f]{64}$' or p_reserva is null then return null; end if;
  if not private.recuperacao_senha_tentar(p_usuario) then return null; end if;
  perform pg_catalog.pg_advisory_xact_lock(72741601);
  select c.* into r from private.codigos_recuperacao_senha c
    join auth.users u on u.id=c.alvo_id join public.perfis p on p.id=u.id
    join public.perfis a on a.id=c.emissor_id join auth.users au on au.id=a.id
    where c.codigo_hash=p_hash and u.email=p_usuario||'@loja.validade'
      and c.usado_em is null and c.expira_em>clock_timestamp()
      and c.senha_versao=encode(sha256(convert_to(u.encrypted_password,'UTF8')),'hex')
      and p.papel=c.papel_alvo and a.papel='admin'
      and (u.banned_until is null or u.banned_until<=clock_timestamp())
      and (au.banned_until is null or au.banned_until<=clock_timestamp())
    for update of c;
  if not found then return null; end if;
  if exists(select 1 from private.reservas_gestao_usuario where ator_id in(r.emissor_id,r.alvo_id) or alvo_id in(r.emissor_id,r.alvo_id)) then return null; end if;
  insert into private.reservas_gestao_usuario(id,ator_id,alvo_id) values(p_reserva,r.emissor_id,r.alvo_id);
  update private.codigos_recuperacao_senha set usado_em=clock_timestamp(),reserva_id=p_reserva where alvo_id=r.alvo_id;
  insert into public.auditoria(user_id,usuario,papel,acao,detalhe)
    values(r.alvo_id,p_usuario,r.papel_alvo,'iniciou_recuperacao_senha',jsonb_build_object('referencia',left(p_reserva::text,8)));
  return r.alvo_id;
end;
$$;

-- Só libera o mesmo pedido após resposta conhecida do Auth; jamais restaura
-- o código consumido, inclusive se o Auth recusou a senha.
create function public.concluir_recuperacao_senha(p_reserva uuid,p_sucesso boolean)
returns boolean language plpgsql security definer set search_path='' as $$
declare r private.codigos_recuperacao_senha%rowtype;
begin
  if coalesce(auth.role(),'') <> 'service_role' then raise exception 'Acesso negado' using errcode='42501'; end if;
  if p_reserva is null or p_sucesso is null then return false; end if;
  perform pg_catalog.pg_advisory_xact_lock(72741601);
  select c.* into r from private.codigos_recuperacao_senha c join private.reservas_gestao_usuario g
    on g.id=c.reserva_id and g.alvo_id=c.alvo_id and g.ator_id=c.emissor_id and g.acao='senha'
    where c.reserva_id=p_reserva and c.usado_em is not null;
  if not found then return false; end if;
  insert into public.auditoria(user_id,usuario,papel,acao,detalhe)
    values(r.alvo_id,r.alvo_id::text,r.papel_alvo,
      case when p_sucesso then 'recuperou_senha' else 'recuperacao_senha_recusada' end,
      jsonb_build_object('referencia',left(p_reserva::text,8)));
  delete from private.reservas_gestao_usuario where id=p_reserva;
  return found;
end;
$$;

revoke all on function public.emitir_codigo_recuperacao_senha(uuid,uuid,text),
 public.revogar_codigo_recuperacao_senha(uuid,uuid),public.iniciar_recuperacao_senha(text,text,uuid),
 public.concluir_recuperacao_senha(uuid,boolean) from public,anon,authenticated;
grant execute on function public.emitir_codigo_recuperacao_senha(uuid,uuid,text),
 public.revogar_codigo_recuperacao_senha(uuid,uuid),public.iniciar_recuperacao_senha(text,text,uuid),
 public.concluir_recuperacao_senha(uuid,boolean) to service_role;
notify pgrst,'reload schema';
commit;

