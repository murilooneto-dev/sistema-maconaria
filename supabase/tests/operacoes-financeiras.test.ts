import { beforeAll, describe, expect, it } from 'vitest'
import type { PGlite } from '@electric-sql/pglite'
import { criarBanco } from './banco'

/**
 * Testes das funções da migration 35 (operações financeiras atômicas),
 * rodando num Postgres em memória com todas as migrations aplicadas.
 */

let db: PGlite
let usuarioId: string
let contaId: string
let formaId: string
let seq = 0

async function um<T>(sql: string, params: unknown[] = []): Promise<T> {
  const r = await db.query<T>(sql, params)
  return r.rows[0]
}

async function contar(tabela: string, where = 'true', params: unknown[] = []): Promise<number> {
  const r = await um<{ n: number }>(`select count(*)::int as n from ${tabela} where ${where}`, params)
  return r.n
}

async function novoMembro(): Promise<string> {
  seq += 1
  const r = await um<{ id: string }>(
    `insert into public.membros (nome, matricula) values ($1, $2) returning id`,
    [`Membro ${seq}`, `M${seq}`]
  )
  return r.id
}

async function novaMensalidade(
  membroId: string,
  ano: number,
  mes: number,
  opcoes: { devido?: number; gl?: number; status?: string } = {}
): Promise<string> {
  const devido = opcoes.devido ?? 150
  const gl = opcoes.gl ?? 40
  const r = await um<{ id: string }>(
    `insert into public.mensalidades (membro_id, ano, mes, valor_devido, valor_grande_loja, valor_loja, status)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [membroId, ano, mes, devido, gl, devido - gl, opcoes.status ?? 'PENDENTE']
  )
  return r.id
}

async function pagar(membroId: string, alocacoes: { id: string; valor: number }[], data = '2026-08-10'): Promise<string> {
  const r = await um<{ id: string }>(
    `select public.registrar_pagamento_mensalidade($1, $2, $3, $4, $5, $6, $7::jsonb) as id`,
    [
      membroId,
      data,
      contaId,
      formaId,
      usuarioId,
      'obs',
      JSON.stringify(alocacoes.map((a) => ({ mensalidade_id: a.id, valor: a.valor }))),
    ]
  )
  return r.id
}

async function cancelar(pagamentoId: string, motivo = 'Lançado errado') {
  return um<{ r: { membro_id: string; mensalidades: Record<string, { valor_pago: number; status: string }> } }>(
    `select public.cancelar_pagamento_mensalidade($1, $2, $3) as r`,
    [pagamentoId, motivo, usuarioId]
  )
}

async function mensalidade(id: string) {
  return um<{ valor_pago: string; saldo: string; status: string; data_quitacao: Date | null }>(
    `select valor_pago, saldo, status, data_quitacao from public.mensalidades where id = $1`,
    [id]
  )
}

async function itemGL(mensalidadeId: string) {
  return um<{ id: string; status: string; valor: string; repasse_id: string | null; motivo_cancelamento: string | null } | undefined>(
    `select id, status, valor, repasse_id, motivo_cancelamento from public.repasses_grande_loja_itens where mensalidade_id = $1`,
    [mensalidadeId]
  )
}

async function fecharMes(ano: number, mes: number) {
  await db.query(
    `insert into public.fechamentos_mensais
       (ano, mes, saldo_inicial, total_entradas, total_saidas, total_transferencias, saldo_final, status, fechado_por, fechado_em)
     values ($1, $2, 0, 0, 0, 0, 0, 'FECHADO', $3, now())`,
    [ano, mes, usuarioId]
  )
}

async function reabrirMes(ano: number, mes: number) {
  await db.query(`delete from public.fechamentos_mensais where ano = $1 and mes = $2`, [ano, mes])
}

beforeAll(async () => {
  db = await criarBanco()
  usuarioId = '11111111-1111-1111-1111-111111111111'
  await db.query(`insert into auth.users (id) values ($1)`, [usuarioId])
  await db.query(
    `insert into public.profiles (id, username, nome, role) values ($1, 'tesoureiro', 'Tesoureiro', 'TESOUREIRO')`,
    [usuarioId]
  )
  contaId = (await um<{ id: string }>(
    `insert into public.contas (nome, saldo_inicial, data_saldo_inicial) values ('Caixa', 0, '2026-01-01') returning id`
  )).id
  formaId = (await um<{ id: string }>(`insert into public.formas_pagamento (nome) values ('PIX') returning id`)).id
}, 60000)

describe('registrar_pagamento_mensalidade', () => {
  it('pagamento atrasado quita várias competências, cada uma com seu valor de Grande Loja', async () => {
    const membro = await novoMembro()
    const abr = await novaMensalidade(membro, 2026, 4)
    const mai = await novaMensalidade(membro, 2026, 5)
    const jun = await novaMensalidade(membro, 2026, 6)

    const pagamentoId = await pagar(membro, [
      { id: abr, valor: 150 },
      { id: mai, valor: 150 },
      { id: jun, valor: 150 },
    ])

    for (const id of [abr, mai, jun]) {
      const m = await mensalidade(id)
      expect(m.status).toBe('QUITADA')
      expect(Number(m.valor_pago)).toBe(150)
      expect(m.data_quitacao?.toISOString()).toBe('2026-08-10T03:00:00.000Z')
      const item = await itemGL(id)
      expect(item?.status).toBe('PENDENTE')
      expect(Number(item?.valor)).toBe(40)
    }

    const pag = await um<{ valor_total: string; status: string }>(
      `select valor_total, status from public.pagamentos where id = $1`,
      [pagamentoId]
    )
    expect(Number(pag.valor_total)).toBe(450)
    expect(pag.status).toBe('ATIVO')

    const mov = await um<{ tipo: string; valor: string; data: Date; origem: string; status: string }>(
      `select tipo, valor, data, origem, status from public.movimentacoes where pagamento_id = $1`,
      [pagamentoId]
    )
    expect(mov.tipo).toBe('ENTRADA')
    expect(Number(mov.valor)).toBe(450)
    expect(mov.origem).toBe('MENSALIDADE')
    expect(mov.status).toBe('ATIVO')
    expect(await contar('public.pagamento_mensalidades', 'pagamento_id = $1', [pagamentoId])).toBe(3)
  })

  it('pagamento parcial deixa PARCIAL, com saldo, e não gera item de Grande Loja', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2026, 3)

    await pagar(membro, [{ id, valor: 100 }])

    const m = await mensalidade(id)
    expect(m.status).toBe('PARCIAL')
    expect(Number(m.saldo)).toBe(50)
    expect(m.data_quitacao).toBeNull()
    expect(await itemGL(id)).toBeUndefined()
  })

  it('complemento de parcial quita e gera o item de Grande Loja', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2026, 3)

    await pagar(membro, [{ id, valor: 100 }])
    await pagar(membro, [{ id, valor: 50 }], '2026-09-01')

    const m = await mensalidade(id)
    expect(m.status).toBe('QUITADA')
    expect(m.data_quitacao?.toISOString()).toBe('2026-09-01T03:00:00.000Z')
    expect((await itemGL(id))?.status).toBe('PENDENTE')
  })

  it('soma centavos sem erro de arredondamento', async () => {
    const membro = await novoMembro()
    const a = await novaMensalidade(membro, 2026, 1, { devido: 0.3, gl: 0.1 })
    const b = await novaMensalidade(membro, 2026, 2, { devido: 0.3, gl: 0.1 })

    const pagamentoId = await pagar(membro, [
      { id: a, valor: 0.1 },
      { id: b, valor: 0.2 },
    ])

    const pag = await um<{ valor_total: string }>(`select valor_total from public.pagamentos where id = $1`, [pagamentoId])
    expect(pag.valor_total).toBe('0.30')
  })

  it('recusa valor acima do saldo e não grava nada', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2026, 2)
    const antes = await contar('public.pagamentos')

    await expect(pagar(membro, [{ id, valor: 150.01 }])).rejects.toThrow(/maior que o saldo/)

    expect(await contar('public.pagamentos')).toBe(antes)
    expect((await mensalidade(id)).status).toBe('PENDENTE')
  })

  it('soma ids repetidos antes de validar o saldo', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2026, 2)

    await expect(
      pagar(membro, [
        { id, valor: 80 },
        { id, valor: 80 },
      ])
    ).rejects.toThrow(/maior que o saldo/)
  })

  it('recusa competência de outro membro', async () => {
    const membro = await novoMembro()
    const outro = await novoMembro()
    const doOutro = await novaMensalidade(outro, 2026, 2)

    await expect(pagar(membro, [{ id: doOutro, valor: 150 }])).rejects.toThrow(/não encontrada/)
    expect((await mensalidade(doOutro)).status).toBe('PENDENTE')
  })

  it('recusa competência cancelada ou já quitada', async () => {
    const membro = await novoMembro()
    const cancelada = await novaMensalidade(membro, 2026, 2, { status: 'CANCELADA' })
    const quitada = await novaMensalidade(membro, 2026, 3)
    await pagar(membro, [{ id: quitada, valor: 150 }])

    await expect(pagar(membro, [{ id: cancelada, valor: 150 }])).rejects.toThrow(/não está em aberto/)
    await expect(pagar(membro, [{ id: quitada, valor: 1 }])).rejects.toThrow(/não está em aberto/)
  })

  it('recusa valor zero, negativo ou inválido', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2026, 2)

    await expect(pagar(membro, [{ id, valor: 0 }])).rejects.toThrow(/valor válido/)
    await expect(pagar(membro, [{ id, valor: -10 }])).rejects.toThrow(/valor válido/)
    await expect(pagar(membro, [])).rejects.toThrow(/ao menos uma/)
  })

  it('competência com Grande Loja zero quita sem criar item', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2026, 2, { devido: 50, gl: 0 })

    await pagar(membro, [{ id, valor: 50 }])

    expect((await mensalidade(id)).status).toBe('QUITADA')
    expect(await itemGL(id)).toBeUndefined()
  })

  it('falha no último passo desfaz tudo (competências, pagamento, Grande Loja)', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2026, 2)
    const antes = await contar('public.pagamentos')

    await db.exec(`
      create function public.teste_falha_mov() returns trigger language plpgsql as $$
      begin raise exception 'falha simulada'; end; $$;
      create trigger teste_falha_mov before insert on public.movimentacoes
        for each row execute function public.teste_falha_mov();
    `)
    try {
      await expect(pagar(membro, [{ id, valor: 150 }])).rejects.toThrow(/falha simulada/)
    } finally {
      await db.exec(`drop trigger teste_falha_mov on public.movimentacoes; drop function public.teste_falha_mov();`)
    }

    expect(await contar('public.pagamentos')).toBe(antes)
    const m = await mensalidade(id)
    expect(m.status).toBe('PENDENTE')
    expect(Number(m.valor_pago)).toBe(0)
    expect(await itemGL(id)).toBeUndefined()
  })
})

describe('cancelar_pagamento_mensalidade', () => {
  it('reverte competências, cancela item de Grande Loja e a entrada no financeiro', async () => {
    const membro = await novoMembro()
    const a = await novaMensalidade(membro, 2026, 4)
    const b = await novaMensalidade(membro, 2026, 5)
    const pagamentoId = await pagar(membro, [
      { id: a, valor: 150 },
      { id: b, valor: 70 },
    ])

    const { r } = await cancelar(pagamentoId)

    expect(r.membro_id).toBe(membro)
    expect(r.mensalidades[a]).toEqual({ valor_pago: 150, status: 'QUITADA' })
    expect(r.mensalidades[b]).toEqual({ valor_pago: 70, status: 'PARCIAL' })

    for (const id of [a, b]) {
      const m = await mensalidade(id)
      expect(m.status).toBe('PENDENTE')
      expect(Number(m.valor_pago)).toBe(0)
      expect(m.data_quitacao).toBeNull()
    }
    const item = await itemGL(a)
    expect(item?.status).toBe('CANCELADO')
    expect(item?.motivo_cancelamento).toBe('Pagamento da competência revertido/cancelado')

    const pag = await um<{ status: string; motivo_cancelamento: string; cancelado_por: string }>(
      `select status, motivo_cancelamento, cancelado_por from public.pagamentos where id = $1`,
      [pagamentoId]
    )
    expect(pag).toEqual({ status: 'CANCELADO', motivo_cancelamento: 'Lançado errado', cancelado_por: usuarioId })
    expect(await contar('public.movimentacoes', `pagamento_id = $1 and status = 'ATIVO'`, [pagamentoId])).toBe(0)
  })

  it('cancelar só um de dois pagamentos da mesma competência volta para PARCIAL', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2026, 6)
    await pagar(membro, [{ id, valor: 100 }])
    const segundo = await pagar(membro, [{ id, valor: 50 }])

    await cancelar(segundo)

    const m = await mensalidade(id)
    expect(m.status).toBe('PARCIAL')
    expect(Number(m.valor_pago)).toBe(100)
    expect((await itemGL(id))?.status).toBe('CANCELADO')
  })

  it('pagar de novo depois de cancelar reativa o item de Grande Loja', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2026, 7)
    const primeiro = await pagar(membro, [{ id, valor: 150 }])
    const itemAntes = await itemGL(id)
    await cancelar(primeiro)

    await pagar(membro, [{ id, valor: 150 }])

    const item = await itemGL(id)
    expect(item?.id).toBe(itemAntes?.id)
    expect(item?.status).toBe('PENDENTE')
    expect(item?.motivo_cancelamento).toBeNull()
  })

  it('item já enviado à Grande Loja não é mexido no cancelamento', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2025, 7)
    const pagamentoId = await pagar(membro, [{ id, valor: 150 }])
    const item = await itemGL(id)
    await db.query(`select public.registrar_repasse_grande_loja($1, $2, $3, '2026-08-20', null, $4)`, [
      [item?.id],
      contaId,
      formaId,
      usuarioId,
    ])

    await cancelar(pagamentoId)

    expect((await itemGL(id))?.status).toBe('ENVIADO')
  })

  it('recusa cancelar duas vezes', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2026, 8)
    const pagamentoId = await pagar(membro, [{ id, valor: 150 }])
    await cancelar(pagamentoId)

    await expect(cancelar(pagamentoId)).rejects.toThrow(/já está cancelado/)
  })

  it('exige motivo', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2026, 8)
    const pagamentoId = await pagar(membro, [{ id, valor: 150 }])

    await expect(cancelar(pagamentoId, '   ')).rejects.toThrow(/motivo/)
  })

  it('recusa em período fechado e não altera nada', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2026, 9)
    const pagamentoId = await pagar(membro, [{ id, valor: 150 }], '2026-03-15')
    await fecharMes(2026, 3)
    try {
      await expect(cancelar(pagamentoId)).rejects.toThrow(/período deste pagamento já está fechado/)
    } finally {
      await reabrirMes(2026, 3)
    }

    expect((await mensalidade(id)).status).toBe('QUITADA')
    expect(await contar('public.pagamentos', `id = $1 and status = 'ATIVO'`, [pagamentoId])).toBe(1)
  })

  it('falha ao cancelar a entrada desfaz o cancelamento inteiro', async () => {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, 2026, 10)
    const pagamentoId = await pagar(membro, [{ id, valor: 150 }])

    await db.exec(`
      create function public.teste_falha_mov() returns trigger language plpgsql as $$
      begin raise exception 'falha simulada'; end; $$;
      create trigger teste_falha_mov before update on public.movimentacoes
        for each row execute function public.teste_falha_mov();
    `)
    try {
      await expect(cancelar(pagamentoId)).rejects.toThrow(/falha simulada/)
    } finally {
      await db.exec(`drop trigger teste_falha_mov on public.movimentacoes; drop function public.teste_falha_mov();`)
    }

    expect(await contar('public.pagamentos', `id = $1 and status = 'ATIVO'`, [pagamentoId])).toBe(1)
    expect((await mensalidade(id)).status).toBe('QUITADA')
    expect((await itemGL(id))?.status).toBe('PENDENTE')
  })
})

describe('repasse à Grande Loja', () => {
  async function itemQuitado(ano: number, mes: number): Promise<string> {
    const membro = await novoMembro()
    const id = await novaMensalidade(membro, ano, mes)
    await pagar(membro, [{ id, valor: 150 }])
    return (await itemGL(id))!.id
  }

  async function registrarRepasse(itemIds: string[], data = '2026-08-20') {
    return um<{ r: { repasse_id: string; valor_total: number; itens: number } }>(
      `select public.registrar_repasse_grande_loja($1, $2, $3, $4, 'obs', $5) as r`,
      [itemIds, contaId, formaId, data, usuarioId]
    )
  }

  it('envia os itens e cria a saída no financeiro', async () => {
    const i1 = await itemQuitado(2025, 1)
    const i2 = await itemQuitado(2025, 2)

    const { r } = await registrarRepasse([i1, i2])

    expect(r.itens).toBe(2)
    expect(Number(r.valor_total)).toBe(80)
    expect(await contar('public.repasses_grande_loja_itens', `repasse_id = $1 and status = 'ENVIADO'`, [r.repasse_id])).toBe(2)
    const mov = await um<{ tipo: string; valor: string }>(
      `select tipo, valor from public.movimentacoes where repasse_grande_loja_id = $1`,
      [r.repasse_id]
    )
    expect(mov.tipo).toBe('SAIDA')
    expect(Number(mov.valor)).toBe(80)
  })

  it('recusa item de competência paga adiantada', async () => {
    const futuro = await itemQuitado(2099, 1)
    const antes = await contar('public.repasses_grande_loja')

    await expect(registrarRepasse([futuro])).rejects.toThrow(/paga adiantada/)
    expect(await contar('public.repasses_grande_loja')).toBe(antes)
  })

  it('recusa item já enviado', async () => {
    const item = await itemQuitado(2025, 3)
    await registrarRepasse([item])

    await expect(registrarRepasse([item])).rejects.toThrow(/não estão mais disponíveis/)
  })

  it('cancelar devolve os itens a pendente e cancela a saída', async () => {
    const item = await itemQuitado(2025, 4)
    const { r } = await registrarRepasse([item])

    await db.query(`select public.cancelar_repasse_grande_loja($1, 'Enviado errado', $2)`, [r.repasse_id, usuarioId])

    const it = await um<{ status: string; repasse_id: string | null }>(
      `select status, repasse_id from public.repasses_grande_loja_itens where id = $1`,
      [item]
    )
    expect(it).toEqual({ status: 'PENDENTE', repasse_id: null })
    expect(await contar('public.movimentacoes', `repasse_grande_loja_id = $1 and status = 'ATIVO'`, [r.repasse_id])).toBe(0)
    await expect(
      db.query(`select public.cancelar_repasse_grande_loja($1, 'De novo', $2)`, [r.repasse_id, usuarioId])
    ).rejects.toThrow(/já foi cancelado/)
  })

  it('cancelar repasse em período fechado é recusado', async () => {
    const item = await itemQuitado(2025, 5)
    const { r } = await registrarRepasse([item], '2026-02-10')
    await fecharMes(2026, 2)
    try {
      await expect(
        db.query(`select public.cancelar_repasse_grande_loja($1, 'Motivo', $2)`, [r.repasse_id, usuarioId])
      ).rejects.toThrow(/período deste repasse já está fechado/)
    } finally {
      await reabrirMes(2026, 2)
    }
  })
})

describe('competencia_futura', () => {
  it('compara com o mês corrente', async () => {
    const r = await um<{ passado: boolean; futuro: boolean }>(
      `select public.competencia_futura(2000, 1) as passado, public.competencia_futura(2100, 12) as futuro`
    )
    expect(r).toEqual({ passado: false, futuro: true })
  })
})
