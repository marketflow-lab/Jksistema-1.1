"""Entradas de uma simulação de importação. Percentuais em pontos percentuais."""

from decimal import Decimal
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

Codigo = Annotated[str, StringConstraints(pattern=r"^[0-9]{8}$")]
Montante = Annotated[Decimal, Field(ge=0, le=10_000_000_000)]
Cambio = Annotated[Decimal, Field(gt=0, le=1000)]
Percentual = Annotated[Decimal, Field(ge=0, le=100)]
AliquotaInterna = Annotated[Decimal, Field(ge=0, lt=100, decimal_places=5)]


class Entrada(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)


class ConsultaTarifas(Entrada):
    ncms: list[Codigo] = Field(min_length=1, max_length=500)


class Tarifas(Entrada):
    ii: Percentual
    ipi: Annotated[Decimal, Field(ge=0, le=1000)]
    pis: Percentual
    cofins: Percentual
    icms: AliquotaInterna | None = None


class Referencia(Entrada):
    quantidade: int | None = Field(default=None, gt=0, le=10_000_000)
    sem_st: Montante
    com_st: Montante | None = None
    final: Montante | None = None
    tributos: Montante
    status: str = Field(default="", max_length=120)


class ItemImportacao(Entrada):
    sku: str = Field(min_length=1, max_length=80)
    ncm: Codigo
    quantidade: int = Field(gt=0, le=10_000_000)
    unitario_usd: Decimal = Field(gt=0, le=10_000_000, decimal_places=12)
    volume_m3: Decimal = Field(ge=0, le=1_000_000, decimal_places=10)
    st: Montante | None = None
    mva: Decimal | None = Field(default=None, ge=0, le=1000)
    base_st: Montante | None = None
    base_propria: Montante | None = None
    referencia: Referencia | None = None


class Parametros(Entrada):
    cambio_fiscal: Cambio
    cambio_pago: Cambio
    frete_usd: Montante
    seguro_usd: Montante
    frete: Montante
    rodoviario: Montante = Decimal(0)
    armazenagem: Montante = Decimal(0)
    outras: Montante = Decimal(0)
    aduaneiras_em_outras: Montante = Decimal(0)
    siscomex: Montante
    icms: AliquotaInterna
    modo_st: Literal["sem", "informada", "mva", "mva_integral"] = "sem"
    interna: AliquotaInterna = Decimal(18)
    interestadual: AliquotaInterna = Decimal(4)
    segundo_percentual: Percentual = Decimal(0)
    ptax: Cambio | None = None

    @model_validator(mode="after")
    def conferir(self):
        if self.segundo_percentual and self.ptax is None:
            raise ValueError("Informe a PTAX para simular o segundo pagamento.")
        if self.aduaneiras_em_outras > self.outras:
            raise ValueError("A parcela aduaneira excede o valor de outras despesas.")
        return self


class SimulacaoImportacao(Entrada):
    itens: list[ItemImportacao] = Field(min_length=1, max_length=500)
    parametros: Parametros
    ajustes: dict[Codigo, Tarifas] = Field(default_factory=dict, max_length=500)

    @model_validator(mode="after")
    def conferir(self):
        if len({i.sku.casefold() for i in self.itens}) != len(self.itens):
            raise ValueError("Há SKUs repetidos. Consolide os itens ou identifique cada variação.")
        if self.ajustes.keys() - {i.ncm for i in self.itens}:
            raise ValueError("Há ajustes para NCM fora deste lote.")
        return self
