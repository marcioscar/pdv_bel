import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"
import { data, redirect, useFetcher, useRevalidator, type ShouldRevalidateFunctionArgs } from "react-router"

import type { Route } from "./+types/pdv"
import type { loader as loaderPixPendentes } from "./pix.pendentes"
import { AjudaAtalhos } from "~/components/pdv/ajuda-atalhos"
import { ClienteDialogo, type ClienteResumo } from "~/components/pdv/cliente-dialogo"
import { CobrancaDialogo } from "~/components/pdv/cobranca-dialogo"
import { CondicaoDialogo } from "~/components/pdv/condicao-dialogo"
import { NotaDialogo, type NotaNoBalcao } from "~/components/pdv/nota-dialogo"
import { BarraAtalhos, type Atalho } from "~/components/pdv/barra-atalhos"
import { BarraComando, type ModoComando } from "~/components/pdv/barra-comando"
import { ListaItens } from "~/components/pdv/lista-itens"
import { PixDialogo, type PixNoBalcao } from "~/components/pdv/pix-dialogo"
import { PixEmEspera } from "~/components/pdv/pix-em-espera"
import { AutorizacaoDialogo, type Bloqueio } from "~/components/pdv/autorizacao-dialogo"
import {
  DEVOLUCAO_VAZIA,
  FinalizarDialogo,
  itensDaDevolucao,
  totalDaDevolucao,
  type DevolucaoNoFechamento,
} from "~/components/pdv/finalizar-dialogo"
import { PainelPagamento } from "~/components/pdv/painel-pagamento"
import { Topo } from "~/components/pdv/topo"
import { Kbd } from "~/components/ui/kbd"
import { caixaAberto } from "~/lib/caixa.server"
import { diaDeHoje } from "~/lib/dia"
import {
  avaliarVenda,
  avisarPedidoPendente,
  decidirAutorizacao,
  dividaDoCliente,
  pedirAutorizacao,
} from "~/lib/autorizacao.server"
import { db } from "~/lib/db.server"
import { enderecoDoApp } from "~/lib/env.server"
import { criarCliente, lerCliente, listarClientes } from "~/lib/clientes.server"
import { emitirParaVenda, type CobrancaDaVenda } from "~/lib/cobranca.server"
import { saldosPorProdutoELoja } from "~/lib/estoque.server"
import { contaDaLoja, listarLojas, lojaPeloDocumento, lojasPorCnpj } from "~/lib/lojas.server"
import { ultimoCustoPorProduto } from "~/lib/compras.server"
import { saldosDeCredito } from "~/lib/creditos.server"
import { modeloDaVenda, type ModeloNota } from "~/lib/fiscal"
import { ambienteFocus, focusConfigurada } from "~/lib/focus.server"
import { atualizarStatusDaNota, emitirDaVenda } from "~/lib/nota-fiscal.server"
import { SOMENTE_ATIVOS } from "~/lib/produtos.server"
import { autenticar, exigirUsuario } from "~/lib/sessao.server"
import {
  conferirVenda,
  lerPedido,
  precificar,
  registrarVenda,
} from "~/lib/vendas.server"
import { vendedoresDaLoja } from "~/lib/vendedores.server"
import {
  criarPixImediato,
  novoTxid,
  removerPixImediato,
} from "~/lib/pix.server"
import {
  cancelarPixPendente,
  criarPixPendente,
  ligarVigiaDoPix,
  marcarVisto,
  pixPendenteDaLoja,
  resolverPixPendente,
} from "~/lib/pix-pendente.server"
import {
  arredondar,
  interpretarValor,
  moeda,
  avisoDeQuantidade,
  interpretarQuantidade,
  quantidade as formatarQuantidade,
  quantidadeAceita,
} from "~/lib/moeda"
import {
  aprovacaoValida,
  formaEstendeCredito,
} from "~/lib/autorizacao"
import { imprimirDocumento } from "~/lib/impressao"
import { useAtalhosDeSecao } from "~/lib/navegacao"
import { ACOES_DE_GERENTE, ehGerente } from "~/lib/permissoes"
import { useRelogio, useTema } from "~/lib/tema"
import { focoEmMenu } from "~/lib/foco"
import { cn } from "~/lib/utils"
import {
  buscarProdutos,
  condicaoCabeNoTotal,
  CONDICOES_ATIVAS,
  criarIndice,
  DIVISAO_VAZIA,
  FORMA_MISTA,
  FORMA_TRANSFERENCIA,
  FORMAS_DE_CAIXA,
  FORMAS_PAGAMENTO,
  formaGeraCobranca,
  linhasDaDivisao,
  LIMITE_BUSCA_CAIXA,
  temPixNaDivisao,
  VALOR_MINIMO_BOLETO,
  interpretarComando,
  produtosPorCodigo,
  reduzirVenda,
  passaDoEstoque,
  totaisDaVenda,
  vendaVazia,
  type CondicaoPagamento,
  type DivisaoDoPagamento,
  type FormaPagamento,
  type ItemVenda,
  type ProdutoCatalogo,
} from "~/lib/pdv"

export function meta(_: Route.MetaArgs) {
  return [
    { title: "PDV — Vendas" },
    { name: "description", content: "Frente de caixa operada pelo teclado." },
  ]
}

const OBJECT_ID = /^[0-9a-fA-F]{24}$/

const CAIXA = "01"

/** Espera entre um documento e o outro na impressão em sequência. */
const ENTRE_IMPRESSOES = 1500

/**
 * Imprime vários documentos um após o outro.
 *
 * `imprimirDocumento` resolve assim que o iframe é montado, não quando a caixa
 * de impressão fecha — então dois disparos seguidos abrem dois diálogos ao mesmo
 * tempo e um se perde. O intervalo dá tempo de o primeiro assumir o foco.
 *
 * Com o Chrome do caixa em `--kiosk-printing` não há diálogo nenhum, e a espera
 * só separa os dois trabalhos na fila da impressora.
 */
async function imprimirEmSequencia(urls: string[]): Promise<string | null> {
  let problema: string | null = null

  for (const [indice, url] of urls.entries()) {
    if (indice > 0) {
      await new Promise((pronto) => setTimeout(pronto, ENTRE_IMPRESSOES))
    }
    const erro = await imprimirDocumento(url)
    // Guarda o primeiro erro e segue: falhar o comprovante não pode impedir o
    // cupom, que é o papel que o cliente leva.
    if (erro && !problema) problema = erro
  }

  return problema
}

export async function loader({ request }: Route.LoaderArgs) {
  const eu = await exigirUsuario(request)
  ligarVigiaDoPix()

  /**
   * Abrir o caixa é a primeira coisa do dia, antes de qualquer venda.
   *
   * O redirecionamento é a única forma que funciona: um aviso na tela seria
   * fechado sem ser lido, e o dia inteiro correria com a gaveta sem ponto de
   * partida — a conferência da noite acusaria falta do valor do troco, e depois
   * de algumas noites assim ninguém mais confere.
   *
   * Custa uma consulta por carregamento do caixa, e é uma busca por índice que
   * para no primeiro documento. A tela de abertura volta para cá sozinha.
   */
  if (!(await caixaAberto(eu.loja, diaDeHoje()))) {
    throw redirect("/fechamento?abrir=caixa")
  }

  // O catálogo inteiro vai para o cliente para a busca responder sem latência
  // por tecla. Acima de ~5 mil produtos, trocar por busca no servidor.
  const [cadastro, saldosDaRede, lojasDaRede, clientes, vendedores, loja, lojaPorCnpj] = await Promise.all([
    db.produto.findMany({ where: SOMENTE_ATIVOS, orderBy: { descricao: "asc" } }),
    // A rede inteira numa agregação só: o saldo daqui e o das outras lojas,
    // que a busca mostra para o vendedor saber onde tem.
    saldosPorProdutoELoja(),
    listarLojas(),
    listarClientes(),
    // Poucos nomes, e vão inteiros para a tela pelo mesmo motivo do catálogo: o
    // caixa não pode esperar a rede para ver de quem é a comissão que digitou.
    vendedoresDaLoja(eu.loja),
    db.loja.findUnique({ where: { codigo: eu.loja }, select: { emiteNotaFiscal: true } }),
    lojasPorCnpj(),
  ])

  /*
   * O estoque não é um campo do produto: é a soma dos movimentos. O custo
   * também não — é a última compra conhecida —, e vem junto porque é ele que
   * vale quando a saída é para outra loja da rede: a tela precisa mostrar o
   * mesmo número que o servidor vai gravar.
   */
  const custos = await ultimoCustoPorProduto(cadastro.map((p) => p.id))
  const creditos = await saldosDeCredito(clientes.map((c) => c.id))
  const outrasLojas = lojasDaRede.map((l) => l.codigo).filter((codigo) => codigo !== eu.loja)
  const produtos = cadastro.map((produto) => {
    const porLoja = saldosDaRede.get(produto.id)
    return {
      ...produto,
      estoque: porLoja?.get(eu.loja) ?? 0,
      estoqueNaRede: outrasLojas.map((codigo) => ({ loja: codigo, saldo: porLoja?.get(codigo) ?? 0 })),
      custo: custos.get(produto.id) ?? null,
    }
  })

  /**
   * `?retomar=<id>` traz de volta o carrinho de uma venda que o gerente liberou.
   *
   * Só as do PRÓPRIO operador e só as aprovadas e no prazo: com o id de outro na
   * URL, qualquer um herdaria a liberação alheia. As quantidades voltam, os
   * preços não — quem precifica é o catálogo, na hora de gravar, como em toda
   * venda deste sistema.
   */
  const parametros = new URL(request.url).searchParams
  const idParaRetomar = parametros.get("retomar")
  const retomada = idParaRetomar
    ? await db.autorizacao
        .findFirst({ where: { id: idParaRetomar, solicitanteId: eu.id } })
        .then((a) => (a && aprovacaoValida(a) ? a : null))
        .catch(() => null)
    : null

  /**
   * `?repetir=<id>` monta o carrinho a partir de uma compra anterior.
   *
   * É a resposta ao telefone: "manda o de sempre". Vem do histórico do cliente,
   * e por isso aceita venda de QUALQUER loja que este operador alcança — o
   * cliente comprou na QI e ligou para a SDS, e o pedido é o mesmo.
   *
   * O desconto NÃO volta: ele foi negociado naquela venda, às vezes com
   * liberação do gerente, e repetir o pedido não é repetir o acordo. Os preços
   * também não — quem precifica é o catálogo, na hora de fechar.
   */
  const idParaRepetir = parametros.get("repetir")
  const repeticao =
    idParaRepetir && OBJECT_ID.test(idParaRepetir)
      ? await db.venda
          .findFirst({ where: { id: idParaRepetir, loja: { in: eu.lojasPermitidas } } })
          .catch(() => null)
      : null
  /*
   * A compra do sistema antigo também se repete: para o cliente de anos, o "de
   * sempre" está lá. Só volta o item cujo código existe no catálogo de hoje —
   * o resto não tem produto para pôr no carrinho.
   */
  const repeticaoAntiga =
    idParaRepetir && OBJECT_ID.test(idParaRepetir) && !repeticao
      ? await db.vendaAntiga
          .findFirst({ where: { id: idParaRepetir, loja: { in: eu.lojasPermitidas } } })
          .catch(() => null)
      : null

  return {
    eu,
    produtos,
    vendedores,
    /*
     * O que o caixa precisa saber sobre nota fiscal: se esta loja emite e se
     * vale como documento. A conferência do F10 usa isso para dizer, ANTES de
     * fechar, o que vai sair — e o que não vai.
     */
    fiscal: {
      emite: Boolean(loja?.emiteNotaFiscal) && focusConfigurada(),
      producao: ambienteFocus() === "producao",
    },
    /*
     * `lojaDaRede` sai daqui derivado do CNPJ, e não de um campo do cadastro:
     * cliente cujo documento é o de uma loja da rede É aquela loja. A tela usa
     * para trocar o painel de pagamento pelo de transferência; a regra de
     * verdade é cobrada de novo na gravação.
     */
    clientes: clientes.map((c) => ({
      id: c.id,
      nome: c.nome,
      nomeFantasia: c.nomeFantasia,
      cpfCnpj: c.cpfCnpj,
      cidade: c.cidade,
      uf: c.uf,
      lojaDaRede: lojaPorCnpj.get(c.cpfCnpj.replace(/\D/g, "")) ?? null,
      // O saldo a favor dele. Vai junto do catálogo pela mesma razão: o caixa
      // não pode esperar a rede para saber quanto o cliente tem de crédito.
      credito: creditos.get(c.id) ?? 0,
    })),
    // Os dois caminhos que trazem carrinho pronto entram pela mesma porta; o que
    // muda é a origem, e é ela que decide se há liberação junto.
    retomada: retomada
      ? {
          origem: "autorizacao" as const,
          id: retomada.id,
          numero: null,
          quando: null,
          desconto: retomada.desconto,
          clienteId: retomada.clienteId,
          itens: retomada.itens.map((item) => ({
            produtoId: item.produtoId,
            quantidade: item.quantidade,
          })),
        }
      : repeticao
        ? {
            origem: "repeticao" as const,
            id: repeticao.id,
            numero: repeticao.numero,
            quando: repeticao.criadaEm.toISOString(),
            desconto: 0,
            clienteId: repeticao.clienteId,
            itens: repeticao.itens.map((item) => ({
              produtoId: item.produtoId,
              quantidade: item.quantidade,
            })),
          }
        : repeticaoAntiga
          ? {
              origem: "repeticao" as const,
              id: repeticaoAntiga.id,
              numero: null,
              quando: repeticaoAntiga.data.toISOString(),
              desconto: 0,
              clienteId: repeticaoAntiga.clienteId,
              itens: repeticaoAntiga.itens.flatMap((item) =>
                item.produtoId ? [{ produtoId: item.produtoId, quantidade: item.quantidade }] : []
              ),
            }
          : null,
  }
}

export async function action({ request }: Route.ActionArgs) {
  const eu = await exigirUsuario(request)

  // Cadastro de cliente vem como formulário; a venda vem como JSON.
  if (request.headers.get("content-type")?.includes("form")) {
    const resultado = await criarCliente(lerCliente(await request.formData()), {
      loja: eu.loja,
    })
    if (!resultado.ok) {
      return data({ ok: false as const, tipo: "cliente" as const, erro: resultado.erro }, { status: 400 })
    }
    const { id, nome, nomeFantasia, cpfCnpj, cidade, uf } = resultado.cliente
    return {
      ok: true as const,
      tipo: "cliente" as const,
      cliente: {
        id,
        nome,
        nomeFantasia,
        cpfCnpj,
        cidade,
        uf,
        // Cadastrar a loja da rede aqui no balcão é caminho legítimo, e sem
        // isto ela voltaria como cliente comum até a próxima recarga da tela.
        lojaDaRede: (await lojaPeloDocumento(cpfCnpj))?.codigo ?? null,
        // Cadastro que acabou de nascer não tem histórico, então não tem saldo.
        credito: 0,
      },
    }
  }

  let bruto: unknown
  try {
    bruto = await request.json()
  } catch {
    return data(
      { ok: false as const, tipo: "venda" as const, erro: "Requisição inválida" },
      { status: 400 }
    )
  }

  // --- Situação do cliente: alimenta o aviso mostrado ao vincular no carrinho ---
  if ((bruto as { intencao?: string })?.intencao === "situacaoCliente") {
    const clienteId = String((bruto as { clienteId?: string }).clienteId ?? "")
    const divida = await dividaDoCliente(clienteId || null)
    return {
      ok: true as const,
      tipo: "situacaoCliente" as const,
      clienteId,
      divida: {
        valor: divida.valor,
        parcelas: divida.parcelas,
        diasAtraso: divida.diasAtraso,
      },
    }
  }

  // --- Abre o pedido de liberação e guarda o carrinho para o vendedor retomar ---
  if ((bruto as { intencao?: string })?.intencao === "pedirAutorizacao") {
    const pedido = lerPedido(bruto)
    if (!pedido) {
      return data(
        { ok: false as const, tipo: "autorizacao" as const, erro: "Dados inválidos" },
        { status: 400 }
      )
    }

    // Os preços vêm do catálogo, como na venda: o gerente precisa decidir sobre
    // os mesmos números que serão cobrados, não sobre os que a tela mandou.
    const preco = await precificar(pedido.itens, pedido.desconto)
    if (!preco.ok) {
      return data(
        { ok: false as const, tipo: "autorizacao" as const, erro: preco.erro },
        { status: 400 }
      )
    }

    const avaliacao = await avaliarVenda({
      clienteId: pedido.clienteId,
      subtotal: preco.subtotal,
      desconto: pedido.desconto,
      forma: pedido.forma,
    })
    if (avaliacao.motivos.length === 0) {
      return data(
        {
          ok: false as const,
          tipo: "autorizacao" as const,
          erro: "Esta venda não precisa de liberação",
        },
        { status: 400 }
      )
    }

    const cliente = pedido.clienteId
      ? await db.cliente.findUnique({ where: { id: pedido.clienteId } })
      : null

    const criada = await pedirAutorizacao({
      loja: eu.loja,
      caixa: CAIXA,
      solicitanteId: eu.id,
      solicitante: eu.nome,
      motivos: avaliacao.motivos,
      itens: preco.itens,
      subtotal: preco.subtotal,
      desconto: pedido.desconto,
      total: preco.total,
      descontoPercentual: avaliacao.descontoPercentual,
      cliente: cliente
        ? { id: cliente.id, nome: cliente.nome, cpfCnpj: cliente.cpfCnpj }
        : null,
      divida: avaliacao.divida,
    })

    /**
     * Só ESTE caminho avisa. A liberação com a senha no caixa também cria um
     * pedido, mas nasce decidida: mandar o aviso ali faria o celular do gerente
     * apitar sobre uma venda que ele mesmo acabou de liberar de pé no balcão.
     *
     * Em segundo plano, e não `await`: o vendedor recebe a confirmação no tempo
     * do banco, não no da rede do Telegram. Se o aviso falhar, o pedido continua
     * na fila — o gerente o vê ao abrir a tela.
     */
    avisarPedidoPendente(criada, new URL("/admin/autorizacoes", enderecoDoApp(request)).href)

    return { ok: true as const, tipo: "autorizacao" as const, autorizacaoId: criada.id }
  }

  /**
   * --- O gerente presente libera na hora, com a senha dele no próprio caixa ---
   *
   * Atalho para quando não há tempo de esperar o celular, e a saída para quando
   * ninguém responde. Vale o mesmo rastro do outro caminho: o pedido é criado e
   * decidido no mesmo instante, com `decididaOnde: "caixa"` — é o que permite
   * depois distinguir quem decide olhando a venda de quem libera tudo de longe.
   *
   * A senha do gerente NÃO troca a sessão: quem está logado continua sendo o
   * vendedor, e a venda sai no nome dele. Trocar a sessão faria o histórico
   * dizer que foi o gerente quem vendeu.
   */
  if ((bruto as { intencao?: string })?.intencao === "autorizarNoCaixa") {
    const corpo = bruto as { email?: string; senha?: string }
    const pedido = lerPedido(bruto)
    if (!pedido || typeof corpo.email !== "string" || typeof corpo.senha !== "string") {
      return data(
        { ok: false as const, tipo: "autorizacao" as const, erro: "Dados inválidos" },
        { status: 400 }
      )
    }

    const login = await autenticar(corpo.email, corpo.senha)
    if (!login.ok) {
      return data(
        { ok: false as const, tipo: "autorizacao" as const, erro: login.erro },
        { status: 401 }
      )
    }

    const gerente = await db.usuario.findUnique({ where: { id: login.usuarioId } })
    if (!gerente || !ehGerente(gerente.papel)) {
      return data(
        {
          ok: false as const,
          tipo: "autorizacao" as const,
          erro: ACOES_DE_GERENTE.decidirAutorizacoes,
        },
        { status: 403 }
      )
    }

    const preco = await precificar(pedido.itens, pedido.desconto)
    if (!preco.ok) {
      return data(
        { ok: false as const, tipo: "autorizacao" as const, erro: preco.erro },
        { status: 400 }
      )
    }

    const avaliacao = await avaliarVenda({
      clienteId: pedido.clienteId,
      subtotal: preco.subtotal,
      desconto: pedido.desconto,
      forma: pedido.forma,
    })
    if (avaliacao.motivos.length === 0) {
      return data(
        {
          ok: false as const,
          tipo: "autorizacao" as const,
          erro: "Esta venda não precisa de liberação",
        },
        { status: 400 }
      )
    }

    const cliente = pedido.clienteId
      ? await db.cliente.findUnique({ where: { id: pedido.clienteId } })
      : null

    const criada = await pedirAutorizacao({
      loja: eu.loja,
      caixa: CAIXA,
      solicitanteId: eu.id,
      solicitante: eu.nome,
      motivos: avaliacao.motivos,
      itens: preco.itens,
      subtotal: preco.subtotal,
      desconto: pedido.desconto,
      total: preco.total,
      descontoPercentual: avaliacao.descontoPercentual,
      cliente: cliente
        ? { id: cliente.id, nome: cliente.nome, cpfCnpj: cliente.cpfCnpj }
        : null,
      divida: avaliacao.divida,
    })

    await decidirAutorizacao({
      id: criada.id,
      decisao: "aprovada",
      quem: { id: gerente.id, nome: gerente.nome },
      onde: "caixa",
      observacao: null,
    })

    return {
      ok: true as const,
      tipo: "autorizadaNoCaixa" as const,
      autorizacaoId: criada.id,
      gerente: gerente.nome,
    }
  }

  // Emissão do boleto da venda a prazo, disparada logo após a venda gravar.
  if ((bruto as { intencao?: string })?.intencao === "cobranca") {
    const vendaId = String((bruto as { vendaId?: string }).vendaId ?? "")
    try {
      return {
        ok: true as const,
        tipo: "cobranca" as const,
        cobrancas: await emitirParaVenda(vendaId),
        vendaId,
      }
    } catch (erro) {
      return data(
        {
          ok: false as const,
          tipo: "cobranca" as const,
          erro: erro instanceof Error ? erro.message : "Falha ao emitir a cobrança",
        },
        { status: 400 }
      )
    }
  }

  /*
   * Tentar de novo a nota que não saiu no fechamento, sem sair do caixa. O
   * mesmo `emitirNaVenda` do fechamento: o `ref` da venda faz a Focus reenviar
   * a que foi recusada em vez de abrir outra.
   */
  if ((bruto as { intencao?: string })?.intencao === "reemitirNota") {
    const eu = await exigirUsuario(request)
    const vendaId = String((bruto as { vendaId?: string }).vendaId ?? "")
    return { ok: true as const, tipo: "nota" as const, vendaId, nota: await emitirNaVenda(vendaId, eu.nome) }
  }

  // --- Pix no balcão: cria a cobrança pelo total recalculado do banco ---
  if ((bruto as { intencao?: string })?.intencao === "pixCriar") {
    const pedido = lerPedido(bruto)
    if (!pedido) {
      return data({ ok: false as const, tipo: "pix" as const, erro: "Dados inválidos" }, { status: 400 })
    }

    /**
     * TODAS as regras da gravação são cobradas AQUI, antes de existir um QR.
     *
     * No Pix a venda só é gravada depois de o banco confirmar o pagamento. Uma
     * regra cobrada só lá — caixa fechado, estoque, liberação do gerente,
     * cliente da rede, crédito que não existe, vendedor errado — faria o
     * cliente pagar e a venda ser recusada em seguida: dinheiro recebido sem
     * venda, o pior desfecho possível no balcão. Recusar antes do QR custa uma
     * consulta; recusar depois custa um estorno.
     *
     * Antes cada regra era repetida aqui à mão, e as que ficaram de fora
     * (cliente, liberação, crédito) simplesmente não existiam no Pix.
     */
    /*
     * A venda mista com Pix passa por aqui também: o QR cobra só a linha dele,
     * e as outras partes já foram recebidas no balcão. Qualquer outra forma
     * que chegue a este caminho vira Pix, como sempre foi.
     */
    const mista = pedido.forma === FORMA_MISTA
    const conferida = await conferirVenda(
      {
        ...pedido,
        forma: mista ? FORMA_MISTA : "pix",
        loja: eu.loja,
        caixa: CAIXA,
        operador: eu.nome,
      },
      { antesDoQr: true }
    )
    if (!conferida.ok) {
      // A recusa com saída abre o pedido ao gerente, como na venda comum.
      if ("precisaAutorizacao" in conferida) {
        return data(
          {
            ok: false as const,
            tipo: "bloqueio" as const,
            erro: conferida.erro,
            motivos: conferida.motivos,
            divida: conferida.divida,
            descontoPercentual: conferida.descontoPercentual,
          },
          { status: 400 }
        )
      }
      return data({ ok: false as const, tipo: "pix" as const, erro: conferida.erro }, { status: 400 })
    }

    // O Pix cobra o que falta depois do crédito a favor, não o total — e, na
    // venda mista, só a parte dele.
    const valorDoPix = conferida.pix
    if (mista && valorDoPix <= 0) {
      return data(
        { ok: false as const, tipo: "pix" as const, erro: "A divisão não tem parte em Pix" },
        { status: 400 }
      )
    }
    if (valorDoPix <= 0) {
      return data(
        {
          ok: false as const,
          tipo: "pix" as const,
          erro: "O crédito do cliente cobre a venda toda — não há o que cobrar por Pix",
        },
        { status: 400 }
      )
    }

    try {
      // A chave Pix é da conta da loja: cobrar na conta errada põe o dinheiro
      // no CNPJ errado.
      const conta = await contaDaLoja(eu.loja)
      const cobranca = await criarPixImediato({
        conta,
        txid: novoTxid(),
        valor: valorDoPix,
        expiracaoSegundos: 900,
        solicitacao: `${eu.loja} caixa ${CAIXA} - BrasSaco Embalagens`,
      })

      /*
       * O pedido fica guardado junto da cobrança: é dele que a venda nasce
       * quando o Pix entrar, esteja a tela onde estiver. Sem conseguir guardar,
       * a cobrança sai do ar — um QR sem pedido seria dinheiro sem venda.
       */
      try {
        await criarPixPendente({
          txid: cobranca.txid,
          loja: eu.loja,
          caixa: CAIXA,
          conta,
          operador: eu.nome,
          total: valorDoPix,
          pedido: {
            ...pedido,
            forma: mista ? FORMA_MISTA : "pix",
            emitirNota: Boolean((bruto as { emitirNota?: unknown }).emitirNota),
          },
          expiracaoSegundos: cobranca.expiracaoSegundos || 900,
        })
      } catch (erro) {
        await removerPixImediato(cobranca.txid, conta).catch(() => null)
        throw erro
      }

      return { ok: true as const, tipo: "pix" as const, cobranca, total: valorDoPix }
    } catch (erro) {
      return data(
        {
          ok: false as const,
          tipo: "pix" as const,
          erro: erro instanceof Error ? erro.message : "Falha ao criar a cobrança Pix",
        },
        { status: 400 }
      )
    }
  }

  // --- Pix no balcão: confere ou cancela. Quem grava a venda é o servidor ---
  const intencaoPix = (bruto as { intencao?: string })?.intencao
  if (intencaoPix === "pixConferir" || intencaoPix === "pixCancelar") {
    const txid = String((bruto as { txid?: string }).txid ?? "")
    if (!/^[a-zA-Z0-9]{26,35}$/.test(txid)) {
      return data({ ok: false as const, tipo: "pixStatus" as const, erro: "Dados inválidos" }, { status: 400 })
    }

    /*
     * Só o txid vem da tela. O pedido é o que foi guardado quando a cobrança
     * nasceu — o carrinho da tela pode já ser o do próximo cliente. E a loja
     * vem da sessão: não se confere nem se cancela o Pix de outra loja.
     */
    const pendente = await pixPendenteDaLoja(txid, eu.loja)
    if (!pendente) {
      return data(
        { ok: false as const, tipo: "pixStatus" as const, erro: "Cobrança não encontrada nesta loja" },
        { status: 400 }
      )
    }

    let resolvido
    try {
      if (intencaoPix === "pixCancelar") {
        const cancelamento = await cancelarPixPendente(pendente)
        if (cancelamento.aindaAtiva) {
          return data(
            { ok: false as const, tipo: "pixStatus" as const, erro: cancelamento.erro },
            { status: 400 }
          )
        }
        resolvido = cancelamento.pendente
      } else {
        resolvido = await resolverPixPendente(pendente)
      }
    } catch (erro) {
      return data(
        {
          ok: false as const,
          tipo: "pixStatus" as const,
          erro: erro instanceof Error ? erro.message : "Falha ao consultar o Pix no Inter",
        },
        { status: 400 }
      )
    }

    // Quem está com a janela aberta está vendo o desfecho: o aviso do canto
    // não precisa repetir. "falhou" fica sem visto — precisa de alguém olhando.
    if (["paga", "cancelada", "expirada"].includes(resolvido.situacao)) {
      await marcarVisto(resolvido.id, eu.loja)
    }

    if (resolvido.situacao === "paga" && resolvido.vendaId && resolvido.vendaNumero) {
      return {
        ok: true as const,
        tipo: "pixStatus" as const,
        pago: true as const,
        numero: resolvido.vendaNumero,
        vendaId: resolvido.vendaId,
        pagoEm: resolvido.pagoEm?.toISOString() ?? null,
      }
    }

    return {
      ok: true as const,
      tipo: "pixStatus" as const,
      pago: false as const,
      situacao: resolvido.situacao,
      cancelada: resolvido.situacao === "cancelada" || resolvido.situacao === "expirada",
      motivo:
        resolvido.situacao === "falhou"
          ? `Pix pago, mas a venda NÃO foi gravada: ${resolvido.erro ?? "motivo desconhecido"}`
          : resolvido.situacao === "gravando"
            ? "Pagamento confirmado — gravando a venda…"
            : resolvido.situacao === "expirada"
              ? "A cobrança expirou sem pagamento"
              : "Aguardando o pagamento do cliente",
    }
  }

  // --- Aviso do canto: o operador viu o desfecho de um Pix em segundo plano ---
  if (intencaoPix === "pixVisto") {
    const id = String((bruto as { id?: string }).id ?? "")
    if (/^[0-9a-fA-F]{24}$/.test(id)) await marcarVisto(id, eu.loja)
    return { ok: true as const, tipo: "pixVisto" as const }
  }

  const pedido = lerPedido(bruto)
  if (!pedido) {
    return data(
      { ok: false as const, tipo: "venda" as const, erro: "Dados da venda inválidos" },
      { status: 400 }
    )
  }

  const resultado = await registrarVenda({
    ...pedido,
    loja: eu.loja,
    caixa: CAIXA,
    operador: eu.nome,
  })

  if (resultado.ok) {
    /*
     * A nota sai aqui, com a venda recém-gravada — e o que ela devolve é o
     * endereço do DANFE, que a tela manda para a mesma bobina do cupom.
     *
     * A emissão NÃO pode derrubar a venda: ela já aconteceu, o dinheiro entrou e
     * o estoque saiu. Falha da SEFAZ, da Focus ou da internet vira nota pendente
     * e cupom não fiscal impresso — nunca uma venda perdida no balcão.
     */
    /*
     * Emitir é escolha de quem fecha, e vem no próprio pedido. Fora do balcão
     * ela raramente muda; no balcão, muda: venda que o cliente não quer nota,
     * conferência de caixa, teste. Quando não vier, o padrão da tela é o que
     * vale — e ele já leva em conta o modelo.
     */
    const querNota =
      typeof bruto === "object" && bruto !== null && "emitirNota" in bruto
        ? Boolean((bruto as { emitirNota?: unknown }).emitirNota)
        : true

    const nota = querNota ? await emitirNaVenda(resultado.vendaId, eu.nome) : null
    return { ...resultado, tipo: "venda" as const, nota }
  }

  // A recusa por falta de liberação tem tipo próprio: a tela abre o diálogo com
  // a dívida em vez de piscar uma mensagem de erro na barra de status.
  if ("precisaAutorizacao" in resultado) {
    return data(
      {
        ok: false as const,
        tipo: "bloqueio" as const,
        erro: resultado.erro,
        motivos: resultado.motivos,
        divida: resultado.divida,
        descontoPercentual: resultado.descontoPercentual,
      },
      { status: 400 }
    )
  }

  return data(
    { ok: false as const, tipo: "venda" as const, erro: resultado.erro },
    { status: 400 }
  )
}

/**
 * Emite a nota da venda que acabou de fechar, sem nunca lançar.
 *
 * Aguardar a resposta é proposital: a NFC-e autorizada vira o documento que o
 * cliente leva, e ele está de pé na frente do balcão. Quando não dá, a venda
 * segue e o cupom não fiscal sai no lugar — a nota fica na fila e aparece na
 * tela de Vendas para ser reenviada.
 */
async function emitirNaVenda(vendaId: string, operador: string) {
  try {
    /*
     * A NF-e sai daqui SEM frete — no fechamento não se pergunta, e depois de
     * autorizada não se corrige. Quem precisa dele desliga a nota na conferência
     * e emite pela tela de Vendas, que pergunta antes. A tela avisa disso ao
     * ligar a nota numa venda de empresa. A observação vem gravada na venda.
     */
    const resultado = await emitirDaVenda(vendaId, { emitidaPor: operador })
    if (!resultado.ok) {
      return {
        emitida: false as const,
        erro: resultado.erro,
        notaId: null,
        danfe: null,
        numero: null,
        modelo: null,
        teste: false,
        naTelaDeVendas: false,
      }
    }

    /*
     * A NF-e na Focus é assíncrona: a resposta do envio é "processando", e a
     * autorização chega segundos depois. Sem esperar, o fechamento entregava o
     * cupom não fiscal e a nota só aparecia autorizada quando alguém abria a
     * tela de Vendas — e o vendedor ia lá "emitir" a nota que já existia.
     * Pergunta algumas vezes; passado o prazo, ela segue pendente em Vendas.
     */
    let nota = await db.notaFiscalEmitida.findUnique({
      where: { id: resultado.notaId },
      select: { status: true, caminhoDanfe: true, numero: true, modelo: true, erro: true },
    })
    for (let tentativa = 0; tentativa < 8 && nota?.status === "processando_autorizacao"; tentativa++) {
      await new Promise((pronto) => setTimeout(pronto, 1500))
      await atualizarStatusDaNota(resultado.notaId)
      nota = await db.notaFiscalEmitida.findUnique({
        where: { id: resultado.notaId },
        select: { status: true, caminhoDanfe: true, numero: true, modelo: true, erro: true },
      })
    }

    const autorizada = nota?.status === "autorizado"

    /*
     * Com a nota autorizada em produção, o DANFE sai no lugar do cupom — NFC-e e
     * NF-e. A NF-e antes ficava só no botão da tela de Vendas, porque o DANFE dela
     * é A4; mas aí o balcão entregava o cupom não fiscal a quem pediu nota
     * (pedido do Marcio, 03/11/2026). A NF-e vai para a caixa de impressão, onde
     * se escolhe a impressora comum.
     *
     * Produção porque em homologação a SEFAZ carimba "SEM VALOR FISCAL" e troca a
     * descrição do primeiro item pela frase de teste: entregar isso ao cliente no
     * lugar do cupom seria pior do que não emitir nada.
     */
    const valeComoDocumento = autorizada && ambienteFocus() === "producao"

    return {
      emitida: autorizada,
      // A recusa que chegou na consulta (CSC, IE, NCM) vem junto, por extenso.
      erro: autorizada ? null : (nota?.erro ?? null),
      notaId: resultado.notaId,
      // O endereço é o NOSSO: a impressão do caixa busca o documento pelo
      // navegador, e a Focus não responde a pedido de outro domínio.
      danfe: valeComoDocumento ? `/notas/${resultado.notaId}/danfe` : null,
      numero: nota?.numero ?? null,
      modelo: nota?.modelo ?? null,
      // Emitida, mas o papel não sai daqui: nota de homologação não vale como
      // documento, então quem sai na bobina continua sendo o cupom.
      teste: autorizada && ambienteFocus() !== "producao",
      // O DANFE da NF-e é A4 e não vai para a bobina: quem a emitiu daqui
      // imprime na tela de Vendas.
      naTelaDeVendas: autorizada && nota?.modelo === "nfe",
    }
  } catch (erro) {
    console.error("[pdv] falha ao emitir a nota da venda", vendaId, erro)
    return {
      emitida: false as const,
      erro: "Falha ao emitir a nota",
      notaId: null,
      danfe: null,
      numero: null,
      modelo: null,
      teste: false,
      naTelaDeVendas: false,
    }
  }
}

/**
 * Revalidar depois de cada venda reenviaria os mil e poucos produtos sem
 * motivo, então gravação e navegação não recarregam o catálogo. Só a
 * atualização periódica do caixa (`useRevalidator`, ver `CATALOGO_A_CADA`)
 * passa: é a única que chega sem formulário e para a mesma URL.
 */
export function shouldRevalidate({ formMethod, currentUrl, nextUrl }: ShouldRevalidateFunctionArgs) {
  return !formMethod && currentUrl.href === nextUrl.href
}

/** De quanto em quanto tempo o caixa parado busca o catálogo de novo. */
const CATALOGO_A_CADA = 5 * 60_000
/** Ao voltar para a aba, atualiza se a última busca tiver mais que isto. */
const CATALOGO_AO_VOLTAR = 60_000

type Aviso = { texto: string; tipo: "erro" | "sucesso" } | null

export default function Pdv({ loaderData }: Route.ComponentProps) {
  const { eu, produtos, clientes, retomada, vendedores, fiscal } = loaderData

  const [venda, despachar] = useReducer(reduzirVenda, vendaVazia)
  const [entrada, setEntrada] = useState("")
  const [modo, setModo] = useState<ModoComando>("busca")
  const [indiceResultado, setIndiceResultado] = useState(0)
  /**
   * Pix é o padrão do balcão hoje — é a forma que mais sai, então é ela que abre
   * marcada. Volta a Pix a cada venda nova, não a cada abertura da conferência:
   * assim quem pré-escolhe com ⇧F3 enquanto passa os produtos não perde a escolha
   * ao apertar F10.
   */
  const [forma, setForma] = useState<FormaPagamento>("pix")
  // A finalização virou uma tela de conferência: abre com tudo decidido, e o
  // Enter grava. O valor recebido passou a ser digitado nela, não na barra de
  // comando — assim a barra volta a ser só busca de produto.
  const [finalizando, setFinalizando] = useState(false)
  const [recebidoTexto, setRecebidoTexto] = useState("")
  // O que vai em cada forma quando o pagamento é dividido (forma "misto").
  const [divisao, setDivisao] = useState<DivisaoDoPagamento>(DIVISAO_VAZIA)
  /** A venda leva Pix antecipado — sozinho ou numa parte da divisão. */
  const pagaComAntecipado =
    forma === "antecipado" ||
    (forma === FORMA_MISTA && linhasDaDivisao(divisao).some((l) => l.forma === "antecipado"))
  // Nasce vazio a cada venda, de propósito: ver `faltaVendedor` no diálogo.
  const [vendedorCodigo, setVendedorCodigo] = useState("")
  const [imprimirCupom, setImprimirCupom] = useState(true)
  /*
   * Emitir a nota é decisão desta venda, não do sistema. Começa DESLIGADA: o
   * padrão do balcão é o cupom não fiscal (decisão do Marcio, 22/10/2026), e o
   * operador liga com F7 quando o cliente pede a nota.
   */
  const [emitirNota, setEmitirNota] = useState(false)
  /*
   * NFC-e ou NF-e, quando quem fecha escolhe com F7. Null é o padrão de
   * `modeloDaVenda`: empresa e prazo de NF-e, o resto de NFC-e.
   */
  const [modeloNota, setModeloNota] = useState<ModeloNota | null>(null)
  /*
   * O CPF que o consumidor pede na nota, sem cadastro. Vive na venda, não no
   * cliente: quem pede crédito da Nota Legal informa o CPF e vai embora.
   */
  const [cpfNaNota, setCpfNaNota] = useState("")
  const [observacaoNota, setObservacaoNota] = useState("")
  /** Pix antecipado: quem fez o Pix na chave, declarado pelo vendedor. */
  const [pixPagador, setPixPagador] = useState("")
  const [erroFinalizacao, setErroFinalizacao] = useState<string | null>(null)
  const [ajudaAberta, setAjudaAberta] = useState(false)
  const [aviso, setAviso] = useState<Aviso>(null)
  const [cliente, setCliente] = useState<ClienteResumo | null>(null)
  /**
   * Vincular uma loja da rede muda o que está acontecendo: deixa de ser venda e
   * passa a ser a nota que acompanha uma carga. A forma acompanha sozinha —
   * pedir ao caixa que escolha "transferência" numa grade de pagamentos seria
   * pedir que ele classifique o que o cadastro já respondeu, e errar ali faria
   * o servidor recusar a venda inteira com uma mensagem que ele não pediu.
   *
   * Ao desvincular, volta ao padrão da tela em vez de ficar com a forma
   * anterior: o carrinho passou a ser de um cliente qualquer de novo.
   */
  /**
   * O crédito que o cliente escolheu abater nesta venda.
   *
   * Zera ao trocar (ou tirar) o cliente: o saldo é de quem estava vinculado, e
   * carregar o número adiante abateria o crédito de um na compra de outro.
   */
  const [creditoUsado, setCreditoUsado] = useState(0)

  useEffect(() => setCreditoUsado(0), [cliente?.id])
  /*
   * O que o cliente trouxe de volta nesta compra. Vive aqui, e não no diálogo,
   * porque viaja no pedido — e sai junto com a venda, como o CPF da nota.
   */
  const [devolucao, setDevolucao] = useState<DevolucaoNoFechamento>(DEVOLUCAO_VAZIA)

  const paraARede = cliente?.lojaDaRede != null
  useEffect(() => {
    setForma((atual) => {
      if (paraARede) return FORMA_TRANSFERENCIA
      return atual === FORMA_TRANSFERENCIA ? "pix" : atual
    })
  }, [paraARede])
  const [clienteAberto, setClienteAberto] = useState(false)
  // Vindo da conferência, o cadastro abre direto no formulário: a busca já foi
  // feita no combobox de lá.
  const [cadastroDireto, setCadastroDireto] = useState(false)
  const [clienteErro, setClienteErro] = useState<string | null>(null)
  // Clientes criados nesta sessão: o loader só revalida de tempos em tempos
  // (ver `CATALOGO_A_CADA`), então os novos ficam aqui até a próxima busca.
  const [novosClientes, setNovosClientes] = useState<ClienteResumo[]>([])
  // Condição escolhida na venda a prazo. Fica guardada para o painel mostrar o
  // prazo enquanto a venda é fechada; o servidor recalcula as datas na gravação.
  /**
   * A liberação do gerente que acompanha esta venda.
   *
   * Vem de dois lugares: de `?retomar=`, quando o vendedor volta a uma venda que
   * o gerente aprovou pelo app, ou da senha digitada no caixa. Vai junto no
   * payload da venda — o servidor confere de novo, porque um id vindo do
   * navegador não prova nada sozinho.
   */
  const [autorizacaoId, setAutorizacaoId] = useState<string | null>(null)
  /**
   * A situação do cliente, num fetcher só dela.
   *
   * Separado do principal porque a pergunta é feita ao vincular o cliente, no
   * meio da montagem do carrinho — e ela não pode disputar o mesmo fetcher com
   * a gravação da venda, que é o que aquele carrega.
   */
  const fetcherSituacao = useFetcher<typeof action>()

  /**
   * Dá baixa na liberação que acompanhava o carrinho.
   *
   * Chamada às cegas sempre que o carrinho esvazia — por venda gravada ou por
   * cancelamento —, porque a tela não tem como saber se a autorização foi
   * consumida: quem decide isso é a gravação, no servidor. A baixa filtra por
   * situação, então numa já "usada" ela não faz nada. Sem isto, a liberação de
   * uma venda abandonada ficava viva por doze horas, com o aviso no topo
   * oferecendo retomar uma venda que ninguém ia fechar.
   */
  const fetcherBaixa = useFetcher()
  const darBaixaNaLiberacao = useCallback(
    (id: string | null) => {
      if (!id) return
      fetcherBaixa.submit({ id }, { method: "post", action: "/autorizacoes" })
    },
    [fetcherBaixa]
  )

  const [bloqueio, setBloqueio] = useState<Bloqueio | null>(null)
  const [autorizacaoErro, setAutorizacaoErro] = useState<string | null>(null)

  const [condicao, setCondicao] = useState<CondicaoPagamento | null>(null)
  const [condicaoAberta, setCondicaoAberta] = useState(false)
  const [orcamentoAberto, setOrcamentoAberto] = useState(false)
  const [pix, setPix] = useState<{
    cobranca: PixNoBalcao | null
    criando: boolean
    erro: string | null
    concluida: { numero: number; pagoEm: string | null } | null
    motivoPendente: string | null
    /** Pix pago que não virou venda: o dinheiro pode estar na conta. */
    pagoSemVenda?: boolean
    /**
     * Na venda mista, a parte que já foi recebida em espécie antes do QR — para
     * o caixa dar o troco agora e saber o que devolver se o Pix não cair.
     */
    dinheiro?: { parte: number; recebido: number } | null
  } | null>(null)
  const [comprovante, setComprovante] = useState<{
    vendaNumero: number
    vendaId: string
    cobrancas: CobrancaDaVenda[]
    erro: string | null
    emitindo: boolean
  } | null>(null)
  /** O desfecho da nota pedida no fechamento: NF-e autorizada ou nota que não saiu. */
  const [notaNoBalcao, setNotaNoBalcao] = useState<NotaNoBalcao | null>(null)
  const { escuro, alternar: alternarTema } = useTema()
  const relogio = useRelogio()
  useAtalhosDeSecao(eu.papel, !ajudaAberta)

  const campo = useRef<HTMLInputElement>(null)
  const ultimaResposta = useRef<unknown>(null)

  const fetcher = useFetcher<typeof action>()
  const gravando = fetcher.state !== "idle"
  // Fetcher separado para o Pix: a consulta a cada 5s não pode interferir no
  // fetcher que grava venda e cadastra cliente.
  const fetcherPix = useFetcher<typeof action>()
  // Cancelar vai ao Inter e volta: até a resposta, o QR ainda pode estar valendo.
  const [cancelandoPix, setCancelandoPix] = useState(false)
  // Resposta do Pix já tratada. O efeito que as trata re-executa quando
  // `cancelandoPix` muda, e sem isto leria de novo a última consulta pendente
  // como se fosse a resposta do cancelamento — e o cancelar se perderia.
  const respostaPixTratada = useRef<unknown>(null)

  /**
   * Os Pix que seguem esperando com o caixa já livre. A lista vem do banco — a
   * vigia do servidor é quem pergunta ao Inter —, então consultar a cada
   * poucos segundos é barato.
   */
  const fetcherEspera = useFetcher<typeof loaderPixPendentes>()
  const fetcherEsperaRef = useRef(fetcherEspera)
  fetcherEsperaRef.current = fetcherEspera
  const atualizarPixEmEspera = useCallback(() => {
    if (fetcherEsperaRef.current.state === "idle") fetcherEsperaRef.current.load("/pix/pendentes")
  }, [])
  // Cancelar e "OK" do aviso: fetcher próprio, para não cruzar com o do QR.
  const fetcherAcaoEspera = useFetcher<typeof action>()
  const [cancelandoEspera, setCancelandoEspera] = useState<string | null>(null)
  // Some da tela na hora do "OK"; o banco confirma na próxima consulta.
  const [vistosAgora, setVistosAgora] = useState<string[]>([])

  const todosClientes = useMemo(
    // Depois de uma atualização do catálogo, o cliente criado aqui já vem do
    // servidor também: sem o filtro, apareceria duas vezes.
    () =>
      [...clientes, ...novosClientes.filter((novo) => !clientes.some((c) => c.id === novo.id))].sort((a, b) =>
        a.nome.localeCompare(b.nome, "pt-BR")
      ),
    [clientes, novosClientes]
  )

  const indice = useMemo(() => criarIndice(produtos), [produtos])
  const comando = useMemo(() => interpretarComando(entrada), [entrada])
  // Ao custo quando a saída é para outra loja da rede: o total da tela tem que
  // ser o que o servidor vai gravar, e lá `precificarAoCusto` é quem precifica.
  const totais = useMemo(
    () => totaisDaVenda(venda, { aoCusto: paraARede }),
    [venda, paraARede]
  )

  const devolucaoAbatida = paraARede
    ? 0
    : Math.min(totalDaDevolucao(devolucao), totais.total)
  /*
   * O crédito do saldo cobre só o que a devolução deixou: escolhido antes de
   * ela entrar, ele passaria do total e o servidor recusaria a venda.
   */
  const creditoDoSaldo = arredondar(
    Math.max(0, Math.min(creditoUsado, totais.total - devolucaoAbatida))
  )
  const devolucaoDoPedido = useMemo(
    () =>
      !paraARede && devolucao.linhas.length > 0
        ? { itens: itensDaDevolucao(devolucao), motivo: devolucao.motivo }
        : null,
    [devolucao, paraARede]
  )

  const resultados = useMemo(() => {
    if (modo !== "busca") return []
    if (comando.tipo === "texto") return buscarProdutos(indice, comando.termo, LIMITE_BUSCA_CAIXA)
    if (comando.tipo === "codigo") {
      // 55 códigos do catálogo se repetem: quando o código é ambíguo o operador
      // escolhe na lista em vez de a venda receber o produto errado.
      const achados = produtosPorCodigo(produtos, comando.codigo)
      return achados.length > 1 ? achados : []
    }
    return []
  }, [modo, comando, indice, produtos])

  /**
   * O produto que o código digitado já identifica sozinho.
   *
   * Vai para a barra enquanto se digita — sem lista, sem tecla a mais: o Enter
   * continua adicionando direto. Quem sabe o código de cor nem olha; quem
   * errou um dígito vê a descrição errada antes de o item entrar, e quem pediu
   * o que acabou vê "sem estoque" com o cliente ainda escolhendo, em vez de
   * levar a recusa depois do Enter.
   *
   * Só com UM achado: código ambíguo já abre a lista, e prévia junto seria
   * dizer duas coisas ao mesmo tempo sobre o mesmo código.
   */
  const previa = useMemo(() => {
    if (modo !== "busca" || comando.tipo !== "codigo") return null
    const achados = produtosPorCodigo(produtos, comando.codigo)
    return achados.length === 1 ? achados[0] : null
  }, [modo, comando, produtos])

  const avisar = useCallback((texto: string, tipo: "erro" | "sucesso") => {
    setAviso({ texto, tipo })
  }, [])

  useEffect(() => {
    if (!aviso) return
    const id = setTimeout(() => setAviso(null), 4000)
    return () => clearTimeout(id)
  }, [aviso])

  useEffect(() => setIndiceResultado(0), [entrada])

  // O campo de comando é o único ponto de foco da tela.
  const focar = useCallback(() => campo.current?.focus(), [])

  useEffect(() => {
    if (
      !ajudaAberta &&
      !clienteAberto &&
      !comprovante &&
      !pix &&
      !condicaoAberta &&
      !orcamentoAberto &&
      !finalizando
    ) {
      focar()
    }
  }, [ajudaAberta, clienteAberto, comprovante, pix, condicaoAberta, orcamentoAberto, finalizando, modo, focar])

  // Clicar num botão de atalho tira o foco do campo; devolvemos no frame seguinte
  // para que a próxima tecla continue caindo na barra de comando.
  const devolverFoco = useCallback(() => {
    if (ajudaAberta || clienteAberto || condicaoAberta || orcamentoAberto || finalizando) return
    // Menos quando o foco foi para um menu da barra de cima: puxado de volta,
    // o menu fechava no instante em que abria.
    requestAnimationFrame(() => {
      if (!focoEmMenu()) focar()
    })
  }, [ajudaAberta, clienteAberto, condicaoAberta, orcamentoAberto, finalizando, focar])

  const voltarParaBusca = useCallback(() => {
    setModo("busca")
    setEntrada("")
  }, [])

  /**
   * O aviso de quem passou do estoque. Não trava: a venda segue, o saldo fica
   * negativo e o gerente é avisado na gravação — é a mercadoria que chegou sem
   * a entrada lançada.
   */
  const avisarSemEstoque = useCallback(
    (item: { descricao: string; unidade: string; estoque: number }) => {
      avisar(
        `${item.descricao} — ${
          item.estoque <= 0
            ? "sem estoque"
            : `só há ${formatarQuantidade(item.estoque)} ${item.unidade}`
        }: o saldo vai ficar negativo e o gerente será avisado`,
        "erro"
      )
    },
    [avisar]
  )

  const adicionar = useCallback(
    (produto: ProdutoCatalogo, quantidade: number) => {
      // Entra mesmo sem estoque: a mercadoria pode ter chegado sem a entrada
      // lançada. O aviso diz que o saldo vai ficar negativo.
      const jaNoCarrinho =
        venda.itens.find((item) => item.produtoId === produto.id)?.quantidade ?? 0

      despachar({ tipo: "adicionar", produto, quantidade })
      setEntrada("")

      if (passaDoEstoque(produto.estoque, jaNoCarrinho + quantidade)) {
        avisarSemEstoque(produto)
        return
      }

      avisar(
        `${produto.descricao} · ${formatarQuantidade(quantidade)} ${produto.unidade}`,
        "sucesso"
      )
    },
    [avisar, avisarSemEstoque, venda.itens]
  )

  const concluir = useCallback(
    (valorRecebido: number | null, condicaoEscolhida: CondicaoPagamento | null = null) => {
      if (gravando) return
      tentativa.current = { recebido: valorRecebido, condicao: condicaoEscolhida }

      fetcher.submit(
        {
          // Só o que e quanto: o servidor busca os preços e recalcula os totais.
          itens: venda.itens.map((item) => ({
            produtoId: item.produtoId,
            quantidade: item.quantidade,
          })),
          desconto: totais.desconto,
          forma,
          // Só na venda mista; o servidor confere a soma contra o total dele.
          pagamentos: forma === FORMA_MISTA ? linhasDaDivisao(divisao) : null,
          recebido: valorRecebido,
          // Quanto o cliente quer abater do saldo que tem a favor. O servidor
          // confere contra o livro — aqui é só a escolha dele.
          creditoUsado: creditoDoSaldo,
          devolucao: devolucaoDoPedido,
          clienteId: cliente?.id ?? null,
          // Vai o id da condição, não as datas: os vencimentos são calculados no
          // servidor, para o prazo gravado ser sempre um dos que a empresa pratica.
          condicao: condicaoEscolhida?.id ?? null,
          vendedorCodigo,
          autorizacaoId,
          // A escolha da conferência viaja com a venda: o servidor não tem como
          // saber se este cliente quis nota.
          emitirNota,
          modeloNota,
          cpfNaNota,
          // Sem nota na conferência não há recado: o texto digitado antes de
          // girar para o cupom não fica esquecido dentro da venda.
          observacaoNota: emitirNota ? observacaoNota : null,
          pixPagador: pagaComAntecipado ? pixPagador : null,
        },
        { method: "post", encType: "application/json" }
      )
    },
    [
      autorizacaoId, cliente, cpfNaNota, creditoDoSaldo, devolucaoDoPedido, divisao, emitirNota,
      fetcher, forma, modeloNota, observacaoNota, pagaComAntecipado, pixPagador,
      gravando, totais.desconto, venda.itens, vendedorCodigo,
    ]
  )

  /**
   * Gera o QR no balcão: a venda em Pix, ou a mista que tem parte em Pix.
   *
   * A venda nasce do pedido guardado com a cobrança, então tudo que a
   * conferência decidiu vai agora — inclusive, na mista, as linhas e o
   * dinheiro entregue, que o servidor grava quando o Pix cair.
   */
  const gerarPix = useCallback(
    (valorRecebido: number | null) => {
      const mista = forma === FORMA_MISTA
      const linhas = mista ? linhasDaDivisao(divisao) : []
      const parte = linhas.find((l) => l.forma === "dinheiro")?.valor ?? 0
      tentativa.current = { recebido: valorRecebido, condicao: null }
      setPix({
        cobranca: null,
        criando: true,
        erro: null,
        concluida: null,
        motivoPendente: null,
        dinheiro: mista && parte > 0 && valorRecebido !== null ? { parte, recebido: valorRecebido } : null,
      })
      fetcher.submit(
        {
          intencao: "pixCriar",
          itens: venda.itens.map((i) => ({ produtoId: i.produtoId, quantidade: i.quantidade })),
          desconto: totais.desconto,
          forma: mista ? FORMA_MISTA : "pix",
          pagamentos: mista ? linhas : null,
          recebido: mista ? valorRecebido : null,
          emitirNota,
          modeloNota,
          cpfNaNota,
          // Sem nota na conferência não há recado: o texto digitado antes de
          // girar para o cupom não fica esquecido dentro da venda.
          observacaoNota: emitirNota ? observacaoNota : null,
          // A parte em Pix antecipado da divisão leva quem pagou junto.
          pixPagador: pagaComAntecipado ? pixPagador : null,
          vendedorCodigo,
          clienteId: cliente?.id ?? null,
          // O Pix cobra o que sobra depois da devolução e do crédito; o
          // servidor confere o saldo contra o livro antes de gerar o QR.
          creditoUsado: creditoDoSaldo,
          devolucao: devolucaoDoPedido,
          // Depois de uma liberação, é ela que deixa o Pix passar pela trava.
          autorizacaoId,
        },
        { method: "post", encType: "application/json" }
      )
    },
    [
      autorizacaoId, cliente, cpfNaNota, creditoDoSaldo, devolucaoDoPedido, divisao, emitirNota,
      fetcher, forma, modeloNota, observacaoNota, pagaComAntecipado, pixPagador,
      totais.desconto, venda.itens, vendedorCodigo,
    ]
  )

  /**
   * O carrinho como o servidor precisa ver para decidir sobre a liberação — os
   * mesmos campos da venda, porque é a mesma venda que ele vai avaliar.
   */
  /**
   * Como o fechamento foi tentado antes de esbarrar na trava.
   *
   * Guardado para o vendedor não ter de digitar tudo de novo depois de o gerente
   * liberar: o valor recebido em dinheiro e a condição do prazo já foram
   * informados uma vez, com o cliente esperando.
   */
  const tentativa = useRef<{
    recebido: number | null
    condicao: CondicaoPagamento | null
  } | null>(null)
  /** O dinheiro entregue na dividida com boleto, guardado enquanto a condição é escolhida. */
  const recebidoAntesDaCondicao = useRef<number | null>(null)
  const refazerAposLiberar = useRef(false)

  const pedidoDaAutorizacao = useCallback(
    () => ({
      itens: venda.itens.map((item) => ({
        produtoId: item.produtoId,
        quantidade: item.quantidade,
      })),
      desconto: totais.desconto,
      forma,
      recebido: null,
      clienteId: cliente?.id ?? null,
    }),
    [cliente, forma, totais.desconto, venda.itens]
  )

  const pedirLiberacao = useCallback(() => {
    fetcher.submit(
      { intencao: "pedirAutorizacao", ...pedidoDaAutorizacao() },
      { method: "post", encType: "application/json" }
    )
  }, [fetcher, pedidoDaAutorizacao])

  const liberarNoCaixa = useCallback(
    (email: string, senha: string) => {
      fetcher.submit(
        { intencao: "autorizarNoCaixa", email, senha, ...pedidoDaAutorizacao() },
        { method: "post", encType: "application/json" }
      )
    },
    [fetcher, pedidoDaAutorizacao]
  )

  // O carrinho só é limpo depois de o servidor confirmar a gravação.
  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return
    if (ultimaResposta.current === fetcher.data) return
    ultimaResposta.current = fetcher.data
    const resposta = fetcher.data

    if (resposta.tipo === "cliente") {
      if (!resposta.ok) {
        setClienteErro(resposta.erro)
        return
      }
      setClienteErro(null)
      setNovosClientes((atuais) => [...atuais, resposta.cliente])
      setCliente(resposta.cliente)
      setClienteAberto(false)
      setCadastroDireto(false)
      setErroFinalizacao(null)
      avisar(`${resposta.cliente.nome} cadastrado e vinculado à venda`, "sucesso")
      return
    }

    if (resposta.tipo === "pix") {
      if (!resposta.ok) {
        setPix((atual) => ({
          cobranca: null,
          criando: false,
          erro: resposta.erro,
          concluida: null,
          motivoPendente: null,
          dinheiro: atual?.dinheiro ?? null,
        }))
        return
      }
      setPix((atual) => ({
        cobranca: { ...resposta.cobranca, valor: resposta.total },
        criando: false,
        erro: null,
        concluida: null,
        motivoPendente: null,
        dinheiro: atual?.dinheiro ?? null,
      }))
      return
    }

    if (resposta.tipo === "nota" && "nota" in resposta) {
      const n = resposta.nota
      setNotaNoBalcao((atual) =>
        atual === null || atual.vendaId !== resposta.vendaId
          ? atual
          : {
              ...atual,
              modelo: n.modelo ?? atual.modelo,
              notaId: n.notaId ?? atual.notaId,
              numero: n.numero,
              emitida: n.emitida,
              teste: n.teste,
              erro: n.emitida ? null : (n.erro ?? "A SEFAZ ainda não respondeu"),
              emitindo: false,
            }
      )
      if (n.danfe) {
        imprimirDocumento(n.danfe).then((erro) => {
          if (erro) avisar(erro, "erro")
        })
      }
      return
    }

    // Antes da checagem genérica: a falha da emissão pertence ao comprovante,
    // não à barra de status — a venda já está gravada.
    if (resposta.tipo === "cobranca") {
      const atualizacao = resposta.ok
        ? { cobrancas: resposta.cobrancas, erro: null, emitindo: false }
        : { cobrancas: [], erro: resposta.erro, emitindo: false }

      setComprovante((atual) => (atual === null ? null : { ...atual, ...atualizacao }))
      return
    }

    // O pedido foi para a fila: o caixa é liberado para o próximo cliente, e o
    // carrinho fica guardado no servidor até o gerente responder.
    if (resposta.tipo === "autorizacao") {
      if (!resposta.ok) {
        setAutorizacaoErro(resposta.erro)
        return
      }
      setBloqueio(null)
      setAutorizacaoErro(null)
      setAutorizacaoId(null)
      despachar({ tipo: "limpar" })
      setModo("busca")
      setEntrada("")
      setCliente(null)
      setCondicao(null)
      setFinalizando(false)
      setRecebidoTexto("")
      setDevolucao(DEVOLUCAO_VAZIA)
      avisar(
        "Pedido enviado ao gerente — o carrinho está guardado em Minhas autorizações",
        "sucesso"
      )
      return
    }

    // O gerente liberou ali mesmo: guarda a permissão e fecha a venda na hora,
    // sem obrigar o vendedor a apertar "finalizar" de novo com o cliente esperando.
    if (resposta.tipo === "autorizadaNoCaixa") {
      setAutorizacaoId(resposta.autorizacaoId)
      setBloqueio(null)
      setAutorizacaoErro(null)
      // O fechamento é refeito sozinho no efeito abaixo: obrigar o vendedor a
      // apertar Enter de novo, com o gerente ainda de pé ao lado dele, seria
      // teatro. Ele já disse o que queria fazer antes de a trava aparecer.
      refazerAposLiberar.current = true
      avisar(`Liberado por ${resposta.gerente}`, "sucesso")
      return
    }

    // Recusa com saída: não é erro do vendedor, é a regra da casa batendo. Abre
    // o diálogo com a dívida na mão em vez de piscar uma mensagem na barra.
    if (resposta.tipo === "bloqueio") {
      setBloqueio({
        motivos: resposta.motivos,
        divida: resposta.divida,
        descontoPercentual: resposta.descontoPercentual,
      })
      setAutorizacaoErro(null)
      setPix(null)
      return
    }

    if (!resposta.ok) {
      avisar(resposta.erro, "erro")
      return
    }

    // As respostas de Pix são tratadas pelo fetcher próprio; aqui só a venda.
    if (resposta.tipo !== "venda") return

    const { numero, troco } = resposta

    // A prazo e Pix na entrega: abre o comprovante e emite a cobrança em
    // seguida — boletos num caso, o Pix com vencimento no outro.
    // Na dividida, a condição escolhida é o sinal de que houve parte em boleto.
    if (formaGeraCobranca(forma) || (forma === FORMA_MISTA && tentativa.current?.condicao)) {
      setComprovante({
        vendaNumero: numero,
        vendaId: resposta.vendaId,
        cobrancas: [],
        erro: null,
        emitindo: true,
      })
      fetcher.submit(
        { intencao: "cobranca", vendaId: resposta.vendaId },
        { method: "post", encType: "application/json" }
      )
    }

    despachar({ tipo: "limpar" })
    setModo("busca")
    setEntrada("")
    setCliente(null)
    setCondicao(null)
    setForma("pix")
    setFinalizando(false)
    setCpfNaNota("")
    setDevolucao(DEVOLUCAO_VAZIA)
    setRecebidoTexto("")
    // A liberação vale para uma venda só; deixá-la no estado faria a próxima
    // venda nascer com a permissão da anterior. A baixa cobre o caso em que a
    // venda fechou SEM precisar dela (o vendedor tirou o desconto, ou trocou o
    // prazo por Pix): aí ela não foi consumida e sobraria válida.
    darBaixaNaLiberacao(autorizacaoId)
    setAutorizacaoId(null)
    setBloqueio(null)

    /*
     * O papel sai depois de a venda existir — imprimir antes de gravar entregaria
     * ao cliente o documento de uma venda que pode ter falhado.
     *
     * Com a nota autorizada, o que sai é o DANFE dela: é o documento fiscal, e
     * imprimir os dois entregaria dois papéis dizendo a mesma coisa. Sem nota, o
     * cupom não fiscal continua sendo o que o cliente leva.
     *
     * O DANFE não depende de `imprimirCupom`: quem pediu a nota pediu o papel dela.
     * Esse interruptor nasce desligado no boleto, para não sair cupom além do
     * boleto, e a NF-e autorizada acabava sem imprimir.
     */
    const nota = resposta.nota
    const documento = nota?.danfe ?? (imprimirCupom ? `/vendas/${resposta.vendaId}/cupom` : null)
    if (documento) {
      imprimirDocumento(documento).then((erro) => {
        if (erro) avisar(erro, "erro")
      })
    }

    const partes = [`Venda #${numero} registrada`]
    if (troco > 0) partes.push(`troco ${moeda(troco)}`)
    if (nota?.emitida) {
      const documento = `${nota.modelo === "nfe" ? "NF-e" : "NFC-e"} ${nota.numero ?? ""}`.trim()
      // Dizer "de teste" é o que impede alguém de achar que o balcão já está
      // emitindo nota de verdade enquanto o token é o de homologação.
      partes.push(nota.teste ? `${documento} (teste)` : documento)
    }

    // A falha da nota é dita, e não escondida: a venda valeu, mas alguém precisa
    // saber que o documento fiscal ficou para trás.
    if (nota && !nota.emitida) {
      avisar(`${partes.join(" · ")} · nota não saiu`, "erro")
    } else {
      avisar(partes.join(" · "), "sucesso")
    }

    /*
     * A nota que não saiu abre a janela dela, com o motivo e o "tentar de novo".
     * Antes era uma linha na barra de status que sumia, e o vendedor ia procurar
     * a venda em Vendas para descobrir o que houve.
     */
    if (nota && !nota.emitida) {
      setNotaNoBalcao({
        vendaId: resposta.vendaId,
        vendaNumero: numero,
        modelo: nota.modelo,
        notaId: nota.notaId,
        numero: nota.numero,
        emitida: nota.emitida,
        teste: nota.teste,
        erro: nota.emitida ? null : (nota.erro ?? "A SEFAZ ainda não respondeu"),
        emitindo: false,
      })
    }
    // `autorizacaoId` entra nas dependências para a baixa usar o id do render
    // corrente; a guarda de `ultimaResposta` torna re-execuções inócuas.
  }, [fetcher.state, fetcher.data, avisar, fetcher, forma, autorizacaoId, darBaixaNaLiberacao])

  /**
   * Refaz o fechamento assim que a liberação entra no estado.
   *
   * Num efeito, e não logo depois do `setAutorizacaoId`: o estado do React só
   * chega no próximo render, e `concluir` chamado ali ainda mandaria
   * `autorizacaoId: null` — a venda seria recusada de novo, com o gerente
   * olhando. Aqui `concluir` já foi recriado com o id novo.
   */
  useEffect(() => {
    if (!autorizacaoId || !refazerAposLiberar.current) return
    refazerAposLiberar.current = false

    // O Pix não tem o que refazer: o QR nem chegou a ser criado, porque a trava
    // é cobrada antes disso. Recomeça o fluxo do zero — também na venda mista
    // com parte em Pix, com o dinheiro que já tinha sido informado.
    if (forma === "pix" || (forma === FORMA_MISTA && temPixNaDivisao(divisao))) {
      gerarPix(tentativa.current?.recebido ?? null)
      return
    }

    concluir(tentativa.current?.recebido ?? null, tentativa.current?.condicao ?? null)
  }, [autorizacaoId, concluir, divisao, forma, gerarPix])

  /**
   * Pergunta a situação do cliente assim que ele entra na venda.
   *
   * Aqui, e não no fechamento: com o aviso na tela desde o começo, o vendedor
   * conversa sobre o atrasado enquanto monta o carrinho. Descobrir a trava
   * depois de bipar trinta itens é descobrir tarde.
   */
  const clienteId = cliente?.id ?? null
  useEffect(() => {
    if (!clienteId) return
    fetcherSituacao.submit(
      { intencao: "situacaoCliente", clienteId },
      { method: "post", encType: "application/json" }
    )
    // `fetcherSituacao` muda de identidade a cada render; o que dispara a
    // pergunta é o cliente ter mudado.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clienteId])

  /**
   * A dívida do cliente que está NA venda agora.
   *
   * A conferência do id importa: a resposta é assíncrona, e sem ela a dívida do
   * cliente anterior apareceria por um instante sob o nome do novo — no balcão,
   * acusar o cliente errado de caloteiro é o pior defeito possível desta tela.
   */
  const dividaDoClienteNaVenda =
    fetcherSituacao.data?.tipo === "situacaoCliente" &&
    fetcherSituacao.data.clienteId === clienteId &&
    fetcherSituacao.data.divida.parcelas > 0
      ? fetcherSituacao.data.divida
      : null

  /**
   * Traz de volta o carrinho da venda que o gerente liberou.
   *
   * Roda uma vez, no primeiro render em que os produtos existem: o `ref` impede
   * que uma revalidação recarregue os itens por cima de um carrinho que o
   * vendedor já começou a mexer.
   */
  const jaRetomou = useRef(false)
  useEffect(() => {
    if (!retomada || jaRetomou.current) return
    jaRetomou.current = true
    const pedido = retomada

    /*
     * O pedido repetido pergunta o preço de AGORA ao servidor. O catálogo desta
     * aba foi carregado quando o caixa abriu e não revalida (ver
     * `shouldRevalidate`): se o escritório reajustou algo depois, o carrinho
     * mostraria o preço velho enquanto a gravação cobra o novo. Se a consulta
     * falhar, segue com o catálogo da aba e avisa — a gravação reprecifica de
     * todo jeito, então o risco é só a tela mostrar outro total.
     */
    async function precosDeAgora() {
      if (pedido.origem !== "repeticao" || pedido.itens.length === 0) return null
      try {
        const ids = pedido.itens.map((item) => item.produtoId).join(",")
        const resposta = await fetch(`/precos/atuais?ids=${ids}`, { headers: { Accept: "application/json" } })
        if (!resposta.ok) return null
        const corpo = (await resposta.json()) as {
          precos: { id: string; preco: number; precoCombo: number | null; quantidadeCombo: number | null }[]
        }
        return new Map(corpo.precos.map((p) => [p.id, p]))
      } catch {
        return null
      }
    }

    void precosDeAgora().then((atuais) => {
      // O que o estoque não cobre mais: entre o pedido e a liberação do gerente
      // pode ter passado uma venda no outro caixa, e o carrinho volta pelo que a
      // loja tem AGORA.
      const faltaram: string[] = []
      let reajustados = 0
      for (const item of pedido.itens) {
        const doCatalogo = produtos.find((p) => p.id === item.produtoId)
        // Produto desativado desde o pedido simplesmente não volta: vendê-lo agora
        // seria ressuscitar do carrinho o que saiu do catálogo.
        if (!doCatalogo) continue

        const agora = atuais?.get(item.produtoId)
        const produto = agora
          ? {
              ...doCatalogo,
              preco: agora.preco,
              precoCombo: agora.precoCombo,
              quantidadeCombo: agora.quantidadeCombo,
            }
          : doCatalogo
        if (agora && agora.preco !== doCatalogo.preco) reajustados++

        // Volta inteiro; o que passar do estoque fica negativo, com aviso.
        if (passaDoEstoque(produto.estoque, item.quantidade)) faltaram.push(produto.descricao)
        despachar({ tipo: "adicionar", produto, quantidade: item.quantidade })
      }
      if (pedido.desconto > 0) {
        despachar({ tipo: "definirDesconto", valor: pedido.desconto })
      }
      if (pedido.clienteId) {
        const escolhido = clientes.find((c) => c.id === pedido.clienteId)
        if (escolhido) setCliente(escolhido)
      }
      /*
       * Só a autorização carrega liberação. O pedido repetido é um carrinho como
       * outro qualquer: se ele esbarrar numa trava — desconto, cliente devendo —,
       * passa pelo gerente como passaria se tivesse sido digitado agora.
       */
      if (pedido.origem === "autorizacao") setAutorizacaoId(pedido.id)

      const quando = pedido.quando ? new Date(pedido.quando).toLocaleDateString("pt-BR") : null

      const feito =
        pedido.origem === "autorizacao"
          ? "Venda liberada pelo gerente — carrinho retomado"
          : pedido.numero === null
            ? `Pedido do sistema antigo (${quando}) no carrinho com os preços de hoje — confira antes de fechar`
            : `Pedido da venda #${pedido.numero} (${quando}) no carrinho com os preços de hoje — confira antes de fechar`

      const avisos = [feito]
      if (pedido.origem === "repeticao" && !atuais) {
        avisos.push("não deu para consultar os preços atuais; aperte F5 antes de fechar")
      } else if (reajustados > 0) {
        avisos.push(
          `${reajustados} ${reajustados === 1 ? "preço mudou" : "preços mudaram"} desde que o caixa abriu — aperte F5 para atualizar a busca`
        )
      }
      if (faltaram.length > 0) avisos.push(`sem estoque suficiente, vai ficar negativo: ${faltaram.join(", ")}`)

      avisar(avisos.join(" · "), faltaram.length > 0 || (pedido.origem === "repeticao" && !atuais) ? "erro" : "sucesso")
    })
  }, [avisar, clientes, produtos, retomada])

  /**
   * O catálogo se atualiza sozinho: a cada `CATALOGO_A_CADA` e ao voltar para a
   * aba. Só com o caixa parado — carrinho vazio e nada digitado —, para um
   * preço não mudar no meio de uma venda e a busca não piscar enquanto o
   * operador escreve. Quem está vendendo pega a atualização na venda seguinte.
   */
  const revalidador = useRevalidator()
  const ultimaBusca = useRef(Date.now())
  const parado = venda.itens.length === 0 && entrada === ""
  const paradoRef = useRef(parado)
  paradoRef.current = parado
  const revalidadorRef = useRef(revalidador)
  revalidadorRef.current = revalidador
  useEffect(() => {
    ultimaBusca.current = Date.now()
  }, [produtos])
  useEffect(() => {
    function atualizar(minimo: number) {
      if (document.visibilityState !== "visible") return
      if (!paradoRef.current || revalidadorRef.current.state !== "idle") return
      if (Date.now() - ultimaBusca.current < minimo) return
      ultimaBusca.current = Date.now()
      void revalidadorRef.current.revalidate()
    }
    const relogio = window.setInterval(() => atualizar(CATALOGO_A_CADA), 30_000)
    const aoVoltar = () => atualizar(CATALOGO_AO_VOLTAR)
    document.addEventListener("visibilitychange", aoVoltar)
    window.addEventListener("focus", aoVoltar)
    return () => {
      window.clearInterval(relogio)
      document.removeEventListener("visibilitychange", aoVoltar)
      window.removeEventListener("focus", aoVoltar)
    }
  }, [])

  /**
   * Consulta o pagamento enquanto o QR está na tela.
   *
   * Só o txid vai: o pedido foi guardado com a cobrança, e quem grava a venda
   * é o servidor. A mesma conferência roda lá sozinha — esta só apressa a
   * resposta para quem está olhando o QR.
   *
   * `setInterval` com ref, e não um `setTimeout` reagendado pelo próprio efeito:
   * o reagendamento dependia de a identidade do objeto do fetcher mudar a cada
   * resposta. Quando ela não muda, o efeito não re-executa e o polling morre
   * depois da primeira consulta — foi o que aconteceu, e a venda paga nunca era
   * registrada. O intervalo dispara independente de re-render.
   */
  const fetcherPixRef = useRef(fetcherPix)
  fetcherPixRef.current = fetcherPix

  const conferirPix = useCallback((txid: string) => {
    const f = fetcherPixRef.current
    if (f.state !== "idle") return
    f.submit({ intencao: "pixConferir", txid }, { method: "post", encType: "application/json" })
  }, [])

  /**
   * Cancela a cobrança no Inter, e não só na tela.
   *
   * Pelo mesmo fetcher da consulta de propósito: o envio interrompe a consulta
   * em voo, e a resposta — cancelada, ou paga no último instante — chega pelo
   * mesmo caminho que já trata o pagamento.
   */
  const cancelarPix = useCallback(() => {
    const txid = pix?.cobranca?.txid
    // Pago sem venda: não há cobrança a cancelar. Fecha, e o caso segue no
    // aviso do canto até alguém dar OK.
    if (pix?.pagoSemVenda) {
      setPix(null)
      atualizarPixEmEspera()
      return
    }
    // Sem cobrança criada (deu erro ao gerar), não há o que tirar do ar.
    if (!txid) {
      setPix(null)
      avisar("Pagamento por Pix cancelado — nada foi gravado", "erro")
      return
    }
    setCancelandoPix(true)
    fetcherPixRef.current.submit(
      { intencao: "pixCancelar", txid },
      { method: "post", encType: "application/json" }
    )
  }, [pix?.cobranca?.txid, pix?.pagoSemVenda, avisar, atualizarPixEmEspera])

  /** Deixa a tela pronta para o próximo cliente, em qualquer desfecho. */
  const limparParaProximaVenda = useCallback(() => {
    despachar({ tipo: "limpar" })
    setModo("busca")
    setEntrada("")
    setFinalizando(false)
    setRecebidoTexto("")
    // O cliente sai junto, como nas outras formas: cada venda começa em
    // Consumidor Final. Só este caminho não limpava, e o cliente da venda
    // anterior seguia grudado na próxima sem ninguém notar.
    setCliente(null)
    setForma("pix")
    // A devolução já foi no pedido guardado com a cobrança: aqui ela só sairia
    // grudada na próxima venda.
    setDevolucao(DEVOLUCAO_VAZIA)
  }, [])

  /**
   * Libera o caixa enquanto o cliente paga: a cobrança segue no ar, o servidor
   * segue conferindo, e o desfecho aparece no aviso do canto.
   */
  const liberarCaixaDoPix = useCallback(() => {
    if (!pix?.cobranca || pix.concluida) return
    avisar(`Pix de ${moeda(pix.cobranca.valor)} aguardando — o aviso aparece no canto`, "sucesso")
    setPix(null)
    limparParaProximaVenda()
    atualizarPixEmEspera()
  }, [pix, avisar, limparParaProximaVenda, atualizarPixEmEspera])

  useEffect(() => {
    atualizarPixEmEspera()
    const id = setInterval(atualizarPixEmEspera, 5000)
    return () => clearInterval(id)
  }, [atualizarPixEmEspera])

  // O Pix da janela aberta não aparece também no canto.
  const pixEmEspera = (fetcherEspera.data?.pendentes ?? []).filter(
    (p) => p.txid !== pix?.cobranca?.txid && !vistosAgora.includes(p.id)
  )

  /**
   * Avisa na barra quando um Pix de segundo plano se resolve — o operador está
   * no meio de outra venda e pode não estar olhando para o canto.
   */
  const situacoesVistas = useRef(new Map<string, string>())
  useEffect(() => {
    for (const p of fetcherEspera.data?.pendentes ?? []) {
      const antes = situacoesVistas.current.get(p.txid)
      situacoesVistas.current.set(p.txid, p.situacao)
      if (!antes || antes === p.situacao || p.txid === pix?.cobranca?.txid) continue
      if (p.situacao === "paga") {
        avisar(`Pix de ${moeda(p.total)} pago — venda #${p.vendaNumero}`, "sucesso")
      } else if (p.situacao === "falhou") {
        avisar(`Pix de ${moeda(p.total)} pago SEM venda gravada — veja o aviso no canto`, "erro")
      }
    }
  }, [fetcherEspera.data, pix?.cobranca?.txid, avisar])

  // Resposta do cancelar pelo canto.
  useEffect(() => {
    if (fetcherAcaoEspera.state !== "idle" || !fetcherAcaoEspera.data) return
    const r = fetcherAcaoEspera.data
    setCancelandoEspera(null)
    if (r.tipo === "pixStatus" && !r.ok) avisar(r.erro, "erro")
    atualizarPixEmEspera()
  }, [fetcherAcaoEspera.state, fetcherAcaoEspera.data, avisar, atualizarPixEmEspera])

  const txidEmCobranca = pix?.cobranca?.txid ?? null
  const pixConcluido = Boolean(pix?.concluida || pix?.pagoSemVenda)

  useEffect(() => {
    if (!txidEmCobranca || pixConcluido || cancelandoPix) return

    const id = setInterval(() => conferirPix(txidEmCobranca), 5000)
    return () => clearInterval(id)
  }, [txidEmCobranca, pixConcluido, cancelandoPix, conferirPix])

  // Resposta da consulta: confirmou ou segue pendente.
  useEffect(() => {
    if (fetcherPix.state !== "idle" || !fetcherPix.data) return
    const r = fetcherPix.data
    if (r.tipo !== "pixStatus" || r === respostaPixTratada.current) return
    respostaPixTratada.current = r
    const eraCancelamento = cancelandoPix
    setCancelandoPix(false)

    if (!r.ok) {
      // Cancelamento que falhou mantém o QR na tela: ele segue valendo, e
      // trocar pela tela de erro faria parecer que não há mais o que pagar.
      if (eraCancelamento) {
        setPix((atual) => (atual ? { ...atual, motivoPendente: r.erro } : atual))
        return
      }
      setPix((atual) => (atual ? { ...atual, erro: r.erro, criando: false } : atual))
      return
    }
    if (!r.pago && r.cancelada) {
      setPix(null)
      avisar("Pix cancelado no Inter — nada foi gravado", "erro")
      return
    }
    // Pago sem venda: o dinheiro pode estar na conta. Não é "tente de novo".
    if (!r.pago && r.situacao === "falhou") {
      setPix((atual) =>
        atual ? { ...atual, erro: r.motivo, pagoSemVenda: true, criando: false } : atual
      )
      return
    }
    if (!r.pago) {
      setPix((atual) => (atual ? { ...atual, motivoPendente: r.motivo } : atual))
      return
    }

    // Pago: a venda já foi gravada no servidor. Limpa o carrinho.
    limparParaProximaVenda()

    /**
     * Pix pago sai com DOIS papéis: o comprovante do recebimento e o cupom.
     *
     * São coisas diferentes — um diz que o dinheiro entrou, o outro o que o
     * cliente levou — e quem paga por Pix costuma querer os dois, principalmente
     * quem paga por outra pessoa.
     *
     * Em sequência, e não ao mesmo tempo: `imprimirDocumento` devolve o controle
     * antes de a caixa de impressão abrir, então disparar os dois juntos põe dois
     * diálogos brigando pelo foco, e um deles se perde. O comprovante vem
     * primeiro porque é o que o cliente confere ali, com o celular na mão.
     */
    imprimirEmSequencia([
      `/vendas/${r.vendaId}/comprovante-pix`,
      ...(imprimirCupom ? [`/vendas/${r.vendaId}/cupom`] : []),
    ]).then((erro) => {
      if (erro) avisar(erro, "erro")
    })

    setPix((atual) =>
      atual ? { ...atual, concluida: { numero: r.numero, pagoEm: r.pagoEm }, motivoPendente: null } : atual
    )
  }, [fetcherPix.state, fetcherPix.data, imprimirCupom, avisar, cancelandoPix, limparParaProximaVenda])

  /**
   * A prazo o comprovante é o boleto, impresso na janela da cobrança — ligar o
   * cupom junto daria dois papéis a cada venda. Nas outras formas o cupom é o
   * único documento, então vem ligado. Vale só para o cupom: o DANFE da nota
   * emitida sai de qualquer jeito.
   *
   * Trocar a forma redefine este padrão: é previsível, e quem quiser os dois
   * documentos liga com F7 depois de escolher a forma.
   */
  const cupomPadrao = (f: FormaPagamento) => f !== "prazo"

  // A conferência abre sempre no cupom não fiscal, sem a nota: a escolha de
  // emitir vale para esta venda e some com ela.
  useEffect(() => {
    if (finalizando) {
      setEmitirNota(false)
      setModeloNota(null)
      setObservacaoNota("")
      setPixPagador("")
    }
  }, [finalizando])

  /** F10: abre a conferência. Nada é gravado aqui. */
  const abrirFinalizacao = useCallback(() => {
    if (venda.itens.length === 0) {
      avisar("Nenhum item na venda", "erro")
      return
    }
    setErroFinalizacao(null)
    setRecebidoTexto("")
    setDivisao(DIVISAO_VAZIA)
    // Sempre em branco: é aqui que se garante que a comissão nunca herda o
    // vendedor da venda anterior. Quem fecha é um caixa fixo, e quem vendeu
    // muda de cliente para cliente.
    setVendedorCodigo("")
    setImprimirCupom(cupomPadrao(forma))
    setFinalizando(true)
  }, [avisar, forma, venda.itens.length])

  /** Enter na conferência: daqui em diante grava (ou abre Pix/prazo). */
  const confirmarFinalizacao = useCallback(() => {
    if (gravando) return
    setErroFinalizacao(null)

    /*
     * Pagamento dividido: as formas precisam fechar o que falta pagar, e a
     * parte em dinheiro, se houver, precisa do valor entregue — o troco sai
     * dela, não do total.
     */
    if (forma === FORMA_MISTA) {
      const linhas = linhasDaDivisao(divisao)
      const aPagar = arredondar(Math.max(0, totais.total - devolucaoAbatida - creditoDoSaldo))
      const soma = arredondar(linhas.reduce((a, l) => a + l.valor, 0))
      if (linhas.length < 2) {
        setErroFinalizacao("Divida entre pelo menos duas formas, ou F4 para uma só")
        return
      }
      if (Math.abs(soma - aPagar) > 0.005) {
        setErroFinalizacao(
          soma < aPagar
            ? `Faltam ${moeda(aPagar - soma)} para fechar a divisão`
            : `A divisão passou ${moeda(soma - aPagar)} do total`
        )
        return
      }
      /*
       * Parte em boleto: exige cliente, não combina com o QR do Pix, e passa
       * pela janela de condição antes de gravar — o acréscimo e as parcelas são
       * só sobre essa parte. O dinheiro entregue espera a escolha num ref.
       */
      const noBoleto = linhas.find((l) => l.forma === "prazo")?.valor ?? 0
      if (noBoleto > 0) {
        if (temPixNaDivisao(divisao)) {
          setErroFinalizacao("Boleto não combina com Pix por QR — use Pix antecipado, ou separe a venda")
          return
        }
        if (!cliente) {
          setErroFinalizacao("Parte em boleto exige cliente — F6 escolhe aqui mesmo")
          setClienteAberto(true)
          return
        }
        if (!CONDICOES_ATIVAS.some((c) => condicaoCabeNoTotal(c, noBoleto))) {
          setErroFinalizacao(`A parte em boleto precisa de no mínimo ${moeda(VALOR_MINIMO_BOLETO)}`)
          return
        }
      }
      // Com parte em Pix, a venda só nasce quando o Inter confirmar: o QR
      // cobra essa parte, e o resto vai junto no pedido guardado.
      const fechar =
        noBoleto > 0
          ? (valorRecebido: number | null) => {
              recebidoAntesDaCondicao.current = valorRecebido
              setCondicaoAberta(true)
            }
          : temPixNaDivisao(divisao)
            ? gerarPix
            : concluir
      const emDinheiro = linhas.find((l) => l.forma === "dinheiro")?.valor ?? 0
      if (emDinheiro === 0) {
        fechar(null)
        return
      }
      const valor = interpretarValor(recebidoTexto)
      // Vazio é "recebeu o exato": o valor recebido não é obrigatório.
      if (valor === null) {
        fechar(null)
        return
      }
      if (valor < emDinheiro) {
        setErroFinalizacao(`Faltam ${moeda(emDinheiro - valor)} na parte em dinheiro`)
        return
      }
      fechar(valor)
      return
    }

    if (forma === "dinheiro") {
      const valor = interpretarValor(recebidoTexto)
      // Vazio é "recebeu o exato": o valor recebido não é obrigatório.
      if (valor === null) {
        concluir(null)
        return
      }
      /*
       * Contra o que FALTA pagar, não contra o total: numa venda de R$ 6 com
       * R$ 3 de crédito abatido, quem entrega R$ 5 está pagando a mais, não a
       * menos. Comparar com o total aqui recusava a venda com "Faltam R$ 1,00"
       * enquanto o diálogo, do lado, mostrava R$ 2,00 de troco — as duas contas
       * têm que ser a mesma, e a que vale é a do servidor.
       */
      const aPagar = arredondar(Math.max(0, totais.total - devolucaoAbatida - creditoDoSaldo))
      if (valor < aPagar) {
        setErroFinalizacao(`Faltam ${moeda(aPagar - valor)}`)
        return
      }
      concluir(valor)
      return
    }
    // Pix no balcão: gera a cobrança e espera a confirmação do banco.
    if (forma === "pix") {
      gerarPix(null)
      return
    }

    // A prazo vira boleto: precisa do pagador e de uma das condições fixas.
    if (forma === "prazo") {
      if (!cliente) {
        setErroFinalizacao("Venda a prazo exige cliente — F6 escolhe aqui mesmo")
        setClienteAberto(true)
        return
      }
      // Nenhuma condição serve: nem o boleto de uma parcela chega ao mínimo.
      if (!CONDICOES_ATIVAS.some((c) => condicaoCabeNoTotal(c, totais.total))) {
        setErroFinalizacao(`Venda a prazo exige no mínimo ${moeda(VALOR_MINIMO_BOLETO)}`)
        return
      }
      setCondicaoAberta(true)
      return
    }
    if (pagaComAntecipado && !pixPagador.trim()) {
      setErroFinalizacao("Pix antecipado: informe quem fez o Pix")
      return
    }
    // Pix na entrega: a cobrança com vencimento precisa do devedor.
    if (forma === "entrega" && !cliente) {
      setErroFinalizacao("Pix na entrega exige cliente — F6 escolhe aqui mesmo")
      setClienteAberto(true)
      return
    }
    concluir(null)
  }, [
    autorizacaoId,
    cliente,
    concluir,
    cpfNaNota,
    creditoUsado,
    divisao,
    emitirNota,
    fetcher,
    forma,
    gerarPix,
    gravando,
    pagaComAntecipado,
    pixPagador,
    recebidoTexto,
    totais.desconto,
    totais.total,
    vendedorCodigo,
    venda.itens,
  ])

  /*
   * O clique na lista passa o índice clicado: o `setIndiceResultado` só vale na
   * próxima renderização, e sem isto o mouse adicionava o produto que estava
   * marcado (o primeiro), e não o que foi clicado.
   */
  const confirmar = useCallback((indiceClicado?: number) => {
    const indice = indiceClicado ?? indiceResultado
    if (modo === "busca") {
      if (comando.tipo === "vazio") return
      // "2,4*141" casa com o multiplicador, mas só é quantidade que exista se o
      // produto for fracionado — por isso a checagem espera o produto escolhido.
      const adicionarSeAceita = (produto: ProdutoCatalogo) => {
        if (!quantidadeAceita(comando.quantidade, produto.vendeFracionado)) {
          avisar(avisoDeQuantidade(produto.vendeFracionado), "erro")
          return
        }
        adicionar(produto, comando.quantidade)
      }

      if (comando.tipo === "codigo") {
        const achados = produtosPorCodigo(produtos, comando.codigo)
        if (achados.length === 0) {
          // O leitor de código de barras termina com Enter: se o texto ficasse,
          // a próxima leitura concatenaria no código que falhou.
          setEntrada("")
          avisar(`Código ${comando.codigo} não encontrado`, "erro")
          return
        }
        const escolhido =
          achados.length === 1 ? achados[0] : achados[indice]
        if (escolhido) adicionarSeAceita(escolhido)
        return
      }

      const escolhido = resultados[indice]
      if (!escolhido) {
        avisar(`Nada encontrado para “${comando.termo}”`, "erro")
        return
      }
      adicionarSeAceita(escolhido)
      return
    }

    const valorTeste = interpretarValor(entrada)
    if (valorTeste === null) {
      avisar("Valor inválido", "erro")
      return
    }
    const valor = valorTeste

    if (modo === "quantidade") {
      const alvo: ItemVenda | undefined = venda.itens[venda.indiceAtivo]
      // Sem o arredondamento de centavo do `valorTeste`: 1,375 seria 1,38.
      const quantidade = interpretarQuantidade(entrada) ?? valor
      if (!quantidadeAceita(quantidade, alvo?.vendeFracionado)) {
        avisar(avisoDeQuantidade(alvo?.vendeFracionado), "erro")
        return
      }
      if (alvo && passaDoEstoque(alvo.estoque, quantidade)) avisarSemEstoque(alvo)
      despachar({ tipo: "definirQuantidade", indice: venda.indiceAtivo, quantidade })
      voltarParaBusca()
      return
    }

    voltarParaBusca()
  }, [
    adicionar,
    avisar,
    avisarSemEstoque,
    comando,
    entrada,
    indiceResultado,
    modo,
    produtos,
    resultados,
    totais.subtotal,
    venda.indiceAtivo,
    venda.itens,
    voltarParaBusca,
  ])

  const pedirQuantidade = useCallback(() => {
    if (venda.indiceAtivo < 0) {
      avisar("Selecione um item com ↑ ↓", "erro")
      return
    }
    setModo("quantidade")
    setEntrada("")
  }, [avisar, venda.indiceAtivo])

  /**
   * O orçamento sai do carrinho como ele está, sem gravar nada.
   *
   * Só os ids e as quantidades vão na URL — quem precifica é o servidor, com o
   * mesmo `precificar` do fechamento. Mandar o preço da tela imprimiria para o
   * cliente um valor que o caixa não vai cobrar.
   */
  /**
   * Abre o cadastro de cliente sem sair da venda.
   *
   * Aqui não dá para mandar o vendedor até Cadastros › Clientes: o carrinho vive
   * no estado desta tela, e trocar de tela no meio de uma venda perderia os
   * itens já lançados. Por isso o cadastro vem até ele, em cima do balcão.
   */
  const cadastrarCliente = useCallback(() => {
    setClienteErro(null)
    /*
     * A busca, e não o formulário de cadastro: o caso comum é o cliente que já
     * existe — para o orçamento sair com o nome dele, ou a venda ir no nome
     * certo. Cliente novo continua a um clique, no "Novo cliente" da lista.
     */
    setCadastroDireto(false)
    setClienteAberto(true)
  }, [])

  /** F7: pergunta se o orçamento sai à vista ou a prazo, e só então imprime. */
  const abrirOrcamento = useCallback(() => {
    if (venda.itens.length === 0) {
      avisar("Nenhum item para orçar", "erro")
      return
    }
    setOrcamentoAberto(true)
  }, [avisar, venda.itens.length])

  const imprimirOrcamento = useCallback((prazo: CondicaoPagamento | null, desconto: number) => {
    setOrcamentoAberto(false)

    const params = new URLSearchParams()
    for (const item of venda.itens) params.append("i", `${item.produtoId}:${item.quantidade}`)
    // O desconto é o dado na janela do F7, sobre o subtotal do carrinho.
    if (desconto > 0) params.set("desconto", String(desconto))
    // O cliente da venda sai impresso no orçamento, no lugar das linhas em branco.
    if (cliente) params.set("cliente", cliente.id)
    if (prazo) params.set("condicao", prazo.id)

    imprimirDocumento(`/orcamento/impressao?${params}`).then((erro) => {
      avisar(erro ?? "Orçamento enviado para a impressora", erro ? "erro" : "sucesso")
    })
  }, [avisar, cliente, venda.itens])

  /**
   * Volta a venda para Consumidor Final. O crédito abatido e a forma de
   * transferência acompanham o cliente sozinhos (efeitos sobre `cliente`).
   */
  const desvincularCliente = useCallback(() => {
    if (!cliente) return
    setCliente(null)
    avisar("Cliente desvinculado — a venda segue sem cliente", "erro")
  }, [cliente, avisar])

  const cancelarVenda = useCallback(() => {
    if (venda.itens.length === 0) return
    // A liberação morre com a venda que ela liberava.
    darBaixaNaLiberacao(autorizacaoId)
    setAutorizacaoId(null)
    despachar({ tipo: "limpar" })
    setFinalizando(false)
    voltarParaBusca()
    // O cliente sai com a venda: ficava grudado na próxima sem ninguém notar.
    setCliente(null)
    setCpfNaNota("")
    setDevolucao(DEVOLUCAO_VAZIA)
    setCondicao(null)
    avisar("Venda cancelada", "erro")
  }, [autorizacaoId, avisar, darBaixaNaLiberacao, venda.itens.length, voltarParaBusca])

  // -------------------------------------------------------------------------
  // Teclado global — tudo passa por aqui para a lógica ficar num só lugar.
  // -------------------------------------------------------------------------
  useEffect(() => {
    function aoTeclar(evento: KeyboardEvent) {
      const { key, altKey, ctrlKey, shiftKey } = evento

      if (pix) {
        if (key === "Escape" && !pix.concluida) {
          evento.preventDefault()
          // Gerando: a cobrança pode nascer depois do Esc e ficar no ar sem
          // ninguém para cancelar. Espera o QR aparecer.
          if (!pix.criando && !cancelandoPix) cancelarPix()
        } else if (key === "F2" && pix.cobranca && !pix.concluida && !pix.erro) {
          evento.preventDefault()
          liberarCaixaDoPix()
        } else if (key === "Enter" && pix.concluida) {
          evento.preventDefault()
          avisar(`Venda #${pix.concluida.numero} paga por Pix`, "sucesso")
          setPix(null)
        }
        return
      }

      if (comprovante) {
        if (key === "Escape" || key === "Enter") {
          evento.preventDefault()
          // Não deixa fechar no meio da emissão, para o operador não perder o código.
          if (!comprovante.emitindo) setComprovante(null)
        }
        return
      }

      if (notaNoBalcao) {
        if (key === "Escape" || key === "Enter") {
          evento.preventDefault()
          if (!notaNoBalcao.emitindo) setNotaNoBalcao(null)
        }
        return
      }

      // Cliente, condição e finalização têm handler próprio em captura.
      if (clienteAberto || condicaoAberta || orcamentoAberto || finalizando) return

      if (ajudaAberta) {
        if (key === "Escape" || key === "F1" || key === "?") {
          evento.preventDefault()
          setAjudaAberta(false)
        }
        return
      }

      // Shift+F<n> escolhe a forma de pagamento direto. A lista é a das formas
      // que o caixa ESCOLHE — a transferência entre lojas fica fora, porque não
      // se escolhe: ela decorre de o cliente ser uma loja da rede.
      if (shiftKey && !ctrlKey && !altKey) {
        const posicao = FORMAS_DE_CAIXA.findIndex((_, i) => key === `F${i + 1}`)
        if (posicao >= 0 && !paraARede) {
          evento.preventDefault()
          setForma(FORMAS_DE_CAIXA[posicao].id)
          return
        }
      }

      if (ctrlKey && !shiftKey && !altKey && key === "F6") {
        evento.preventDefault()
        alternarTema()
        return
      }

      // A operação da venda é toda sem modificador. Sair aqui evita que um
      // Ctrl+F10 do navegador finalize venda, ou que Ctrl+F1..F3 (navegação,
      // tratada em ~/lib/navegacao) também caia nos atalhos abaixo.
      if (ctrlKey || shiftKey || altKey || evento.metaKey) return

      switch (key) {
        case "F1":
          evento.preventDefault()
          setAjudaAberta(true)
          return
        case "F2":
          evento.preventDefault()
          voltarParaBusca()
          return
        case "F4":
          evento.preventDefault()
          despachar({ tipo: "remover" })
          return
        case "F5":
          evento.preventDefault()
          pedirQuantidade()
          return
        case "F6":
          evento.preventDefault()
          cadastrarCliente()
          return
        case "F7":
          evento.preventDefault()
          abrirOrcamento()
          return
        case "F9":
          evento.preventDefault()
          cancelarVenda()
          return
        case "F10":
          evento.preventDefault()
          abrirFinalizacao()
          return
        case "Enter":
          evento.preventDefault()
          confirmar()
          return
        case "Escape":
          evento.preventDefault()
          if (modo !== "busca") {
            voltarParaBusca()
          } else if (entrada !== "") {
            setEntrada("")
          } else {
            // Nada a apagar na busca: o Esc seguinte tira o cliente da venda.
            desvincularCliente()
          }
          return
      }

      if (modo !== "busca") return

      if (key === "ArrowDown" || key === "ArrowUp") {
        evento.preventDefault()
        const delta = key === "ArrowDown" ? 1 : -1

        if (resultados.length > 0) {
          setIndiceResultado((atual) =>
            Math.min(Math.max(atual + delta, 0), resultados.length - 1)
          )
        } else if (entrada === "") {
          despachar({ tipo: "mover", delta })
        }
        return
      }

      // As teclas de edição rápida só valem com a busca vazia, senão atropelam
      // a digitação de uma descrição.
      if (entrada !== "") return

      if (key === "+" || key === "-") {
        evento.preventDefault()
        const alvo: ItemVenda | undefined = venda.itens[venda.indiceAtivo]
        if (key === "+" && alvo && passaDoEstoque(alvo.estoque, alvo.quantidade + 1)) {
          avisarSemEstoque(alvo)
        }
        despachar({ tipo: "ajustarQuantidade", delta: key === "+" ? 1 : -1 })
        return
      }

      if (key === "Delete") {
        evento.preventDefault()
        despachar({ tipo: "remover" })
      }
    }

    window.addEventListener("keydown", aoTeclar)
    return () => window.removeEventListener("keydown", aoTeclar)
  }, [
    ajudaAberta,
    clienteAberto,
    condicaoAberta,
    orcamentoAberto,
    comprovante,
    finalizando,
    pix,
    cancelandoPix,
    cancelarPix,
    liberarCaixaDoPix,
    abrirFinalizacao,
    alternarTema,
    avisarSemEstoque,
    cadastrarCliente,
    cancelarVenda,
    confirmar,
    desvincularCliente,
    entrada,
    abrirOrcamento,
    modo,
    pedirQuantidade,
    resultados.length,
    venda.indiceAtivo,
    venda.itens,
    voltarParaBusca,
  ])

  const atalhos: Atalho[] = [
    { tecla: "F1", rotulo: "Ajuda", acao: () => setAjudaAberta(true) },
    {
      tecla: "F4",
      rotulo: "Remover item",
      acao: () => despachar({ tipo: "remover" }),
      desabilitado: venda.indiceAtivo < 0,
    },
    {
      tecla: "F5",
      rotulo: "Alterar qtd",
      acao: pedirQuantidade,
      desabilitado: venda.indiceAtivo < 0,
    },
    // Sempre habilitado, ao contrário dos vizinhos: cadastrar cliente não
    // depende de haver venda na tela — muitas vezes é justamente o primeiro
    // passo, com o cliente novo parado na frente do balcão.
    { tecla: "F6", rotulo: "Cliente", acao: cadastrarCliente },
    {
      tecla: "F7",
      rotulo: "Orçamento",
      acao: abrirOrcamento,
      desabilitado: venda.itens.length === 0,
    },
    {
      tecla: "F9",
      rotulo: "Cancelar venda",
      acao: cancelarVenda,
      destrutivo: true,
      desabilitado: venda.itens.length === 0,
    },
  ]

  return (
    <main className="relative flex h-screen flex-col overflow-hidden bg-card text-foreground">
      <Topo
        operador={eu.nome}
        papel={eu.papel}
        usuarioId={eu.id}
        loja={eu.loja}
        lojasPermitidas={eu.lojasPermitidas.length}
        relogio={relogio}
        escuro={escuro}
        onAlternarTema={alternarTema}
      />

      <div className="flex min-h-0 flex-1">
        <section className="flex min-w-0 flex-1 flex-col">
          <BarraComando
            ref={campo}
            modo={modo}
            valor={entrada}
            onValorChange={setEntrada}
            onBlur={devolverFoco}
            resultados={resultados}
            indiceResultado={indiceResultado}
            onEscolherResultado={(i) => {
              setIndiceResultado(i)
              confirmar(i)
            }}
            multiplicador={comando.tipo === "vazio" ? 1 : comando.quantidade}
            previa={previa}
          />
          <ListaItens
            itens={venda.itens}
            indiceAtivo={venda.indiceAtivo}
            onSelecionar={(i) => despachar({ tipo: "selecionar", indice: i })}
            aoCusto={paraARede}
          />

          <BarraAtalhos atalhos={atalhos} />

          <div className="flex items-center justify-between border-t border-border px-5 py-2.5 text-xs">
            <span className="text-muted-foreground">
              <b className="font-semibold text-foreground">{venda.itens.length}</b>{" "}
              {venda.itens.length === 1 ? "item" : "itens"} · use{" "}
              <Kbd>↑</Kbd> <Kbd>↓</Kbd> para navegar e <Kbd>+</Kbd> <Kbd>−</Kbd> para a
              quantidade
            </span>
            {aviso ? (
              <span
                className={cn(
                  "font-medium",
                  aviso.tipo === "erro" ? "text-destructive" : "text-foreground"
                )}
                role="status"
              >
                {aviso.texto}
              </span>
            ) : null}
          </div>
        </section>

        <PainelPagamento
          subtotal={totais.subtotal}
          desconto={totais.desconto}
          total={totais.total}
          volumes={totais.volumes}
          cliente={cliente}
          divida={dividaDoClienteNaVenda}
          aPrazo={formaEstendeCredito(forma) || (forma === FORMA_MISTA && Boolean(divisao.prazo.trim()))}
          gravando={gravando}
          onFinalizar={abrirFinalizacao}
          desabilitado={venda.itens.length === 0}
        />
      </div>

      {clienteAberto ? (
        <ClienteDialogo
          clientes={todosClientes}
          selecionado={cliente}
          gravando={gravando}
          erro={clienteErro}
          onEscolher={(escolhido) => {
            setCliente(escolhido)
            setClienteAberto(false)
            avisar(`Cliente ${escolhido.nome} vinculado`, "sucesso")
          }}
          onDesvincular={() => {
            setCliente(null)
            setClienteAberto(false)
            avisar("Cliente desvinculado", "erro")
          }}
          onCriar={(dados) => {
            setClienteErro(null)
            fetcher.submit(dados, { method: "post" })
          }}
          onFechar={() => {
            setClienteAberto(false)
            setCadastroDireto(false)
          }}
          direto={cadastroDireto}
        />
      ) : null}

      {finalizando ? (
        <FinalizarDialogo
          subtotal={totais.subtotal}
          desconto={totais.desconto}
          onDescontoChange={(valor) => {
            despachar({ tipo: "definirDesconto", valor })
            setErroFinalizacao(null)
          }}
          total={totais.total}
          volumes={totais.volumes}
          itens={venda.itens.length}
          forma={forma}
          onFormaChange={(nova) => {
            setForma(nova)
            setImprimirCupom(cupomPadrao(nova))
            setErroFinalizacao(null)
          }}
          divisao={divisao}
          onDivisaoChange={(nova) => {
            setDivisao(nova)
            setErroFinalizacao(null)
          }}
          recebido={recebidoTexto}
          onRecebidoChange={(v) => {
            setRecebidoTexto(v)
            setErroFinalizacao(null)
          }}
          creditoUsado={creditoUsado}
          onCreditoUsadoChange={(valor) => {
            setCreditoUsado(valor)
            setErroFinalizacao(null)
          }}
          vendedorCodigo={vendedorCodigo}
          onVendedorCodigoChange={(codigo) => {
            setVendedorCodigo(codigo)
            setErroFinalizacao(null)
          }}
          vendedores={vendedores}
          cliente={cliente}
          clientes={todosClientes}
          onClienteChange={(escolhido) => {
            setCliente(escolhido)
            setErroFinalizacao(null)
          }}
          onCadastrarCliente={() => {
            setClienteErro(null)
            setCadastroDireto(true)
            setClienteAberto(true)
          }}
          imprimir={imprimirCupom}
          fiscal={fiscal}
          emitirNota={emitirNota}
          onEmitirNotaChange={setEmitirNota}
          modeloNota={modeloNota}
          observacaoNota={observacaoNota}
          onObservacaoNotaChange={setObservacaoNota}
          pixPagador={pixPagador}
          onPixPagadorChange={setPixPagador}
          onModeloNotaChange={setModeloNota}
          devolucao={devolucao}
          onDevolucaoChange={(nova) => {
            setDevolucao(nova)
            setErroFinalizacao(null)
          }}
          indiceProdutos={indice}
          cpfNaNota={cpfNaNota}
          onCpfNaNotaChange={setCpfNaNota}
          onImprimirChange={setImprimirCupom}
          gravando={gravando}
          erro={erroFinalizacao}
          onConfirmar={confirmarFinalizacao}
          // Sair da conferência sem fechar a venda desfaz a escolha do cliente:
          // a venda volta para Consumidor Final, como pedido pelo balcão.
          onFechar={() => {
            setFinalizando(false)
            desvincularCliente()
            // O desconto é do fechamento: voltar ao carrinho o desfaz, para não
            // ficar um valor fixo valendo sobre itens que ainda vão mudar.
            despachar({ tipo: "definirDesconto", valor: 0 })
          }}
          // Enquanto cliente, condição ou Pix estão por cima, ele não escuta.
          pausado={clienteAberto || condicaoAberta || Boolean(pix) || Boolean(comprovante)}
        />
      ) : null}

      {bloqueio ? (
        <AutorizacaoDialogo
          bloqueio={bloqueio}
          cliente={cliente}
          total={totais.total}
          enviando={gravando}
          erro={autorizacaoErro}
          onPedir={pedirLiberacao}
          onLiberarNoCaixa={liberarNoCaixa}
          onFechar={() => {
            setBloqueio(null)
            setAutorizacaoErro(null)
          }}
        />
      ) : null}

      {condicaoAberta && cliente ? (
        <CondicaoDialogo
          // Na dividida, a condição vale só para a parte do boleto.
          total={
            forma === FORMA_MISTA
              ? (linhasDaDivisao(divisao).find((l) => l.forma === "prazo")?.valor ?? 0)
              : totais.total
          }
          cliente={cliente}
          onEscolher={(escolhida) => {
            setCondicao(escolhida)
            setCondicaoAberta(false)
            concluir(forma === FORMA_MISTA ? recebidoAntesDaCondicao.current : null, escolhida)
          }}
          onFechar={() => {
            setCondicaoAberta(false)
            avisar("Venda a prazo cancelada — escolha a condição para fechar", "erro")
          }}
        />
      ) : null}

      {orcamentoAberto ? (
        <CondicaoDialogo
          total={totais.subtotal}
          cliente={cliente}
          onAVista={(desconto) => imprimirOrcamento(null, desconto)}
          onEscolher={imprimirOrcamento}
          onFechar={() => setOrcamentoAberto(false)}
        />
      ) : null}

      {pix ? (
        <PixDialogo
          cobranca={pix.cobranca}
          criando={pix.criando}
          erro={pix.erro}
          concluida={pix.concluida}
          motivoPendente={pix.motivoPendente}
          onConferir={() => {
            if (pix.cobranca) conferirPix(pix.cobranca.txid)
          }}
          conferindo={fetcherPix.state !== "idle"}
          onCancelar={cancelarPix}
          cancelando={cancelandoPix}
          onLiberar={liberarCaixaDoPix}
          pagoSemVenda={Boolean(pix.pagoSemVenda)}
          dinheiro={pix.dinheiro ?? null}
          onConcluir={() => {
            if (pix.concluida) avisar(`Venda #${pix.concluida.numero} paga por Pix`, "sucesso")
            setPix(null)
          }}
          onImprimir={() =>
            pix.cobranca
              ? imprimirDocumento(`/pix/${pix.cobranca.txid}/qrcode`)
              : Promise.resolve("Ainda não há cobrança para imprimir")
          }
        />
      ) : null}

      <PixEmEspera
        pendentes={pixEmEspera}
        cancelando={cancelandoEspera}
        onCancelar={(txid) => {
          setCancelandoEspera(txid)
          fetcherAcaoEspera.submit(
            { intencao: "pixCancelar", txid },
            { method: "post", encType: "application/json" }
          )
        }}
        onImprimir={(vendaId) => {
          imprimirEmSequencia([
            `/vendas/${vendaId}/comprovante-pix`,
            `/vendas/${vendaId}/cupom`,
          ]).then((erro) => {
            if (erro) avisar(erro, "erro")
          })
        }}
        onVisto={(id) => {
          setVistosAgora((atual) => [...atual, id])
          fetcherAcaoEspera.submit(
            { intencao: "pixVisto", id },
            { method: "post", encType: "application/json" }
          )
        }}
      />

      {comprovante ? (
        <CobrancaDialogo
          vendaNumero={comprovante.vendaNumero}
          vendaId={comprovante.vendaId}
          cobrancas={comprovante.cobrancas}
          erro={comprovante.erro}
          emitindo={comprovante.emitindo}
          onFechar={() => setComprovante(null)}
        />
      ) : null}

      {notaNoBalcao && !comprovante ? (
        <NotaDialogo
          nota={notaNoBalcao}
          onFechar={() => setNotaNoBalcao(null)}
          onTentarDeNovo={() => {
            setNotaNoBalcao((atual) => (atual ? { ...atual, emitindo: true, erro: null } : atual))
            fetcher.submit(
              { intencao: "reemitirNota", vendaId: notaNoBalcao.vendaId },
              { method: "post", encType: "application/json" }
            )
          }}
        />
      ) : null}

      {ajudaAberta ? <AjudaAtalhos onFechar={() => setAjudaAberta(false)} /> : null}
    </main>
  )
}
