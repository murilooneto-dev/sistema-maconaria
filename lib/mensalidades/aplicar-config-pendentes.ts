import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { competenciaAtual } from '@/lib/datas'
import { buscarTodos } from '@/lib/supabase/buscar-todos'

export type ValoresConfig = {
  valor_mensalidade: number
  valor_grande_loja: number
  valor_loja: number
}

const LOTE_MEMBROS = 200

/**
 * Ao cadastrar uma nova configuração de mensalidade, as competências ainda
 * não pagas passam ao novo valor (decisão do usuário, 2026-12-09). Isso
 * permite gerar o ano seguinte antes do reajuste sem congelar o valor antigo.
 *
 * Mesmo critério do remido (`sincronizarValorMensalidadesPendentes`):
 * - só membros do tipo da configuração (remido ou normal);
 * - só competências PENDENTES sem nenhum valor pago: PARCIAL e QUITADA
 *   mantêm o valor e o rateio com que foram pagas;
 * - só do mês atual em diante: competências vencidas mantêm o valor da
 *   época em que foram geradas.
 *
 * Devolve quantas competências foram atualizadas.
 */
export async function aplicarConfigNasPendentes(
  supabaseAdmin: SupabaseClient,
  tipo: 'NORMAL' | 'REMIDO',
  valores: ValoresConfig
): Promise<number> {
  const { data: membros, error: membrosError } = await buscarTodos((de, ate) =>
    supabaseAdmin
      .from('membros')
      .select('id')
      .eq('remido', tipo === 'REMIDO')
      .order('id')
      .range(de, ate)
  )

  if (membrosError) {
    throw new Error(`Falha ao buscar membros: ${membrosError.message}`)
  }

  const ids = (membros ?? []).map((m: { id: string }) => m.id)
  const atual = competenciaAtual()
  let total = 0

  for (let i = 0; i < ids.length; i += LOTE_MEMBROS) {
    const { data: atualizadas, error } = await supabaseAdmin
      .from('mensalidades')
      .update({
        valor_devido: valores.valor_mensalidade,
        valor_grande_loja: valores.valor_grande_loja,
        valor_loja: valores.valor_loja,
      })
      .in('membro_id', ids.slice(i, i + LOTE_MEMBROS))
      .eq('status', 'PENDENTE')
      .eq('valor_pago', 0)
      .or(`ano.gt.${atual.ano},and(ano.eq.${atual.ano},mes.gte.${atual.mes})`)
      .select('id')

    if (error) {
      throw new Error(`Falha ao atualizar mensalidades pendentes: ${error.message}`)
    }
    total += atualizadas?.length ?? 0
  }

  return total
}
