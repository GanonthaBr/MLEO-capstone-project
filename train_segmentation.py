"""Score Brazil development folds or fit source models for qualitative transfer."""

import argparse
import csv
import hashlib
import json
from importlib.metadata import version
from pathlib import Path

import numpy as np
import rasterio
import torch
from torch import nn


ROOT = Path(__file__).resolve().parent
ASSIGNMENTS = ROOT / "results/grouped_logistic_development_v1/development_fold_assignments.csv"
MANIFEST = ROOT / "data/amazon_stage2_recovery_manifest.csv"


def read_rows(path):
    with path.open(newline="", encoding="utf-8-sig") as stream:
        return list(csv.DictReader(stream))


def load_samples(data_root, assignments):
    required = {"before", "after", "labels", "joint"}
    files = {}
    for row in read_rows(MANIFEST):
        if row["role"] in required:
            files.setdefault(row["sample_id"], {})[row["role"]] = row

    samples = {}
    for row in assignments:
        sample_id = row["sample_id"]
        arrays, grids = {}, []
        if set(files[sample_id]) != required:
            raise ValueError(f"Incomplete manifest for {sample_id}")
        for role, entry in files[sample_id].items():
            path = data_root / Path(entry["drive_relative_path"]).name
            if hashlib.sha256(path.read_bytes()).hexdigest() != entry["sha256"]:
                raise ValueError(f"Input hash mismatch: {path}")
            with rasterio.open(path) as src:
                bands = list(range(1, 7)) if role in {"before", "after"} else [1]
                arrays[role] = src.read(bands, masked=True).astype(np.float32).filled(np.nan)
                grids.append((src.crs, src.transform, src.shape))
        if len(set(grids)) != 1 or grids[0][2] != (224, 224):
            raise ValueError(f"Unexpected raster grid for {sample_id}")
        image = np.concatenate([arrays["before"], arrays["after"]])
        label = arrays["labels"][0]
        valid = (arrays["joint"][0] == 1) & np.isfinite(image).all(axis=0)
        eligible = valid & np.isin(label, [0, 1])
        for value, column in [(0, "stable_pixels"), (1, "conversion_pixels")]:
            if np.count_nonzero(eligible & (label == value)) != int(row[column]):
                raise ValueError(f"Reference counts differ for {sample_id}: {column}")
        samples[sample_id] = (image, valid, np.where(eligible, label, -1).astype(np.float32))
    return samples


def make_model(name):
    if name == "deeplabv3plus":
        from segmentation_models_pytorch import DeepLabV3Plus

        return DeepLabV3Plus(
            encoder_name="resnet34", encoder_weights=None, in_channels=12,
            decoder_channels=64, classes=1,
        )
    from monai.networks.nets import UNETR

    return UNETR(
        in_channels=12, out_channels=1, img_size=(224, 224), spatial_dims=2,
        feature_size=16, hidden_size=192, mlp_dim=768, num_heads=3,
    )


def load_akagera(folder):
    images, masks, grids = [], [], []
    for year in (2024, 2025):
        with rasterio.open(folder / f"Akagera_dry_candidate_{year}.tif") as src:
            image = src.read(list(range(1, 7)), masked=True).astype(np.float32).filled(np.nan)
            images.append(image)
            masks.append((src.read(9, masked=True).filled(0) == 1) & np.isfinite(image).all(axis=0))
            grids.append((src.crs, src.transform, src.shape))
    if grids[0] != grids[1] or min(grids[0][2]) < 224:
        raise ValueError("Akagera inputs must share a grid at least 224 pixels wide and high")
    return np.concatenate(images), masks[0] & masks[1], grids[0]


@torch.inference_mode()
def predict_target(model, target, mean, std, device, path):
    image, valid, (crs, transform, shape) = target
    scaled = (image - mean[:, None, None]) / std[:, None, None]
    scaled[:, ~valid] = 0
    probability = np.zeros(shape, dtype=np.float32)
    overlap = np.zeros(shape, dtype=np.uint8)
    height, width = shape
    rows = [*range(0, height - 224, 224), height - 224]
    columns = [*range(0, width - 224, 224), width - 224]
    for row in rows:
        for column in columns:
            window = np.s_[row:row + 224, column:column + 224]
            tile = torch.from_numpy(scaled[:, window[0], window[1]])[None].to(device)
            probability[window] += model(tile)[0, 0].sigmoid().cpu().numpy()
            overlap[window] += 1
    probability /= overlap
    if not np.isfinite(probability).all():
        raise RuntimeError("Non-finite target predictions")
    probability[~valid] = -9999
    with rasterio.open(path, "w", driver="GTiff", height=shape[0], width=shape[1],
                       count=1, dtype="float32", crs=crs, transform=transform,
                       nodata=-9999, compress="deflate") as dest:
        dest.write(probability, 1)
        dest.set_band_description(1, "Exploratory conversion probability")


def average_precision(reference, score):
    # Quantized or constant predictions can tie. Count each tied score once.
    order = np.argsort(-score, kind="stable")
    sorted_score = score[order]
    boundaries = np.r_[np.flatnonzero(sorted_score[:-1] != sorted_score[1:]), len(score) - 1]
    true_positives = np.cumsum(reference[order], dtype=np.int64)[boundaries]
    precision = true_positives / (boundaries + 1)
    recall_steps = np.diff(true_positives, prepend=0) / true_positives[-1]
    return float(precision @ recall_steps)


def run_fold(name, group, assignments, samples, args, device, akagera, rwanda=()):
    train_rows = [r for r in assignments if r["development_group"] != group]
    test_rows = [r for r in assignments if r["development_group"] == group]
    train_ids = [r["sample_id"] for r in train_rows]
    test_ids = [r["sample_id"] for r in test_rows]
    pixels = np.concatenate([samples[s][0][:, samples[s][1]] for s in train_ids], axis=1)
    mean = pixels.mean(axis=1)
    std = np.maximum(pixels.std(axis=1), 1e-6)
    fold_data = {}
    for sample_id in train_ids + test_ids:
        image, valid, target = samples[sample_id]
        scaled = (image - mean[:, None, None]) / std[:, None, None]
        scaled[:, ~valid] = 0
        fold_data[sample_id] = (torch.from_numpy(scaled), torch.from_numpy(target))

    negatives = sum(int(row["stable_pixels"]) for row in train_rows)
    positives = sum(int(row["conversion_pixels"]) for row in train_rows)
    torch.manual_seed(args.seed)
    shuffle = np.random.default_rng(args.seed)
    model = make_model(name).to(device)
    if name == "deeplabv3plus":
        # Batch size one requires fixed running statistics in pooled layers.
        for layer in model.modules():
            if isinstance(layer, nn.BatchNorm2d):
                layer.eval()
    optimizer = torch.optim.AdamW(model.parameters(), lr=0.0003)
    criterion = nn.BCEWithLogitsLoss(pos_weight=torch.tensor(negatives / positives, device=device))
    scaler = torch.amp.GradScaler(device.type, enabled=device.type == "cuda")
    losses = []
    for epoch in range(args.epochs):
        batch_losses = []
        for sample_id in shuffle.permutation(train_ids):
            image, target = (x.to(device) for x in fold_data[sample_id])
            optimizer.zero_grad(set_to_none=True)
            eligible = target >= 0
            with torch.autocast(device.type, enabled=device.type == "cuda"):
                logits = model(image[None])[0, 0]
                loss = criterion(logits[eligible], target[eligible])
            if not torch.isfinite(loss):
                raise RuntimeError(f"Non-finite loss for {name}/{group}/{sample_id}")
            scaler.scale(loss).backward()
            scaler.step(optimizer)
            scaler.update()
            batch_losses.append(loss.item())
        losses.append(float(np.mean(batch_losses)))
        print(f"{name} {group} epoch {epoch + 1}/{args.epochs} loss={losses[-1]:.4f}", flush=True)

    run = args.output / name / group
    run.mkdir(parents=True)
    checkpoint_path = run / "model.pt"
    torch.save({"state_dict": model.state_dict(), "mean": mean.tolist(), "std": std.tolist()}, checkpoint_path)
    checkpoint = torch.load(checkpoint_path, map_location=device, weights_only=True)
    model.load_state_dict(checkpoint["state_dict"])
    model.eval()
    if group == "all_source":
        for sample_id, target in rwanda:
            predict_target(model, target, mean, std, device, run / f"{sample_id}_score.tif")
        result = {"model": name, "role": "qualitative Rwanda inference",
                  "train_ids": train_ids, "target_ids": [sample_id for sample_id, _ in rwanda],
                  "epochs": args.epochs, "seed": args.seed, "device": str(device),
                  "training_loss": losses, "positive_weight": negatives / positives}
        (run / "run.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        return result
    references, scores = [], []
    with torch.inference_mode():
        for sample_id in test_ids:
            image, target = fold_data[sample_id]
            probability = model(image[None].to(device))[0, 0].sigmoid().cpu().numpy()
            eligible = target.numpy() >= 0
            if not np.isfinite(probability).all():
                raise RuntimeError(f"Non-finite predictions for {name}/{group}/{sample_id}")
            references.append(target.numpy()[eligible])
            scores.append(probability[eligible])
            np.savez_compressed(run / f"{sample_id}_oof.npz", probability=probability, eligible=eligible)

    y, score = np.concatenate(references), np.concatenate(scores)
    positive = y == 1
    predicted = score >= 0.5
    tn = int(np.count_nonzero(~positive & ~predicted))
    fp = int(np.count_nonzero(~positive & predicted))
    fn = int(np.count_nonzero(positive & ~predicted))
    tp = int(np.count_nonzero(positive & predicted))
    metrics = {
        "model": name, "held_out_group": group, "train_ids": train_ids,
        "test_ids": test_ids, "training_loss": losses, "seed": args.seed,
        "training_batches": len(train_ids) * args.epochs,
        "initialization": "random", "batch_size": 1, "optimizer": "AdamW",
        "positive_weight": negatives / positives, "learning_rate": 0.0003,
        "threshold": 0.5, "device": str(device),
        "packages": {package: version(package) for package in
                     ("torch", "numpy", "rasterio", "segmentation-models-pytorch", "monai")},
        "average_precision": average_precision(y, score),
        "balanced_accuracy": (tp / (tp + fn) + tn / (tn + fp)) / 2,
        "precision": tp / max(tp + fp, 1), "recall": tp / (tp + fn),
        "f1": 2 * tp / (2 * tp + fp + fn), "iou": tp / (tp + fp + fn),
        "tn": tn, "fp": fp, "fn": fn, "tp": tp,
    }
    (run / "metrics.json").write_text(json.dumps(metrics, indent=2) + "\n", encoding="utf-8")
    if akagera is not None:
        predict_target(model, akagera, mean, std, device, run / "akagera_dry_2024_2025_probability.tif")
    return metrics


def load_rwanda_pairs(folder):
    band_names = ("blue", "green", "red", "nir", "swir1", "swir2")
    expected = tuple(f"{date}_{band}" for date in ("before", "after") for band in band_names)
    expected += ("valid_before", "valid_after", "joint_valid")
    paths = sorted(folder.glob("*_pair.tif"))
    if not paths:
        raise ValueError(f"No Rwanda pair exports in {folder}")
    for path in paths:
        key = path.stem.removesuffix("_pair")
        rows = read_rows(path.with_name(f"{key}_metadata.csv"))
        if len(rows) != 1:
            raise ValueError(f"Expected one metadata record for {path.name}")
        meta = rows[0]
        with rasterio.open(path) as src:
            grid = (src.crs, src.transform, src.shape)
            if (src.shape != (224, 224) or src.descriptions != expected or
                    src.nodata != -9999 or
                    src.crs.to_string() != meta["crs"] or
                    tuple(src.transform)[:6] != (30, 0, float(meta["grid_xmin"]),
                                                 0, -30, float(meta["grid_ymax"]))):
                raise ValueError(f"Unexpected Rwanda export format for {path.name}")
            image = src.read(list(range(1, 13)), masked=True).filled(np.nan)
            masks = src.read((13, 14, 15))
        before, after, joint = masks == 1
        if (not np.isin(masks, [0, 1]).all() or not np.array_equal(joint, before & after) or
                not np.array_equal(before, np.isfinite(image[:6]).all(axis=0)) or
                not np.array_equal(after, np.isfinite(image[6:]).all(axis=0)) or
                joint.mean() < 0.9 or not np.isclose(joint.mean(), float(meta["joint_valid_fraction"])) or
                meta["before_date"] >= meta["after_date"]):
            raise ValueError(f"Rwanda coverage or scene metadata failed audit for {path.name}")
        yield key, (image, joint, grid)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=ROOT / "data/Amazonia_Source_Stage2")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--model", choices=["deeplabv3plus", "unetr"])
    parser.add_argument("--akagera", type=Path, help="Optional unlabelled Akagera imagery folder")
    parser.add_argument("--rwanda-pairs", type=Path,
                        help="Fit on all Brazil patches and predict unlabelled Rwanda batch exports")
    parser.add_argument("--epochs", type=int, default=15)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--device", choices=["cuda", "cpu"], default="cuda")
    args = parser.parse_args()
    if args.epochs < 1:
        parser.error("--epochs must be positive")
    device = torch.device(args.device)
    expected_hash = ASSIGNMENTS.with_suffix(".sha256").read_text(encoding="utf-8").strip()
    if hashlib.sha256(ASSIGNMENTS.read_bytes()).hexdigest() != expected_hash:
        raise ValueError("Development fold assignments differ from the recorded split")
    assignments = read_rows(ASSIGNMENTS)
    groups = sorted({r["development_group"] for r in assignments})
    if len(groups) < 2 or any(r["role"] != "development_only" or
                              r["held_out_fold"] != r["development_group"] for r in assignments):
        raise ValueError("Expected the frozen grouped development assignments")
    samples = load_samples(args.data, assignments)
    akagera = load_akagera(args.akagera) if args.akagera else None
    rwanda = list(load_rwanda_pairs(args.rwanda_pairs)) if args.rwanda_pairs else []
    if rwanda:
        groups = ["all_source"]
        if akagera is not None:
            rwanda.append(("akagera_dry_2024_2025", akagera))
    names = (args.model,) if args.model else ("deeplabv3plus", "unetr")
    for name in names:
        if (args.output / name).exists():
            parser.error(f"Output already exists for {name}: {args.output / name}")
    args.output.mkdir(parents=True, exist_ok=True)
    results = []
    for name in names:
        for group in groups:
            results.append(run_fold(name, group, assignments, samples, args, device, akagera, rwanda))
            if device.type == "cuda":
                torch.cuda.empty_cache()
    summary_name = f"{args.model}_summary.json" if args.model else "summary.json"
    (args.output / summary_name).write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
