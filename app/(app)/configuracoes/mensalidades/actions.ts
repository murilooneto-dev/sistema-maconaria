'use server'

import { revalidatePath } from 'next/cache'
import { requireAdmin, AuthorizationError } from '@/lib/auth/require-role'
import { createSupabaseServiceRoleClient } from '@/lib/supabase/service'
import { registrarAuditoria } from '@/lib/audit'
import { validarConfigMensalidade } from '@/lib/domain/configuracoes'
import { aplicarConfigNasPendentes } from '@/lib/mensalidades/aplicar-config-pendentes'

type ActionState = { error: string } | { success: string } | undefined

function mensagemAutorizacao(err: unknown): string {
  return err instanceof AuthorizationError ? err.message : 'Não autorizado.'
}

export async function salvarConfigMensalidade(
  _prevState: ActionState,
  formData: FormData
): Promise<ActionState> {
  let admin
  try {
    admin = await requireAdmin()
  } catch (err) {
    return { error: mensagemAutorizacao(err) }
  }

  const tipo = String(formData.get('tipo') ?? '')
  const valorMensalidade = Number(formData.get('valorMensalidade'))
  const valorGrandeLoja = Number(formData.get('valorGrandeLoja'))

  const validacao = validarConfigMensalidade({ tipo, valorMensalidade, valorGrandeLoja })
  if (!validacao.valido) {
    return { error: validacao.erro }
  }

  const supabaseAdmin = createSupabaseServiceRoleClient()

  const { data: criada, error } = await supabaseAdmin
    .from('config_mensalidade')
    .insert({
      tipo,
      valor_mensalidade: valorMensalidade,
      valor_grande_loja: valorGrandeLoja,
      criado_por: admin.id,
    })
    .select('id, valor_mensalidade, valor_grande_loja, valor_loja')
    .single()

  if (error || !criada) {
    return { error: `Falha ao salvar configuração: ${error?.message ?? 'erro desconhecido'}` }
  }

  // Competências PENDENTES sem pagamento, do mês atual em diante, passam ao
  // novo valor (decisão do usuário, 2026-12-09). A configuração já foi
  // gravada: se esta etapa falhar, avisa em vez de desfazer.
  let competenciasAtualizadas = 0
  let erroAtualizacao: string | null = null
  try {
    competenciasAtualizadas = await aplicarConfigNasPendentes(supabaseAdmin, tipo as 'NORMAL' | 'REMIDO', {
      valor_mensalidade: Number(criada.valor_mensalidade),
      valor_grande_loja: Number(criada.valor_grande_loja),
      valor_loja: Number(criada.valor_loja),
    })
  } catch (err) {
    erroAtualizacao = err instanceof Error ? err.message : 'erro desconhecido'
  }

  try {
    await registrarAuditoria({
      usuarioId: admin.id,
      modulo: 'configuracoes',
      acao: 'NOVA_CONFIG_MENSALIDADE',
      registroTabela: 'config_mensalidade',
      registroId: criada.id,
      dadosNovos: { tipo, valorMensalidade, valorGrandeLoja, competenciasAtualizadas, erroAtualizacao },
      descricao: erroAtualizacao
        ? `Nova configuração de mensalidade (${tipo}); falha ao atualizar as competências pendentes: ${erroAtualizacao}`
        : `Nova configuração de mensalidade (${tipo}); ${competenciasAtualizadas} competência(s) pendente(s) sem pagamento passaram ao novo valor`,
    })
  } catch (auditError) {
    console.error(
      'Falha ao registrar auditoria (config de mensalidade salva com sucesso):',
      auditError
    )
  }

  revalidatePath('/configuracoes/mensalidades')
  revalidatePath('/mensalidades')

  if (erroAtualizacao) {
    return {
      error: `A configuração foi salva, mas as competências pendentes não foram atualizadas (${erroAtualizacao}). Salve a configuração de novo para tentar outra vez.`,
    }
  }
  return {
    success: `Nova configuração salva. ${competenciasAtualizadas} competência(s) pendente(s) sem pagamento, do mês atual em diante, passaram ao novo valor.`,
  }
}
