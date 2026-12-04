import { useState } from "react"
import { Link, useFetcher, useSearchParams } from "react-router"
import { ArrowLeft, FileCheck, FileSearch, Printer, Truck, Undo2 } from "lucide-react"

import type { Route } from "./+types/admin.notas-de-entrada.$notaId"
import { Badge } from "~/components/ui/badge"
import { Button } from "~/components/ui/button"
import { Input } from "~/components/ui/input"
import { cn } from "~/lib/utils"
import { formatarCpfCnpj } from "~/lib/documento"
import { interpretarValor, moeda, quantidade as formatarQuantidade } from "~/lib/moeda"
import { GerarDespesas, type RespostaDespesas } from "~/components/pdv/gerar-despesas"
import {
  categoriasDeDespesa,
  duplicatasDaNota,
  fornecedorParaDespesa,
  gerarDespesas,
  type LinhaDeDespesa,
} from "~/lib/despesas.server"
import { darCiencia, notaPorId } from "~/lib/notas-fiscais.server"
import { criarFornecedor, lerFornecedor, proximoCodigoDeFornecedor } from "~/lib/fornecedores.server"
import { resumoDoProcNFe } from "~/lib/sefaz.server"
import { exigirGerente } from "~/lib/sessao.server"
import { EntradaDeNota, type RespostaEntrada } from "~/components/pdv/entrada-de-nota"
import { LancamentoManualDaNota } from "~/components/pdv/lancamento-manual-nota"
import { percentuaisDaOperacao } from "~/lib/precificacao.server"
import {
  itensComCustoDaNota,
  pedidosAbertosDoFornecedor,
  receberComNota,
  salvarFreteDaNota,
  type ItemReconciliado,
} from "~/lib/conciliacao.server"
import { db } from "~/lib/db.server"
import {
  compraParaDevolver,
  devolucoesDaCompra,
  emitirDevolucaoDeCompra,
  type LinhaDevolucaoCompra,
} from "~/lib/nota-fiscal.server"
import { MODALIDADES_FRETE, FRETE_SEM_TRANSPORTE } from "~/lib/fiscal"
import { listarLojas } from "~/lib/lojas.server"
import { recebidoPorProduto } from "~/lib/pedidos-compra.server"
import { alterarPrecos, criarProduto, lerProduto, SOMENTE_ATIVOS } from "~/lib/produtos.server"
import { ultimoCustoPorProduto } from "~/lib/compras.server"

export function meta({ loaderData }: Route.MetaArgs) {
  const nome = loaderData?.nota?.emitenteNome
  return [{ title: nome ? `${nome} — Notas de entrada — BrasSaco` : "Notas de entrada — BrasSaco" }]
}

/**
 * Página própria para o detalhe de uma nota — separada da lista porque o que
 * cabe aqui (itens, duplicatas, cadastro de despesa, cadastro de fornecedor)
 * é trabalho de mesa, não uma prévia ao lado da tabela. Espremido num painel
 * lateral, o formulário de contas a pagar não tinha largura para respirar.
 */
export async function loader({ request, params }: Route.LoaderArgs) {
  await exigirGerente(request, "buscarNotaFiscal")

  const nota = await notaPorId(params.notaId)
  if (!nota) throw new Response("Nota não encontrada", { status: 404 })

  const resumo = nota.xml && nota.situacaoXml === "completa" ? resumoDoProcNFe(nota.xml) : null
  const itensDaNota = resumo?.itens ?? null

  // A entrada no estoque só existe com o XML completo — sem itens não há o que
  // parear com o catálogo.
  const temItens = Boolean(nota.xml && nota.situacaoXml === "completa")
  /*
   * Só o resumo e ainda não recebida: os itens podem ser lançados à mão, do
   * DANFE que veio com a mercadoria. Precisa do mesmo catálogo, lojas e pedidos
   * da entrada pelo XML.
   */
  const manual = nota.situacaoXml !== "completa" && nota.situacao !== "recebida"
  const precisaCatalogo = temItens || manual
  const url = new URL(request.url)
  const pedidoId = url.searchParams.get("pedido") ?? ""

  const pedidos = precisaCatalogo ? await pedidosAbertosDoFornecedor(nota.emitenteCnpj) : []
  // Um pedido só em aberto é o caso comum: já vem escolhido, para não obrigar a
  // confirmar o óbvio. Com vários, quem recebeu é que sabe qual é.
  const pedidoEscolhido = pedidoId
    ? (pedidos.find((p) => p.id === pedidoId) ?? null)
    : (pedidos.length === 1 ? pedidos[0] : null)

  const [lojas, catalogo, recebidoAntes] = precisaCatalogo
    ? await Promise.all([
        listarLojas(),
        // O catálogo inteiro, e não só os itens do pedido: a nota pode trazer
        // produto que já existe mas não foi pedido, e daí o pareamento certo
        // está no catálogo — sem isso o gerente cadastraria um duplicado.
        db.produto.findMany({
          where: SOMENTE_ATIVOS,
          orderBy: { descricao: "asc" },
          // O preço vem junto para a sugestão poder mostrar, ao lado dela, o
          // que o produto custa hoje — sugestão sozinha não diz o que fazer.
          select: { id: true, codigo: true, descricao: true, unidade: true, preco: true, vendeFracionado: true },
        }),
        pedidoEscolhido ? recebidoPorProduto(pedidoEscolhido.id) : new Map<string, number>(),
      ])
    : [[], [], new Map<string, number>()]

  const itensComCusto = temItens ? itensComCustoDaNota(nota.xml!, nota.freteAdicional ?? 0) : []

  /*
   * A nota de resumo já recebida mostra o que foi lançado à mão — sem XML, é o
   * único registro dos itens dela, e mora nos movimentos de estoque.
   */
  const lancadosAMao =
    nota.situacaoXml !== "completa" && nota.situacao === "recebida"
      ? await db.movimentoEstoque.findMany({
          where: { notaFiscalRecebidaId: nota.id, tipo: "entrada" },
          select: { produtoId: true, loja: true, quantidade: true, custoUnitario: true },
        })
      : []
  const produtosLancados = lancadosAMao.length
    ? await db.produto.findMany({
        where: { id: { in: lancadosAMao.map((m) => m.produtoId) } },
        select: { id: true, codigo: true, descricao: true, unidade: true },
      })
    : []
  const porProduto = new Map(produtosLancados.map((p) => [p.id, p]))

  /*
   * O que esta nota já pôs no estoque, por produto. A entrada pode ser feita
   * aos poucos (um item hoje, o resto quando se acha o produto certo no
   * catálogo), e a nota marcada como recebida não pode esconder o que falta.
   */
  const jaLancadosPelaNota = temItens
    ? await db.movimentoEstoque.findMany({
        where: { notaFiscalRecebidaId: nota.id, tipo: "entrada" },
        select: { produtoId: true, loja: true, quantidade: true, notaFiscalItens: true },
      })
    : []

  /*
   * O custo de antes desta nota, por produto: é sobre ele que o preço de hoje
   * foi formado, e daí sai o markup que a tela propõe manter com o custo novo.
   * Vale também para a nota já recebida em parte: o resto ainda vai ser precificado.
   */
  const custoAnterior = temItens
    ? await ultimoCustoPorProduto(catalogo.map((p) => p.id))
    : new Map<string, number>()

  /*
   * Quanto a operação custa, em percentual do faturamento — é o que transforma
   * o custo da nota em preço de venda sugerido. Só quando há itens: sem nota
   * completa não há custo para precificar, e a consulta seria à toa.
   */
  const percentuais = temItens ? await percentuaisDaOperacao() : null

  const podeGerarDespesas = Boolean(nota.xml && nota.situacaoXml === "completa")
  const duplicatas = podeGerarDespesas ? duplicatasDaNota(nota.xml!) : null
  const fornecedorDaDespesa = await fornecedorParaDespesa(nota.emitenteCnpj, nota.emitenteNome)
  const categorias = podeGerarDespesas ? await categoriasDeDespesa() : []
  // Endereço do emitente, tirado da própria nota — é o que dá para pré-preencher
  // no cadastro rápido de fornecedor quando não existe cadastro nenhum ainda.
  const enderecoEmitente = resumo
    ? { cidade: resumo.emitenteCidade, bairro: resumo.emitenteBairro }
    : null
  // Só faz sentido perguntar quando o cadastro rápido pode aparecer.
  const codigoSugerido = fornecedorDaDespesa.temCadastro
    ? null
    : await proximoCodigoDeFornecedor()

  /*
   * O frete à parte só muda antes de qualquer item entrar: o custo de cada
   * entrada fica gravado no movimento, e um rateio diferente no meio deixaria
   * a nota com dois custos.
   */
  const freteEditavel =
    (temItens || manual) && nota.situacao !== "recebida" && jaLancadosPelaNota.length === 0

  const entrouNoSistema = await oQueEntrouNoSistema(nota.id, itensDaNota)

  // Devolução ao fornecedor: só com o XML completo, que é de onde saem itens,
  // impostos e endereço do fornecedor.
  const compra = temItens && nota.xml ? compraParaDevolver(nota.xml) : null
  const devolucoes = compra ? await devolucoesDaCompra(nota.id) : []

  return {
    nota,
    itensParaDevolver:
      compra?.itens.map((i) => ({
        nItem: i.nItem,
        codigo: i.codigo,
        descricao: i.descricao,
        unidade: i.unidade,
        quantidade: i.quantidade,
        valorUnitario: i.valorUnitario,
      })) ?? null,
    fornecedorUf: compra?.fornecedor.uf ?? null,
    devolucoes: devolucoes.map((d) => ({
      id: d.id,
      status: d.status,
      numero: d.numero,
      valorTotal: d.valorTotal,
      caminhoDanfe: d.caminhoDanfe,
      erro: d.erro,
      criadaEm: d.criadaEm.toISOString(),
      emitidaPor: d.emitidaPor,
      observacao: d.observacao,
    })),
    itensDaNota,
    freteDaNota: resumo?.vFrete ?? null,
    freteEditavel,
    duplicatas,
    fornecedorDaDespesa,
    categorias,
    enderecoEmitente,
    codigoSugerido,
    temItens,
    manual,
    lancadosAMao: lancadosAMao.map((m) => ({
      ...m,
      codigo: porProduto.get(m.produtoId)?.codigo ?? "",
      descricao: porProduto.get(m.produtoId)?.descricao ?? "Produto removido",
      unidade: porProduto.get(m.produtoId)?.unidade ?? "",
    })),
    jaLancadosPelaNota,
    entrouNoSistema,
    pedidos: pedidos.map((p) => ({
      id: p.id,
      numero: p.numero,
      situacao: p.situacao,
      itens: p.itens.map((i) => ({
        produtoId: i.produtoId,
        codigo: i.codigo,
        descricao: i.descricao,
        unidade: i.unidade,
        quantidade: i.quantidade,
        custoUnitario: i.custoUnitario,
      })),
    })),
    pedidoEscolhidoId: pedidoEscolhido?.id ?? "",
    itensComCusto,
    catalogo: catalogo.map((p) => ({ ...p, custoAnterior: custoAnterior.get(p.id) ?? null })),
    percentuais,
    lojas: lojas.map((l) => l.codigo),
    recebidoAntes: Object.fromEntries(recebidoAntes),
  }
}

type RespostaFrete =
  | { intencao: "salvarFrete"; ok: true }
  | { intencao: "salvarFrete"; ok: false; erro: string }

type RespostaCiencia =
  | { intencao: "ciencia"; ok: true; mensagem: string }
  | { intencao: "ciencia"; ok: false; erro: string }

type RespostaDevolucao =
  | { intencao: "devolverAoFornecedor"; ok: true; status: string }
  | { intencao: "devolverAoFornecedor"; ok: false; erro: string }

type RespostaAction =
  | RespostaDevolucao
  | RespostaDespesas
  | RespostaEntrada
  | RespostaCiencia
  | RespostaFrete

/**
 * O que a nota pôs no sistema, produto a produto: em que loja, quanto, a que
 * custo, e o preço de venda que ficou. É a resposta a "o que aconteceu com essa
 * nota?" depois de processada — o XML diz o que o fornecedor mandou, e isto
 * diz como entrou aqui.
 *
 * O preço vem do histórico de alterações. As feitas na tela da nota ficam
 * ligadas a ela (desde 04/11/2026); para as anteriores, vale a alteração do
 * mesmo produto nas horas seguintes à entrada, marcada como aproximada.
 */
async function oQueEntrouNoSistema(
  notaId: string,
  itensDaNota: { descricao: string | null; codigo: string | null }[] | null
) {
  const movimentos = await db.movimentoEstoque.findMany({
    where: { notaFiscalRecebidaId: notaId, tipo: "entrada" },
    select: {
      produtoId: true,
      loja: true,
      quantidade: true,
      custoUnitario: true,
      criadoEm: true,
      operador: true,
      notaFiscalItens: true,
    },
    orderBy: { criadoEm: "asc" },
  })
  if (movimentos.length === 0) return []

  const ids = [...new Set(movimentos.map((m) => m.produtoId))]
  const [produtos, ligadas] = await Promise.all([
    db.produto.findMany({
      where: { id: { in: ids } },
      select: { id: true, codigo: true, descricao: true, unidade: true, preco: true },
    }),
    db.alteracaoDePreco.findMany({
      where: { notaFiscalRecebidaId: notaId },
      orderBy: { criadoEm: "asc" },
      select: { produtoId: true, de: true, para: true },
    }),
  ])
  const porProduto = new Map(produtos.map((p) => [p.id, p]))

  // A alteração da nota, por produto: a primeira diz de onde saiu, a última
  // para onde foi (o gerente pode ter ajustado duas vezes).
  const precoPorProduto = new Map<string, { de: number; para: number; aproximado: boolean }>()
  for (const a of ligadas) {
    const atual = precoPorProduto.get(a.produtoId)
    precoPorProduto.set(a.produtoId, { de: atual?.de ?? a.de, para: a.para, aproximado: false })
  }

  const semLigacao = ids.filter((id) => !precoPorProduto.has(id))
  if (semLigacao.length > 0) {
    const inicio = new Date(movimentos[0].criadoEm.getTime() - 10 * 60_000)
    const fim = new Date(movimentos[movimentos.length - 1].criadoEm.getTime() + 3 * 60 * 60_000)
    const proximas = await db.alteracaoDePreco.findMany({
      where: { produtoId: { in: semLigacao }, criadoEm: { gte: inicio, lte: fim } },
      orderBy: { criadoEm: "asc" },
      select: { produtoId: true, de: true, para: true },
    })
    for (const a of proximas) {
      const atual = precoPorProduto.get(a.produtoId)
      precoPorProduto.set(a.produtoId, { de: atual?.de ?? a.de, para: a.para, aproximado: true })
    }
  }

  return movimentos.map((m) => {
    const produto = porProduto.get(m.produtoId)
    const daNota = m.notaFiscalItens
      .map((i) => itensDaNota?.[i]?.descricao)
      .filter((d): d is string => Boolean(d))
    return {
      codigo: produto?.codigo ?? "",
      descricao: produto?.descricao ?? "Produto removido",
      unidade: produto?.unidade ?? "",
      itemDaNota: daNota.join(" · ") || null,
      loja: m.loja,
      quantidade: m.quantidade,
      custoUnitario: m.custoUnitario,
      precoAtual: produto?.preco ?? null,
      alteracaoDePreco: precoPorProduto.get(m.produtoId) ?? null,
      entradaEm: m.criadoEm.toISOString(),
      operador: m.operador,
    }
  })
}

export async function action({ request, params }: Route.ActionArgs): Promise<RespostaAction> {
  const eu = await exigirGerente(request, "buscarNotaFiscal")

  const form = await request.formData()
  const intencao = String(form.get("intencao") ?? "")

  if (intencao === "devolverAoFornecedor") {
    const daNota = await notaPorId(params.notaId)
    if (!daNota || !eu.lojasPermitidas.includes(daNota.loja)) {
      return { intencao: "devolverAoFornecedor", ok: false, erro: "Nota de outra loja" }
    }
    let linhas: LinhaDevolucaoCompra[] = []
    try {
      linhas = JSON.parse(String(form.get("linhas") ?? "[]"))
    } catch {
      linhas = []
    }
    const resultado = await emitirDevolucaoDeCompra(params.notaId, linhas, {
      motivo: String(form.get("motivo") ?? ""),
      modalidadeFrete: String(form.get("frete") ?? ""),
      emitidaPor: eu.nome,
    })
    return resultado.ok
      ? { intencao: "devolverAoFornecedor", ok: true, status: resultado.status }
      : { intencao: "devolverAoFornecedor", ok: false, erro: resultado.erro }
  }

  if (intencao === "ciencia") {
    const resultado = await darCiencia(String(form.get("notaId") ?? ""), eu.nome)
    return resultado.ok
      ? { intencao: "ciencia", ok: true, mensagem: resultado.mensagem }
      : { intencao: "ciencia", ok: false, erro: resultado.erro }
  }

  if (intencao === "salvarFrete") {
    const texto = String(form.get("frete") ?? "").trim()
    const frete = texto === "" ? 0 : interpretarValor(texto)
    if (frete == null) return { intencao: "salvarFrete", ok: false, erro: "Valor de frete inválido" }
    const resultado = await salvarFreteDaNota(String(form.get("notaId") ?? ""), frete)
    return { intencao: "salvarFrete", ...resultado }
  }

  if (intencao === "receber") {
    let itens: ItemReconciliado[] = []
    try {
      itens = JSON.parse(String(form.get("itens") ?? "[]"))
    } catch {
      itens = []
    }
    const resultado = await receberComNota(
      String(form.get("pedidoId") ?? "") || null,
      String(form.get("notaId") ?? ""),
      String(form.get("loja") ?? ""),
      eu.nome,
      itens
    )
    return { intencao: "receber", ...resultado }
  }

  if (intencao === "atualizarPrecos") {
    // Preço é do catálogo: a mesma permissão de quem edita produto.
    const gerente = await exigirGerente(request, "editarProdutos")
    let itens: { produtoId: string; preco: number }[] = []
    try {
      itens = JSON.parse(String(form.get("itens") ?? "[]"))
    } catch {
      return { intencao: "atualizarPrecos", ok: false, erro: "Dados inválidos" }
    }
    const resultado = await alterarPrecos(
      itens,
      { nome: gerente.nome, id: gerente.id },
      // A nota da URL: o preço refeito aqui fica ligado a ela no histórico.
      { notaFiscalRecebidaId: params.notaId }
    )
    return resultado.ok
      ? { intencao: "atualizarPrecos", ok: true, alterados: resultado.alterados }
      : { intencao: "atualizarPrecos", ok: false, erro: resultado.erro }
  }

  if (intencao === "cadastrarProduto") {
    // Passa por `lerProduto`, o mesmo do cadastro de produtos, para as regras
    // (código obrigatório, descrição mínima, preço válido) valerem iguais nos
    // dois caminhos — cadastro rápido não é cadastro relaxado.
    await exigirGerente(request, "editarProdutos")
    const lido = lerProduto(form)
    if ("erro" in lido) return { intencao: "cadastrarProduto", ok: false, erro: lido.erro }

    const resultado = await criarProduto(lido)
    return resultado.ok
      ? {
          intencao: "cadastrarProduto",
          ok: true,
          linha: Number(form.get("linha") ?? 0),
          produtoId: resultado.produto.id,
        }
      : { intencao: "cadastrarProduto", ok: false, erro: resultado.erro }
  }

  if (intencao === "cadastrarFornecedor") {
    // Mesma guarda de /admin/fornecedores — cadastrar fornecedor não é sobre
    // dinheiro comprometido, é sobre o catálogo de quem se compra.
    await exigirGerente(request, "editarProdutos")
    const lido = lerFornecedor(form)
    const resultado = await criarFornecedor(lido)
    return resultado.ok
      ? {
          intencao: "cadastrarFornecedor",
          ok: true,
          nome: resultado.fornecedor.nomeFantasia || resultado.fornecedor.razaoSocial,
        }
      : { intencao: "cadastrarFornecedor", ok: false, erro: resultado.erro }
  }

  await exigirGerente(request, "gerarDespesas")
  let linhas: LinhaDeDespesa[] = []
  try {
    linhas = JSON.parse(String(form.get("linhas") ?? "[]"))
  } catch {
    linhas = []
  }
  const resultado = await gerarDespesas(
    { tipo: "nota", id: String(form.get("documentoId") ?? "") },
    linhas,
    eu.nome
  )
  return { intencao: "gerarDespesas", ...resultado }
}

export default function DetalheNotaDeEntrada({ loaderData }: Route.ComponentProps) {
  const {
    nota,
    itensDaNota,
    freteDaNota,
    freteEditavel,
    duplicatas,
    fornecedorDaDespesa,
    categorias,
    enderecoEmitente,
    codigoSugerido,
    temItens,
    manual,
    lancadosAMao,
    entrouNoSistema,
    jaLancadosPelaNota,
    pedidos,
    pedidoEscolhidoId,
    itensComCusto,
    catalogo,
    percentuais,
    lojas,
    recebidoAntes,
    itensParaDevolver,
    fornecedorUf,
    devolucoes,
  } = loaderData

  const [params, setParams] = useSearchParams()

  // O pedido vive na URL para o loader poder buscar o "já recebido" dele — é
  // dado do servidor, não estado só de tela.
  function escolherPedido(pedidoId: string) {
    const proximos = new URLSearchParams(params)
    if (pedidoId) proximos.set("pedido", pedidoId)
    else proximos.set("pedido", "")
    setParams(proximos, { preventScrollReset: true })
  }

  const pedidoEscolhido = pedidos.find((p) => p.id === pedidoEscolhidoId) ?? null

  return (
    <div className="p-4 sm:p-6">
      <Link
        to="/admin/notas-de-entrada"
        className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" aria-hidden />
        Notas de entrada
      </Link>

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <FileSearch className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <h1 className="text-base font-semibold">
          {nota.emitenteNome} — nº {nota.numero ?? "—"}/{nota.serie ?? "—"}
        </h1>
      </div>

      <div className="mt-4 space-y-6">
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="rounded-lg border p-4 text-sm">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <dt className="text-muted-foreground">Emitente</dt>
              <dd>
                {nota.emitenteNome} ({formatarCpfCnpj(nota.emitenteCnpj)})
              </dd>
              <dt className="text-muted-foreground">Nº / série</dt>
              <dd>
                {nota.numero ?? "—"} / {nota.serie ?? "—"}
              </dd>
              <dt className="text-muted-foreground">Emissão</dt>
              <dd>{nota.dataEmissao ? new Date(nota.dataEmissao).toLocaleString("pt-BR") : "—"}</dd>
              <dt className="text-muted-foreground">Valor total</dt>
              <dd>{nota.valorTotal != null ? moeda(nota.valorTotal) : "—"}</dd>
            </dl>
          </div>
          {freteEditavel || nota.freteAdicional ? (
            <FreteAParte
              notaId={nota.id}
              frete={nota.freteAdicional}
              freteDaNota={freteDaNota}
              editavel={freteEditavel}
            />
          ) : null}
        </div>

        <div>
          {nota.situacaoXml !== "completa" ? (
            manual ? (
              <>
                <SoResumo nota={nota} />
                <LancamentoManualDaNota
                  notaId={nota.id}
                  lojaPadrao={nota.loja}
                  lojas={lojas}
                  pedidos={pedidos}
                  catalogo={catalogo}
                  valorDaNota={nota.valorTotal}
                  frete={nota.freteAdicional ?? 0}
                />
              </>
            ) : (
              <LancadosAMao
                itens={lancadosAMao}
                recebidoEm={nota.recebidoEm ? String(nota.recebidoEm) : null}
                recebidoPor={nota.recebidoPor}
              />
            )
          ) : itensDaNota && itensDaNota.length > 0 ? (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b bg-muted/40 text-left text-muted-foreground">
                    <th className="px-2 py-1.5">Código</th>
                    <th className="px-2 py-1.5">Descrição</th>
                    <th className="px-2 py-1.5 text-right">Qtd</th>
                    <th className="px-2 py-1.5 text-right">Unit.</th>
                    <th className="px-2 py-1.5 text-right">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {itensDaNota.map((item, i) => (
                    <tr key={i} className="border-b last:border-0">
                      <td className="px-2 py-1.5">{item.codigo}</td>
                      <td className="px-2 py-1.5">{item.descricao}</td>
                      <td className="px-2 py-1.5 text-right">
                        {item.quantidade != null
                          ? `${formatarQuantidade(item.quantidade)} ${item.unidade ?? ""}`
                          : "—"}
                      </td>
                      <td className="px-2 py-1.5 text-right">
                        {item.valorUnitario != null ? moeda(item.valorUnitario) : "—"}
                      </td>
                      <td className="px-2 py-1.5 text-right">
                        {item.valorTotal != null ? moeda(item.valorTotal) : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>

        {temItens ? (
          <div className="rounded-lg border p-4">
            <EntradaDeNota
              notaId={nota.id}
              itensDaNota={itensComCusto}
              pedidos={pedidos}
              pedidoEscolhido={pedidoEscolhido}
              onEscolherPedido={escolherPedido}
              catalogo={catalogo}
              percentuais={percentuais}
              lojas={lojas}
              recebidoAntes={recebidoAntes}
              lojaPadrao={nota.loja}
              jaLancados={jaLancadosPelaNota}
              recebida={nota.situacao === "recebida"}
              recebidoEm={nota.recebidoEm ? String(nota.recebidoEm) : null}
              recebidoPor={nota.recebidoPor}
            />
          </div>
        ) : null}

        {entrouNoSistema.length > 0 ? <EntrouNoSistema linhas={entrouNoSistema} /> : null}

        {itensParaDevolver && itensParaDevolver.length > 0 ? (
          <DevolucaoAoFornecedor
            itens={itensParaDevolver}
            fornecedorUf={fornecedorUf}
            devolucoes={devolucoes}
          />
        ) : null}

        <div className="rounded-lg border p-4">
          <GerarDespesas
            documento={{
              tipo: "nota",
              id: nota.id,
              // O número da fatura nomeia as parcelas quando a nota o declara;
              // sem ele, o número da própria nota é o que quem paga reconhece.
              numero: duplicatas?.numeroFatura ?? String(nota.numero ?? ""),
              valorTotal: nota.valorTotal,
              despesasGeradasEm: nota.despesasGeradasEm,
              despesasGeradasPor: nota.despesasGeradasPor,
            }}
            duplicatas={duplicatas?.duplicatas ?? null}
            fornecedor={fornecedorDaDespesa}
            categorias={categorias}
            cadastroRapido={{
              emitenteCnpj: nota.emitenteCnpj,
              emitenteNome: nota.emitenteNome,
              endereco: enderecoEmitente,
              codigoSugerido,
            }}
          />
        </div>
      </div>
    </div>
  )
}

/**
 * O frete que chegou cobrado à parte — conhecimento de transporte, motorista
 * pago na entrega — e que por isso não está no XML. Soma no custo dos itens
 * pelo mesmo rateio do frete da nota: proporcional ao valor de cada um.
 *
 * Gravado na nota, e não só digitado na entrada, porque a entrada pode ser
 * feita aos poucos e o rateio tem que ser um só para a nota inteira.
 */
function FreteAParte({
  notaId,
  frete,
  freteDaNota,
  editavel,
}: {
  notaId: string
  frete: number | null
  freteDaNota: number | null
  editavel: boolean
}) {
  const fetcher = useFetcher<typeof action>()
  const enviando = fetcher.state !== "idle"
  const resposta = fetcher.data?.intencao === "salvarFrete" ? fetcher.data : null
  const [texto, setTexto] = useState(frete ? frete.toFixed(2).replace(".", ",") : "")
  const valor = texto.trim() === "" ? 0 : interpretarValor(texto)
  const mudou = valor != null && Math.round(valor * 100) !== Math.round((frete ?? 0) * 100)

  return (
    <div className="rounded-lg border p-4 text-sm">
      <div className="flex items-center gap-2">
        <Truck className="size-4 text-muted-foreground" aria-hidden />
        <p className="font-medium">Frete à parte</p>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        O frete cobrado fora desta nota (conhecimento de transporte, motorista). É rateado
        pelos itens na proporção do valor e entra no custo de cada um.
        {freteDaNota ? ` O frete da própria nota (${moeda(freteDaNota)}) já está no custo.` : ""}
      </p>

      {editavel ? (
        <fetcher.Form method="post" className="mt-3 flex flex-wrap items-center gap-2">
          <input type="hidden" name="intencao" value="salvarFrete" />
          <input type="hidden" name="notaId" value={notaId} />
          <span className="text-muted-foreground">R$</span>
          <Input
            name="frete"
            value={texto}
            onChange={(e) => setTexto(e.target.value)}
            inputMode="decimal"
            autoComplete="off"
            placeholder="0,00"
            aria-label="Valor do frete à parte"
            className={cn(
              "h-9 w-28 text-right font-mono text-sm",
              valor == null && "border-destructive text-destructive"
            )}
          />
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={enviando || !mudou}
            className="rounded-lg"
          >
            {enviando ? "Gravando…" : "Ratear nos itens"}
          </Button>
        </fetcher.Form>
      ) : (
        <p className="mt-2">
          <span className="font-mono tabular-nums">{moeda(frete ?? 0)}</span>
          <span className="ml-2 text-xs text-muted-foreground">
            rateado no custo da entrada
          </span>
        </p>
      )}

      {resposta && !resposta.ok ? (
        <p className="mt-2 text-xs font-medium text-destructive" role="alert">
          {resposta.erro}
        </p>
      ) : null}
    </div>
  )
}

/**
 * O que a tela mostra quando só veio o resumo.
 *
 * Antes dizia que a SEFAZ "já não distribui o XML completo para esta nota
 * (mais antiga)", o que está errado na maioria dos casos: o motivo comum não é
 * a idade da nota, é a falta da manifestação. Enquanto o destinatário não dá
 * Ciência da Operação, a SEFAZ entrega só o resumo — e resumo não tem itens,
 * então não há entrada de estoque nem conta a pagar.
 *
 * Depois da ciência o XML não chega na hora: quem distribui é o serviço de
 * distribuição, no ciclo dele. Por isso o estado "já pedi" existe e tem texto
 * próprio — sem ele alguém clicaria de novo achando que falhou.
 */
function SoResumo({
  nota,
}: {
  nota: { id: string; cienciaEm: string | Date | null; cienciaProtocolo: string | null }
}) {
  const fetcher = useFetcher<typeof action>()
  const enviando = fetcher.state !== "idle"
  const resposta = fetcher.data?.intencao === "ciencia" ? fetcher.data : null

  if (nota.cienciaEm) {
    return (
      <div className="rounded-lg border border-border bg-muted/30 px-4 py-3">
        <p className="text-sm font-medium">Ciência registrada, esperando o XML</p>
        <p className="mt-1 text-xs text-muted-foreground">
          Dada em {new Date(nota.cienciaEm).toLocaleString("pt-BR")}
          {nota.cienciaProtocolo ? ` · protocolo ${nota.cienciaProtocolo}` : ""}. O XML
          completo com os itens vem no próximo ciclo de distribuição da SEFAZ — sincronize
          as notas de entrada daqui a pouco.
        </p>
      </div>
    )
  }

  return (
    <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 px-4 py-3">
      <p className="text-sm font-medium text-amber-700 dark:text-amber-500">
        Só o resumo chegou — sem os itens
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        A SEFAZ distribui só emitente, data e valor até o destinatário se manifestar. A{" "}
        <strong className="font-medium text-foreground">Ciência da Operação</strong> libera
        o XML completo: ela apenas declara que você sabe que a nota existe — não confirma
        recebimento de mercadoria e não impede o emitente de cancelar.
      </p>

      <fetcher.Form method="post" className="mt-3">
        <input type="hidden" name="intencao" value="ciencia" />
        <input type="hidden" name="notaId" value={nota.id} />
        <Button type="submit" size="sm" variant="outline" disabled={enviando} className="rounded-lg">
          <FileCheck className="size-4" />
          {enviando ? "Registrando…" : "Dar ciência da operação"}
        </Button>
      </fetcher.Form>

      {resposta ? (
        <p
          className={cn(
            "mt-2 text-xs font-medium",
            resposta.ok ? "text-foreground" : "text-destructive"
          )}
          role="status"
        >
          {resposta.ok ? resposta.mensagem : resposta.erro}
        </p>
      ) : null}
    </div>
  )
}

/**
 * A nota já processada: produto do sistema, loja, quantidade, custo gravado na
 * entrada e o preço de venda — o que mudou na entrada e o que vale hoje.
 */
function EntrouNoSistema({
  linhas,
}: {
  linhas: {
    codigo: string
    descricao: string
    unidade: string
    itemDaNota: string | null
    loja: string
    quantidade: number
    custoUnitario: number | null
    precoAtual: number | null
    alteracaoDePreco: { de: number; para: number; aproximado: boolean } | null
    entradaEm: string
    operador: string
  }[]
}) {
  const totalCusto = linhas.reduce((a, l) => a + (l.custoUnitario ?? 0) * l.quantidade, 0)
  const temAproximado = linhas.some((l) => l.alteracaoDePreco?.aproximado)

  return (
    <div className="rounded-lg border p-4">
      <h3 className="text-base font-semibold">O que entrou no sistema</h3>
      <p className="mt-0.5 text-xs text-muted-foreground">
        Os produtos do cadastro em que cada item da nota entrou, com o custo gravado no estoque e o
        preço de venda.
      </p>
      <div className="mt-3 overflow-x-auto rounded-lg border">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b bg-muted/40 text-left text-muted-foreground">
              <th className="px-2 py-1.5">Produto no sistema</th>
              <th className="px-2 py-1.5">Loja</th>
              <th className="px-2 py-1.5 text-right">Qtd</th>
              <th className="px-2 py-1.5 text-right">Custo unit.</th>
              <th className="px-2 py-1.5 text-right">Preço na entrada</th>
              <th className="px-2 py-1.5 text-right">Preço hoje</th>
              <th className="px-2 py-1.5">Entrada</th>
            </tr>
          </thead>
          <tbody>
            {linhas.map((l, i) => (
              <tr key={i} className="border-b align-top last:border-0">
                <td className="px-2 py-1.5">
                  <span className="font-mono text-muted-foreground">{l.codigo}</span> {l.descricao}
                  {l.itemDaNota ? (
                    <span className="block text-[11px] text-muted-foreground">
                      na nota: {l.itemDaNota}
                    </span>
                  ) : null}
                </td>
                <td className="px-2 py-1.5">{l.loja}</td>
                <td className="px-2 py-1.5 text-right font-mono tabular-nums">
                  {formatarQuantidade(l.quantidade)} {l.unidade}
                </td>
                <td className="px-2 py-1.5 text-right font-mono tabular-nums">
                  {l.custoUnitario != null ? moeda(l.custoUnitario) : "—"}
                </td>
                <td className="px-2 py-1.5 text-right font-mono tabular-nums">
                  {l.alteracaoDePreco ? (
                    <span title={l.alteracaoDePreco.aproximado ? "Alteração do mesmo produto nas horas seguintes à entrada" : undefined}>
                      <span className="text-muted-foreground line-through">{moeda(l.alteracaoDePreco.de)}</span>{" "}
                      {moeda(l.alteracaoDePreco.para)}
                      {l.alteracaoDePreco.aproximado ? "*" : ""}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">sem mudança</span>
                  )}
                </td>
                <td className="px-2 py-1.5 text-right font-mono tabular-nums">
                  {l.precoAtual != null ? moeda(l.precoAtual) : "—"}
                </td>
                <td className="px-2 py-1.5 text-muted-foreground">
                  {new Date(l.entradaEm).toLocaleString("pt-BR", {
                    day: "2-digit",
                    month: "2-digit",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}{" "}
                  · {l.operador}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t bg-muted/20">
              <td colSpan={3} className="px-2 py-1.5 font-medium">
                {linhas.length} {linhas.length === 1 ? "lançamento" : "lançamentos"}
              </td>
              <td className="px-2 py-1.5 text-right font-mono font-medium tabular-nums">
                {moeda(totalCusto)}
              </td>
              <td colSpan={3} className="px-2 py-1.5 text-[11px] text-muted-foreground">
                custo total que entrou no estoque
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
      {temAproximado ? (
        <p className="mt-2 text-[11px] text-muted-foreground">
          * Preço alterado antes de o sistema ligar a alteração à nota: é a mudança do mesmo
          produto nas horas seguintes à entrada.
        </p>
      ) : null}
    </div>
  )
}

/** Os itens de uma nota de resumo que foram lançados à mão, já recebidos. */
function LancadosAMao({
  itens,
  recebidoEm,
  recebidoPor,
}: {
  itens: {
    produtoId: string
    codigo: string
    descricao: string
    unidade: string
    loja: string
    quantidade: number
    custoUnitario: number | null
  }[]
  recebidoEm: string | null
  recebidoPor: string | null
}) {
  return (
    <div className="rounded-lg border p-4">
      <p className="text-sm font-medium">Recebida com os itens lançados à mão</p>
      <p className="mt-0.5 text-xs text-muted-foreground">
        A SEFAZ só mandou o resumo desta nota.
        {recebidoEm ? ` Entrada em ${new Date(recebidoEm).toLocaleString("pt-BR")}` : ""}
        {recebidoPor ? ` por ${recebidoPor}` : ""}.
      </p>
      <p className="mt-2 text-xs text-muted-foreground">
        {itens.length} {itens.length === 1 ? "item lançado" : "itens lançados"} — os produtos, o custo e o
        preço estão em “O que entrou no sistema”.
      </p>
    </div>
  )
}

type ItemParaDevolver = {
  nItem: string
  codigo: string
  descricao: string
  unidade: string
  quantidade: number
  valorUnitario: number
}

type DevolucaoEmitida = {
  id: string
  status: string
  numero: string | null
  valorTotal: number
  caminhoDanfe: string | null
  erro: string | null
  criadaEm: string
  emitidaPor: string | null
  observacao: string | null
}

const ROTULO_STATUS: Record<string, string> = {
  autorizado: "autorizada",
  processando_autorizacao: "processando",
  erro_autorizacao: "recusada",
  cancelado: "cancelada",
  denegado: "denegada",
}

/**
 * NF-e de devolução de compra: a loja devolve ao fornecedor parte (ou toda) a
 * mercadoria desta nota. Impostos, frete e desconto vão proporcionais à
 * quantidade, calculados no servidor a partir do XML. Não mexe no estoque nem
 * no contas a pagar.
 */
function DevolucaoAoFornecedor({
  itens,
  fornecedorUf,
  devolucoes,
}: {
  itens: ItemParaDevolver[]
  fornecedorUf: string | null
  devolucoes: DevolucaoEmitida[]
}) {
  const fetcher = useFetcher<RespostaAction>()
  const [aberto, setAberto] = useState(false)
  const [quantidades, setQuantidades] = useState<Record<string, string>>({})
  const [motivo, setMotivo] = useState("")
  const [frete, setFrete] = useState<string>(FRETE_SEM_TRANSPORTE)

  const enviando = fetcher.state !== "idle"
  const resposta = fetcher.data?.intencao === "devolverAoFornecedor" ? fetcher.data : null

  const linhas = itens
    .map((i) => ({ item: i, quantidade: interpretarValor(quantidades[i.nItem] ?? "") ?? 0 }))
    .filter((l) => l.quantidade > 0)
  const excedida = linhas.find((l) => l.quantidade > l.item.quantidade)
  const valorDosProdutos = linhas.reduce((soma, l) => soma + l.quantidade * l.item.valorUnitario, 0)
  const pronto = linhas.length > 0 && !excedida && motivo.trim().length > 0

  function emitir() {
    const form = new FormData()
    form.set("intencao", "devolverAoFornecedor")
    form.set(
      "linhas",
      JSON.stringify(linhas.map((l) => ({ nItem: l.item.nItem, quantidade: l.quantidade })))
    )
    form.set("motivo", motivo)
    form.set("frete", frete)
    fetcher.submit(form, { method: "post" })
  }

  return (
    <div className="rounded-lg border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Undo2 className="size-4 text-muted-foreground" aria-hidden />
        <h2 className="text-sm font-semibold">Devolução ao fornecedor</h2>
        {!aberto ? (
          <Button type="button" size="sm" variant="outline" className="ml-auto" onClick={() => setAberto(true)}>
            Devolver itens
          </Button>
        ) : null}
      </div>

      {devolucoes.length > 0 ? (
        <ul className="mt-3 space-y-1.5 text-xs">
          {devolucoes.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Badge variant={d.status === "autorizado" ? "secondary" : d.status === "erro_autorizacao" ? "destructive" : "outline"}>
                {ROTULO_STATUS[d.status] ?? d.status}
              </Badge>
              <span>
                {d.numero ? `NF-e ${d.numero} · ` : ""}
                {moeda(d.valorTotal)} · {new Date(d.criadaEm).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}
                {d.emitidaPor ? ` · ${d.emitidaPor}` : ""}
              </span>
              {d.observacao ? <span className="text-muted-foreground">{d.observacao}</span> : null}
              {d.caminhoDanfe ? (
                <a
                  href={d.caminhoDanfe}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                >
                  <Printer className="size-3.5" aria-hidden /> DANFE
                </a>
              ) : null}
              {d.status === "erro_autorizacao" && d.erro ? (
                <span className="basis-full text-destructive">{d.erro}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {aberto ? (
        <div className="mt-3 space-y-3">
          <p className="text-xs text-muted-foreground">
            Informe quanto volta de cada item. ICMS, ST, IPI, frete e desconto vão proporcionais ao que a
            nota original trouxe. CFOP {fornecedorUf && fornecedorUf !== "DF" ? "6202 (6411 com ST)" : "5202 (5411 com ST)"}.
            Não mexe no estoque nem no contas a pagar.
          </p>
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b bg-muted/40 text-left text-muted-foreground">
                  <th className="px-2 py-1.5">Item</th>
                  <th className="px-2 py-1.5">Descrição</th>
                  <th className="px-2 py-1.5 text-right">Na nota</th>
                  <th className="px-2 py-1.5 text-right">Unit.</th>
                  <th className="w-28 px-2 py-1.5 text-right">Devolver</th>
                </tr>
              </thead>
              <tbody>
                {itens.map((i) => {
                  const digitado = interpretarValor(quantidades[i.nItem] ?? "") ?? 0
                  return (
                    <tr key={i.nItem} className="border-b last:border-0">
                      <td className="px-2 py-1.5 text-muted-foreground">{i.nItem}</td>
                      <td className="px-2 py-1.5">
                        {i.descricao} <span className="text-muted-foreground">({i.codigo})</span>
                      </td>
                      <td className="px-2 py-1.5 text-right">
                        {formatarQuantidade(i.quantidade)} {i.unidade}
                      </td>
                      <td className="px-2 py-1.5 text-right">{moeda(i.valorUnitario)}</td>
                      <td className="px-2 py-1">
                        <Input
                          inputMode="decimal"
                          value={quantidades[i.nItem] ?? ""}
                          onChange={(e) => setQuantidades((q) => ({ ...q, [i.nItem]: e.target.value }))}
                          placeholder="0"
                          className={cn("h-7 text-right text-xs", digitado > i.quantidade && "border-destructive")}
                        />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <label className="flex min-w-60 flex-1 flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Motivo</span>
              <Input value={motivo} onChange={(e) => setMotivo(e.target.value)} placeholder="Ex.: produto com defeito" />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Frete</span>
              <select
                value={frete}
                onChange={(e) => setFrete(e.target.value)}
                className="h-9 rounded-lg border border-input bg-transparent px-2 text-sm"
              >
                {MODALIDADES_FRETE.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.rotulo}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm">
              Produtos: <b>{moeda(valorDosProdutos)}</b>
              <span className="text-xs text-muted-foreground"> + impostos e despesas proporcionais</span>
            </span>
            <div className="ml-auto flex gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setAberto(false)} disabled={enviando}>
                Fechar
              </Button>
              <Button type="button" size="sm" onClick={emitir} disabled={!pronto || enviando}>
                {enviando ? "Emitindo…" : "Emitir NF-e de devolução"}
              </Button>
            </div>
          </div>
          {excedida ? (
            <p className="text-xs text-destructive">
              {excedida.item.descricao}: a nota tem só {formatarQuantidade(excedida.item.quantidade)} {excedida.item.unidade}.
            </p>
          ) : null}
          {resposta && !resposta.ok ? <p className="text-xs text-destructive">{resposta.erro}</p> : null}
          {resposta?.ok ? (
            <p className="text-xs text-emerald-600">
              Nota enviada — {ROTULO_STATUS[resposta.status] ?? resposta.status}. Ela aparece acima e em Notas emitidas.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
