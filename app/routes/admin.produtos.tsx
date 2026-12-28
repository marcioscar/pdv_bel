import { useEffect, useMemo, useRef, useState } from "react"
import { data, useFetcher } from "react-router"
import { Check, Package, PackageSearch, Plus, X } from "lucide-react"

import type { Route } from "./+types/admin.produtos"
import { Badge } from "~/components/ui/badge"
import { Button } from "~/components/ui/button"
import { Dialog } from "~/components/ui/dialog"
import { Input } from "~/components/ui/input"
import { Kbd } from "~/components/ui/kbd"
import { db } from "~/lib/db.server"
import { saldosPorProduto } from "~/lib/estoque.server"
import { listarGrupos } from "~/lib/grupos.server"
import { BuscaNcm } from "~/components/pdv/busca-ncm"
import {
  ComprasDoProduto,
  type ProdutoDoHistorico,
} from "~/components/pdv/compras-do-produto"
import { ultimoCustoPorProduto } from "~/lib/compras.server"
import { markupPorPreco, precoPorMarkup, textoDeMarkup, textoDePreco } from "~/lib/markup"
import { interpretarValor, moeda, quantidade as formatarQuantidade } from "~/lib/moeda"
import { buscarProdutos, criarIndice } from "~/lib/pdv"
import {
  alternarProduto,
  atualizarProduto,
  codigosRepetidos,
  criarProduto,
  lerProduto,
} from "~/lib/produtos.server"
import { exigirGerente } from "~/lib/sessao.server"
import { cn } from "~/lib/utils"

export function meta(_: Route.MetaArgs) {
  return [{ title: "Produtos — BrasSaco" }]
}

export async function loader({ request }: Route.LoaderArgs) {
  // O layout de /admin já cobra o papel; aqui é explícito porque a action
  // também precisa, e é preço — dinheiro — que se edita nesta tela.
  const eu = await exigirGerente(request, "editarProdutos")

  // Aqui vêm os inativos também: esta é a tela que os reativa.
  const [cadastro, saldos, repetidos, grupos, fornecedores] = await Promise.all([
    db.produto.findMany({ orderBy: { descricao: "asc" } }),
    // O saldo mostrado é o da loja em que o gerente está — o catálogo é da rede,
    // o estoque é da prateleira.
    saldosPorProduto(eu.loja),
    codigosRepetidos(),
    listarGrupos(),
    // Os inativos ficam de fora do <select> pelo mesmo motivo dos grupos; o
    // produto que já aponta para um deles continua mostrando o nome na lista.
    db.fornecedor.findMany({
      select: { id: true, razaoSocial: true, nomeFantasia: true, ativo: true },
    }),
  ])
  // O último custo conhecido (nota, AF, histórico ou o digitado aqui) — o que
  // o cadastro mostra e sobre o que o markup é calculado.
  const custos = await ultimoCustoPorProduto(cadastro.map((p) => p.id))
  const nomeDoFornecedor = new Map(
    fornecedores.map((f) => [f.id, f.nomeFantasia || f.razaoSocial])
  )
  const nomeDoGrupo = new Map(grupos.map((g) => [g.id, g.nome]))

  return {
    loja: eu.loja,
    // Só os ativos no <select>: reativar grupo é trabalho da tela de grupos, e
    // um desativado na lista convidaria a classificar produto novo nele.
    grupos: grupos.filter((g) => g.ativo).map((g) => ({ id: g.id, nome: g.nome })),
    fornecedores: fornecedores
      .filter((f) => f.ativo)
      .map((f) => ({ id: f.id, nome: f.nomeFantasia || f.razaoSocial }))
      .sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR")),
    produtos: cadastro.map((produto) => ({
      ...produto,
      estoque: saldos.get(produto.id) ?? 0,
      custoAtual: custos.get(produto.id) ?? null,
      codigoRepetido: repetidos.has(produto.codigo),
      grupoNome: produto.grupoId ? (nomeDoGrupo.get(produto.grupoId) ?? null) : null,
      fornecedorNome: produto.fornecedorId
        ? (nomeDoFornecedor.get(produto.fornecedorId) ?? null)
        : null,
    })),
  }
}

export async function action({ request }: Route.ActionArgs) {
  // O nome de quem edita entra no histórico de preço: preço é dinheiro, e a
  // mudança precisa ter dono.
  const eu = await exigirGerente(request, "editarProdutos")

  const form = await request.formData()

  if (String(form.get("acao")) === "alternar") {
    const resultado = await alternarProduto(String(form.get("id") ?? ""))
    return resultado.ok
      ? { ok: true as const, mensagem: resultado.mensagem, id: null }
      : data({ ok: false as const, erro: resultado.erro }, { status: 400 })
  }

  const lido = lerProduto(form)
  if ("erro" in lido) {
    return data({ ok: false as const, erro: lido.erro }, { status: 400 })
  }

  const id = String(form.get("id") ?? "")
  const resultado = id
    ? await atualizarProduto(id, lido, { nome: eu.nome, id: eu.id })
    : await criarProduto(lido)

  if (!resultado.ok) {
    return data({ ok: false as const, erro: resultado.erro }, { status: 400 })
  }

  return {
    ok: true as const,
    mensagem: `${resultado.produto.descricao} ${id ? "atualizado" : "cadastrado"}`,
    id: resultado.produto.id,
  }
}

type EmEdicao = {
  id: string | null
  codigo: string
  descricao: string
  unidade: string
  preco: string
  custo: string
  markup: string
  grupoId: string
  fornecedorId: string
  precoCombo: string
  quantidadeCombo: string
  vendeFracionado: boolean
  servico: boolean
  ncm: string
  origemFiscal: string
  cfop: string
  csosn: string
  cest: string
}

const NOVO: EmEdicao = {
  id: null, codigo: "", descricao: "", unidade: "", preco: "", custo: "", markup: "", grupoId: "", fornecedorId: "",
  precoCombo: "", quantidadeCombo: "", vendeFracionado: false, servico: false, ncm: "",
  origemFiscal: "", cfop: "", csosn: "", cest: "",
}

export default function AdminProdutos({ loaderData }: Route.ComponentProps) {
  const { produtos, grupos, fornecedores } = loaderData

  const [busca, setBusca] = useState("")
  const [mostrarInativos, setMostrarInativos] = useState(false)
  const [edicao, setEdicao] = useState<EmEdicao | null>(null)
  // Qual produto teve o histórico de compra aberto. Só o que o diálogo precisa,
  // e não a linha inteira: quem abre de outra tela manda o mesmo punhado.
  const [compras, setCompras] = useState<ProdutoDoHistorico | null>(null)
  const [aviso, setAviso] = useState<{ texto: string; tipo: "erro" | "sucesso" } | null>(null)

  const campoBusca = useRef<HTMLInputElement>(null)
  const primeiroCampo = useRef<HTMLInputElement>(null)
  const ultimaResposta = useRef<unknown>(null)
  const fetcher = useFetcher<typeof action>()
  const gravando = fetcher.state !== "idle"

  const visiveis = useMemo(
    () => (mostrarInativos ? produtos : produtos.filter((p) => p.ativo)),
    [mostrarInativos, produtos]
  )
  const indice = useMemo(() => criarIndice(visiveis), [visiveis])

  const encontrados = useMemo(() => {
    if (!busca.trim()) return visiveis.slice(0, 50)
    // O índice devolve ProdutoCatalogo; recuperamos a linha completa pelo id.
    const achados = buscarProdutos(indice, busca, 50)
    const porId = new Map(visiveis.map((p) => [p.id, p]))
    return achados.map((a) => porId.get(a.id)!).filter(Boolean)
  }, [busca, indice, visiveis])

  const inativos = produtos.length - produtos.filter((p) => p.ativo).length

  // Depende de QUEM está em edição, não do objeto: `edicao` é recriado a cada
  // tecla, e com ele na dependência o foco voltava para o Código a cada
  // caractere digitado em qualquer outro campo.
  const emEdicao = edicao ? (edicao.id ?? "novo") : null
  useEffect(() => {
    if (emEdicao) primeiroCampo.current?.focus()
    else campoBusca.current?.focus()
  }, [emEdicao])

  useEffect(() => {
    if (!aviso) return
    const id = setTimeout(() => setAviso(null), 5000)
    return () => clearTimeout(id)
  }, [aviso])

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return
    if (ultimaResposta.current === fetcher.data) return
    ultimaResposta.current = fetcher.data

    if (fetcher.data.ok) {
      setAviso({ texto: fetcher.data.mensagem, tipo: "sucesso" })
      setEdicao(null)
    } else {
      setAviso({ texto: fetcher.data.erro, tipo: "erro" })
    }
  }, [fetcher.state, fetcher.data])

  useEffect(() => {
    function aoTeclar(evento: KeyboardEvent) {
      if (evento.ctrlKey || evento.altKey || evento.metaKey) return
      if (evento.key === "Escape" && edicao) {
        evento.preventDefault()
        setEdicao(null)
      }
    }
    window.addEventListener("keydown", aoTeclar)
    return () => window.removeEventListener("keydown", aoTeclar)
  }, [edicao])

  // Custo, markup e preço andam juntos: preço = custo × (1 + markup).
  function mudarCusto(texto: string) {
    if (!edicao) return
    const custo = interpretarValor(texto)
    const markup = interpretarValor(edicao.markup)
    // Com markup definido, o custo novo leva o preço junto (a margem se mantém).
    setEdicao({
      ...edicao,
      custo: texto,
      preco:
        custo != null && custo > 0 && markup != null
          ? textoDePreco(precoPorMarkup(custo, markup))
          : edicao.preco,
    })
  }
  function mudarMarkup(texto: string) {
    if (!edicao) return
    const custo = interpretarValor(edicao.custo)
    const markup = interpretarValor(texto)
    setEdicao({
      ...edicao,
      markup: texto,
      preco:
        custo != null && custo > 0 && markup != null
          ? textoDePreco(precoPorMarkup(custo, markup))
          : edicao.preco,
    })
  }
  function mudarPreco(texto: string) {
    if (!edicao) return
    const custo = interpretarValor(edicao.custo)
    const preco = interpretarValor(texto)
    setEdicao({
      ...edicao,
      preco: texto,
      markup:
        custo != null && custo > 0 && preco != null && preco > 0
          ? textoDeMarkup(markupPorPreco(custo, preco))
          : edicao.markup,
    })
  }

  function salvar() {
    if (!edicao || gravando) return
    fetcher.submit(
      {
        id: edicao.id ?? "",
        codigo: edicao.codigo,
        descricao: edicao.descricao,
        unidade: edicao.unidade,
        preco: edicao.preco,
        custo: edicao.custo,
        grupoId: edicao.grupoId,
        fornecedorId: edicao.fornecedorId,
        precoCombo: edicao.precoCombo,
        quantidadeCombo: edicao.quantidadeCombo,
        // O submit de objeto manda string: só vai quando marcado, como o checkbox.
        ...(edicao.vendeFracionado ? { vendeFracionado: "on" } : {}),
        ...(edicao.servico ? { servico: "on" } : {}),
        ncm: edicao.ncm,
        origemFiscal: edicao.origemFiscal,
        cfop: edicao.cfop,
        csosn: edicao.csosn,
        cest: edicao.cest,
      },
      { method: "post" }
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-3 border-b border-border px-5 py-3">
        <Package className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <h1 className="shrink-0 text-base font-semibold">Produtos</h1>
        <Input
          ref={campoBusca}
          value={busca}
          onChange={(e) => setBusca(e.target.value)}
          type="search"
          placeholder="Buscar por código ou descrição…"
          aria-label="Buscar produto"
          autoComplete="off"
          spellCheck={false}
          className="h-9 max-w-md rounded-lg"
        />
        <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
          {visiveis.length.toLocaleString("pt-BR")} no catálogo
        </span>
        {inativos > 0 ? (
          <Button
            type="button"
            variant={mostrarInativos ? "secondary" : "ghost"}
            size="sm"
            onClick={() => setMostrarInativos((v) => !v)}
            className="shrink-0 rounded-lg"
          >
            {mostrarInativos ? "Ocultar" : "Mostrar"} {inativos}{" "}
            {inativos === 1 ? "inativo" : "inativos"}
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          onClick={() => setEdicao(NOVO)}
          className="ml-auto shrink-0 rounded-lg"
        >
          <Plus className="size-4" />
          Novo produto
        </Button>
      </div>

      {edicao ? (
        <div className="grid grid-cols-12 items-end gap-3 border-b border-border bg-primary/5 px-5 py-3">
          <CampoEdicao
            ref={primeiroCampo}
            rotulo="Código"
            valor={edicao.codigo}
            onChange={(v) => setEdicao({ ...edicao, codigo: v })}
            className="col-span-2"
          />
          <CampoEdicao
            rotulo="Descrição"
            valor={edicao.descricao}
            onChange={(v) => setEdicao({ ...edicao, descricao: v })}
            className="col-span-2"
          />
          <CampoEdicao
            rotulo="Unidade"
            valor={edicao.unidade}
            onChange={(v) => setEdicao({ ...edicao, unidade: v })}
            className="col-span-1"
          />
          {/* O grupo fica junto de descrição e unidade, e não com os campos
              fiscais: é classificação de catálogo, não de tributação. */}
          <div className="col-span-2">
            <label
              htmlFor="produto-grupo"
              className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
            >
              Grupo
            </label>
            <select
              id="produto-grupo"
              value={edicao.grupoId}
              onChange={(e) => setEdicao({ ...edicao, grupoId: e.target.value })}
              className="h-9 w-full rounded-lg border border-border bg-background px-2 text-sm"
            >
              <option value="">Sem grupo</option>
              {grupos.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.nome}
                </option>
              ))}
            </select>
          </div>
          <div className="col-span-2">
            <label
              htmlFor="produto-fornecedor"
              className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground"
            >
              Fornecedor
            </label>
            <select
              id="produto-fornecedor"
              value={edicao.fornecedorId}
              onChange={(e) => setEdicao({ ...edicao, fornecedorId: e.target.value })}
              className="h-9 w-full rounded-lg border border-border bg-background px-2 text-sm"
            >
              <option value="">Sem fornecedor</option>
              {/* O produto que aponta para um fornecedor desativado continua
                  mostrando-o: sem isto o <select> cairia em "Sem fornecedor"
                  e salvar apagaria o vínculo sem ninguém ter pedido. */}
              {edicao.fornecedorId &&
              !fornecedores.some((f) => f.id === edicao.fornecedorId) ? (
                <option value={edicao.fornecedorId}>
                  {produtos.find((p) => p.fornecedorId === edicao.fornecedorId)
                    ?.fornecedorNome ?? "Fornecedor desativado"}
                </option>
              ) : null}
              {fornecedores.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.nome}
                </option>
              ))}
            </select>
          </div>
          <BuscaNcm
            valor={edicao.ncm}
            onEscolher={(ncm) => setEdicao({ ...edicao, ncm })}
            className="col-span-2"
          />
          <CampoEdicao
            rotulo="Custo"
            valor={edicao.custo}
            onChange={mudarCusto}
            className="col-span-1"
          />
          <CampoEdicao
            rotulo="Markup %"
            valor={edicao.markup}
            onChange={mudarMarkup}
            className="col-span-1"
          />
          <CampoEdicao
            rotulo="Preço"
            valor={edicao.preco}
            onChange={mudarPreco}
            className="col-span-1"
          />
          {/* Os dois do combo lado a lado: separados, ninguém liga um ao outro,
              e preencher só um é o erro que o cadastro recusa. */}
          <CampoEdicao
            rotulo="Combo a partir de"
            valor={edicao.quantidadeCombo}
            onChange={(v) => setEdicao({ ...edicao, quantidadeCombo: v })}
            className="col-span-1"
          />
          <CampoEdicao
            rotulo="Preço combo"
            valor={edicao.precoCombo}
            onChange={(v) => setEdicao({ ...edicao, precoCombo: v })}
            onEnter={salvar}
            className="col-span-2"
          />
          {/* A regra da rede é peça inteira; marcado, o produto sai com até
              três casas na venda, devolução, transferência e inventário. */}
          <label className="col-span-5 flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={edicao.vendeFracionado}
              onChange={(e) => setEdicao({ ...edicao, vendeFracionado: e.target.checked })}
              className="size-4 accent-primary"
            />
            Vende fracionado
            <span className="text-muted-foreground">
              — aceita quantidade com até 3 casas (3,5 · 1,375) em vez de só peças inteiras
            </span>
          </label>
          <label className="col-span-5 flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={edicao.servico}
              onChange={(e) => setEdicao({ ...edicao, servico: e.target.checked })}
              className="size-4 accent-primary"
            />
            Serviço
            <span className="text-muted-foreground">
              — não controla estoque: fora dos negativos, da lista de compra e do inventário
            </span>
          </label>
          {/* Tributação: vazia quase sempre. Quem manda é o padrão da loja, em
              Cadastros › Fiscal — aqui só entra o produto que foge dele, que na
              prática é o de substituição tributária. */}
          <div className="col-span-2 self-end pb-2 text-[10px] leading-tight text-muted-foreground">
            <span className="font-semibold uppercase tracking-wider">Tributação própria</span>
            <br />
            vazio = padrão da loja
          </div>
          <CampoEdicao
            rotulo="Origem"
            valor={edicao.origemFiscal}
            onChange={(v) => setEdicao({ ...edicao, origemFiscal: v.replace(/\D/g, "").slice(0, 1) })}
            className="col-span-1"
          />
          <CampoEdicao
            rotulo="CFOP"
            valor={edicao.cfop}
            onChange={(v) => setEdicao({ ...edicao, cfop: v.replace(/\D/g, "").slice(0, 4) })}
            className="col-span-1"
          />
          <CampoEdicao
            rotulo="CSOSN"
            valor={edicao.csosn}
            onChange={(v) => setEdicao({ ...edicao, csosn: v.replace(/\D/g, "").slice(0, 3) })}
            className="col-span-1"
          />
          <CampoEdicao
            rotulo="CEST"
            valor={edicao.cest}
            onChange={(v) => setEdicao({ ...edicao, cest: v.replace(/\D/g, "").slice(0, 7) })}
            className="col-span-2"
          />

          <div className="col-span-5 flex justify-end gap-2">
            <Button
              type="button"
              size="sm"
              disabled={gravando}
              onClick={salvar}
              className="rounded-lg"
            >
              <Check className="size-4" />
              {gravando ? "Salvando…" : "Salvar"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setEdicao(null)}
              className="rounded-lg"
            >
              <X className="size-4" />
            </Button>
          </div>
        </div>
      ) : null}

      <Dialog open={compras !== null} onOpenChange={(aberto) => !aberto && setCompras(null)}>
        {compras ? <ComprasDoProduto produto={compras} /> : null}
      </Dialog>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <table className="w-full text-sm">
          <thead className="sticky top-0 z-10 bg-card">
            <tr className="border-b border-border text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              <th scope="col" className="w-24 px-5 py-2.5 text-left font-semibold">
                Código
              </th>
              <th scope="col" className="px-2 py-2.5 text-left font-semibold">
                Descrição
              </th>
              <th scope="col" className="w-16 px-2 py-2.5 text-left font-semibold">
                Un
              </th>
              <th scope="col" className="w-24 px-2 py-2.5 text-right font-semibold">
                Custo
              </th>
              <th scope="col" className="w-28 px-2 py-2.5 text-right font-semibold">
                Preço
              </th>
              <th scope="col" className="w-24 px-2 py-2.5 text-right font-semibold">
                Saldo
              </th>
              <th scope="col" className="w-24 px-5 py-2.5 text-right font-semibold" />
            </tr>
          </thead>
          <tbody>
            {encontrados.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-5 py-16 text-center">
                  <PackageSearch
                    className="mx-auto size-10 text-muted-foreground/40"
                    aria-hidden
                  />
                  <p className="mt-3 text-sm text-muted-foreground">
                    Nada encontrado para “{busca}”
                  </p>
                </td>
              </tr>
            ) : (
              encontrados.map((produto) => (
                <tr
                  key={produto.id}
                  className={cn(
                    "border-b border-border",
                    edicao?.id === produto.id && "bg-accent",
                    !produto.ativo && "opacity-60"
                  )}
                >
                  <td className="px-5 py-2 font-mono text-xs tabular-nums">
                    {produto.codigo}
                    {!produto.ativo ? (
                      <Badge variant="destructive" className="ml-1.5 text-[9px]">
                        inativo
                      </Badge>
                    ) : null}
                    {produto.codigoRepetido ? (
                      <Badge
                        variant="outline"
                        className="ml-1.5 text-[9px]"
                        title="Outro produto usa o mesmo código; o caixa pede para escolher"
                      >
                        repetido
                      </Badge>
                    ) : null}
                  </td>
                  <td className="max-w-md px-2 py-2">
                    {/*
                      A descrição é o botão: é nela que se clica quando a
                      pergunta é sobre o produto em si — "de quem eu compro
                      isto, e por quanto". Editar e desativar continuam nos
                      botões do fim da linha, onde ações destrutivas devem
                      ficar longe do clique de consulta.
                    */}
                    <button
                      type="button"
                      onClick={() =>
                        setCompras({
                          id: produto.id,
                          codigo: produto.codigo,
                          descricao: produto.descricao,
                          unidade: produto.unidade,
                        })
                      }
                      title="Ver de quem já se comprou, por quanto e quando"
                      className="text-left underline decoration-dotted decoration-muted-foreground/40 underline-offset-4 hover:decoration-foreground"
                    >
                      {produto.descricao}
                    </button>
                    {produto.grupoNome || produto.fornecedorNome ? (
                      <div className="text-[10px] text-muted-foreground">
                        {[produto.grupoNome, produto.fornecedorNome].filter(Boolean).join(" · ")}
                      </div>
                    ) : null}
                  </td>
                  <td className="px-2 py-2">
                    <Badge variant="outline" className="font-mono text-[10px]">
                      {produto.unidade}
                    </Badge>
                    {produto.vendeFracionado ? (
                      <div className="mt-0.5 text-[10px] text-muted-foreground" title="Aceita quantidade com até 3 casas">
                        fracionado
                      </div>
                    ) : null}
                  </td>
                  <td className="px-2 py-2 text-right font-mono text-xs tabular-nums text-muted-foreground">
                    {produto.custoAtual != null ? moeda(produto.custoAtual) : "—"}
                    {produto.custoAtual != null && produto.custoAtual > 0 && produto.preco > 0 ? (
                      <div className="text-[10px]">
                        {textoDeMarkup(markupPorPreco(produto.custoAtual, produto.preco))}%
                      </div>
                    ) : null}
                  </td>
                  <td className="px-2 py-2 text-right font-mono font-medium tabular-nums">
                    {moeda(produto.preco)}
                    {/* Junto do preço, e não em coluna própria: é uma exceção
                        do preço, e quem confere quer os dois no mesmo olhar. */}
                    {produto.precoCombo != null && produto.quantidadeCombo != null ? (
                      <div className="text-[10px] font-normal text-emerald-600 dark:text-emerald-500">
                        {moeda(produto.precoCombo)} a partir de{" "}
                        {formatarQuantidade(produto.quantidadeCombo)}
                      </div>
                    ) : null}
                  </td>
                  <td
                    className={cn(
                      "px-2 py-2 text-right font-mono text-xs tabular-nums",
                      produto.estoque <= 0 && !produto.servico ? "text-destructive" : "text-muted-foreground"
                    )}
                  >
                    {produto.servico
                      ? "serviço"
                      : produto.estoque <= 0
                        ? "0"
                        : formatarQuantidade(produto.estoque)}
                  </td>
                  <td className="whitespace-nowrap px-5 py-2 text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        setEdicao({
                          id: produto.id,
                          codigo: produto.codigo,
                          descricao: produto.descricao,
                          unidade: produto.unidade,
                          grupoId: produto.grupoId ?? "",
                          fornecedorId: produto.fornecedorId ?? "",
                          // Vírgula, como se digita — interpretarValor aceita as duas.
                          preco: produto.preco.toFixed(2).replace(".", ","),
                          custo: produto.custoAtual != null ? textoDePreco(produto.custoAtual) : "",
                          markup:
                            produto.custoAtual != null && produto.custoAtual > 0 && produto.preco > 0
                              ? textoDeMarkup(markupPorPreco(produto.custoAtual, produto.preco))
                              : "",
                          precoCombo:
                            produto.precoCombo != null
                              ? produto.precoCombo.toFixed(2).replace(".", ",")
                              : "",
                          quantidadeCombo:
                            produto.quantidadeCombo != null
                              ? formatarQuantidade(produto.quantidadeCombo)
                              : "",
                          vendeFracionado: produto.vendeFracionado,
                          servico: produto.servico,
                          ncm: produto.ncm ?? "",
                          origemFiscal: produto.origemFiscal ?? "",
                          cfop: produto.cfop ?? "",
                          csosn: produto.csosn ?? "",
                          cest: produto.cest ?? "",
                        })
                      }
                    >
                      Editar
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={gravando}
                      title={
                        produto.ativo
                          ? "Sai do caixa e das buscas; o histórico continua"
                          : "Volta a aparecer no caixa"
                      }
                      onClick={() =>
                        fetcher.submit(
                          { acao: "alternar", id: produto.id },
                          { method: "post" }
                        )
                      }
                      className={cn(produto.ativo && "text-destructive")}
                    >
                      {produto.ativo ? "Desativar" : "Reativar"}
                    </Button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between border-t border-border px-5 py-2.5 text-xs">
        <span className="text-muted-foreground">
          Mostrando {encontrados.length} · <Kbd>Esc</Kbd> cancela a edição · clique na
          descrição para ver de quem se compra e por quanto · alterar o preço aqui
          não muda venda já registrada · produto não é apagado, é desativado — o
          histórico depende dele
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
    </div>
  )
}

function CampoEdicao({
  ref,
  rotulo,
  valor,
  onChange,
  onEnter,
  className,
}: {
  ref?: React.Ref<HTMLInputElement>
  rotulo: string
  valor: string
  onChange: (valor: string) => void
  onEnter?: () => void
  className?: string
}) {
  return (
    <div className={className}>
      <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        {rotulo}
      </label>
      <Input
        ref={ref}
        value={valor}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && onEnter) {
            e.preventDefault()
            onEnter()
          }
        }}
        autoComplete="off"
        spellCheck={false}
        className="h-9 rounded-lg"
      />
    </div>
  )
}
