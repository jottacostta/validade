begin;

-- Uma pausa explícita da filial bloqueia as designações sem apagar o histórico.
create or replace function private.checklist_designado(p_loja_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.checklist_acessos a
    join public.loja_membros m on m.loja_id = a.loja_id and m.user_id = a.user_id
    where a.loja_id = p_loja_id
      and a.user_id = (select auth.uid())
      and a.ativo
      and not exists (
        select 1 from public.checklist_configuracoes c
        where c.loja_id = a.loja_id and not c.ativo
      )
  )
$$;

commit;
