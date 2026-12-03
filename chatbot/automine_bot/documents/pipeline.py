"""Recebe um arquivo do cliente, guarda cifrado, identifica o tipo e extrai os dados."""
from __future__ import annotations

import io
import logging
import zipfile
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import select

from ..config import Settings
from ..models import Client, Contact, Document
from ..storage import Storage, sha256
from ..timeutil import local_today, utcnow
from ..util import brl, pct
from . import extractors, nfe, tables
from .kinds import KINDS
from .llm import LLMReader
from .text import extract_text

log = logging.getLogger(__name__)

ZIP_MAX_MEMBERS = 500
ZIP_MAX_MEMBER_BYTES = 15 * 1024 * 1024
ZIP_MAX_TOTAL_BYTES = 150 * 1024 * 1024
MIN_CONFIDENCE = 0.5


@dataclass
class Ingested:
    document: Document
    kind: str
    competence: str | None
    summary: str
    needs_review: bool
    duplicate: bool = False

    @property
    def label(self) -> str:
        return KINDS.get(self.kind, KINDS["outro"]).label


def _single_month(x: dict) -> str | None:
    """Extrato que cobre um único mês: esse mês é a competência (extratos de vários meses ficam sem)."""
    start, end = x.get("periodo_inicio"), x.get("periodo_fim")
    return end[:7] if start and end and start[:7] == end[:7] else None


def _comp_label(comp: str | None) -> str:
    return f"{comp[5:7]}/{comp[:4]}" if comp and len(comp) >= 7 else "sem competência"


def summarize(kind: str, x: dict) -> str:
    c = _comp_label(x.get("competencia"))
    if kind == "pgdas":
        return (f"PGDAS-D {c}: receita {brl(x.get('rpa'))}, receita 12 meses {brl(x.get('rbt12'))}"
                + (f", DAS {brl(x['valor_das'])}" if x.get("valor_das") else ""))
    if kind in ("das", "darf"):
        extra = f", multa/juros {brl((x.get('multa') or 0) + (x.get('juros') or 0))}" if (x.get("multa") or x.get("juros")) else ""
        return f"{kind.upper()} {c}: {brl(x.get('valor'))}{' (pago)' if x.get('pago') else ''}{extra}"
    if kind == "nfe":
        return (f"NF-e {x.get('numero')} de {(x.get('emitente') or {}).get('nome') or '-'}: {brl(x.get('valor_total'))}, "
                f"{len(x.get('itens') or [])} itens ({'venda' if x.get('tipo') == 'saida' else 'compra'})")
    if kind == "extrato_maquininha":
        texts = []
        for part in (x, x.get("online")):
            if not part:
                continue
            mods = part.get("modalidades") or {}
            gross = sum(v.get("bruto", 0) for v in mods.values())
            fees = sum(v.get("taxa", 0) for v in mods.values())
            rate = f" (taxa média {pct(fees / gross * 100)})" if gross else ""
            texts.append(f"{part.get('adquirente')}: vendas {brl(gross)}, taxas {brl(fees)}{rate}")
        return "Extrato " + "; ".join(texts)
    if kind == "taxas_contratadas":
        return f"Taxas contratadas {x.get('adquirente')}: " + ", ".join(f"{k} {pct(v)}" for k, v in (x.get("taxas") or {}).items())
    if kind == "conta_energia":
        return f"Energia {c}: {brl(x.get('total'))}" + (f", {x['consumo_kwh']:.0f} kWh" if x.get("consumo_kwh") else "")
    if kind == "conta_agua":
        return f"Água {c}: {brl(x.get('total'))}" + (f", {x['consumo_m3']:.0f} m³" if x.get("consumo_m3") else "")
    if kind == "conta_telecom":
        return f"Telefonia {c}: {brl(x.get('total'))}" + (f", {x['linhas']} linhas" if x.get("linhas") else "")
    if kind == "folha":
        return f"Folha {c}: {brl(x.get('total'))}" + (f" (pró-labore {brl(x['pro_labore'])})" if x.get("pro_labore") else "")
    if kind == "extrato_bancario":
        return f"Extrato {x.get('banco')}: tarifas {brl(x.get('tarifas'))}" + (f", juros {brl(x['juros'])}" if x.get("juros") else "")
    if kind == "estoque":
        return f"Estoque: {len(x.get('itens') or [])} itens, {brl(x.get('valor_total'))}"
    if kind == "faturamento":
        return f"Faturamento {c}: {brl(x.get('receita'))}"
    return "documento recebido"


class DocumentPipeline:
    def __init__(self, settings: Settings, storage: Storage, llm: LLMReader | None = None):
        self.settings = settings
        self.storage = storage
        self.llm = llm

    def ingest(self, session, *, client: Client | None, contact: Contact | None, data: bytes, filename: str,
               mime: str, caption: str = "", expected_kind: str | None = None, source: str = "whatsapp",
               received_at: datetime | None = None) -> list[Ingested]:
        name = (filename or "arquivo").strip()[:200]
        if name.lower().endswith(".zip") or mime in ("application/zip", "application/x-zip-compressed"):
            return self._ingest_zip(session, client, contact, data, name, caption, expected_kind, source, received_at)
        digest = sha256(data)
        if client is not None:
            dup = session.scalar(select(Document).where(Document.client_id == client.id, Document.sha256 == digest,
                                                        Document.status != "eliminado"))
            if dup is not None:
                return [Ingested(dup, dup.kind, dup.competence, dup.summary or "", dup.status == "revisar", duplicate=True)]
        path, _ = self.storage.put(data, "docs", suffix="")
        doc = Document(client_id=client.id if client else None, contact_id=contact.id if contact else None,
                       filename=name, mime=mime, size=len(data), sha256=digest, storage_path=path, source=source,
                       created_at=received_at or utcnow())
        session.add(doc)
        session.flush()
        return [self._read(session, client, doc, data, caption, expected_kind)]

    def reprocess(self, session, doc: Document, client: Client | None, expected_kind: str | None = None) -> Ingested:
        """Lê de novo um documento guardado (por exemplo, depois que a equipe indicou o tipo certo)."""
        doc.error = None
        return self._read(session, client, doc, self.storage.get(doc.storage_path), "", expected_kind)

    def _read(self, session, client, doc: Document, data: bytes, caption: str, expected_kind: str | None) -> Ingested:
        name = doc.filename or "arquivo"
        try:
            kind, extracted, confidence = self._extract(session, client, data, name, doc.mime or "", caption, expected_kind)
        except Exception as exc:  # noqa: BLE001 — arquivo estranho não pode derrubar a conversa
            log.exception("falha ao ler documento %s", doc.id)
            kind, extracted, confidence = "outro", {}, 0.0
            doc.error = str(exc)[:500]
        doc.kind = kind
        doc.extracted = extracted
        doc.confidence = round(confidence, 2)
        doc.competence = extracted.get("competencia") or ((extracted.get("data") or "")[:7] or None) or _single_month(extracted)
        needs_review = kind == "outro" or confidence < MIN_CONFIDENCE
        doc.status = "revisar" if needs_review else "processado"
        doc.summary = summarize(kind, extracted) if kind != "outro" else f"{name}: não identifiquei o conteúdo"
        session.flush()
        return Ingested(doc, kind, doc.competence, doc.summary, needs_review)

    def _ingest_zip(self, session, client, contact, data, name, caption, expected, source, received_at) -> list[Ingested]:
        out: list[Ingested] = []
        total = 0
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            members = [m for m in zf.infolist() if not m.is_dir() and not m.filename.split("/")[-1].startswith(".")]
            for member in members[:ZIP_MAX_MEMBERS]:
                if member.file_size > ZIP_MAX_MEMBER_BYTES or member.filename.lower().endswith(".zip"):
                    continue
                total += member.file_size
                if total > ZIP_MAX_TOTAL_BYTES:
                    break
                inner = zf.read(member)
                inner_name = member.filename.split("/")[-1]
                mime = "application/xml" if inner_name.lower().endswith(".xml") else \
                    "application/pdf" if inner_name.lower().endswith(".pdf") else "application/octet-stream"
                out += self.ingest(session, client=client, contact=contact, data=inner, filename=inner_name, mime=mime,
                                   caption=caption, expected_kind=expected, source=source, received_at=received_at)
        return out

    def _extract(self, session, client, data, name, mime, caption, expected) -> tuple[str, dict, float]:
        lower = name.lower()
        if lower.endswith(".xml") or "xml" in mime:
            if nfe.is_nfe(data):
                return "nfe", nfe.parse_nfe(data, client.cnpj if client else None), 1.0
        if lower.endswith(".ofx") or b"<OFX>" in data[:3000].upper():
            text = data.decode("latin-1", "replace")
            parsed = tables.parse_ofx(text, f"{name} {caption}")
            if parsed:
                return "extrato_bancario", parsed, 0.9
        if lower.endswith((".csv", ".xlsx", ".xlsm", ".txt")) or "spreadsheet" in mime or mime in ("text/csv", "text/plain"):
            rows = tables.read_rows(data, name)
            hint = f"{name} {caption} " + " ".join(" ".join(r) for r in rows[:15])
            for kind, parser, conf in (
                ("extrato_maquininha", lambda: tables.parse_acquirer_statement(rows, hint), 0.9),
                ("estoque", lambda: tables.parse_stock(rows, local_today()), 0.8),
                ("extrato_bancario", lambda: tables.parse_bank_rows(rows, hint), 0.8),
                ("faturamento", lambda: tables.parse_sales(rows), 0.7),
            ):
                parsed = parser()
                if parsed:
                    return kind, parsed, conf
            if not (lower.endswith(".txt") or mime == "text/plain"):
                return "outro", {}, 0.0
            # .txt que não é planilha: segue para a leitura como texto (ex.: extrato do PGDAS copiado)
        text, method = extract_text(data, mime, name, ocr=self.settings.ocr_enabled, lang=self.settings.ocr_lang)
        kind, _score = extractors.classify(text, name, caption, expected)
        extracted, confidence = {}, 0.0
        if kind in extractors.TEXT_EXTRACTORS:
            extracted, confidence = extractors.TEXT_EXTRACTORS[kind](text)
            if method == "ocr":
                confidence *= 0.9  # foto: um pouco menos de certeza
        if (kind == "outro" or confidence < MIN_CONFIDENCE) and self.llm is not None and self.llm.available:
            image = data if mime.startswith("image/") else None
            result = self.llm.read_document(session, client.id if client else None, text, image, mime if image else None)
            if result and result[2] >= 0.6 and result[0] != "outro":
                kind, extracted, confidence = result[0], result[1], result[2]
                extracted["_lido_por_ia"] = True
        return kind, extracted, confidence
