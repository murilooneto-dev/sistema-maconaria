'use server'

import { revalidatePath } from 'next/cache'
import { requireTesoureiro, AuthorizationError } from '@/lib/auth/require-role'
import { createSupabaseServiceRoleClient } from '@/lib/supabase/service'
import { registrarAuditoria } from '@/lib/audit'
import { validarSelecaoRepasse, MOTIVO_JA_REPASSADO } from '@/lib/domain/grande-loja'
import { formatarMoedaBR } from '@/lib/format'
import { competenciaAtual } from '@/lib/datas'
import { competenciaFutura } from '@/lib/domain/competencias'

type ActionState = { error: string } | { success: string } | undefined

function mensagemAutorizacao(err: unknown): string {
  return err instanceof AuthorizationError ? err.message : 'Não autorizado.'
}

const ERRO_ITEM_FUTURO =
  'Há competência paga adiantada entre os itens selecionados. O valor dela só pode ser repassado quando o mês chegar. Atualize a página e tente novamente.'

/**
 * Competência paga adiantada só entra no repasse quando o mês dela chegar
 * (decisão do usuário, 2026-12-09). A tela já separa esses itens; esta
 * checagem garante a regra no servidor. Em caso de erro na leitura, trata
 * como bloqueado.
 */
async function algumItemFuturo(
  supabaseAdmin: ReturnType<typeof createSupabaseServiceRoleClient>,
  itemIds: string[]
): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('repasses_grande_loja_itens')
    .select('id, mensalidades(ano, mes)')
    .in('id', itemIds)

  if (error || !data) {
    return true
  }

  const atual = competenciaAtual()
  return data.some((item) => {
    const m = Array.isArray(item.mensalidades) ? item.mensalidades[0] : item.mensalidades
    return !m || competenciaFutura(m, atual)
  })
}

export async function marcarComoEnviado(_prevState: ActionState, formData: FormData): Promise<ActionState> {
  let usuario
  try {
    usuario = await requireTesoureiro()
  } catch (err) {
    return { error: mensagemAutorizacao(err) }
  }

  const itemIds = formData.getAll('itemId').map(String)
  const contaId = String(formData.get('contaId') ?? '')
  const formaPagamentoId = String(formData.get('formaPagamentoId') ?? '')
  const dataEnvio = String(formData.get('dataEnvio') ?? '')
  const observacao = String(formData.get('observacao') ?? '').trim() || null

  const validacao = validarSelecaoRepasse({ itemIds, contaId, dataEnvio })
  if (!validacao.valido) {
    return { error: validacao.erro }
  }
  if (!formaPagamentoId) {
    return { error: 'Selecione a forma de pagamento.' }
  }

  const supabaseAdmin = createSupabaseServiceRoleClient()

  // Uma única transação no banco (`registrar_repasse_grande_loja`, migration
  // 35): confere que os itens ainda estão PENDENTES e não são de competência
  // paga adiantada, cria o repasse, vincula os itens e lança a saída no
  // financeiro — tudo ou nada, com os itens travados contra envio duplo.
  const { data, error } = await supabaseAdmin.rpc('registrar_repasse_grande_loja', {
    p_item_ids: itemIds,
    p_conta_id: contaId,
    p_forma_pagamento_id: formaPagamentoId,
    p_data_envio: dataEnvio,
    p_observacao: observacao,
    p_usuario_id: usuario.id,
  })

  if (error || !data) {
    return { error: `Repasse não registrado: ${error?.message ?? 'erro desconhecido'}` }
  }

  const repasse = data as { repasse_id: string; valor_total: number; itens: number }

  try {
    await registrarAuditoria({
      usuarioId: usuario.id,
      modulo: 'grande-loja',
      acao: 'REPASSE_ENVIADO',
      registroTabela: 'repasses_grande_loja',
      registroId: repasse.repasse_id,
      dadosNovos: { itens: repasse.itens, valorTotal: repasse.valor_total, contaId, dataEnvio },
      descricao: `Repasse de ${repasse.itens} item(ns) à Grande Loja, valor ${formatarMoedaBR(Number(repasse.valor_total))}`,
    })
  } catch (auditError) {
    console.error('Falha ao registrar auditoria (repasse registrado com sucesso):', auditError)
  }

  revalidatePath('/grande-loja')
  revalidatePath('/financeiro')
  revalidatePath('/financeiro/movimentacoes')
  return { success: 'Repasse registrado com sucesso.' }
}

/**
 * Marca itens PENDENTES (sem repasse) como já repassados à Grande Loja fora
 * do sistema — ex: competência quitada antes do controle atual existir.
 * Tira o item do cálculo de repasse atual e de qualquer futuro, sem gerar
 * um repasse de fato (não há movimentação financeira envolvida). Reversível
 * via `reverterItemJaRepassado`.
 */
export async function marcarItensComoJaRepassados(itemIds: string[]): Promise<{ error?: string }> {
  let usuario
  try {
    usuario = await requireTesoureiro()
  } catch (err) {
    return { error: mensagemAutorizacao(err) }
  }

  if (itemIds.length === 0) {
    return { error: 'Selecione ao menos um mês.' }
  }

  const supabaseAdmin = createSupabaseServiceRoleClient()

  if (await algumItemFuturo(supabaseAdmin, itemIds)) {
    return { error: ERRO_ITEM_FUTURO }
  }

  const { data: atualizados, error } = await supabaseAdmin
    .from('repasses_grande_loja_itens')
    .update({
      status: 'CANCELADO',
      cancelado_por: usuario.id,
      cancelado_em: new Date().toISOString(),
      motivo_cancelamento: MOTIVO_JA_REPASSADO,
    })
    .in('id', itemIds)
    .eq('status', 'PENDENTE')
    .is('repasse_id', null)
    .select('id')

  if (error) {
    return { error: `Falha ao marcar itens como já repassados: ${error.message}` }
  }

  if (!atualizados || atualizados.length !== itemIds.length) {
    return {
      error: 'Um ou mais itens selecionados não estão mais disponíveis (podem já ter sido enviados ou marcados). Atualize a página e tente novamente.',
    }
  }

  try {
    await registrarAuditoria({
      usuarioId: usuario.id,
      modulo: 'grande-loja',
      acao: 'MARCACAO_MANUAL_JA_REPASSADO',
      registroTabela: 'repasses_grande_loja_itens',
      dadosNovos: { itens: atualizados.map((i) => i.id) },
      descricao: `${atualizados.length} item(ns) marcado(s) manualmente como já repassados anteriormente`,
    })
  } catch (auditError) {
    console.error('Falha ao registrar auditoria (itens marcados com sucesso):', auditError)
  }

  revalidatePath('/grande-loja')
  return {}
}

/** Reverte um item marcado manualmente como já repassado, devolvendo-o para PENDENTE (reentra no cálculo). */
export async function reverterItemJaRepassado(itemId: string): Promise<{ error?: string }> {
  let usuario
  try {
    usuario = await requireTesoureiro()
  } catch (err) {
    return { error: mensagemAutorizacao(err) }
  }

  const supabaseAdmin = createSupabaseServiceRoleClient()

  const { data: item, error: itemError } = await supabaseAdmin
    .from('repasses_grande_loja_itens')
    .select('id, mensalidade_id, mensalidades(valor_grande_loja)')
    .eq('id', itemId)
    .eq('status', 'CANCELADO')
    .eq('motivo_cancelamento', MOTIVO_JA_REPASSADO)
    .is('repasse_id', null)
    .maybeSingle()

  if (itemError || !item) {
    return { error: 'Item não encontrado ou não foi marcado manualmente como já repassado.' }
  }

  const mensalidade = Array.isArray(item.mensalidades) ? item.mensalidades[0] : item.mensalidades

  const { error } = await supabaseAdmin
    .from('repasses_grande_loja_itens')
    .update({
      status: 'PENDENTE',
      valor: mensalidade?.valor_grande_loja,
      cancelado_por: null,
      cancelado_em: null,
      motivo_cancelamento: null,
    })
    .eq('id', itemId)

  if (error) {
    return { error: `Falha ao reverter item: ${error.message}` }
  }

  try {
    await registrarAuditoria({
      usuarioId: usuario.id,
      modulo: 'grande-loja',
      acao: 'REVERSAO_MARCACAO_JA_REPASSADO',
      registroTabela: 'repasses_grande_loja_itens',
      registroId: itemId,
      descricao: 'Reversão de marcação manual de "já repassado" — item volta a compor o cálculo de repasse',
    })
  } catch (auditError) {
    console.error('Falha ao registrar auditoria (item revertido com sucesso):', auditError)
  }

  revalidatePath('/grande-loja')
  return {}
}

export async function cancelarRepasse(repasseId: string, motivo: string): Promise<{ error?: string }> {
  let usuario
  try {
    usuario = await requireTesoureiro()
  } catch (err) {
    return { error: mensagemAutorizacao(err) }
  }

  if (motivo.trim().length === 0) {
    return { error: 'Informe o motivo do cancelamento.' }
  }

  const supabaseAdmin = createSupabaseServiceRoleClient()

  // Uma única transação no banco (`cancelar_repasse_grande_loja`, migration
  // 35): recusa período fechado, cancela o repasse, devolve os itens a
  // PENDENTE e cancela a saída no financeiro — tudo ou nada.
  const { error } = await supabaseAdmin.rpc('cancelar_repasse_grande_loja', {
    p_repasse_id: repasseId,
    p_motivo: motivo.trim(),
    p_usuario_id: usuario.id,
  })

  if (error) {
    return { error: error.message }
  }

  try {
    await registrarAuditoria({
      usuarioId: usuario.id,
      modulo: 'grande-loja',
      acao: 'CANCELAMENTO_REPASSE',
      registroTabela: 'repasses_grande_loja',
      registroId: repasseId,
      dadosNovos: { motivo: motivo.trim() },
      descricao: `Cancelamento do repasse ${repasseId} — itens voltam a ficar PENDENTES`,
    })
  } catch (auditError) {
    console.error('Falha ao registrar auditoria (repasse cancelado com sucesso):', auditError)
  }

  revalidatePath('/grande-loja')
  revalidatePath('/financeiro')
  revalidatePath('/financeiro/movimentacoes')
  return {}
}
