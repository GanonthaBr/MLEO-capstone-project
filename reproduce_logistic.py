"""Reproduce the grouped Brazilian logistic metrics from the frozen Stage 2 inputs."""

import argparse
import csv
import hashlib
import json
from pathlib import Path

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (
    average_precision_score,
    balanced_accuracy_score,
    confusion_matrix,
    f1_score,
    jaccard_score,
    precision_score,
    recall_score,
)
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

from train_segmentation import ASSIGNMENTS, ROOT, load_samples, read_rows


SCORES = (
    "average_precision",
    "balanced_accuracy",
    "conversion_precision",
    "conversion_recall",
    "conversion_f1",
    "conversion_iou",
)


def compute_metrics(labels, probability, prediction):
    tn, fp, fn, tp = confusion_matrix(labels, prediction, labels=[0, 1]).ravel()
    both_classes = np.unique(labels).size == 2
    return {
        "n_pixels": len(labels),
        "conversion_pixels": int(labels.sum()),
        "conversion_prevalence": float(labels.mean()),
        "average_precision": average_precision_score(labels, probability) if both_classes else np.nan,
        "balanced_accuracy": balanced_accuracy_score(labels, prediction) if both_classes else np.nan,
        "conversion_precision": precision_score(labels, prediction, zero_division=0),
        "conversion_recall": recall_score(labels, prediction, zero_division=0),
        "conversion_f1": f1_score(labels, prediction, zero_division=0),
        "conversion_iou": jaccard_score(labels, prediction, zero_division=0),
        "tn": int(tn),
        "fp": int(fp),
        "fn": int(fn),
        "tp": int(tp),
    }


def grouped_metrics(assignments, samples, config):
    features = {}
    for sample_id, (image, _, target) in samples.items():
        eligible = target >= 0
        before, after = np.split(image, 2)
        cube = np.concatenate((before, after, after - before))
        features[sample_id] = cube[:, eligible].T.astype(np.float64), target[eligible].astype(np.uint8)

    groups = sorted({row["development_group"] for row in assignments})
    if len(groups) < 2:
        raise ValueError("Expected at least two frozen development groups")

    results = []
    for group in groups:
        train = [row["sample_id"] for row in assignments if row["development_group"] != group]
        held_out = [row["sample_id"] for row in assignments if row["development_group"] == group]
        x_train = np.concatenate([features[sid][0] for sid in train])
        y_train = np.concatenate([features[sid][1] for sid in train])
        model = Pipeline([
            ("scaler", StandardScaler()),
            ("classifier", LogisticRegression(
                C=config["C"],
                class_weight=config["class_weight"],
                solver=config["solver"],
                max_iter=config["max_iter"],
                tol=config["tol"],
                random_state=config["seed"],
            )),
        ])
        model.fit(x_train, y_train)
        prevalence = float(y_train.mean())
        majority = int(prevalence >= 0.5)
        predictions = [(sid, features[sid][1], model.predict_proba(features[sid][0])[:, 1])
                       for sid in held_out]
        folds = [(group, np.concatenate([y for _, y, _ in predictions]),
                  np.concatenate([p for _, _, p in predictions]))]
        for scope, runs in (("patch", predictions), ("fold", folds)):
            for unit, labels, probabilities in runs:
                row = {"scope": scope, "unit": unit, "held_out_group": group}
                results.append({
                    **row, "model": "logistic",
                    **compute_metrics(labels, probabilities, probabilities >= config["threshold"]),
                })
                results.append({
                    **row, "model": "training_majority",
                    **compute_metrics(labels, np.full(len(labels), prevalence), np.full(len(labels), majority)),
                })
    return results


def write_csv(path, rows):
    with path.open("w", newline="", encoding="utf-8") as stream:
        writer = csv.DictWriter(stream, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=ROOT / "data/Amazonia_Source_Stage2")
    parser.add_argument("--output", type=Path, required=True, help="A new output directory")
    args = parser.parse_args()

    expected = ASSIGNMENTS.with_suffix(".sha256").read_text(encoding="utf-8").strip()
    if hashlib.sha256(ASSIGNMENTS.read_bytes()).hexdigest() != expected:
        raise ValueError("Frozen development assignments differ from the recorded split")
    assignments = sorted(read_rows(ASSIGNMENTS), key=lambda row: row["sample_id"])
    samples = load_samples(args.data, assignments)
    config = json.loads(ASSIGNMENTS.with_name("config.json").read_text(encoding="utf-8"))
    rows = grouped_metrics(assignments, samples, config)
    means = []
    for model in ("logistic", "training_majority"):
        folds = [row for row in rows if row["scope"] == "fold" and row["model"] == model]
        means.append({"model": model, **{key: float(np.nanmean([row[key] for row in folds])) for key in SCORES}})
    args.output.mkdir(parents=True, exist_ok=False)
    write_csv(args.output / "metrics.csv", rows)
    write_csv(args.output / "equal_group_mean_metrics.csv", means)
    print(f"Saved grouped development metrics to {args.output}")


if __name__ == "__main__":
    main()
