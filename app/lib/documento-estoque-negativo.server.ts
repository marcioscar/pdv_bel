import type { negativosAgora } from "~/lib/estoque-negativo.server"
import { escapar } from "~/lib/html"
import { quantidade } from "~/lib/moeda"

type Negativo = Awaited<ReturnType<typeof negativosAgora>>[number]

/**
 * A folha dos produtos abaixo de zero, por loja, para imprimir ou salvar em PDF.
 *
 * HTML e não PDF pelo mesmo motivo das outras folhas: o navegador imprime ou
 * salva em PDF direto. A ordem é a da tela: por loja, do mais negativo para o
 * menos.
 */
export function folhaDeNegativos(negativos: Negativo[], emitidoPor: string) {
  const agora = new Date().toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Sao_Paulo",
  })
  const produtos = (n: number) => `${n} ${n === 1 ? "produto" : "produtos"}`

  const porLoja = new Map<string, Negativo[]>()
  for (const n of negativos) porLoja.set(n.loja, [...(porLoja.get(n.loja) ?? []), n])

  const secoes = [...porLoja]
    .map(
      ([loja, itens]) => `<section>
    <div class="loja">
      <span class="codigo">${escapar(loja)}</span>
      <span class="resumo">${produtos(itens.length)}</span>
    </div>
    <table>
      <thead><tr><th class="cod">Código</th><th>Produto</th><th class="saldo">Saldo</th></tr></thead>
      <tbody>${itens
        .map(
          (n) => `<tr>
        <td class="cod">${escapar(n.codigo)}</td>
        <td>${escapar(n.descricao)}</td>
        <td class="saldo">${escapar(`${quantidade(n.saldo)} ${n.unidade}`)}</td>
      </tr>`
        )
        .join("")}</tbody>
    </table>
  </section>`
    )
    .join("")

  // O <title> vira o nome sugerido do arquivo em "Salvar como PDF".
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<title>Estoque negativo · ${escapar(agora)}</title>
<style>
  @page { size: A4 portrait; margin: 12mm 10mm 14mm; }
  * { box-sizing: border-box; }
  body {
    margin: 0; color: #000; background: #fff;
    font-family: ui-sans-serif, system-ui, "Helvetica Neue", Arial, sans-serif;
    font-size: 11px; line-height: 1.3;
  }
  h1 { font-size: 17px; margin: 0; }
  header { border-bottom: 2px solid #000; padding-bottom: 6px; }
  .contexto { margin-top: 3px; color: #333; }
  section { margin-top: 12px; }
  .loja {
    display: flex; align-items: baseline; gap: 10px;
    background: #e9e9e9; border-top: 2px solid #000; border-bottom: 1px solid #000;
    padding: 4px 5px; break-after: avoid;
    print-color-adjust: exact; -webkit-print-color-adjust: exact;
  }
  .loja .codigo { font-size: 15px; font-weight: 700; }
  .loja .resumo { font-size: 10px; color: #333; }
  table { width: 100%; border-collapse: collapse; }
  thead { display: table-header-group; }
  th, td { text-align: left; padding: 3px 5px; vertical-align: top; }
  th {
    font-size: 8.5px; text-transform: uppercase; letter-spacing: .06em;
    border-bottom: 1px solid #000; white-space: nowrap;
  }
  tbody tr { break-inside: avoid; }
  tbody td { border-bottom: 1px solid #ccc; }
  .cod { width: 28mm; font-variant-numeric: tabular-nums; }
  .saldo { width: 34mm; text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  td.saldo { font-weight: 700; }
  .vazia { margin: 20px 0; font-style: italic; }
  .rodape { margin-top: 8px; font-size: 9px; color: #444; }
</style>
</head>
<body>
  <header>
    <h1>Estoque negativo</h1>
    <div class="contexto">${produtos(negativos.length)} abaixo de zero em ${escapar(agora)}: falta lançar a entrada da mercadoria (nota de entrada, AF ou entrada manual).</div>
  </header>
  ${secoes || `<p class="vazia">Nenhum produto abaixo de zero.</p>`}
  <p class="rodape">Emitido por ${escapar(emitidoPor)} em ${escapar(agora)}.</p>
</body>
</html>`
}
