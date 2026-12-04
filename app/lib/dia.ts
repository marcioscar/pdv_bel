/**
 * Dias no formato do `<input type="date">` — "YYYY-MM-DD", sempre no fuso local.
 *
 * `toISOString().slice(0, 10)` daria o dia em UTC, e no Brasil isso empurra tudo
 * que foi vendido depois das 21h para o dia seguinte. Um filtro "hoje" que perde
 * a última hora de caixa é pior que nenhum filtro, porque parece certo.
 *
 * O fuso do servidor é fixado em America/Sao_Paulo no Dockerfile; em máquina de
 * desenvolvimento é o do sistema. Os dois lados usam estas mesmas funções para o
 * dia que a tela mostra e o dia que a consulta usa serem o mesmo dia.
 */

/**
 * O começo de tudo, para o atalho "todo o histórico". Uma data fixa e anterior a
 * qualquer venda deste sistema evita uma consulta só para descobrir a primeira.
 */
export const PRIMEIRO_DIA = "2000-01-01"

/**
 * Se o valor de um `<input type="date">` já é um dia de verdade. Enquanto a
 * pessoa digita o ano, o campo entrega "0002-…", "0020-…", "0202-…"; filtrar
 * com isso inverte o período e bagunça o outro campo.
 */
export function diaCompleto(valor: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(valor) && valor >= PRIMEIRO_DIA && valor <= "2100-12-31"
}

/** Período de filtro pronto para consultar: cada ponta vazia ou um dia completo, e na ordem. */
export function periodoPronto(de: string, ate: string) {
  const ok = (dia: string) => dia === "" || diaCompleto(dia)
  return ok(de) && ok(ate) && !(de && ate && ate < de)
}

/**
 * A outra ponta, para o "tudo" de uma tela de VENCIMENTOS. Venda só tem passado;
 * conta a receber tem futuro, e um "todo o histórico" que parasse em hoje
 * esconderia justamente as parcelas que ainda vão vencer.
 */
export const ULTIMO_DIA = "2099-12-31"

export function emDia(data: Date) {
  const mes = String(data.getMonth() + 1).padStart(2, "0")
  const dia = String(data.getDate()).padStart(2, "0")
  return `${data.getFullYear()}-${mes}-${dia}`
}

export function diaDeHoje() {
  return emDia(new Date())
}

/** O dia N dias atrás. `diaAtras(0)` é hoje, `diaAtras(1)` é ontem. */
export function diaAtras(dias: number) {
  const data = new Date()
  data.setDate(data.getDate() - dias)
  return emDia(data)
}

/** O dia N dias à frente. `diaAdiante(0)` é hoje, `diaAdiante(1)` é amanhã. */
export function diaAdiante(dias: number) {
  const data = new Date()
  data.setDate(data.getDate() + dias)
  return emDia(data)
}

export function inicioDoDia(dia: string) {
  const [ano, mes, data] = dia.split("-").map(Number)
  return new Date(ano, mes - 1, data, 0, 0, 0, 0)
}

/**
 * O instante em que o dia acaba, para usar com `lt`.
 *
 * Um período é fechado no fim do dia `ate`. Com `lte` no início desse dia, um
 * filtro de um dia só não pegaria nada depois da meia-noite — ou seja, o dia
 * inteiro.
 */
export function depoisDoDia(dia: string) {
  const data = inicioDoDia(dia)
  data.setDate(data.getDate() + 1)
  return data
}

/** "2026-08-19" → "19/08/2026", sem passar por `Date` e sem risco de fuso. */
export function diaEmTexto(dia: string) {
  const [ano, mes, data] = dia.split("-")
  return `${data}/${mes}/${ano}`
}

/**
 * "aaaa-mm-dd" → o meio-dia local daquele dia, ou `null` se não for uma data.
 *
 * Meio-dia, e não meia-noite: data pura guardada como instante vira "ontem"
 * assim que alguém lê no fuso errado, e o meio-dia é a única hora que sobrevive
 * a doze horas de deslocamento para qualquer lado.
 *
 * Vencimento de conta a pagar, data prometida de entrega e data de AF são todos
 * este caso — dia que alguém escreveu num papel, não instante que aconteceu.
 */
export function meioDiaDe(dia: string | null | undefined): Date | null {
  if (!dia || !/^\d{4}-\d{2}-\d{2}$/.test(dia)) return null
  const [ano, mes, diaDoMes] = dia.split("-").map(Number)
  return new Date(ano, mes - 1, diaDoMes, 12, 0, 0, 0)
}
