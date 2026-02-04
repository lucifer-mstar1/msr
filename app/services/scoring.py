from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Dict, List, Tuple

from app.services.answers import comparable_key, is_correct


@dataclass
class CheckResult:
    raw_correct: int
    total: int
    score: float   # 0..100 (oddiy: foiz; rasch: Rasch-expected % correct)
    per_question_correct: List[bool]


def normalize_answer(a: str) -> str:
    """Normalize answers for correctness checks.

    Backward compatible with the previous single-answer logic, but also supports:
    - multiple choices (A..F)
    - multiple manual answers

    The returned string is a stable comparable key.
    """
    try:
        return comparable_key(a)
    except Exception:
        # fail safe: behave like the old normalizer
        s = (a or "").strip()
        if not s:
            return ""
        s2 = s.replace(" ", "")
        if s2 in {"-", "_", "—", "–"}:
            return ""
        if len(s2) == 1 and s2.upper() in {"A", "B", "C", "D", "E", "F"}:
            return s2.upper()
        s2 = s2.replace(",", ".")
        return s2.lower()[:256]




def uses_rasch_category(category: str) -> bool:
    """Rasch scoring is only used for these categories."""
    return str(category or '').lower() in {'milliy', 'sat'}

def simple_check(user_answers: Dict[int, str], correct_answers: Dict[int, str], total: int) -> CheckResult:
    per = []
    raw = 0
    for q in range(1, total + 1):
        ok = is_correct(user_answers.get(q, ""), correct_answers.get(q, ""))
        per.append(ok)
        if ok:
            raw += 1
    score = (raw / max(1, total)) * 100.0
    return CheckResult(raw_correct=raw, total=total, score=score, per_question_correct=per)


# ---------------- Rasch (1PL IRT) ----------------
# Bu yerda 1PL Rasch modeli uchun JML (Joint Maximum Likelihood) usuli bilan
# item difficulty (b) va user ability (theta) ni iteratsion baholaymiz.
# Maqsad: natija "nisbiy" bo‘lsin (ishtirokchilar + 10 baseline).

def _logit(p: float) -> float:
    p = min(1 - 1e-6, max(1e-6, p))
    return math.log(p / (1 - p))


def _sigmoid(x: float) -> float:
    # barqaror sigmoid
    if x >= 0:
        z = math.exp(-x)
        return 1 / (1 + z)
    z = math.exp(x)
    return z / (1 + z)


def rasch_jml_calibrate(resp: List[List[int]], max_iter: int = 12) -> Tuple[List[float], List[float]]:
    """
    resp: n_users x n_items (0/1)
    returns: (thetas, bs)
    """
    n_u = len(resp)
    n_i = len(resp[0]) if n_u else 0
    if n_u == 0 or n_i == 0:
        return [], []

    # init b_i from item p-value
    bs = []
    for i in range(n_i):
        p = sum(resp[u][i] for u in range(n_u)) / max(1, n_u)
        # qiyin savol => p kichik => b katta
        bs.append(_logit(1 - p))

    # init theta_u from raw score
    thetas = []
    for u in range(n_u):
        p = sum(resp[u]) / max(1, n_i)
        thetas.append(_logit(p))

    # iterate
    for _ in range(max_iter):
        # update thetas
        for u in range(n_u):
            theta = thetas[u]
            for __ in range(2):  # 2 ta Newton qadam
                f = 0.0
                fp = 0.0
                for i in range(n_i):
                    p = _sigmoid(theta - bs[i])
                    x = resp[u][i]
                    f += (x - p)
                    fp -= (p * (1 - p))
                if abs(fp) < 1e-8:
                    break
                theta = theta - (f / fp)
                theta = max(-6.0, min(6.0, theta))
            thetas[u] = theta

        # update bs
        for i in range(n_i):
            b = bs[i]
            for __ in range(2):
                f = 0.0
                fp = 0.0
                for u in range(n_u):
                    p = _sigmoid(thetas[u] - b)
                    x = resp[u][i]
                    # b uchun gradient (minus sign)
                    f += (p - x)
                    fp += (p * (1 - p))
                if abs(fp) < 1e-8:
                    break
                b = b - (f / fp)
                b = max(-6.0, min(6.0, b))
            bs[i] = b

        # identifikatsiya: o‘rtacha b = 0
        mean_b = sum(bs) / max(1, n_i)
        bs = [b - mean_b for b in bs]
        thetas = [t - mean_b for t in thetas]

    return thetas, bs


def rasch_expected_percent(resp: List[List[bool]], target_index: int) -> float:
    """
    Rasch 1PL (JML) calibration -> compute target user's expected percent correct (0..100).
    This avoids the 'percentile collapse' problem when baseline users are unrealistically perfect.

    resp: n_users x n_items (bool)
    """
    if not resp:
        return 0.0
    mat = [[1 if x else 0 for x in row] for row in resp]

    # Protect against all-correct / all-wrong patterns (JML divergence).
    # If target is extreme, Rasch is not identifiable -> fall back to raw percent.
    n_items = len(mat[0]) if mat else 0
    if n_items == 0:
        return 0.0
    target_raw = sum(mat[target_index])
    if target_raw == 0 or target_raw == n_items:
        return (target_raw / n_items) * 100.0

    thetas, bs = rasch_jml_calibrate(mat)
    if not thetas or not bs:
        return (target_raw / n_items) * 100.0

    theta = thetas[target_index]
    probs = [_sigmoid(theta - b) for b in bs]
    exp = sum(probs) / max(1, len(probs))
    return exp * 100.0


def rasch_theta_and_expected_percent(resp: List[List[bool]], target_index: int) -> Tuple[float, float, List[float]]:
    """Return (theta, expected_percent, all_thetas) for target user.

    This is the same Rasch 1PL (JML) calibration used in `rasch_expected_percent`,
    but it also exposes the estimated theta so we can standardize it into
    "Milliy Sertifikat"-style ball.
    """
    if not resp:
        return 0.0, 0.0, []
    mat = [[1 if x else 0 for x in row] for row in resp]
    n_items = len(mat[0]) if mat else 0
    if n_items == 0:
        return 0.0, 0.0, []

    target_raw = sum(mat[target_index])
    # Extreme patterns diverge; fall back to raw percent and a bounded theta.
    if target_raw == 0:
        return -6.0, 0.0, []
    if target_raw == n_items:
        return 6.0, 100.0, []

    thetas, bs = rasch_jml_calibrate(mat)
    if not thetas or not bs:
        pct = (target_raw / n_items) * 100.0
        return _logit(target_raw / n_items), pct, []

    theta = thetas[target_index]
    probs = [_sigmoid(theta - b) for b in bs]
    exp = (sum(probs) / max(1, len(probs))) * 100.0
    return theta, exp, thetas


def _safe_mean_std(xs: List[float]) -> Tuple[float, float]:
    if not xs:
        return 0.0, 1.0
    m = sum(xs) / len(xs)
    var = sum((x - m) ** 2 for x in xs) / max(1, (len(xs) - 1))
    s = math.sqrt(max(1e-9, var))
    return m, s


def milliy_ball_from_theta(theta: float, all_thetas: List[float]) -> float:
    """Standardize theta to 'T-score' style ball.

    Officially: Z=(theta-mu)/sigma, T=50+10*Z.
    Here mu/sigma are estimated from available calibrated thetas.
    """
    mu, sigma = _safe_mean_std(all_thetas)
    z = (theta - mu) / sigma if sigma > 1e-9 else 0.0
    t = 50.0 + 10.0 * z
    # keep it in a sane range
    return max(0.0, min(100.0, t))


def milliy_level_from_ball(ball: float) -> str:
    """Milliy Sertifikat daraja cutoffs (T-score style)."""
    b = float(ball)
    if b >= 70:
        return "A+"
    if b >= 65:
        return "A"
    if b >= 60:
        return "B+"
    if b >= 55:
        return "B"
    if b >= 50:
        return "C+"
    if b >= 46:
        return "C"
    return "-"


def sat_scaled_from_percent(pct_correct: float) -> int:
    """Map expected percent-correct (0..100) to SAT-style 200..800.

    Note: this is a simple linear mapping you can later replace with a proper equating table.
    """
    pct_correct = min(100.0, max(0.0, pct_correct))
    return int(round(200 + 6 * pct_correct))
