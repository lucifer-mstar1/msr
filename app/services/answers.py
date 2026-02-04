from __future__ import annotations

import json
import math
from dataclasses import dataclass
from typing import Any, Dict, List, Set


import re
from fractions import Fraction

_SYMBOLS_MAP = {
    "×": "*", "∙": "*", "·": "*",
    "÷": "/", "−": "-", "–": "-", "—": "-",
}

def _normalize_symbols(s: str) -> str:
    out = s
    for k, v in _SYMBOLS_MAP.items():
        out = out.replace(k, v)
    return out

def _is_terminating_den(d: int) -> bool:
    d = abs(d)
    if d == 0:
        return False
    while d % 2 == 0:
        d //= 2
    while d % 5 == 0:
        d //= 5
    return d == 1

def _fraction_to_decimal_string(fr: Fraction) -> str:
    # Exact (no floats). Only call when denominator is terminating in base-10.
    n = fr.numerator
    d = fr.denominator
    if d == 1:
        return str(n)
    neg = n < 0
    n = abs(n)
    # factor d
    dd = d
    p = 0
    q = 0
    while dd % 2 == 0:
        dd //= 2
        p += 1
    while dd % 5 == 0:
        dd //= 5
        q += 1
    k = max(p, q)  # digits
    # scale numerator to /10^k
    n_scaled = n * (2 ** (k - p)) * (5 ** (k - q))
    denom10 = 10 ** k
    int_part = n_scaled // denom10
    frac_part = n_scaled % denom10
    if frac_part == 0:
        return ("-" if neg else "") + str(int_part)
    frac_str = str(frac_part).rjust(k, "0").rstrip("0")
    return ("-" if neg else "") + f"{int_part}.{frac_str}"

def simplify_manual_string(raw: str) -> str:
    """Canonicalize manual math strings for equality checks.

    Supports:
    - integers
    - terminating fractions: 1/2 -> 0.5, 2/4 -> 0.5
    - non-terminating fractions: 1/3 -> 1/3 (reduced)
    - decimals: 3.50 -> 3.5, 003.0 -> 3
    - sqrt forms for perfect squares: √(4), √4, sqrt(4) -> 2
    Other expressions are normalized (spaces removed, commas -> dots, symbols) but kept as-is.
    """
    s = (raw or "").strip()
    if not s:
        return ""
    s = s.replace("\n", " ").replace("\r", " ")
    s = _normalize_symbols(s)
    s = s.replace(",", ".")
    s = re.sub(r"\s+", "", s)

    # sqrt forms
    m = re.fullmatch(r"√\(?(-?\d+)\)?", s)
    if m is None:
        m = re.fullmatch(r"sqrt\((-?\d+)\)", s, flags=re.IGNORECASE)
    if m is not None:
        n = int(m.group(1))
        if n >= 0:
            r = int(math.isqrt(n))
            if r * r == n:
                return str(r)
        return s.lower()

    # integer
    if re.fullmatch(r"-?\d+", s):
        return str(int(s))

    # fraction a/b
    m = re.fullmatch(r"(-?\d+)\/(-?\d+)", s)
    if m is not None:
        n = int(m.group(1))
        d = int(m.group(2))
        if d == 0:
            return s.lower()
        fr = Fraction(n, d)  # reduced
        if _is_terminating_den(fr.denominator):
            return _fraction_to_decimal_string(fr)
        # keep reduced fraction, normalized sign in numerator
        if fr.denominator == 1:
            return str(fr.numerator)
        return f"{fr.numerator}/{fr.denominator}"

    # decimal
    m = re.fullmatch(r"(-?\d+)\.(\d+)", s)
    if m is not None:
        sign = "-" if m.group(1).startswith("-") else ""
        whole = m.group(1).lstrip("-")
        frac = m.group(2)

        whole = re.sub(r"^0+(?=\d)", "", whole) or "0"
        frac = re.sub(r"0+$", "", frac)
        if frac == "":
            return sign + str(int(whole))
        return sign + whole + "." + frac

    return s.lower()


_CHOICES: Set[str] = {"A", "B", "C", "D", "E", "F"}


@dataclass
class AnswerSpec:
    """Multi-answer representation.

    choices: set of selected MCQ options (A..F)
    manual: list of manual strings (can be multiple)
    """

    choices: Set[str]
    manual: List[str]


def _norm_manual(s: str, *, max_len: int = 256) -> str:
    v = simplify_manual_string(s)
    if not v:
        return ""
    return v[:max_len]


def normalize_to_spec(value: Any) -> AnswerSpec:
    """Accepts:
    - "A" / "b" / "" / manual string
    - { choices: [...], manual: [...] }
    - stored JSON like {"c":[...],"m":[...]}
    Returns normalized AnswerSpec.
    """
    choices: Set[str] = set()
    manual: List[str] = []

    # Stored JSON string?
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return AnswerSpec(set(), [])
        if s.startswith("{") and s.endswith("}"):
            try:
                obj = json.loads(s)
                value = obj
            except Exception:
                # fall back to plain string
                value = s

    if isinstance(value, dict):
        c = value.get("choices") if "choices" in value else value.get("c")
        m = value.get("manual") if "manual" in value else value.get("m")

        if isinstance(c, list):
            for x in c:
                if isinstance(x, str) and x.strip().upper() in _CHOICES:
                    choices.add(x.strip().upper())

        if isinstance(m, list):
            for x in m:
                if isinstance(x, str):
                    mm = _norm_manual(x)
                    if mm:
                        manual.append(mm)

    elif isinstance(value, list):
        # treat list as choices/manual mixed strings
        for x in value:
            if not isinstance(x, str):
                continue
            xx = x.strip()
            if len(xx) == 1 and xx.upper() in _CHOICES:
                choices.add(xx.upper())
            else:
                mm = _norm_manual(xx)
                if mm:
                    manual.append(mm)
    elif isinstance(value, str):
        s = value.strip()
        if not s:
            return AnswerSpec(set(), [])
        if len(s) == 1 and s.upper() in _CHOICES:
            choices.add(s.upper())
        else:
            mm = _norm_manual(s)
            if mm:
                manual.append(mm)

    # de-duplicate manuals as a set but keep stable ordering
    seen = set()
    uniq: List[str] = []
    for x in manual:
        if x not in seen:
            seen.add(x)
            uniq.append(x)

    return AnswerSpec(choices=set(sorted(choices)), manual=uniq)


def encode_for_storage(spec: AnswerSpec) -> str:
    """JSON string for DB storage (no schema change for submissions).

    Always uses keys: c (choices), m (manual)
    """
    choices = sorted([c for c in spec.choices if c in _CHOICES])
    manual = [m for m in spec.manual if m]
    if not choices and not manual:
        # Legacy: empty == ""
        return ""
    obj = {"c": choices, "m": manual}
    # Compact for shorter DB values.
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def comparable_key(value: Any) -> str:
    """Returns stable comparable string for correctness checks.

    Empty => ""
    """
    spec = normalize_to_spec(value)
    if not spec.choices and not spec.manual:
        return ""
    # choices are already upper; manuals already normalized lower
    c = "".join(sorted(spec.choices))
    m = "|".join(sorted(set(spec.manual)))
    return f"C:{c};M:{m}" if m else f"C:{c}" if c else f"M:{m}"


def is_correct(user_value: Any, correct_value: Any) -> bool:
    """Correctness check with answer-type precedence.

    Rule:
    - If the correct answer has manual values, we compare MANUAL only (ignore accidental A/B/C selections).
    - Otherwise, we compare CHOICES only.
    """
    u = normalize_to_spec(user_value)
    c = normalize_to_spec(correct_value)

    if c.manual:
        # manual expected
        if not u.manual:
            return False
        return u.manual == c.manual

    if c.choices:
        # choice expected
        if not u.choices:
            return False
        return u.choices == c.choices

    return False
