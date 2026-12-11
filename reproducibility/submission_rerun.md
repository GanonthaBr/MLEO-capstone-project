# Submission reproducibility check

On 11 December 2026, we ran all three commands from the root README in a
clean temporary folder with the code, configuration, frozen split and
extracted input archive. The run used Ubuntu under Windows Subsystem for
Linux, Python 3.12.16, PyTorch 2.8.0+cpu, torchvision 0.23.0+cpu, NumPy
2.5.4, Rasterio 1.5.2, scikit-learn 1.6.1, MONAI 1.5.1,
segmentation-models-pytorch 0.5.0 and einops 0.8.2. The CPU runs used six
threads for OpenMP, MKL and OpenBLAS.

The logistic baseline matched all 24 saved metric rows, including the
confusion counts and the training-majority comparator. Both neural
models completed both frozen Brazil folds and preserved the published
ranking on AP, F1 and IoU. The Ubuntu neural metrics differed from the
original Windows run, especially the fixed-threshold DeepLabv3+ F1.

| Model | Report AP | Rerun AP | Report F1 | Rerun F1 | Report IoU | Rerun IoU |
|---|---:|---:|---:|---:|---:|---:|
| Logistic regression | 0.3645 | 0.3645 | 0.2853 | 0.2853 | 0.1704 | 0.1704 |
| DeepLabv3+ | 0.1103 | 0.1063 | 0.0693 | 0.1215 | 0.0360 | 0.0659 |
| 2D UNETR | 0.2898 | 0.2893 | 0.2151 | 0.2163 | 0.1321 | 0.1327 |

The Rwanda run completed both full-source fits and produced fourteen
georeferenced score maps for the six eastern sites and Akagera. The
score values on valid pixels were finite and between 0 and 1, and the
valid-pixel counts matched the recorded audit. Rwanda reference labels
were unavailable, so this check establishes runnable inference and
output coverage.
