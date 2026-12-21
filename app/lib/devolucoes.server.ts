import type { Prisma } from "@prisma/client"
import { caixaAberto } from "~/lib/caixa.server"
import { db } from "~/lib/db.server"
import { arredondar, arredondarQuantidade, avisoDeQuantidade, quantidadeAceita } from "~/lib/moeda"
import type { TipoMovimento } from "~/lib/estoque.server"

const OBJECT_ID = /^[0-9a-fA-F]{24}$/

/**
 * A devolução: mercadoria que voltou depois que a venda virou fato.
 *
 * O que separa isto do cancelamento é o prazo. Cancelar diz "a venda não
 * aconteceu", e a SEFAZ só aceita isso por minutos na NFC-e e 24 horas na
 * NF-e — passado o prazo, a nota é fato consumado e desfazê-la deixaria um
 * documento fiscal sem venda. Aqui a venda continua de pé e o que se registra é
 * o retorno: estoque de volta, dinheiro de volta e uma nota de ENTRADA
 * referenciando a original.
 */

/**
 * Quanto de cada produto já voltou desta venda.
 *
 * Derivado das devoluções, e não guardado na venda: dois números para a mesma
 * verdade acabam discordando, e o que este guardaria é permissão para devolver
 * duas vezes o mesmo item.
 */
export async function devolvidoPorProduto(vendaId: string): Promise<Map<string, number>> {
  if (!OBJECT_ID.test(vendaId)) return new Map()

  const devolucoes = await db.devolucao.findMany({
    where: { vendaId },
    select: { itens: true },
  })

  const mapa = new Map<string, number>()
  for (const devolucao of devolucoes) {
    for (const item of devolucao.itens) {
      mapa.set(
        item.produtoId,
        arredondarQuantidade((mapa.get(item.produtoId) ?? 0) + item.quantidade)
      )
    }
  }
  return mapa
}

/** Quais destes produtos aceitam fração (3,5) — o resto volta em peça inteira. */
async function fracionados(produtoIds: string[]): Promise<Set<string>> {
  const produtos = await db.produto.findMany({
    where: { id: { in: produtoIds }, vendeFracionado: true },
    select: { id: true },
  })
  return new Set(produtos.map((p) => p.id))
}

export type ItemDevolvido = { produtoId: string; quantidade: number }

/** Uma linha gravada na devolução — o retrato do que voltou, como na venda. */
type ItemGravado = {
  produtoId: string
  codigo: string
  descricao: string
  unidade: string
  preco: number
  quantidade: number
  subtotal: number
}

export type LinhaDevolvivel = {
  produtoId: string
  codigo: string
  descricao: string
  unidade: string
  /** O preço praticado NAQUELA venda, que é o que volta. */
  preco: number
  vendida: number
  jaDevolvida: number
  /** O teto desta devolução: o que saiu menos o que já voltou. */
  devolvivel: number
  /** Aceita devolver 1,5 — o produto é vendido fracionado. */
  vendeFracionado: boolean
}

/** A venda vista do ponto de vista de quem vai devolver: o que ainda cabe. */
export async function itensDevolviveis(vendaId: string): Promise<LinhaDevolvivel[]> {
  if (!OBJECT_ID.test(vendaId)) return []

  const venda = await db.venda.findUnique({ where: { id: vendaId } })
  if (!venda) return []

  const jaVoltou = await devolvidoPorProduto(vendaId)
  const aceitaFracao = await fracionados(venda.itens.map((i) => i.produtoId))

  return venda.itens.map((item) => {
    const jaDevolvida = jaVoltou.get(item.produtoId) ?? 0
    return {
      produtoId: item.produtoId,
      codigo: item.codigo,
      descricao: item.descricao,
      unidade: item.unidade,
      preco: item.preco,
      vendida: item.quantidade,
      jaDevolvida,
      devolvivel: arredondarQuantidade(Math.max(0, item.quantidade - jaDevolvida)),
      vendeFracionado: aceitaFracao.has(item.produtoId),
    }
  })
}

/**
 * Para onde vai o valor do que voltou.
 *
 * Três destinos porque são três acertos diferentes no balcão, e misturá-los
 * faria o fechamento mentir: "especie" tira da gaveta, "credito" vira saldo a
 * favor do cliente, "fora" é combinado por outro caminho (transferência,
 * abatimento em boleto) e o sistema só registra a mercadoria.
 */
export type DestinoDaDevolucao = "especie" | "credito" | "fora"

export type ResultadoDevolucao =
  | { ok: true; numero: number; id: string; total: number }
  | { ok: false; erro: string }

/**
 * Registra a devolução: documento, volta ao estoque e — quando o dinheiro sai
 * da gaveta — a saída de caixa, tudo na mesma transação.
 *
 * Os três juntos ou nenhum, pelo mesmo motivo da venda: um documento sem os
 * movimentos deixa o saldo derivado errado para sempre, e uma saída de caixa
 * sem documento é dinheiro que sumiu da gaveta sem explicação.
 *
 * O preço NÃO vem de quem chama: é lido do item da venda. Devolver pelo preço
 * de hoje, ou por um número que o navegador mandou, devolveria dinheiro que o
 * cliente não pagou.
 */
export async function registrarDevolucao(entrada: {
  vendaId: string
  itens: ItemDevolvido[]
  motivo: string
  operador: string
  operadorId: string
  /** O dia do caixa, quando o dinheiro volta em espécie. */
  dia: string
  destino: DestinoDaDevolucao
}): Promise<ResultadoDevolucao> {
  const motivo = entrada.motivo.trim()
  if (!motivo) return { ok: false, erro: "Diga por que a mercadoria voltou" }

  const venda = await db.venda.findUnique({ where: { id: entrada.vendaId } })
  if (!venda) return { ok: false, erro: "Venda não encontrada" }
  /*
   * Crédito precisa de alguém a quem creditar. Numa venda de balcão sem
   * cadastro não há conta onde pôr o saldo, e inventar uma na hora criaria um
   * cliente que ninguém vai reconhecer depois — o caminho é vincular o cadastro
   * na venda, ou devolver em espécie.
   */
  if (entrada.destino === "credito" && !venda.clienteId) {
    return {
      ok: false,
      erro: "Crédito exige cliente cadastrado na venda — sem ele não há a quem creditar",
    }
  }
  if (venda.canceladaEm) {
    return {
      ok: false,
      erro: "Esta venda foi cancelada — o estoque já voltou pelo cancelamento",
    }
  }

  const jaVoltou = await devolvidoPorProduto(entrada.vendaId)
  const porProduto = new Map(venda.itens.map((i) => [i.produtoId, i]))
  const aceitaFracao = await fracionados(venda.itens.map((i) => i.produtoId))

  const itens: ItemGravado[] = []
  for (const pedido of entrada.itens) {
    if (!(pedido.quantidade > 0)) continue
    const fracionado = aceitaFracao.has(pedido.produtoId)
    if (!quantidadeAceita(pedido.quantidade, fracionado)) {
      return { ok: false, erro: avisoDeQuantidade(fracionado) }
    }

    const daVenda = porProduto.get(pedido.produtoId)
    if (!daVenda) {
      return { ok: false, erro: "Item que não estava nesta venda" }
    }

    const teto = arredondarQuantidade(daVenda.quantidade - (jaVoltou.get(pedido.produtoId) ?? 0))
    if (pedido.quantidade > teto) {
      return {
        ok: false,
        erro:
          teto <= 0
            ? `${daVenda.descricao} já voltou por inteiro`
            : `${daVenda.descricao}: cabe devolver no máximo ${teto} ${daVenda.unidade}`,
      }
    }

    const quantidade = arredondarQuantidade(pedido.quantidade)
    itens.push({
      produtoId: daVenda.produtoId,
      codigo: daVenda.codigo,
      descricao: daVenda.descricao,
      unidade: daVenda.unidade,
      // O preço praticado NAQUELA venda, lido aqui e não recebido de fora.
      preco: daVenda.preco,
      quantidade,
      subtotal: arredondar(daVenda.preco * quantidade),
    })
  }

  if (itens.length === 0) return { ok: false, erro: "Escolha o que está voltando" }

  const total = arredondar(itens.reduce((soma, i) => soma + i.subtotal, 0))

  // Mesmo padrão de numeração da venda: `$inc` atômico fora da transação, para
  // o rollback de uma gravação que falhar não devolver o número e repeti-lo.
  const contador = await db.contador.upsert({
    where: { nome: `devolucao:${venda.loja}` },
    update: { valor: { increment: 1 } },
    create: { nome: `devolucao:${venda.loja}`, valor: 1 },
  })

  const id = await db.$transaction(async (tx) => {
    const devolucao = await tx.devolucao.create({
      data: {
        numero: contador.valor,
        loja: venda.loja,
        vendaId: venda.id,
        vendaNumero: venda.numero,
        clienteId: venda.clienteId,
        clienteNome: venda.clienteNome,
        clienteCpfCnpj: venda.clienteCpfCnpj,
        itens,
        total,
        motivo,
        operador: entrada.operador,
      },
    })

    await tx.movimentoEstoque.createMany({
      data: itens.map((item) => ({
        produtoId: item.produtoId,
        loja: venda.loja,
        tipo: "devolucao" satisfies TipoMovimento,
        // Positivo: a mercadoria está voltando para a prateleira.
        quantidade: item.quantidade,
        operador: entrada.operador,
        vendaId: venda.id,
        vendaNumero: venda.numero,
        devolucaoId: devolucao.id,
        devolucaoNumero: devolucao.numero,
        observacao: `Devolução #${devolucao.numero} da venda #${venda.numero}: ${motivo}`,
      })),
    })

    if (entrada.destino === "especie") {
      const movimento = await tx.movimentoCaixa.create({
        data: {
          loja: venda.loja,
          dia: entrada.dia,
          tipo: "devolucao",
          // Positivo, como todo movimento de caixa: o tipo é que diz a direção.
          valor: total,
          operador: entrada.operador,
          operadorId: entrada.operadorId,
          observacao: `Devolução #${devolucao.numero} da venda #${venda.numero}`,
        },
      })
      await tx.devolucao.update({
        where: { id: devolucao.id },
        data: { movimentoCaixaId: movimento.id },
      })
    }

    if (entrada.destino === "credito") {
      const credito = await tx.movimentoCredito.create({
        data: {
          clienteId: venda.clienteId!,
          loja: venda.loja,
          tipo: "devolucao",
          valor: total,
          devolucaoId: devolucao.id,
          devolucaoNumero: devolucao.numero,
          vendaId: venda.id,
          vendaNumero: venda.numero,
          operador: entrada.operador,
          observacao: `Devolução #${devolucao.numero} da venda #${venda.numero}: ${motivo}`,
        },
      })
      await tx.devolucao.update({
        where: { id: devolucao.id },
        data: { movimentoCreditoId: credito.id },
      })
    }

    return devolucao.id
  })

  return { ok: true, numero: contador.valor, id, total }
}

export function devolucaoPorId(id: string) {
  if (!OBJECT_ID.test(id)) return null
  return db.devolucao.findUnique({ where: { id } })
}

/** As devoluções de uma loja, da mais recente para a mais antiga. */
export function listarDevolucoes(lojas: string[], limite = 60) {
  return db.devolucao.findMany({
    where: { loja: { in: lojas } },
    orderBy: { criadaEm: "desc" },
    take: limite,
  })
}

/** Uma linha da devolução sem venda: o produto, quanto voltou e por quanto. */
export type ItemSemVenda = { produtoId: string; quantidade: number; preco: number }

/**
 * Os itens da devolução sem venda, com o preço conferido contra o catálogo.
 *
 * Separado porque são dois caminhos que precisam da MESMA regra: a tela de
 * devolução e o fechamento da venda, onde o cliente traz o que volta e paga só
 * a diferença. Duas cópias do teto de preço acabariam divergindo.
 */
export async function precificarDevolucaoSemVenda(
  recebidos: ItemSemVenda[]
): Promise<{ ok: true; itens: ItemGravado[]; total: number } | { ok: false; erro: string }> {
  const pedidos = recebidos.filter((i) => i.quantidade > 0)
  if (pedidos.length === 0) return { ok: false, erro: "Escolha o que está voltando" }
  if (new Set(pedidos.map((i) => i.produtoId)).size !== pedidos.length) {
    return { ok: false, erro: "O mesmo produto aparece duas vezes — junte numa linha só" }
  }
  if (pedidos.some((i) => !OBJECT_ID.test(i.produtoId))) {
    return { ok: false, erro: "Produto inválido" }
  }

  const produtos = await db.produto.findMany({
    where: { id: { in: pedidos.map((i) => i.produtoId) } },
    select: {
      id: true,
      codigo: true,
      descricao: true,
      unidade: true,
      preco: true,
      vendeFracionado: true,
    },
  })
  const porId = new Map(produtos.map((p) => [p.id, p]))

  const itens: ItemGravado[] = []
  for (const pedido of pedidos) {
    const produto = porId.get(pedido.produtoId)
    if (!produto) return { ok: false, erro: "Produto não encontrado" }
    if (!quantidadeAceita(pedido.quantidade, produto.vendeFracionado)) {
      return { ok: false, erro: avisoDeQuantidade(produto.vendeFracionado) }
    }

    // O teto é o catálogo, lido aqui: o navegador só pode pedir menos.
    const preco = arredondar(pedido.preco)
    if (!(preco > 0)) return { ok: false, erro: `${produto.descricao}: informe o preço` }
    if (preco > arredondar(produto.preco)) {
      return {
        ok: false,
        erro: `${produto.descricao}: o preço não passa do catálogo (${produto.preco.toFixed(2).replace(".", ",")})`,
      }
    }

    itens.push({
      produtoId: produto.id,
      codigo: produto.codigo,
      descricao: produto.descricao,
      unidade: produto.unidade,
      preco,
      quantidade: pedido.quantidade,
      subtotal: arredondar(preco * pedido.quantidade),
    })
  }

  const total = arredondar(itens.reduce((soma, i) => soma + i.subtotal, 0))
  return { ok: true, itens, total }
}

/**
 * Grava a devolução trazida no fechamento de uma venda: documento, estoque de
 * volta e — com cliente — o crédito, que a própria venda consome em seguida.
 *
 * Recebe o client da TRANSAÇÃO da venda: as duas caem juntas ou nenhuma. Uma
 * devolução gravada com a venda recusada deixaria mercadoria de volta na
 * prateleira e um abatimento que ninguém usou.
 */
export async function gravarDevolucaoNaVenda(
  tx: Prisma.TransactionClient,
  entrada: {
    numero: number
    loja: string
    cliente: { id: string; nome: string; cpfCnpj: string } | null
    itens: ItemGravado[]
    total: number
    motivo: string
    operador: string
    venda: { id: string; numero: number }
  }
) {
  const { venda } = entrada
  const devolucao = await tx.devolucao.create({
    data: {
      numero: entrada.numero,
      loja: entrada.loja,
      vendaId: null,
      vendaNumero: null,
      clienteId: entrada.cliente?.id ?? null,
      clienteNome: entrada.cliente?.nome ?? null,
      clienteCpfCnpj: entrada.cliente?.cpfCnpj ?? null,
      itens: entrada.itens,
      total: entrada.total,
      motivo: entrada.motivo,
      operador: entrada.operador,
      vendaAbatidaId: venda.id,
      vendaAbatidaNumero: venda.numero,
    },
  })

  await tx.movimentoEstoque.createMany({
    data: entrada.itens.map((item) => ({
      produtoId: item.produtoId,
      loja: entrada.loja,
      tipo: "devolucao" satisfies TipoMovimento,
      quantidade: item.quantidade,
      operador: entrada.operador,
      devolucaoId: devolucao.id,
      devolucaoNumero: devolucao.numero,
      observacao: `Devolução #${devolucao.numero} abatida na venda #${venda.numero}: ${entrada.motivo}`,
    })),
  })

  /*
   * Com cliente, o valor passa pelo livro de crédito: entra aqui e a venda
   * lança o uso logo depois. O que sobrar (devolução maior que a compra) fica
   * como saldo dele — sem isso a diferença sumiria. Sem cadastro não há livro:
   * o abatimento fica só na venda, e a tela já recusou devolução maior que ela.
   */
  if (entrada.cliente) {
    const credito = await tx.movimentoCredito.create({
      data: {
        clienteId: entrada.cliente.id,
        loja: entrada.loja,
        tipo: "devolucao",
        valor: entrada.total,
        devolucaoId: devolucao.id,
        devolucaoNumero: devolucao.numero,
        operador: entrada.operador,
        observacao: `Devolução #${devolucao.numero} trazida na venda #${venda.numero}: ${entrada.motivo}`,
      },
    })
    await tx.devolucao.update({
      where: { id: devolucao.id },
      data: { movimentoCreditoId: credito.id },
    })
  }

  return devolucao
}

/**
 * A devolução SEM venda: o cliente volta com a mercadoria e a venda não se
 * acha — perdeu o cupom, comprou em outra loja, comprou no sistema antigo.
 *
 * O que muda em relação à devolução de uma venda, e por quê:
 *
 * - **O preço** é o do catálogo de hoje, e o gerente pode BAIXAR (o cliente
 *   pagou em promoção, o produto subiu desde então), nunca subir. Sem a venda
 *   não há preço praticado a ler, e um teto é o que impede o crédito de virar
 *   um número livre.
 * - **Com cliente, o valor vira crédito dele.** A troca acontece sozinha: a
 *   venda nova abate o saldo, e o cliente paga só a diferença.
 * - **Consumidor final, sem cadastro, leva em dinheiro da gaveta** (decisão do
 *   Marcio, 22/10/2026): sem cadastro não há onde guardar crédito. Sai como a
 *   devolução em espécie da venda comum — exige o caixa aberto e entra no
 *   fechamento do dia como devolução.
 * - **O estoque volta para a loja onde a mercadoria entrou** — é onde ela está
 *   fisicamente, seja qual for a loja da compra.
 * - **Não há nota de devolução**: ela referencia a nota de origem, e aqui não
 *   existe uma.
 */
/** O que o consumidor final pode ter usado e ainda receber em dinheiro. */
const FORMAS_DA_COMPRA = ["dinheiro", "pix"]

export const ERRO_CARTAO =
  "Compra paga no cartão não volta em dinheiro. Ache a venda em Vendas e cancele (com o estorno na maquininha), ou cadastre o cliente para ele levar crédito na loja."

export async function registrarDevolucaoSemVenda(entrada: {
  loja: string
  /** Null é consumidor final: o valor sai em dinheiro, não em crédito. */
  clienteId: string | null
  itens: ItemSemVenda[]
  motivo: string
  operador: string
  operadorId: string
  /** O dia do caixa, para a saída em dinheiro do consumidor final. */
  dia: string
  /** Como o consumidor final pagou a compra. Obrigatório quando não há cliente. */
  formaDaCompra?: string | null
}): Promise<ResultadoDevolucao> {
  const motivo = entrada.motivo.trim()
  if (!motivo) return { ok: false, erro: "Diga por que a mercadoria voltou" }

  /*
   * Compra no cartão não volta em dinheiro da gaveta. O caminho é estornar na
   * maquininha E cancelar a venda no PDV; dar dinheiro além disso devolve duas
   * vezes, e mesmo sem estorno deixa o PDV e a maquininha contando histórias
   * diferentes. O cliente cadastrado continua podendo levar crédito na loja.
   */
  const formaDaCompra = entrada.clienteId ? null : (entrada.formaDaCompra ?? "")
  if (formaDaCompra === "cartao") return { ok: false, erro: ERRO_CARTAO }
  if (formaDaCompra !== null && !FORMAS_DA_COMPRA.includes(formaDaCompra)) {
    return { ok: false, erro: "Diga como o cliente pagou a compra" }
  }

  let cliente: { id: string; nome: string; cpfCnpj: string } | null = null
  if (entrada.clienteId) {
    if (!OBJECT_ID.test(entrada.clienteId)) return { ok: false, erro: "Cliente inválido" }
    cliente = await db.cliente.findUnique({
      where: { id: entrada.clienteId },
      select: { id: true, nome: true, cpfCnpj: true },
    })
    if (!cliente) return { ok: false, erro: "Cliente não encontrado" }
  } else if (!(await caixaAberto(entrada.loja, entrada.dia))) {
    // Cobrado aqui, e não só na tela: dinheiro não sai de gaveta que não abriu.
    return {
      ok: false,
      erro: `O caixa de ${entrada.loja} não foi aberto hoje — sem ele o dinheiro não sai da gaveta`,
    }
  }

  const precificada = await precificarDevolucaoSemVenda(entrada.itens)
  if (!precificada.ok) return precificada
  const { itens, total } = precificada

  // A mesma numeração da devolução comum: é o mesmo documento, só sem venda.
  const contador = await db.contador.upsert({
    where: { nome: `devolucao:${entrada.loja}` },
    update: { valor: { increment: 1 } },
    create: { nome: `devolucao:${entrada.loja}`, valor: 1 },
  })

  const id = await db.$transaction(async (tx) => {
    const devolucao = await tx.devolucao.create({
      data: {
        numero: contador.valor,
        loja: entrada.loja,
        vendaId: null,
        vendaNumero: null,
        clienteId: cliente?.id ?? null,
        clienteNome: cliente?.nome ?? null,
        clienteCpfCnpj: cliente?.cpfCnpj ?? null,
        itens,
        total,
        motivo,
        operador: entrada.operador,
        formaDaCompra,
      },
    })

    await tx.movimentoEstoque.createMany({
      data: itens.map((item) => ({
        produtoId: item.produtoId,
        loja: entrada.loja,
        tipo: "devolucao" satisfies TipoMovimento,
        quantidade: item.quantidade,
        operador: entrada.operador,
        devolucaoId: devolucao.id,
        devolucaoNumero: devolucao.numero,
        observacao: `Devolução #${devolucao.numero} sem venda: ${motivo}`,
      })),
    })

    if (!cliente) {
      const movimento = await tx.movimentoCaixa.create({
        data: {
          loja: entrada.loja,
          dia: entrada.dia,
          tipo: "devolucao",
          valor: total,
          operador: entrada.operador,
          operadorId: entrada.operadorId,
          observacao: `Devolução #${devolucao.numero} sem venda (consumidor final)`,
        },
      })
      await tx.devolucao.update({
        where: { id: devolucao.id },
        data: { movimentoCaixaId: movimento.id },
      })
      return devolucao.id
    }

    const credito = await tx.movimentoCredito.create({
      data: {
        clienteId: cliente.id,
        loja: entrada.loja,
        tipo: "devolucao",
        valor: total,
        devolucaoId: devolucao.id,
        devolucaoNumero: devolucao.numero,
        operador: entrada.operador,
        observacao: `Devolução #${devolucao.numero} sem venda: ${motivo}`,
      },
    })
    await tx.devolucao.update({
      where: { id: devolucao.id },
      data: { movimentoCreditoId: credito.id },
    })

    return devolucao.id
  })

  return { ok: true, numero: contador.valor, id, total }
}
