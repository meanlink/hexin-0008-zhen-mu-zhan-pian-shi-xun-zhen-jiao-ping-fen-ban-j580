import json
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException

from infra.auth import access
from infra.db import tx
from infra.queue import TTL, enqueue, redis
from needle.boundary import Boundary

router = APIRouter(prefix="/felts")


def snapshot(db):
    """Freeze the reference material that has been confirmed when the job is accepted.

    Locking the reference felts serialises the freeze against concurrent annotation:
    an annotate transaction must hold the felt row lock before it can insert stitches.
    """
    felts = db.all("""SELECT code,lesson,pattern,nominal_mm FROM felts
                      WHERE cohort='reference' ORDER BY pattern,code FOR UPDATE""")
    rows = db.all("""SELECT s.felt_code, s.ordinal, s.pitch_mm, s.offset_mm, s.tension_n, s.label
                     FROM stitches s JOIN felts f ON f.code=s.felt_code
                     WHERE f.cohort='reference' AND s.label='normal'
                     ORDER BY s.felt_code,s.ordinal""")
    marks = {}
    for row in rows:
        marks.setdefault(row["felt_code"], []).append({
            "ordinal": int(row["ordinal"]),
            "pitch_mm": float(row["pitch_mm"]),
            "offset_mm": float(row["offset_mm"]),
            "tension_n": float(row["tension_n"]),
            "label": row["label"],
        })
    return {"felts": [{"code": row["code"], "lesson": row["lesson"], "pattern": row["pattern"],
                       "nominal_mm": float(row["nominal_mm"])} for row in felts],
            "stitches": marks}


def folds(felts):
    """One fold per reference felt; each line type is fit and judged on its own."""
    result = []
    for pattern in sorted({row["pattern"] for row in felts}):
        members = [row for row in felts if row["pattern"] == pattern]
        for held in members:
            result.append({
                "pattern": pattern,
                "held_out": held["code"],
                "nominal_mm": held["nominal_mm"],
                "train": [row for row in members if row["code"] != held["code"]],
                "key": pattern + "/" + held["code"],
            })
    return result


def normal_rows(strip, stitches):
    return [{"ordinal": mark["ordinal"], "pitch_mm": mark["pitch_mm"],
             "offset_mm": mark["offset_mm"], "tension_n": mark["tension_n"],
             "label": mark["label"], "nominal_mm": strip["nominal_mm"]}
            for mark in stitches.get(strip["code"], []) if mark["label"] == "normal"]


def judge_fold(fold, stitches):
    held = normal_rows({"code": fold["held_out"], "nominal_mm": fold["nominal_mm"]}, stitches)
    training = []
    for strip in fold["train"]:
        training.extend(normal_rows(strip, stitches))
    base = {"pattern": fold["pattern"], "held_out": fold["held_out"], "normal_count": len(held)}
    try:
        model = Boundary(training)
    except HTTPException as error:
        return {**base, "status": "insufficient", "detail": str(error.detail)}
    needles = [model.judge(row, fold["nominal_mm"]) for row in held]
    flagged = sum(1 for needle in needles if needle["disposition"] == "candidate")
    return {**base, "status": "judged", "reference_count": model.count,
            "judged": len(needles), "flagged": flagged, "needles": needles}


def evaluate(payload):
    data = payload["snapshot"]
    plan = folds(data.get("felts", []))
    marks = data.get("stitches", {})
    run = payload.get("run")
    progress_key = f"blind:{run}:progress" if run else None
    saved = redis.hgetall(progress_key) if progress_key else {}
    for fold in plan:
        if fold["key"] in saved:
            continue
        record = judge_fold(fold, marks)
        saved[fold["key"]] = json.dumps(record, ensure_ascii=False, allow_nan=False)
        if progress_key:
            redis.hset(progress_key, fold["key"], saved[fold["key"]])
            redis.expire(progress_key, TTL)
    records = [json.loads(saved[fold["key"]]) for fold in plan if fold["key"] in saved]
    failed = [record["held_out"] for record in records if record["status"] != "judged"]
    judged = sum(record.get("judged", 0) for record in records)
    flagged = sum(record.get("flagged", 0) for record in records)
    complete = bool(plan) and len(records) == len(plan) and not failed
    rate = round(flagged / judged, 4) if complete and judged else None
    return {"folds": records, "complete": complete, "rate": rate,
            "judged": judged, "flagged": flagged, "failed_holds": failed}


@router.post("/blind", status_code=202)
def queue(user=Depends(access("operator", "admin"))):
    with tx() as db:
        data = snapshot(db)
    if not data["felts"]:
        raise HTTPException(422, "没有可留出的基准毡")
    return {"job_id": enqueue("blind", {"run": uuid4().hex, "snapshot": data})}
