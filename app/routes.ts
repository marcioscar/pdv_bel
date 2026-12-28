import {
  type RouteConfig,
  index,
  layout,
  prefix,
  route,
} from "@react-router/dev/routes"

export default [
  // Turno: o que se usa com cliente na frente.
  index("routes/pdv.tsx"),
  route("estoque", "routes/estoque.tsx"),
  route("vendas", "routes/vendas.tsx"),
  route("transferencias", "routes/transferencias.tsx"),
  route("fechamento", "routes/fechamento.tsx"),
  route("fechamento/:fechamentoId/papel", "routes/fechamento.papel.tsx"),
  // O caixa como está agora, para conferir no meio do dia sem fechar.
  route("fechamento/parcial", "routes/fechamento.parcial.tsx"),
  // O comprovante do dinheiro que sai da gaveta — viaja junto com ele.
  route("sangria/:movimentoId/comprovante", "routes/sangria.comprovante.tsx"),
  // O papel que viaja com a carga. Fora de qualquer layout: é folha para imprimir.
  route("transferencias/:transferenciaId/romaneio", "routes/transferencia.romaneio.tsx"),
  route("vendas/:vendaId/boleto.pdf", "routes/boleto.tsx"),
  route("pedidos-de-compra/:pedidoId/impressao", "routes/pedido-compra.impressao.tsx"),
  route("vendas/:vendaId/cupom", "routes/cupom.tsx"),
  // O QR do Pix na entrega, para ir com o entregador.
  route("vendas/:vendaId/pix-entrega", "routes/pix.entrega.tsx"),
  // A devolução nasce na venda — é dela que vêm os itens, o preço praticado e a
  // chave da nota a referenciar. Fica no turno porque acontece com o cliente na
  // frente; qualquer usuário registra, e o gerente confere em Devoluções.
  route("vendas/:vendaId/devolucao", "routes/devolucao.tsx"),
  // A devolução quando a venda não se acha (outra loja, cupom perdido): o
  // preço vem do catálogo e o valor vira crédito do cliente.
  route("devolucoes/nova", "routes/devolucao.sem-venda.tsx"),
  // O DANFE servido daqui: o caixa imprime buscando do próprio sistema, e o
  // navegador não tem como buscar direto na Focus.
  route("notas/:notaId/danfe", "routes/nota.danfe.tsx"),
  // O papel que o cliente leva para decidir. Sai do carrinho da tela, antes de
  // existir venda — por isso não tem :id, os itens vêm na própria URL.
  route("orcamento/impressao", "routes/orcamento.impressao.tsx"),
  // O cupom diz o que o cliente levou; este diz que o dinheiro entrou.
  route("vendas/:vendaId/comprovante-pix", "routes/comprovante.pix.tsx"),
  // O QR do Pix no papel, para o cliente escanear quando não alcança o monitor.
  route("pix/:txid/qrcode", "routes/pix.qrcode.tsx"),
  // Dados, não tela: o aviso do canto do caixa pergunta por aqui.
  route("pix/pendentes", "routes/pix.pendentes.tsx"),
  // Dados: o preço de agora, para o carrinho repetido não usar o catálogo da aba.
  route("precos/atuais", "routes/precos.atuais.tsx"),

  // Escritório: o layout de admin cobra a permissão declarada em lib/permissoes.
  ...prefix("admin", [
    layout("routes/admin.tsx", [
      index("routes/admin.inicio.tsx"),
      route("produtos", "routes/admin.produtos.tsx"),
      route("grupos", "routes/admin.grupos.tsx"),
      // Sem tela: só responde a busca na tabela NCM e a reimportação.
      route("ncm", "routes/admin.ncm.tsx"),
      route("clientes", "routes/admin.clientes.tsx"),
      route("fiscal", "routes/admin.fiscal.tsx"),
      route("fornecedores", "routes/admin.fornecedores.tsx"),
      route("estoque", "routes/admin.estoque.tsx"),
      route("ficha", "routes/admin.ficha.tsx"),
      route("perdas", "routes/admin.perdas.tsx"),
      route("estoque-negativo", "routes/admin.estoque-negativo.tsx"),
      route("compras", "routes/admin.compras.tsx"),
      route("pedido-novo", "routes/admin.pedido-novo.tsx"),
      route("pedidos-de-compra", "routes/admin.pedidos-de-compra.tsx"),
      route("notas-de-entrada", "routes/admin.notas-de-entrada.tsx"),
      route("notas-de-entrada/:notaId", "routes/admin.notas-de-entrada.$notaId.tsx"),
      // A compra que chega sem NF-e: a SEFAZ nunca vai trazer nada dela, então
      // é digitada. "nova" antes de ":afId" é só clareza — a rota estática
      // ganha da dinâmica de qualquer jeito.
      route("afs", "routes/admin.afs.tsx"),
      route("afs/nova", "routes/admin.afs.nova.tsx"),
      route("afs/:afId", "routes/admin.afs.$afId.tsx"),
      route("vendas", "routes/admin.vendas.tsx"),
      // A nota de uma venda antiga, achada pelo cliente em qualquer loja.
      route("notas", "routes/admin.notas.tsx"),
      // A lista mora aqui, e não no turno: registrar a devolução é com o
      // cliente na frente, conferi-las e emitir a nota é trabalho sentado.
      route("devolucoes", "routes/admin.devolucoes.tsx"),
      route("caixas", "routes/admin.caixas.tsx"),
      route("caixas/:fechamentoId", "routes/admin.caixa.tsx"),
      route("contas-a-receber", "routes/admin.contas-a-receber.tsx"),
      route("contas-a-pagar", "routes/admin.contas-a-pagar.tsx"),
      route("contador", "routes/admin.contador.tsx"),
      route("inadimplentes", "routes/admin.inadimplentes.tsx"),
      route("autorizacoes", "routes/admin.autorizacoes.tsx"),
      // Cada relatório é uma rota irmã: nenhum deles é layout do outro.
      route("relatorios/abc", "routes/admin.relatorios.abc.tsx"),
      route("relatorios/comissao", "routes/admin.relatorios.comissao.tsx"),
      route("relatorios/inventario", "routes/admin.relatorios.inventario.tsx"),
      route("relatorios/auditoria", "routes/admin.relatorios.auditoria.tsx"),
      route("relatorios/sangria", "routes/admin.relatorios.sangria.tsx"),
      route("usuarios", "routes/admin.usuarios.tsx"),
      route("certificados", "routes/admin.certificados.tsx"),
    ]),

    // Fora do layout de propósito: é folha para imprimir, e dentro dele sairia
    // com a sidebar junto. A guarda de gerente é cobrada na própria rota.
    route("contas-a-receber/impressao", "routes/contas-a-receber.impressao.tsx"),
    route("inadimplentes/impressao", "routes/inadimplentes.impressao.tsx"),
    route("estoque-negativo/impressao", "routes/estoque-negativo.impressao.tsx"),
    // O ZIP dos XMLs do mês: arquivo, não tela.
    route("contador/zip", "routes/contador.zip.tsx"),
  ]),

  // Usuários morava aqui: quem tiver o link antigo continua chegando.
  route("usuarios", "routes/usuarios.tsx"),

  // A fila do próprio vendedor: onde ele retoma a venda que o gerente liberou.
  // Fica no turno, e não em /admin, porque quem a usa está no balcão.
  route("autorizacoes", "routes/autorizacoes.tsx"),
  // Recurso consultado de tempos em tempos pelo indicador do topo.
  // Um endereço só para tudo que o topo precisa saber: autorizações esperando,
  // cargas por conferir. Uma rota por assunto viraria uma consulta por assunto,
  // em toda tela, a cada vinte segundos.
  route("avisos/contagem", "routes/avisos.contagem.tsx"),

  route("entrar", "routes/entrar.tsx"),
  route("loja", "routes/loja.tsx"),
  route("sair", "routes/sair.tsx"),
  route("saude", "routes/saude.tsx"),
  // Dados, não tela: é o diálogo do cadastro de clientes que consulta.
  route("clientes/:clienteId/historico", "routes/cliente.historico.tsx"),
  // Dados, não tela: o formulário de cliente pergunta se o documento já existe.
  route("clientes/documento/:documento", "routes/cliente.documento.tsx"),
  // Idem, para o produto: de quem já se comprou, por quanto e quando. O catálogo
  // e a montagem do pedido abrem o mesmo diálogo, e por isso a consulta é uma só.
  route("produtos/:produtoId/compras", "routes/produto.compras.tsx"),
  route("cep/:cep", "routes/cep.tsx"),
  route("cnpj/:cnpj", "routes/cnpj.tsx"),
  // Contas a receber, Inadimplentes, Vendas e o login do sistema financeiro (chave FINANCEIRO_API_KEY).
  route("api/financeiro/recebiveis", "routes/api.financeiro.recebiveis.ts"),
  route("api/financeiro/inadimplentes", "routes/api.financeiro.inadimplentes.ts"),
  route("api/financeiro/vendas", "routes/api.financeiro.vendas.ts"),
  route("api/financeiro/entrar", "routes/api.financeiro.entrar.ts"),
  // Uma URL por conta do Inter (MATRIZ, NRT, SDS). A rota sem conta continua para
  // não quebrar o webhook já registrado.
  // O aviso da Focus de que a SEFAZ respondeu. Uma URL só para NF-e e NFC-e: o
  // que muda entre elas é o modelo, que já está guardado na nota.
  route("webhooks/focus/nota", "routes/webhook.nota.tsx"),
  route("webhooks/inter/cobranca", "routes/webhook.cobranca.tsx", { id: "webhook-cobranca" }),
  route("webhooks/inter/cobranca/:conta", "routes/webhook.cobranca.tsx", {
    id: "webhook-cobranca-conta",
  }),
  // Pix do caixa: só a chave aleatória do PDV aponta para cá.
  route("webhooks/inter/pix/:conta", "routes/webhook.pix.tsx"),
] satisfies RouteConfig
