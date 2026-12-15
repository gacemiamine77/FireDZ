"""
Contrat commun des moteurs de propagation (section 24.7 du cahier des charges).
Chaque moteur expose : validate_inputs, configure, run_simulation, get_results, get_metadata, validate_model.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import asdict, dataclass, field
from typing import Any, Literal

ModelFamily = Literal["physique", "semi_empirique", "ia", "hybride"]


@dataclass
class ModelMetadata:
    name: str
    version: str
    family: ModelFamily
    required_inputs: list[str]
    spatial_resolution_m: float | None
    temporal_step_min: float | None
    validity_domain: str
    known_limits: str
    validation_status: Literal["non_valide", "en_cours", "valide"] = "non_valide"
    performance: dict[str, Any] = field(default_factory=dict)
    references: list[str] = field(default_factory=list)

    def to_dict(self):
        return asdict(self)


@dataclass
class ValidationReport:
    ok: bool
    missing: list[str]          # paramètres absents : JAMAIS remplacés silencieusement
    warnings: list[str]


class FireSpreadModel(ABC):
    id: str

    @abstractmethod
    def get_metadata(self) -> ModelMetadata: ...

    @abstractmethod
    def validate_inputs(self, inputs: dict) -> ValidationReport: ...

    @abstractmethod
    def configure(self, params: dict[str, Any]) -> None: ...

    @abstractmethod
    def run_simulation(self, inputs: dict) -> dict:
        """Calcul synchrone. Renvoie périmètres prévus (SIMULÉS) par horizon, enveloppes d'ensemble,
        vitesses, directions, intensités, incertitudes, hypothèses et avertissements."""

    @abstractmethod
    def get_results(self, run_id: str) -> dict: ...

    @abstractmethod
    def validate_model(self, fires: list[dict]) -> dict:
        """Évaluation sur des incendies indépendants (périmètres successifs observés)."""
