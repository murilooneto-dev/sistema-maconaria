-- Operações financeiras atômicas (revisão de 2026-12-09).
--
-- Registrar/cancelar pagamento de mensalidade e registrar/cancelar repasse à
-- Grande Loja eram feitos pela aplicação em várias chamadas separadas. Uma
-- falha no meio deixava dados inconsistentes, às vezes só com um log no
-- servidor: pagamento cancelado com a entrada ainda somando no saldo, repasse
-- cancelado com a saída ainda ativa, competência quitada sem o valor de
-- Grande Loja a repassar.
--
-- Cada função abaixo roda numa única transação: ou grava tudo, ou nada. As
-- linhas alteradas são travadas (FOR UPDATE), então duas operações
-- simultâneas sobre a mesma competência/pagamento/repasse ficam em fila em
-- vez de uma sobrescrever a outra.
--
-- Erros de regra de negócio usam `raise exception` com mensagem em
-- português; a aplicação mostra a mensagem ao usuário.
--
-- Só a service role executa (as server actions já validam o perfil com
-- requireTesoureiro antes de chamar). `p_usuario_id` é o usuário validado.

-- ---------------------------------------------------------------------
-- Competência futura: mês/ano posterior ao mês corrente em Brasília.
-- ---------------------------------------------------------------------
create function public.competencia_futura(p_ano integer, p_mes integer)
returns boolean
language sql
stable
set search_path = ''
as $$
  select (p_ano * 12 + p_mes) >
    (extract(year from (now() at time zone 'America/Sao_Paulo'))::int * 12
      + extract(month from (now() at time zone 'America/Sao_Paulo'))::int);
$$;

-- ---------------------------------------------------------------------
-- Mantém o item de Grande Loja em sincronia com o status da competência
-- (SPEC §15). Antes ficava em lib/grande-loja/sincronizar-item.ts e ignorava
-- erros de gravação.
--
-- - QUITADA sem item: cria item PENDENTE com o valor GL da competência
--   (valor GL zero não gera item: não há nada a repassar).
-- - QUITADA com item cancelado automaticamente: reativa.
-- - Não QUITADA com item PENDENTE sem repasse: cancela automaticamente.
-- - Item ENVIADO ou marcado manualmente como "já repassado" nunca é mexido.
-- ---------------------------------------------------------------------
create function public.sincronizar_item_grande_loja(p_mensalidade_id uuid, p_usuario_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_motivo_auto constant text := 'Pagamento da competência revertido/cancelado';
  v_mensalidade record;
  v_item record;
begin
  select id, status, valor_grande_loja into v_mensalidade
  from public.mensalidades where id = p_mensalidade_id;

  if not found then
    return;
  end if;

  select id, status, repasse_id, motivo_cancelamento into v_item
  from public.repasses_grande_loja_itens
  where mensalidade_id = p_mensalidade_id
  for update;

  if v_mensalidade.status = 'QUITADA' then
    if v_item.id is null then
      if v_mensalidade.valor_grande_loja > 0 then
        insert into public.repasses_grande_loja_itens (mensalidade_id, valor, status)
        values (p_mensalidade_id, v_mensalidade.valor_grande_loja, 'PENDENTE');
      end if;
    elsif v_item.status = 'CANCELADO' and v_item.repasse_id is null
      and v_item.motivo_cancelamento = v_motivo_auto then
      update public.repasses_grande_loja_itens set
        status = 'PENDENTE',
        valor = v_mensalidade.valor_grande_loja,
        cancelado_por = null,
        cancelado_em = null,
        motivo_cancelamento = null
      where id = v_item.id;
    end if;
    return;
  end if;

  if v_item.id is not null and v_item.status = 'PENDENTE' and v_item.repasse_id is null then
    update public.repasses_grande_loja_itens set
      status = 'CANCELADO',
      cancelado_por = p_usuario_id,
      cancelado_em = now(),
      motivo_cancelamento = v_motivo_auto
    where id = v_item.id;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Registrar pagamento de mensalidade (SPEC §11-§15).
--
-- p_alocacoes: [{"mensalidade_id": "...", "valor": 150.00}, ...]
-- Ids repetidos são somados antes de validar. Cada competência precisa ser
-- do membro, estar PENDENTE ou PARCIAL e ter saldo para o valor aplicado.
-- Cria o pagamento, os vínculos, atualiza as competências, sincroniza a
-- Grande Loja e cria a ENTRADA no financeiro. Devolve o id do pagamento.
-- ---------------------------------------------------------------------
create function public.registrar_pagamento_mensalidade(
  p_membro_id uuid,
  p_data_pagamento date,
  p_conta_id uuid,
  p_forma_pagamento_id uuid,
  p_usuario_id uuid,
  p_observacao text,
  p_alocacoes jsonb
)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_alocs jsonb;
  v_ids uuid[];
  v_pagamento_id uuid;
  v_total numeric(12,2);
  v_aloc record;
  v_mens record;
  v_novo_pago numeric(12,2);
  v_novo_status text;
begin
  if p_alocacoes is null or jsonb_typeof(p_alocacoes) <> 'array' or jsonb_array_length(p_alocacoes) = 0 then
    raise exception 'Selecione ao menos uma competência.';
  end if;

  -- Normaliza: um elemento por competência, valores somados e arredondados
  -- em centavos.
  begin
    select jsonb_agg(jsonb_build_object('id', id, 'valor', valor) order by id), array_agg(id order by id)
    into v_alocs, v_ids
    from (
      select (a->>'mensalidade_id')::uuid as id, round(sum((a->>'valor')::numeric), 2) as valor
      from jsonb_array_elements(p_alocacoes) a
      group by 1
    ) s;
  exception when invalid_text_representation then
    raise exception 'Informe um valor válido para cada competência selecionada.';
  end;

  if exists (
    select 1 from jsonb_array_elements(v_alocs) e
    where e->>'id' is null or e->>'valor' is null or (e->>'valor')::numeric <= 0
  ) then
    raise exception 'Informe um valor válido para cada competência selecionada.';
  end if;

  -- Trava as competências na ordem do id (evita deadlock entre pagamentos
  -- simultâneos que compartilhem competências).
  perform 1 from public.mensalidades m
  where m.id = any(v_ids)
  order by m.id
  for update;

  for v_aloc in
    select (e->>'id')::uuid as mensalidade_id, (e->>'valor')::numeric(12,2) as valor,
      m.membro_id, m.status, m.saldo
    from jsonb_array_elements(v_alocs) e
    left join public.mensalidades m on m.id = (e->>'id')::uuid
  loop
    if v_aloc.membro_id is distinct from p_membro_id or v_aloc.status not in ('PENDENTE', 'PARCIAL') then
      raise exception 'Competência selecionada não encontrada ou não está em aberto. Atualize a página e tente novamente.';
    end if;
    if v_aloc.valor > v_aloc.saldo then
      raise exception 'O valor aplicado não pode ser maior que o saldo devido da competência.';
    end if;
  end loop;

  select sum((e->>'valor')::numeric) into v_total from jsonb_array_elements(v_alocs) e;

  insert into public.pagamentos (
    membro_id, valor_total, data_pagamento, conta_id, forma_pagamento_id, usuario_id, observacao
  ) values (
    p_membro_id, v_total, p_data_pagamento, p_conta_id, p_forma_pagamento_id, p_usuario_id,
    nullif(btrim(coalesce(p_observacao, '')), '')
  )
  returning id into v_pagamento_id;

  for v_aloc in
    select (e->>'id')::uuid as mensalidade_id, (e->>'valor')::numeric(12,2) as valor
    from jsonb_array_elements(v_alocs) e
  loop
    insert into public.pagamento_mensalidades (pagamento_id, mensalidade_id, valor_aplicado)
    values (v_pagamento_id, v_aloc.mensalidade_id, v_aloc.valor);

    select valor_devido, valor_pago into v_mens from public.mensalidades where id = v_aloc.mensalidade_id;
    v_novo_pago := v_mens.valor_pago + v_aloc.valor;
    v_novo_status := case when v_novo_pago >= v_mens.valor_devido then 'QUITADA' else 'PARCIAL' end;

    -- data_quitacao = dia do pagamento, início do dia em Brasília
    -- (decisão do usuário, 2026-10-09).
    update public.mensalidades set
      valor_pago = v_novo_pago,
      status = v_novo_status,
      data_quitacao = case
        when v_novo_status = 'QUITADA' then (p_data_pagamento::text || 'T00:00:00-03:00')::timestamptz
        else null
      end
    where id = v_aloc.mensalidade_id;

    perform public.sincronizar_item_grande_loja(v_aloc.mensalidade_id, p_usuario_id);
  end loop;

  insert into public.movimentacoes (
    data, tipo, categoria_id, descricao, valor, conta_id, forma_pagamento_id,
    membro_id, usuario_id, origem, pagamento_id
  ) values (
    p_data_pagamento, 'ENTRADA', '00000000-0000-0000-0000-000000000001', 'Pagamento de mensalidade', v_total,
    p_conta_id, p_forma_pagamento_id, p_membro_id, p_usuario_id, 'MENSALIDADE', v_pagamento_id
  );

  return v_pagamento_id;
end;
$$;

-- ---------------------------------------------------------------------
-- Cancelar pagamento de mensalidade (SPEC §23).
--
-- Bloqueado em período fechado. Reverte cada competência, sincroniza a
-- Grande Loja e cancela a ENTRADA vinculada. Devolve o membro e o estado
-- anterior das competências (para a auditoria).
-- ---------------------------------------------------------------------
create function public.cancelar_pagamento_mensalidade(
  p_pagamento_id uuid,
  p_motivo text,
  p_usuario_id uuid
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_motivo text := btrim(coalesce(p_motivo, ''));
  v_pag record;
  v_vinc record;
  v_novo_pago numeric(12,2);
  v_novo_status text;
  v_anterior jsonb := '{}'::jsonb;
begin
  if v_motivo = '' then
    raise exception 'Informe o motivo do cancelamento.';
  end if;

  select id, membro_id, status, data_pagamento into v_pag
  from public.pagamentos where id = p_pagamento_id
  for update;

  if not found then
    raise exception 'Pagamento não encontrado.';
  end if;
  if v_pag.status = 'CANCELADO' then
    raise exception 'Este pagamento já está cancelado.';
  end if;
  if exists (
    select 1 from public.fechamentos_mensais f
    where f.ano = extract(year from v_pag.data_pagamento)::int
      and f.mes = extract(month from v_pag.data_pagamento)::int
      and f.status = 'FECHADO'
  ) then
    raise exception 'Não é possível cancelar: o período deste pagamento já está fechado.';
  end if;

  update public.pagamentos set
    status = 'CANCELADO',
    motivo_cancelamento = v_motivo,
    cancelado_por = p_usuario_id,
    cancelado_em = now()
  where id = p_pagamento_id;

  for v_vinc in
    select pm.mensalidade_id, pm.valor_aplicado, m.valor_devido, m.valor_pago, m.status
    from public.pagamento_mensalidades pm
    join public.mensalidades m on m.id = pm.mensalidade_id
    where pm.pagamento_id = p_pagamento_id
    order by pm.mensalidade_id
    for update of m
  loop
    v_anterior := v_anterior || jsonb_build_object(
      v_vinc.mensalidade_id::text,
      jsonb_build_object('valor_pago', v_vinc.valor_pago, 'status', v_vinc.status)
    );

    v_novo_pago := greatest(0, v_vinc.valor_pago - v_vinc.valor_aplicado);
    v_novo_status := case
      when v_novo_pago = 0 then 'PENDENTE'
      when v_novo_pago >= v_vinc.valor_devido then 'QUITADA'
      else 'PARCIAL'
    end;

    update public.mensalidades set
      valor_pago = v_novo_pago,
      status = v_novo_status,
      data_quitacao = case when v_novo_status = 'QUITADA' then data_quitacao else null end
    where id = v_vinc.mensalidade_id;

    perform public.sincronizar_item_grande_loja(v_vinc.mensalidade_id, p_usuario_id);
  end loop;

  -- Pagamentos anteriores à Fase 7 não têm movimentação: nada a cancelar.
  update public.movimentacoes set
    status = 'CANCELADO',
    motivo_cancelamento = v_motivo,
    cancelado_por = p_usuario_id,
    cancelado_em = now()
  where pagamento_id = p_pagamento_id and status = 'ATIVO';

  return jsonb_build_object('membro_id', v_pag.membro_id, 'mensalidades', v_anterior);
end;
$$;

-- ---------------------------------------------------------------------
-- Registrar repasse à Grande Loja (SPEC §15-§16).
--
-- Só itens PENDENTES, sem repasse e de competência já chegada (competência
-- paga adiantada espera o mês — decisão do usuário, 2026-12-09). Cria o
-- repasse, vincula os itens e cria a SAIDA no financeiro. Devolve o id do
-- repasse e o total.
-- ---------------------------------------------------------------------
create function public.registrar_repasse_grande_loja(
  p_item_ids uuid[],
  p_conta_id uuid,
  p_forma_pagamento_id uuid,
  p_data_envio date,
  p_observacao text,
  p_usuario_id uuid
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_ids uuid[];
  v_qtd integer;
  v_total numeric(12,2);
  v_repasse_id uuid;
begin
  select array_agg(distinct x) into v_ids from unnest(p_item_ids) x;
  if v_ids is null or array_length(v_ids, 1) = 0 then
    raise exception 'Selecione ao menos um item.';
  end if;

  perform 1 from public.repasses_grande_loja_itens
  where id = any(v_ids)
  order by id
  for update;

  select count(*), sum(i.valor) into v_qtd, v_total
  from public.repasses_grande_loja_itens i
  where i.id = any(v_ids) and i.status = 'PENDENTE' and i.repasse_id is null;

  if v_qtd <> array_length(v_ids, 1) then
    raise exception 'Um ou mais itens selecionados não estão mais disponíveis (podem já ter sido enviados ou cancelados). Atualize a página e tente novamente.';
  end if;

  if exists (
    select 1
    from public.repasses_grande_loja_itens i
    join public.mensalidades m on m.id = i.mensalidade_id
    where i.id = any(v_ids) and public.competencia_futura(m.ano, m.mes)
  ) then
    raise exception 'Há competência paga adiantada entre os itens selecionados. O valor dela só pode ser repassado quando o mês chegar. Atualize a página e tente novamente.';
  end if;

  insert into public.repasses_grande_loja (data_envio, usuario_id, valor_total, observacao, conta_id)
  values (p_data_envio, p_usuario_id, v_total, nullif(btrim(coalesce(p_observacao, '')), ''), p_conta_id)
  returning id into v_repasse_id;

  update public.repasses_grande_loja_itens set repasse_id = v_repasse_id, status = 'ENVIADO'
  where id = any(v_ids);

  insert into public.movimentacoes (
    data, tipo, categoria_id, descricao, valor, conta_id, forma_pagamento_id,
    usuario_id, origem, repasse_grande_loja_id
  ) values (
    p_data_envio, 'SAIDA', '00000000-0000-0000-0000-000000000003', 'Repasse à Grande Loja', v_total,
    p_conta_id, p_forma_pagamento_id, p_usuario_id, 'GRANDE_LOJA', v_repasse_id
  );

  return jsonb_build_object('repasse_id', v_repasse_id, 'valor_total', v_total, 'itens', v_qtd);
end;
$$;

-- ---------------------------------------------------------------------
-- Cancelar repasse à Grande Loja.
--
-- Bloqueado em período fechado. Os itens voltam a PENDENTE e a SAIDA
-- vinculada é cancelada, tudo junto.
-- ---------------------------------------------------------------------
create function public.cancelar_repasse_grande_loja(
  p_repasse_id uuid,
  p_motivo text,
  p_usuario_id uuid
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_motivo text := btrim(coalesce(p_motivo, ''));
  v_rep record;
begin
  if v_motivo = '' then
    raise exception 'Informe o motivo do cancelamento.';
  end if;

  select id, status, data_envio into v_rep
  from public.repasses_grande_loja where id = p_repasse_id
  for update;

  if not found then
    raise exception 'Repasse não encontrado.';
  end if;
  if v_rep.status <> 'ENVIADO' then
    raise exception 'Este repasse já foi cancelado.';
  end if;
  if exists (
    select 1 from public.fechamentos_mensais f
    where f.ano = extract(year from v_rep.data_envio)::int
      and f.mes = extract(month from v_rep.data_envio)::int
      and f.status = 'FECHADO'
  ) then
    raise exception 'Não é possível cancelar: o período deste repasse já está fechado.';
  end if;

  update public.repasses_grande_loja set
    status = 'CANCELADO',
    motivo_cancelamento = v_motivo,
    cancelado_por = p_usuario_id,
    cancelado_em = now()
  where id = p_repasse_id;

  update public.repasses_grande_loja_itens set repasse_id = null, status = 'PENDENTE'
  where repasse_id = p_repasse_id and status = 'ENVIADO';

  update public.movimentacoes set
    status = 'CANCELADO',
    motivo_cancelamento = v_motivo,
    cancelado_por = p_usuario_id,
    cancelado_em = now()
  where repasse_grande_loja_id = p_repasse_id and status = 'ATIVO';
end;
$$;

-- Só a service role executa.
revoke all on function public.competencia_futura(integer, integer) from public, anon, authenticated;
revoke all on function public.sincronizar_item_grande_loja(uuid, uuid) from public, anon, authenticated;
revoke all on function public.registrar_pagamento_mensalidade(uuid, date, uuid, uuid, uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.cancelar_pagamento_mensalidade(uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.registrar_repasse_grande_loja(uuid[], uuid, uuid, date, text, uuid) from public, anon, authenticated;
revoke all on function public.cancelar_repasse_grande_loja(uuid, text, uuid) from public, anon, authenticated;

grant execute on function public.competencia_futura(integer, integer) to service_role;
grant execute on function public.sincronizar_item_grande_loja(uuid, uuid) to service_role;
grant execute on function public.registrar_pagamento_mensalidade(uuid, date, uuid, uuid, uuid, text, jsonb) to service_role;
grant execute on function public.cancelar_pagamento_mensalidade(uuid, text, uuid) to service_role;
grant execute on function public.registrar_repasse_grande_loja(uuid[], uuid, uuid, date, text, uuid) to service_role;
grant execute on function public.cancelar_repasse_grande_loja(uuid, text, uuid) to service_role;
