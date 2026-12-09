'use server'

import { revalidatePath } from 'next/cache'
import { requireTesoureiro, AuthorizationError } from '@/lib/auth/require-role'
import { createSupabaseServiceRoleClient } from '@/lib/supabase/service'
import { registrarAuditoria } from '@/lib/audit'
import { recalcularSituacaoMembro } from '@/lib/mensalidades/recalcular-situacao'
import { uploadAnexosDoFormulario } from '@/lib/anexos/upload'

type ActionState = { error: string } | { success: string } | undefined

function mensagemAutorizacao(err: unknown): string {
  return err instanceof AuthorizationError ? err.message : 'Não autorizado.'
}

/**
 * Registra o pagamento numa única transação no banco
 * (`registrar_pagamento_mensalidade`, migration 35): pagamento, vínculos,
 * competências, item de Grande Loja e entrada no financeiro são gravados
 * juntos, ou nada é gravado. O banco também valida competência, membro e
 * saldo, com as competências travadas contra pagamentos simultâneos.
 */
export async function registrarPagamento(
  _prevState: ActionState,
  formData: FormData
): Promise<ActionState> {
  let usuario
  try {
    usuario = await requireTesoureiro()
  } catch (err) {
    return { error: mensagemAutorizacao(err) }
  }

  const membroId = String(formData.get('membroId') ?? '')
  const dataPagamento = String(formData.get('dataPagamento') ?? '')
  const contaId = String(formData.get('contaId') ?? '')
  const formaPagamentoId = String(formData.get('formaPagamentoId') ?? '')
  const observacao = String(formData.get('observacao') ?? '')

  if (!membroId || !dataPagamento || !contaId || !formaPagamentoId) {
    return { error: 'Preencha membro, data, conta e forma de pagamento.' }
  }

  const alocacoes = formData
    .getAll('mensalidadeId')
    .map(String)
    .filter((id) => formData.get(`selecionada_${id}`) === 'on')
    .map((id) => ({ mensalidade_id: id, valor: Number(formData.get(`valorAplicado_${id}`)) }))

  if (alocacoes.length === 0) {
    return { error: 'Selecione ao menos uma competência.' }
  }
  if (alocacoes.some((a) => !Number.isFinite(a.valor) || a.valor <= 0)) {
    return { error: 'Informe um valor válido para cada competência selecionada.' }
  }

  const supabaseAdmin = createSupabaseServiceRoleClient()

  const { data: pagamentoId, error } = await supabaseAdmin.rpc('registrar_pagamento_mensalidade', {
    p_membro_id: membroId,
    p_data_pagamento: dataPagamento,
    p_conta_id: contaId,
    p_forma_pagamento_id: formaPagamentoId,
    p_usuario_id: usuario.id,
    p_observacao: observacao,
    p_alocacoes: alocacoes,
  })

  if (error || !pagamentoId) {
    return { error: `Pagamento não registrado: ${error?.message ?? 'erro desconhecido'}` }
  }

  await recalcularSituacaoMembro(supabaseAdmin, membroId)

  try {
    await registrarAuditoria({
      usuarioId: usuario.id,
      modulo: 'mensalidades',
      acao: 'PAGAMENTO',
      registroTabela: 'pagamentos',
      registroId: pagamentoId,
      dadosNovos: { membroId, alocacoes },
      descricao: `Pagamento de ${alocacoes.length} competência(s) do membro ${membroId}`,
    })
  } catch (auditError) {
    console.error('Falha ao registrar auditoria (pagamento registrado com sucesso):', auditError)
  }

  // Anexos são um dado auxiliar do comprovante — falha no upload não desfaz
  // um pagamento já registrado e confirmado com sucesso, só vira aviso.
  const { erros: errosAnexos } = await uploadAnexosDoFormulario(supabaseAdmin, formData, 'anexos', {
    entidadeTipo: 'PAGAMENTO',
    entidadeId: pagamentoId,
    enviadoPor: usuario.id,
  })

  revalidatePath('/mensalidades')
  revalidatePath('/mensalidades/pagamento')
  revalidatePath(`/membros/${membroId}`)
  revalidatePath('/grande-loja')
  revalidatePath('/financeiro')

  if (errosAnexos.length > 0) {
    return { success: `Pagamento registrado com sucesso. Falha ao anexar arquivo(s): ${errosAnexos.join(' ')}` }
  }
  return { success: 'Pagamento registrado com sucesso.' }
}

/**
 * Cancela o pagamento numa única transação no banco
 * (`cancelar_pagamento_mensalidade`, migration 35): competências revertidas,
 * item de Grande Loja e entrada no financeiro cancelados juntos, ou nada
 * muda. Período fechado é recusado pelo próprio banco.
 */
export async function cancelarPagamento(pagamentoId: string, motivo: string): Promise<{ error?: string }> {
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

  const { data, error } = await supabaseAdmin.rpc('cancelar_pagamento_mensalidade', {
    p_pagamento_id: pagamentoId,
    p_motivo: motivo.trim(),
    p_usuario_id: usuario.id,
  })

  if (error || !data) {
    return { error: error?.message ?? 'Falha ao cancelar o pagamento.' }
  }

  const resultado = data as { membro_id: string; mensalidades: Record<string, { valor_pago: number; status: string }> }

  await recalcularSituacaoMembro(supabaseAdmin, resultado.membro_id)

  try {
    await registrarAuditoria({
      usuarioId: usuario.id,
      modulo: 'mensalidades',
      acao: 'CANCELAMENTO_PAGAMENTO',
      registroTabela: 'pagamentos',
      registroId: pagamentoId,
      dadosAnteriores: { mensalidades: resultado.mensalidades },
      dadosNovos: { motivo: motivo.trim() },
      descricao: `Cancelamento do pagamento ${pagamentoId}`,
    })
  } catch (auditError) {
    console.error('Falha ao registrar auditoria (pagamento cancelado com sucesso):', auditError)
  }

  revalidatePath('/mensalidades')
  revalidatePath('/mensalidades/pagamento')
  revalidatePath(`/membros/${resultado.membro_id}`)
  revalidatePath('/grande-loja')
  revalidatePath('/financeiro')
  return {}
}
