"""Consultas CBS e checkpoints locais por tenant, empresa e sessão autorizada."""

from collections import defaultdict
from contextlib import closing, contextmanager
import csv
from datetime import date, datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
import io
import json
from pathlib import Path
import sqlite3
import time
from uuid import uuid4

from backend.services.estoque_cbs_bling import BlingCBS, BlingCBSError, PAGINA_NFE, janelas_entrada
from backend.services.estoque_cbs_full import ler_estoque_full, vinculos_mercado_livre
from backend.services.estoque_cbs_nfe import (
    FIM_ESTOQUE, NFeDescartada, NFePendente, avaliar_item, decodificar_xml, mapear_skus_bling, parse_nfe,
)
from backend.services.estoque_cbs_saldos import ler_estoque_atual, linha_estoque, quantidade_para_avaliar


PRAZO_WORKER = 900
ESTADOS_ATIVOS = {"pendente", "executando"}


class ConsultaInterrompida(Exception):
    pass


class ConsultaAtiva(Exception):
    pass


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


class ConsultasCBS:
    def __init__(self, pasta):
        self.arquivo = Path(pasta) / "estoque_cbs.sqlite3"
        self.arquivo.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._abrir()) as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS consultas (
                    id TEXT PRIMARY KEY, empresa_id TEXT NOT NULL, cnpj TEXT NOT NULL, vinculo TEXT NOT NULL,
                    estado TEXT NOT NULL, lease TEXT, atualizado REAL NOT NULL, stop INTEGER NOT NULL DEFAULT 0,
                    dados TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS ix_consultas_cbs_empresa ON consultas (empresa_id, atualizado);
                CREATE TABLE IF NOT EXISTS documentos (
                    cnpj TEXT NOT NULL, vinculo TEXT NOT NULL, chave TEXT NOT NULL, xml BLOB NOT NULL,
                    PRIMARY KEY(cnpj, vinculo, chave)
                );
            """)

    def _abrir(self):
        db = sqlite3.connect(self.arquivo, timeout=15)
        db.row_factory = sqlite3.Row
        return db

    @contextmanager
    def _transacao(self):
        with closing(self._abrir()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            yield db

    def criar(self, empresa, config):
        consulta_id = uuid4().hex
        dados = {
            "config": config, "nome_empresa": empresa["nome"], "pendencias": [],
            "store_ids_bling": empresa.get("store_ids_bling") or [],
            "vinculos_identidade": empresa.get("vinculos_identidade") or {},
            # Consultas anteriores que já avançaram nas notas conservam o conjunto original de SKUs.
            "valorar_saldos_confirmados": True,
            "criado_em": datetime.now(timezone.utc).isoformat(),
            "linhas": None, "resultados": {}, "progresso": {"etapa": "aguardando", "paginas": 0, "notas_processadas": 0},
            "janela": 0, "pagina": 1, "notas": [], "indice_nota": 0, "pisos_bloqueados": {},
        }
        with self._transacao() as db:
            self._expirar(db)
            ativa = db.execute(
                "SELECT 1 FROM consultas WHERE cnpj = ? AND estado IN ('pendente', 'executando')", (empresa["cnpj"],)
            ).fetchone()
            if ativa:
                raise ConsultaAtiva
            db.execute(
                "INSERT INTO consultas VALUES (?, ?, ?, ?, 'pendente', NULL, ?, 0, ?)",
                (consulta_id, empresa["id"], empresa["cnpj"], empresa["vinculo"], time.time(), _json(dados)),
            )
        return consulta_id

    @staticmethod
    def _expirar(db):
        db.execute(
            "UPDATE consultas SET estado='interrompida', lease=NULL, stop=0 "
            "WHERE estado IN ('pendente', 'executando') AND atualizado < ?",
            (time.time() - PRAZO_WORKER,),
        )

    def listar(self, empresa_id, vinculos):
        with self._transacao() as db:
            self._expirar(db)
            registros = db.execute(
                "SELECT * FROM consultas WHERE empresa_id=? ORDER BY atualizado DESC LIMIT 50", (empresa_id,)
            ).fetchall()
        return [r for r in registros if r["vinculo"] in vinculos]

    def obter(self, consulta_id):
        with self._transacao() as db:
            self._expirar(db)
            return db.execute("SELECT * FROM consultas WHERE id=?", (consulta_id,)).fetchone()

    def adquirir(self, consulta_id):
        lease = uuid4().hex
        with self._transacao() as db:
            self._expirar(db)
            mudou = db.execute(
                "UPDATE consultas SET estado='executando', lease=?, atualizado=? WHERE id=? AND estado='pendente' AND stop=0",
                (lease, time.time(), consulta_id),
            ).rowcount
            if not mudou:
                return None, None
            registro = db.execute("SELECT * FROM consultas WHERE id=?", (consulta_id,)).fetchone()
        return lease, registro

    def interromper(self, consulta_id):
        with self._transacao() as db:
            db.execute(
                "UPDATE consultas SET stop=1 WHERE id=? AND estado='executando'", (consulta_id,)
            )
            db.execute(
                "UPDATE consultas SET estado='interrompida' WHERE id=? AND estado='pendente'", (consulta_id,)
            )

    def retomar(self, registro):
        with self._transacao() as db:
            self._expirar(db)
            if db.execute(
                "SELECT 1 FROM consultas WHERE cnpj=? AND estado IN ('pendente','executando')", (registro["cnpj"],)
            ).fetchone():
                raise ConsultaAtiva
            return bool(db.execute(
                "UPDATE consultas SET estado='pendente', lease=NULL, stop=0, atualizado=? "
                "WHERE id=? AND estado IN ('interrompida','falhou')",
                (time.time(), registro["id"]),
            ).rowcount)

    def cancelada(self, consulta_id, lease):
        with closing(self._abrir()) as db:
            return db.execute(
                "SELECT 1 FROM consultas WHERE id=? AND lease=? AND stop=0", (consulta_id, lease)
            ).fetchone() is None

    def gravar(self, consulta_id, lease, dados, estado="executando"):
        with self._transacao() as db:
            mudou = db.execute(
                "UPDATE consultas SET dados=?, atualizado=?, "
                "estado=CASE WHEN stop=1 AND ?!='executando' THEN 'interrompida' ELSE ? END, "
                "lease=CASE WHEN ?='executando' THEN lease END "
                "WHERE id=? AND lease=?",
                (_json(dados), time.time(), estado, estado, estado, consulta_id, lease),
            ).rowcount
            if not mudou:
                raise ConsultaInterrompida

    def ler_xml(self, registro, chave):
        with closing(self._abrir()) as db:
            linha = db.execute(
                "SELECT xml FROM documentos WHERE cnpj=? AND vinculo=? AND chave=?",
                (registro["cnpj"], registro["vinculo"], chave),
            ).fetchone()
        return linha["xml"] if linha else None

    def salvar_xml(self, registro, chave, xml):
        with self._transacao() as db:
            db.execute(
                "INSERT OR IGNORE INTO documentos VALUES (?, ?, ?, ?)",
                (registro["cnpj"], registro["vinculo"], chave, xml),
            )


def _data_bling(valor):
    if not valor:
        return ""
    try:
        return datetime.fromisoformat(str(valor)).isoformat(timespec="seconds")
    except ValueError:
        return ""


def _metadados_nfe(nota):
    return {
        "id": str(nota.get("id") or ""),
        "chave": str(nota.get("chaveAcesso") or "").strip().upper(),
        "numero_nfe": str(nota.get("numero") or ""),
        "data_nfe": _data_bling(nota.get("dataEmissao")),
        "data_operacao": _data_bling(nota.get("dataOperacao")),
        "tipo": str(nota.get("tipo", "")),
        "situacao": str(nota.get("situacao", "")),
    }


def _pendencia(motivo, nota=None, *, localizado=False):
    return {
        "situacao_documental": "pendente", "situacao_fiscal": "pendente", "xml_localizado": localizado,
        "xml_validado": False, "motivo": motivo, "pendencias": [motivo],
        **{k: nota[k] for k in ("chave", "numero_nfe", "data_nfe") if nota and nota.get(k)},
    }


def _limpar_chave_xml(chave):
    return chave if len(chave) == 44 and chave.isascii() and chave.isalnum() else ""


def _candidatos_detalhe(detalhe, skus):
    itens = detalhe.get("itens")
    if not isinstance(itens, list) or not itens or any(
        not isinstance(item, dict) or not isinstance(item.get("codigo"), str) or not item["codigo"].strip()
        for item in itens
    ):
        return skus
    return skus.intersection(item["codigo"].strip() for item in itens)


def _data_recebimento_bling(nota, resumo, detalhe, config):
    """Confirma a entrada do destinatário após a saída fiscal do fornecedor."""
    emissao = nota["data_nfe"][:10]
    saida = nota["data_entrada"][:10]
    recebimento = resumo["data_operacao"][:10]
    limite = min(config["data_fim"], FIM_ESTOQUE.isoformat())
    autorizadas = {"5", "6", "7"}
    if (
        nota.get("entrada_propria") is False
        and nota["fornecedor_cnpj"] == nota["chave"][6:20]
        and resumo["tipo"] == "0" and str(detalhe.get("tipo", "0")) == "0"
        and resumo["situacao"] in autorizadas and str(detalhe.get("situacao", resumo["situacao"])) in autorizadas
        and _limpar_chave_xml(str(detalhe.get("chaveAcesso") or "").strip().upper()) == nota["chave"]
        and (not detalhe.get("dataEmissao") or _data_bling(detalhe["dataEmissao"])[:10] == emissao)
        and (not detalhe.get("dataOperacao") or _data_bling(detalhe["dataOperacao"])[:10] == recebimento)
        and emissao <= saida < recebimento
        and config["data_inicio"] <= recebimento <= limite
    ):
        return recebimento
    return ""


def _xml_nota(db, registro, bl, resumo, detalhe, config):
    chave_detalhe = str(detalhe.get("chaveAcesso") or "").strip().upper()
    if resumo["chave"] and chave_detalhe and resumo["chave"] != chave_detalhe:
        return None, False, "A listagem e o detalhe da NF-e apresentam chaves de acesso divergentes."
    chave = _limpar_chave_xml(resumo["chave"] or chave_detalhe)
    if not chave:
        return None, False, "A entrada encontrada no Bling está sem chave de acesso válida."
    xml = db.ler_xml(registro, chave)
    localizado = xml is not None
    cacheado = localizado
    try:
        if xml is None:
            payload = bl.obter_xml(chave, referencia=detalhe.get("xml"))
            localizado = bool(payload)
            xml = decodificar_xml(payload)
        nota = parse_nfe(
            xml, chave=chave, cnpj=registro["cnpj"],
            data_inicio=date.fromisoformat(config["data_inicio"]), data_fim=date.fromisoformat(config["data_fim"]),
        )
    except NFePendente as exc:
        return None, localizado, str(exc)
    except BlingCBSError as exc:
        if exc.status_code not in (400, 404, 422) and exc.codigo not in {"bling_documento_ambiguo", "bling_xml_invalido"}:
            raise
        return None, localizado, exc.mensagem
    if nota["data_nfe"][:10] != resumo["data_nfe"][:10]:
        return None, True, "A data de emissão no XML diverge da data exibida no Bling."
    if resumo["data_operacao"] and nota.get("data_entrada") and resumo["data_operacao"][:10] != nota["data_entrada"][:10]:
        recebimento = _data_recebimento_bling(nota, resumo, detalhe, config)
        if not recebimento:
            return None, True, "A data da operação no Bling diverge da movimentação informada no XML."
        nota["data_aquisicao"] = recebimento
    if not cacheado:
        db.salvar_xml(registro, chave, xml)
    return nota, True, ""


def _processar_nota(db, registro, bl, dados, resumo, skus_indices):
    config = dados["config"]
    data_ordem = resumo["data_operacao"] or resumo["data_nfe"]
    resultados = dados["resultados"]
    skus = {
        sku for sku, indice in skus_indices.items()
        if indice not in resultados or dados["pisos_bloqueados"].get(indice) == data_ordem
    }
    if not skus or resumo["situacao"] in {"2", "4", "9"} or resumo["tipo"] == "1":
        return
    candidatos = skus
    detalhe = {}
    if resumo["id"]:
        try:
            detalhe = bl.detalhar_nfe(resumo["id"])
        except BlingCBSError as exc:
            if exc.status_code not in (404, 422):
                raise
        if str(detalhe.get("situacao")) in {"2", "4", "9"}:
            return
        finalidade = str(detalhe.get("finalidade", ""))
        if finalidade in {"2", "3", "4", "5", "6"}:
            return
        candidatos = _candidatos_detalhe(detalhe, skus)
        # Um mapeamento explícito pode vincular um código do fornecedor a um SKU interno.
        candidatos.update(
            ajuste["sku_interno"] for chave, ajuste in config.get("ajustes_aquisicao", {}).items()
            if chave.split(":")[0] == resumo["chave"] and ajuste.get("sku_interno") in skus
        )

    def salvar(sku, resultado):
        indice = skus_indices[sku]
        if indice in resultados:
            if resultados[indice].get("chave") == resultado.get("chave") and resultado.get("chave"):
                return
            resultado = _pendencia("Duas entradas candidatas têm o mesmo horário. Confirme a última aquisição.", resumo)
        resultados[indice] = resultado
        dados["pisos_bloqueados"][indice] = data_ordem

    if not resumo["data_nfe"]:
        for sku in candidatos:
            salvar(sku, _pendencia("Data da entrada ausente no Bling. Confirme a nota mais recente.", resumo))
        return
    if resumo["situacao"] not in {"5", "6", "7"}:
        for sku in candidatos:
            salvar(sku, _pendencia("A entrada mais recente está sem situação de autorização confirmada.", resumo))
        return
    try:
        nota, localizado, erro = _xml_nota(db, registro, bl, resumo, detalhe, config)
    except NFeDescartada:
        return
    if erro:
        for sku in candidatos:
            salvar(sku, _pendencia(erro, resumo, localizado=localizado))
        return

    ajustes = config.get("ajustes_aquisicao", {})
    ajustes_sku = {}
    for item in nota["itens"]:
        numero = item["numero_item"]
        sku_informado = ajustes.get(f"{nota['chave']}:{numero}", {}).get("sku_interno")
        if sku_informado:
            ajustes_sku[numero] = sku_informado
    skus_estoque = {linha["sku"] for linha in dados["linhas"]}
    mapeamento = mapear_skus_bling(detalhe, nota, skus_estoque, ajustes_sku)
    por_sku = defaultdict(list)
    for item in nota["itens"]:
        if item["operacao"] == "ignorar":
            continue
        numero = item["numero_item"]
        sku = ajustes_sku.get(numero) or mapeamento.get(numero) or item["sku_xml"]
        if sku in skus:
            por_sku[sku].append(item)
    for sku in candidatos - por_sku.keys():
        # Detalhe que aponta o SKU, mas XML que só contém operações descartadas, é uma exclusão conhecida.
        if any(item["sku_xml"] == sku for item in nota["itens"]):
            continue
        if detalhe.get("itens") and _candidatos_detalhe(detalhe, {sku}):
            salvar(sku, _pendencia("O Bling informou o SKU, mas o item correspondente não pôde ser identificado no XML.", resumo, localizado=True))
    for sku, itens in por_sku.items():
        produto = dados["linhas"][int(skus_indices[sku])]
        if len(itens) > 1:
            salvar(sku, _pendencia("Há mais de um item candidato ao SKU na mesma NF-e.", resumo, localizado=True))
        else:
            documento = {"chave": nota["chave"], "numero_nfe": nota["numero"], "data_nfe": nota["data_nfe"]}
            quantidade_total = produto["quantidade_total"]
            quantidade = quantidade_total
            if quantidade_total is None:
                quantidade = quantidade_para_avaliar(
                    produto, incluir_parcial=dados.get("valorar_saldos_confirmados", False),
                )
            resultado = avaliar_item({**produto, "quantidade_total": quantidade}, nota, itens[0], config)
            if resultado.get("valor_estoque") is not None and quantidade_total is None:
                resultado["quantidade_valorada"] = quantidade
            salvar(sku, {**documento, **resultado})


def _validar_vinculos_identidade(conexao, esperados):
    if esperados:
        atuais = vinculos_mercado_livre(conexao.client_id, esperados.keys())
        if any(atuais.get(loja) != vinculo for loja, vinculo in esperados.items()):
            raise BlingCBSError(
                409, "cbs_identidade_alterada", "O vínculo do Mercado Livre usado para confirmar a empresa mudou.",
            )


def executar_consulta(db, consulta_id, conexao):
    lease, registro = db.adquirir(consulta_id)
    if not lease:
        return
    dados = json.loads(registro["dados"])
    config = dados["config"]
    progresso = dados["progresso"]
    ultimo_checkpoint = time.monotonic()

    def cancelada():
        return db.cancelada(consulta_id, lease)

    def check():
        if cancelada():
            raise ConsultaInterrompida
        if time.monotonic() - ultimo_checkpoint >= 30:
            gravar()

    def gravar():
        nonlocal ultimo_checkpoint
        db.gravar(consulta_id, lease, dados)
        ultimo_checkpoint = time.monotonic()

    def estoque_progresso(atual, total):
        progresso.update(etapa="estoque", mensagem=f"Consultando estoque próprio no Bling ({atual}/{total} produtos).")
        gravar()

    try:
        check()
        vinculos_identidade = dados.get("vinculos_identidade", {})
        if vinculos_identidade and conexao.store_id not in vinculos_identidade:
            raise BlingCBSError(
                409, "cbs_identidade_alterada", "A consulta pertence a outra loja vinculada à empresa.",
            )
        bl = BlingCBS(conexao, cancelar=check)
        identidade = bl.identificar(cnpj_esperado=registro["cnpj"]) or {}
        if identidade.get("fonte_identidade") == "nfe_mercado_livre":
            vinculo_confirmado = identidade["vinculo_mercado_livre"]
            if vinculos_identidade.get(conexao.store_id, vinculo_confirmado) != vinculo_confirmado:
                raise BlingCBSError(
                    409, "cbs_identidade_alterada", "O vínculo do Mercado Livre usado para confirmar a empresa mudou.",
                )
            vinculos_identidade[conexao.store_id] = vinculo_confirmado
            dados["vinculos_identidade"] = vinculos_identidade
        _validar_vinculos_identidade(conexao, vinculos_identidade)
        if consulta_full_legada(dados):
            dados["erro"] = {"codigo": "cbs_full_legado", "mensagem": AVISO_FULL_LEGADO}
            db.gravar(consulta_id, lease, dados, "falhou")
            return
        if dados["linhas"] is None:
            progresso.update(etapa="estoque", mensagem="Identificando produtos e saldos da empresa.")
            gravar()
            if config["modo"] == "atual":
                progresso.update(etapa="estoque_full", mensagem="Conferindo estoque Full no Mercado Livre.")
                gravar()
                lojas = dados.get("store_ids_bling") or [conexao.store_id]
                full = ler_estoque_full(conexao.client_id, registro["cnpj"], lojas, check=check)
                _validar_vinculos_identidade(conexao, vinculos_identidade)
                if any(loja in full.vinculos and full.vinculos[loja] != vinculo
                       for loja, vinculo in vinculos_identidade.items()):
                    raise BlingCBSError(
                        409, "cbs_identidade_alterada", "O Full retornou outro vínculo do Mercado Livre para a empresa.",
                    )
                dados["linhas"], dados["pendencias"] = ler_estoque_atual(bl, check, estoque_progresso, estoque_full=full)
                dados["vinculos_estoque_full"] = full.vinculos
                dados["estoque_full"] = {
                    "fonte": "mercado_livre", "estado": full.estado, "consultado_em": full.consultado_em,
                    "contas_consultadas": full.contas_consultadas, "contas_total": full.contas_total,
                    "skus_pendentes": sum(item["full_status"] == "pendente" for item in dados["linhas"]),
                    "unidades_sem_sku": str(full.unidades_sem_sku),
                }
            else:
                inventario = config["inventario"]
                dados["estoque_full"] = {
                    "fonte": "inventario", "estado": "confirmado", "consultado_em": inventario["data_referencia"],
                }
                dados["linhas"] = [
                    linha_estoque(item, inventario["data_referencia"]) for item in inventario["itens"]
                    if Decimal(item["saldo_proprio"]) or Decimal(item["saldo_full"])
                ]
            gravar()

        skus_indices = {
            item["sku"]: str(i) for i, item in enumerate(dados["linhas"])
            if quantidade_para_avaliar(item, incluir_parcial=dados.get("valorar_saldos_confirmados", False)) is not None
        }
        progresso.update(etapa="notas", mensagem="Consultando entradas e validando os XMLs.", total_skus=len(dados["linhas"]))
        janelas = list(janelas_entrada(date.fromisoformat(config["data_inicio"]), date.fromisoformat(config["data_fim"])))
        while dados["janela"] < len(janelas) and skus_indices:
            inicio, fim = janelas[dados["janela"]]
            pagina = dados["pagina"]
            check()
            if pagina > 10000:
                raise BlingCBSError(502, "nfe_limite_paginacao", "A paginação de entradas não foi concluída.")
            lote = [_metadados_nfe(nota) for nota in bl.pagina_entradas(inicio, fim, pagina)]
            vistos = {n["id"] for n in dados["notas"]}
            lote_ids = [n["id"] for n in lote]
            if "" in lote_ids or len(set(lote_ids)) != len(lote_ids) or vistos.intersection(lote_ids):
                raise BlingCBSError(502, "nfe_pagina_inconsistente", "A paginação do Bling devolveu entradas sem ID ou repetidas. Inicie uma nova consulta para reconstruir esse período.")
            dados["notas"].extend(lote)
            progresso["paginas"] += 1
            if len(lote) >= PAGINA_NFE:
                dados["pagina"] = pagina + 1
            else:
                dados.update(janela=dados["janela"] + 1, pagina=1)
                if dados["janela"] == len(janelas):
                    dados["notas"].sort(
                        key=lambda n: (not n["data_nfe"], n["data_operacao"] or n["data_nfe"], n["id"]), reverse=True
                    )
            gravar()
        while dados["indice_nota"] < len(dados["notas"]):
            check()
            resumo = dados["notas"][dados["indice_nota"]]
            data_ordem = resumo["data_operacao"] or resumo["data_nfe"]
            if len(dados["resultados"]) == len(skus_indices) and data_ordem not in dados["pisos_bloqueados"].values():
                break
            _processar_nota(db, registro, bl, dados, resumo, skus_indices)
            dados["indice_nota"] += 1
            progresso["notas_processadas"] += 1
            progresso["skus_analisados"] = len(dados["resultados"])
            gravar()
        check()
        progresso.update(etapa="concluida", mensagem="Consulta encerrada. Confira a cobertura e as pendências.",
                         skus_analisados=len(dados["linhas"]))
        dados.pop("erro", None)
        dados["notas"] = []
        dados["pisos_bloqueados"] = {}
        db.gravar(consulta_id, lease, dados, "concluida")
    except ConsultaInterrompida:
        try:
            db.gravar(consulta_id, lease, dados, "interrompida")
        except ConsultaInterrompida:
            return
    except BlingCBSError as exc:
        dados["erro"] = {"codigo": exc.codigo, "mensagem": exc.mensagem}
        db.gravar(consulta_id, lease, dados, "interrompida" if cancelada() else "falhou")
    except Exception:
        dados["erro"] = {"codigo": "cbs_interno", "mensagem": "O processamento foi interrompido por um erro interno."}
        db.gravar(consulta_id, lease, dados, "falhou")


AVISO_FULL_LEGADO = "Refaça a consulta para conferir o Full pela API do Mercado Livre."


def consulta_full_legada(dados):
    return dados["config"]["modo"] == "atual" and dados["linhas"] is not None and not dados.get("estoque_full")


def _linhas_publicas(registro, dados):
    legado = consulta_full_legada(dados)
    for i, item in enumerate(dados["linhas"] or []):
        linha = {k: v for k, v in item.items() if k != "pendencias_estoque"}
        linha.update(empresa=dados["nome_empresa"], cnpj=registro["cnpj"])
        pendencias = item["pendencias_estoque"]
        if str(i) in dados["resultados"]:
            linha.update(dados["resultados"][str(i)])
        elif pendencias and quantidade_para_avaliar(
            item, incluir_parcial=dados.get("valorar_saldos_confirmados", False),
        ) is None:
            linha.update(_pendencia(pendencias[0]))
        elif registro["estado"] == "concluida":
            linha.update(_pendencia("Nenhuma NF-e de aquisição válida localizada para o SKU no período."))
        else:
            linha.update(_pendencia("Consulta de NF-e em andamento."), situacao_documental="aguardando")
        if pendencias:
            linha["pendencias"] = list(dict.fromkeys([*linha.get("pendencias", []), *pendencias]))
        if legado:
            linha.update(
                saldo_full=None, quantidade_total=None, quantidade_valorada=None, full_status="pendente", full_atualizado_em=None,
                valor_estoque=None, valor_elegivel=None, credito_potencial=None, parcela_mensal=None,
                percentual=None, hipotese=None, memoria_calculo=None,
                situacao_fiscal="pendente", motivo=AVISO_FULL_LEGADO,
                pendencias=[AVISO_FULL_LEGADO, *linha.get("pendencias", [])],
            )
        elif dados["config"]["modo"] != "atual":
            linha.setdefault("full_status", "inventario")
            linha.setdefault("full_atualizado_em", linha["atualizado_em"])
        yield linha


def _indicadores(linhas, concluida, pendencias):
    valores = defaultdict(Decimal)
    documentos = set()
    analisados = 0
    validados = 0
    sem_valor = 0
    xmls_pendentes = 0
    for linha in linhas:
        if linha["situacao_documental"] != "aguardando":
            analisados += 1
        if linha["xml_validado"]:
            validados += 1
        elif linha["situacao_documental"] != "aguardando":
            xmls_pendentes += 1
        if linha["xml_localizado"] and linha.get("chave"):
            documentos.add(linha["chave"])
        if linha.get("valor_estoque") is None:
            sem_valor += 1
        valor = Decimal(linha.get("valor_estoque") or "0")
        valores["valor_total"] += valor
        classificacao = linha["classificacao_monofasica"]
        if classificacao in ("sim", "nao"):
            valores["valor_monofasico" if classificacao == "sim" else "valor_nao_monofasico"] += valor
        fiscal = linha["situacao_fiscal"]
        if fiscal == "elegivel":
            elegivel = Decimal(linha.get("valor_elegivel") or "0")
            valores["valor_elegivel"] += elegivel
            valores["valor_nao_elegivel"] += valor - elegivel
        else:
            valores["valor_" + fiscal] += valor
        credito = Decimal(linha.get("credito_potencial") or "0")
        valores["credito_total"] += credito
        if linha.get("hipotese"):
            valores["credito_" + linha["hipotese"]] += credito

    chaves = (
        "valor_total", "valor_monofasico", "valor_nao_monofasico", "valor_elegivel", "valor_nao_elegivel", "valor_pendente",
        "credito_cumulativo", "credito_monofasico", "credito_vedacao_parcial", "credito_total",
    )
    valores["credito_mensal"] = valores["credito_total"] / 12
    money = {k: str(valores[k].quantize(Decimal(".01"), rounding=ROUND_HALF_UP)) for k in (*chaves, "credito_mensal")}
    cobertura = Decimal(validados * 100) / len(linhas) if linhas else Decimal(100 if concluida else 0)
    return {
        **money, "total_skus": len(linhas), "skus_analisados": analisados,
        "xmls_localizados": len(documentos), "xmls_pendentes": xmls_pendentes, "skus_xml_validado": validados,
        "cobertura": str(cobertura.quantize(Decimal(".01"), rounding=ROUND_HALF_UP)),
        "skus_sem_valor": sem_valor,
        "valor_calculado": sem_valor < len(linhas) or (concluida and not linhas and not pendencias),
        "credito_calculado": any(linha.get("credito_potencial") is not None for linha in linhas),
        "parcial": not concluida or bool(pendencias) or bool(sem_valor) or any(
            linha["situacao_fiscal"] == "pendente" or bool(linha.get("pendencias")) for linha in linhas
        ),
    }


def resposta_consulta(registro, *, incluir_linhas=True):
    dados = json.loads(registro["dados"])
    linhas = list(_linhas_publicas(registro, dados))
    config = dados["config"]
    legado = consulta_full_legada(dados)
    estoque_full = dados.get("estoque_full")
    pendencias = list(dados["pendencias"])
    if legado:
        estoque_full = {"fonte": "bling_legado", "estado": "recalcular"}
        if AVISO_FULL_LEGADO not in pendencias:
            pendencias.append(AVISO_FULL_LEGADO)
    elif config["modo"] != "atual" and not estoque_full:
        estoque_full = {"fonte": "inventario", "estado": "confirmado",
                        "consultado_em": (config.get("inventario") or {}).get("data_referencia")}
    resposta = {
        "id": registro["id"], "estado": registro["estado"], "empresa_id": registro["empresa_id"],
        "nome_empresa": dados["nome_empresa"], "cnpj": registro["cnpj"], "modo": config["modo"],
        "data_inicio": config["data_inicio"], "data_fim": config["data_fim"],
        "pendencias": pendencias, "progresso": dados["progresso"],
        "estoque_full": estoque_full, "recalculo_necessario": legado,
        "indicadores": _indicadores(linhas, registro["estado"] == "concluida", pendencias),
        "interrupcao_solicitada": bool(registro["stop"]) and registro["estado"] == "executando",
        "erro": dados.get("erro"), "criado_em": dados.get("criado_em"), "atualizado_em": datetime.fromtimestamp(registro["atualizado"]).astimezone().isoformat(),
        "fonte_inventario": (config.get("inventario") or {}).get("fonte"),
        "parametros_fiscais": {
            k: config.get(k) for k in ("regime", "pis_cofins_2026", "cbs_regular_2027", "recuperaveis")
        },
    }
    if incluir_linhas:
        resposta["linhas"] = linhas
    return resposta


COLUNAS_CSV = {
    "empresa": "Empresa", "cnpj": "CNPJ", "sku": "SKU", "descricao": "Descrição", "ncm": "NCM",
    "classificacao_monofasica": "Classificação monofásica", "confianca_classificacao": "Confiança da classificação",
    "saldo_proprio": "Saldo próprio", "saldo_full": "Saldo Full", "full_status": "Conferência do Full",
    "full_atualizado_em": "Atualização do Full", "quantidade_total": "Quantidade total conferida",
    "quantidade_valorada": "Quantidade valorada quando há saldo pendente",
    "atualizado_em": "Atualização do estoque", "unidade": "Unidade de estoque", "numero_nfe": "Número NF-e",
    "data_nfe": "Emissão da NF-e", "data_aquisicao": "Data da aquisição", "fornecedor": "Fornecedor", "fornecedor_cnpj": "CNPJ do fornecedor", "chave": "Chave de acesso",
    "numero_item": "Item no XML", "protocolo": "Protocolo", "cfop": "CFOP", "cst_pis": "CST PIS", "cst_cofins": "CST Cofins",
    "xml_localizado": "XML localizado", "xml_validado": "XML validado",
    "situacao_documental": "Situação documental", "situacao_fiscal": "Situação fiscal", "unidade_xml": "Unidade no XML",
    "quantidade_adquirida": "Quantidade adquirida", "quantidade_aquisicao_convertida": "Quantidade convertida",
    "custo_unitario": "Custo unitário", "valor_estoque": "Valor do estoque",
    "valor_elegivel": "Valor elegível", "percentual": "Percentual aplicado", "credito_potencial": "Crédito potencial",
    "parcela_mensal": "Parcela mensal", "hipotese": "Hipótese do art. 381", "motivo": "Motivo", "pendencias": "Pendências",
    "memoria_calculo": "Memória de cálculo",
}


def _celula_csv(chave, valor):
    if valor is None:
        return ""
    if isinstance(valor, bool):
        return "Sim" if valor else "Não"
    if isinstance(valor, list):
        valor = " | ".join(valor)
    if isinstance(valor, dict):
        valor = _json(valor)
    texto = str(valor)
    # Preserva códigos textuais no Excel e neutraliza fórmulas vindas de cadastros.
    if (texto and chave in {"cnpj", "sku", "ncm", "chave", "fornecedor_cnpj", "cst_pis", "cst_cofins"}) or (
        texto.lstrip().startswith(("=", "+", "-", "@")) or texto.startswith(("\t", "\r", "\n"))
    ):
        return "'" + texto
    return texto


def exportar_consulta(registro):
    dados = resposta_consulta(registro)
    saida = io.StringIO(newline="")
    writer = csv.writer(saida, delimiter=";", lineterminator="\r\n")
    colunas_execucao = ("id", "modo", "estado", "parcial", "data_inicio", "data_fim", "fonte_inventario", "fonte_full", "pendencias_consulta")
    writer.writerow(["Consulta", "Modo", "Estado", "Resultado parcial", "Início da busca", "Fim da busca",
                     "Fonte do inventário", "Fonte do saldo Full", "Pendências da consulta", *COLUNAS_CSV.values()])
    dados["fonte_full"] = (dados["estoque_full"] or {}).get("fonte")
    dados["parcial"] = dados["indicadores"]["parcial"]
    dados["pendencias_consulta"] = list(dados["pendencias"])
    if dados["erro"]:
        dados["pendencias_consulta"].append(dados["erro"]["mensagem"])
    prefixo = [_celula_csv(k, dados.get(k)) for k in colunas_execucao]
    for linha in dados["linhas"] or [{"empresa": dados["nome_empresa"], "cnpj": dados["cnpj"]}]:
        writer.writerow([*prefixo, *(_celula_csv(k, linha.get(k)) for k in COLUNAS_CSV)])
    return saida.getvalue().encode("utf-8-sig")
