"""L2: Pluggable Storage Adapter (ABC + Default JsonFileStorage).

L2 and L3 stores depend ONLY on `StorageAdapter`, never directly on raw file
paths, so replacing JSON with MongoDB / PostgreSQL / Redis later requires
zero changes to L2 kernel logic or L3 plugins.
"""

from __future__ import annotations

import json
import os
import threading
from abc import ABC, abstractmethod
from pathlib import Path
from typing import Any


class StorageAdapter(ABC):
    """Namespace-scoped key-value & collection storage interface."""

    @abstractmethod
    def get(self, namespace: str, key: str, default: Any = None) -> Any:
        ...

    @abstractmethod
    def set(self, namespace: str, key: str, value: Any) -> None:
        ...

    @abstractmethod
    def delete(self, namespace: str, key: str) -> bool:
        ...

    @abstractmethod
    def list_keys(self, namespace: str, prefix: str = "") -> list[str]:
        ...


class JsonFileStorage(StorageAdapter):
    """Zero-dependency atomic JSON-per-namespace storage for single-node Demo."""

    def __init__(self, data_dir: Path):
        self.data_dir = Path(data_dir).resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()

    def _file_for(self, namespace: str) -> Path:
        safe = "".join(c if c.isalnum() or c in "._-" else "_" for c in namespace) or "default"
        return self.data_dir / f"{safe}.json"

    def _read_ns(self, namespace: str) -> dict[str, Any]:
        p = self._file_for(namespace)
        if not p.is_file():
            return {}
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _write_ns(self, namespace: str, data: dict[str, Any]) -> None:
        p = self._file_for(namespace)
        tmp = p.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, p)

    def get(self, namespace: str, key: str, default: Any = None) -> Any:
        with self._lock:
            ns = self._read_ns(namespace)
            return ns.get(key, default)

    def set(self, namespace: str, key: str, value: Any) -> None:
        with self._lock:
            ns = self._read_ns(namespace)
            ns[key] = value
            self._write_ns(namespace, ns)

    def delete(self, namespace: str, key: str) -> bool:
        with self._lock:
            ns = self._read_ns(namespace)
            if key not in ns:
                return False
            del ns[key]
            self._write_ns(namespace, ns)
            return True

    def list_keys(self, namespace: str, prefix: str = "") -> list[str]:
        with self._lock:
            ns = self._read_ns(namespace)
            return [k for k in ns.keys() if k.startswith(prefix)]
