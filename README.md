# Transferring forest-change detection from Brazilian Amazonia to Rwanda

**Course:** 04-762 Machine Learning for Earth Observation, Fall 2026  
**Track:** Research  
**Team:** Bruno Payang Ganontha and Aichetou Abari Ilior  
**Repository:** https://github.com/GanonthaBr/MLEO-capstone-project  
**Results through:** 7 December 2026

## Project

How do forest-change detection models trained in Brazilian Amazonia behave
when transferred to tropical forest and woodland landscapes in Rwanda?
We establish source-domain performance on geographically held-out Brazilian
patches and compare the spatial patterns of the transferred neural models
on eastern Rwanda and Akagera imagery. The Brazilian supervision uses
provisional MapBiomas labels for persistent forest-to-agriculture
conversion and stable forest. Montane forest remains a planned target.

[Final report (PDF)](reports/MLEO_Final_Report.pdf) ·
[Editable report](reports/MLEO_Final_Report.docx)

## Reproduce the final results

Clone the repository and run the commands below from its root. Use Linux
or Windows Subsystem for Linux (WSL) with Python 3.12 for the recorded CPU
workflow. Windows Application Control blocked the Rasterio binary on the
original machine.

### Data and environment

Extract the [reproduction input archive](data/capstone_reproduction_inputs.zip)
into `data/`. It contains the exact exports used for the final runs:
40 Brazil rasters (10 image pairs with labels and validity masks), six
eastern Rwanda image pairs with their metadata, and two Akagera pilot
images. The Brazil file hashes are checked against the recovery manifest
when the training scripts load them. The Rwanda metadata describes
screening and image quality. It does not supply verified change labels.

```sh
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install torch==2.8.0 torchvision==0.23.0 --index-url https://download.pytorch.org/whl/cpu
python -m pip install numpy==2.5.4 rasterio==1.5.2 scikit-learn==1.6.1 monai==1.5.1 einops==0.8.2 segmentation-models-pytorch==0.5.0
python -m zipfile -e data/capstone_reproduction_inputs.zip data
```

The archive SHA-256 is
`f1c0ee8c352f8c0d009dceabc72be7feeb02ca804ad830f566812d4ba0a2ce38`.
The archive contains NASA HLS imagery and binary masks derived from
MapBiomas Amazonia Collection 6 under CC BY 4.0. See [Data sources](#data-sources)
for attribution and the label rules.

### Execution and outputs

Use new output directories for each rerun.

```sh
export OMP_NUM_THREADS=6 MKL_NUM_THREADS=6 OPENBLAS_NUM_THREADS=6
python reproduce_logistic.py --output results/logistic_rerun
python train_segmentation.py --device cpu --output results/brazil_neural_rerun
python train_segmentation.py --device cpu --output results/rwanda_transfer_rerun --rwanda-pairs data/Rwanda_HLS_Batch --akagera data/Akagera_HLS_Pilot
```

- Compare the Brazil outputs against the [logistic fold metrics](results/grouped_logistic_development_v1/metrics.csv)
  and [neural fold metrics](results/grouped_segmentation_development_cpu_v1/summary.json).
  The reported AP, F1 and IoU are equal-weight averages of the two folds.
- The transfer run fits separate full-source models and writes fourteen
  georeferenced score maps. Compare input coverage against the
  [Rwanda batch audit](results/rwanda_batch_inference_v1/batch_audit.csv)
  and review the [reference comparison figure](results/rwanda_batch_inference_v1/batch_overview.png).
- The [clean-folder rerun record](reproducibility/submission_rerun.md)
  lists exact logistic reproduction, neural metric differences on Ubuntu,
  and checks on all fourteen Rwanda outputs.

## Brazilian development data

- Ten Amazonia development patches passed numerical quality checks.
- Every patch is 224 × 224 pixels at 30 m resolution.
- Joint valid imagery coverage ranges from 99.9801% to 100%.
- There are 274,612 eligible reference pixels:
  - 269,352 stable-forest pixels.
  - 5,260 provisional conversion pixels.
- Dependency checks produced two development groups:
  - DG01 / B01: nine patches.
  - DG02 / B02: one patch.
- An untuned logistic-regression baseline completed both
  leave-one-group-out folds.
- Both fits converged.
- No exact source-image IDs crossed fold boundaries.
- No Rwanda imagery entered baseline training or evaluation.
- Protected final-evaluation assignments have not been created.
- The independent teammate rerun remains outstanding.

The pixel counts describe prediction support. The two dependency groups are
the geographic units for this development comparison.

## Results

### Brazil model comparison

| Model | Average precision | Conversion F1 | Conversion IoU |
|---|---:|---:|---:|
| Logistic regression | **0.3645** | **0.2853** | **0.1704** |
| DeepLabv3+ | 0.1103 | 0.0693 | 0.0360 |
| 2D UNETR | 0.2898 | 0.2151 | 0.1321 |

These are equal-weight means over DG01 and DG02. Normalization was fitted
within each training fold. The neural models used twelve stacked reflectance
bands, random initialization, seed 42, and 15 epochs per fold. The logistic
pipeline also used six signed reflectance differences. One fold trained
on a single patch containing 116 provisional conversion pixels.
[Neural fold metrics](results/grouped_segmentation_development_cpu_v1/summary.json)
and [logistic fold metrics](results/grouped_logistic_development_v1/metrics.csv)
record the per-group results.

### Qualitative transfer to Rwanda

Separate DeepLabv3+ and 2D UNETR checkpoints were fitted on all ten Brazilian
development patches. They produced twelve score maps across six eastern
Rwanda image pairs, plus two maps for the Akagera dry-season pilot. The six
eastern pairs had 96.81%–99.66% jointly valid coverage. The screening roster
contains 120 candidate locations. The exported six-site batch supports
visual comparison of the model scores. Rwanda accuracy and the geographic
performance gap remain unmeasured because verified target labels are unavailable.

[Six-site Rwanda comparison](results/rwanda_batch_inference_v1/batch_overview.png) ·
[Batch audit](results/rwanda_batch_inference_v1/batch_audit.csv) ·
[Full-source fit logs](results/rwanda_transfer_development_v1/summary.json)

## Baseline results

Results measure agreement with provisional reference labels on
eligible pixels.

| Held-out group | Average precision | Balanced accuracy | Conversion precision | Conversion recall | Conversion F1 | Conversion IoU |
|---|---:|---:|---:|---:|---:|---:|
| DG01 | 0.4402 | 0.8780 | 0.1023 | 0.9497 | 0.1848 | 0.1018 |
| DG02 | 0.2887 | 0.8724 | 0.2597 | 0.7500 | 0.3858 | 0.2390 |
| Equal-group mean | 0.3645 | 0.8752 | 0.1810 | 0.8498 | 0.2853 | 0.1704 |

The constant training-majority comparator has equal-group mean
average precision 0.0126 and balanced accuracy 0.5000.

The baseline ranks conversion pixels better than the constant
comparator, but precision at the fixed threshold is low.
The DG01 model was trained on one patch containing only 116
conversion pixels, which makes interpretation particularly fragile.

## Repository organization

- `Forest_Change_Pilot.ipynb`
  - Working Colab notebook: pilot loading, audits, and grouped baseline.
- `gee/`
  - Brazil recovery exports, Rwanda batch exports, and Rwanda reference screening.
- `train_segmentation.py`
  - Neural development folds and full-source training for Rwanda inference.
- `reproduce_logistic.py`
  - Command-line rerun of the grouped logistic baseline.
- `data/`
  - Reproduction archive, input manifests, file hashes, and acquisition metadata.
- `checks/`
  - Raster-quality audits and shared-acquisition records.
- `design/`
  - Evaluation design, pilot-access disclosure, project changes,
    and remaining-work plan.
- `results/grouped_logistic_development_v1/`
  - Baseline configuration, environment, development assignments,
    dependency checks, metrics, runtime, and output hashes.
  - `figures/`: per-patch prediction and error figures.
  - `predictions/`: local out-of-fold prediction arrays, if retained.
  - `models/`: local fitted models, if retained.
- `reproducibility/`
  - Audit environment and independent-rerun record.
- `reports/`
  - Stage 2 report, final report, and December pilot handoff.

The reproduction archive supplies the final-run inputs. Google Drive
holds the original exports for the historical Colab workflow. The
reproduction commands regenerate model checkpoints and prediction arrays.

## Data sources

### Optical imagery

- Dataset: NASA HLS S30 v2.0.
- GEE asset: `NASA/HLS/HLSS30/v002`.
- DOI: https://doi.org/10.5067/HLS/HLSS30.002
- Bands: B2, B3, B4, B8A, B11, B12.
- Model order: blue, green, red, NIR, SWIR1, SWIR2.
- HLS reflectance is used as supplied by GEE without an additional
  scale factor.

Catalog:
https://developers.google.com/earth-engine/datasets/catalog/NASA_HLS_HLSS30_v002

### Provisional source references

- Dataset: MapBiomas Amazonia Collection 6, 1985–2023.
- GEE asset:
  `projects/mapbiomas-public/assets/amazon/lulc/collection6/mapbiomas_collection60_integration_v1`
- Annual bands used: 2020, 2021, 2022, 2023.

Derived labels:

- `0`: forest formation, class 3, in all four years.
- `1`: forest formation in 2020 and 2021, followed by pasture (15),
  agriculture (18), or mosaic of uses (21) in both 2022 and 2023.
- `255`: ignored.

MapBiomas data are distributed under CC BY 4.0. Attribute the source
and identify the binary reference masks as derived modifications.

Attribution:
MapBiomas Project — Collection 6 of the Annual Series of Land Use
and Land Cover Maps of Amazonia, accessed 9 November 2026.

Source and terms:
https://github.com/mapbiomas/user-toolkit

## Historical Colab data layout

Because the team did not have enough local storage to keep the imagery,
the shared source files are stored in Bruno's Google Drive. He has shared
them with the team. Before running the notebook, each collaborator must
make sure the shared files are organized in their own Google Drive under
the folder names below; Colab mounts that user's Drive, not Bruno's
Drive. Copy the shared files into the matching folders in `MyDrive` so
the notebook can find them.

The notebook expects these folders directly under `MyDrive`:

- `Akagera_HLS_Pilot/`
- `Amazonia_Source_Pilot/`
- `Amazonia_Source_Stage2/`
- `MLEO_STAGE2_SUBMISSION/`

Each Stage 2 source sample has five files:

- `<sample_id>_before_2021.tif`
- `<sample_id>_after_2023.tif`
- `<sample_id>_provisional_labels.tif`
- `<sample_id>_joint_valid.tif`
- `<sample_id>_metadata.csv`

The `_r2` suffix identifies recovered candidates. Preserve these IDs.

The original collection log records the first attempt. Its timeout
statuses do not describe the final quality of recovered exports.
Use `checks/amazon_stage2_recovery_audit.csv` for the completed audit.

## Reproducing the Stage 2 Colab baseline

1. Clone the repository and open `Forest_Change_Pilot.ipynb` in Colab.
2. Mount Google Drive.
3. Copy the shared source files from Bruno's Drive into your own mounted
   `MyDrive`, preserving the folder names and file layout above.
4. Install the notebook dependencies.
5. Run the complete cell headed:
   `AMAZONIA STAGE 2 — AUDIT ORIGINAL + RECOVERED EXPORTS`.
6. Confirm the expected sample IDs and quality-check results.
   This cell creates the in-memory `stage2_samples` dictionary.
7. Run the complete cell headed:
   `STAGE 2 — GROUPED DEVELOPMENT BASELINE`.
8. Compare assignments, metrics, confusion counts, and leakage checks
   against the saved reference run.
9. Record the independent rerun outcome in
   `reproducibility/independent_rerun.md`.

The earlier pilot cells are useful for reproducing pilot inspection
but are not required to fit the ten-patch baseline.

Do not blindly run the older evidence-writing cell after updating the
documentation: it contains the earlier one-patch README and design text
and can overwrite current files. The old collection-log diagnostic
also reports historical outcomes rather than recovery acceptance.

Running the baseline again creates a timestamped results directory
when the original run directory already exists. Preserve the original
reference results.

The input manifests contain expected SHA-256 hashes. Exact reproduction
should use the recorded exports. Re-running GEE selection is a new
collection attempt and must be checked against those recorded inputs.

## Logistic baseline configuration

- Features: six before bands, six after bands, six signed differences.
- Preprocessing: StandardScaler fitted only on each training fold.
- Model: LogisticRegression.
- C: 1.0.
- Class weights: balanced.
- Solver: lbfgs.
- Maximum iterations: 1000.
- Tolerance: 1e-4.
- Recorded seed: 42.
- Decision threshold: 0.5.
- Sampling: all eligible pixels; no subsampling.
- Evaluation: leave one dependency group out.
- Hyperparameter or threshold tuning: none.

## Recorded logistic notebook environment

| Package | Version |
|---|---|
| Python | 3.13.18 |
| NumPy | 2.4.6 |
| pandas | 2.2.3 |
| rasterio | 1.5.2 |
| scikit-learn | 1.6.1 |
| joblib | 1.6.0 |

These are the versions reported by the executed notebook, not a
separately validated installation lockfile. Capture the actual
environment used for an independent rerun.

Both fits converged. Deprecation warnings are preserved in
`runtime_and_fit_checks.csv`. Runtime is environment-specific.

## Evaluation protection and limitations

All ten source patches are development samples. The earlier Amazonia
and Akagera pilots have also been inspected and cannot be described
as untouched final-test samples.

The saved development-assignment hash is:

`a975ef30a4c48207650cea3281bb5a6bb12cf7e29ca202b226e77fd94087db40`

This is not a protected-test manifest hash.

Important limitations:

- Only two conservative dependency groups are available.
- Exact disturbance dates are not verified.
- The 2021–2023 image interval is wider than the nominal
  2021–2022 reference transition.
- References are model-derived and remain provisional.
- Candidate screening favors conversion-containing, clear patches.
- Stable nonforest and other disturbance types are not evaluated.
- Grid equality does not prove subpixel image registration.
- No whole-region accuracy or converted-area claim is supported.
- Rwanda transfer outputs are qualitative. Verified reference labels are
  required to score target accuracy or quantify a geographic performance gap.
- Final protected assignments and independent reproduction remain
  incomplete.

See `design/evaluation_design.md` for the implemented design and
planned final-evaluation controls.
