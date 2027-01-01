# MeshScope

**Live Benchmark Observatory (GitHub Pages):** https://archmvs.github.io/ArchMVS-Meshscope/  
**Novel View Synthesis Evaluation:** https://archmvs.github.io/ArchMVS-Meshscope/nvs.html

This repository hosts both the static read-only GitHub Pages benchmark archive (backed by exported shared evaluation metrics, NVS evaluations, 60-frame feature statistics, and curated interactive 3D GLB models across all 5 artifact categories) and the full Flask MeshScope platform source code.

A browsing and alignment inspection platform for large-scale 3D reconstruction experiments. It automatically discovers:

- `case / pose source / method / source_x / frames_N` directory hierarchies;
- PLY, OBJ, OFF, STL, GLB, and GLTF files under `reconstruction`;
- ArchMVS standard output `segment3d/sam2_artifact/artifact_mesh.ply`;
- `reconstruction/**/gt.ply` and `gt.obj`;
- `cameras.json` or COLMAP `images.bin` camera poses, with support for ArchMVS camera-to-world transforms;
- PLY vertex colors and OBJ vertex color / material hints.

Every page refresh or click on "Rescan" checks mesh paths, file sizes, and modification times. Newly added or modified meshes automatically generate browser-friendly GLB previews cached under `/data2/cuihz/meshviz-cache`, without requiring the mesh to be opened first. Optimization jobs execute serially in a separate process so the web interface remains responsive while large files are being processed; source data is never modified.

## Operations

```bash
sudo systemctl status meshviz
sudo systemctl restart meshviz
sudo journalctl -u meshviz -f
```

Default URL: `http://10.19.94.56:8765`

Data sources can be added directly from the web UI, or by editing `config.json` and restarting the service. By default, each regular mesh retains up to 300,000 triangle faces and each point cloud retains up to 500,000 points. Raw OpenMVS meshes are not decimated and retain all triangle faces from the source file. Lossless OpenMVS caches are generated only when viewed for the first time. All post-processed meshes also retain all triangle faces and are cached on demand so batch reconstructions do not exhaust disk space.

## Downloading Original Meshes

The "Download Original Mesh" buttons in the left and right viewports always correspond to the file currently selected in the dropdown, supporting reconstructions, ArchMVS post-processed outputs, and GT. Expand "Original Mesh Downloads for This Group" at the bottom of the page to see an individual download button for each file in the group. Downloads preserve the source filename, format, and complete data without relying on the GLB preview cache; large files support HTTP Range requests. For OBJ/GLTF assets, only the source file itself is downloaded; externally referenced materials, textures, or BIN files still need to accompany the source file.

Endpoint: `GET /api/assets/<asset_id>/download`. Downloads are only permitted via scanned and registered mesh IDs rather than arbitrary server paths; if a file is moved or deleted, the UI prompts you to rescan.

## Evaluation / Alignment

Every `frames_N/evaluation/` directory is discovered independently without requiring an experiment manifest; hierarchies both with and without `source_N` are supported. Experiments that have only evaluation results and no reconstruction files are also indexed. Select "Evaluation / Alignment" in the top bar to view:

- Geometry, texture, and alignment parameters from `metrics.json`, along with the full JSON view and raw JSON download;
- `aligned_predict_red.ply` on the left and `aligned_gt_green.ply` on the right;
- Optional Prediction / GT overlay. Both views share the same bounding-box framing without translating, scaling, or independently normalizing the point clouds.

Aligned PLY files generate GLB previews on demand while preserving all points, triangle faces, and vertex colors without applying regular mesh decimation limits. The download buttons on either side download the corresponding raw PLY file. Files without color suffixes (`aligned_predict.ply` / `aligned_prediction.ply` and `aligned_gt.ply` / `aligned_ground_truth.ply`) are also recognized.

The evaluation page checks the current experiment every 15 seconds, or on demand via "Refresh Evaluation", detecting newly generated files, updated metrics, and file modification times. Distinct notices are shown when no evaluation exists, when metrics are still being written, or when one of the PLY files is temporarily missing, without affecting other experiments. Brand-new experiment directories still require "Rescan" to enter the index. Arbitrary absolute paths recorded inside `metrics.json` are never used as download paths.

Endpoints: `GET /api/groups/<group_id>/evaluation` and `GET /api/groups/<group_id>/evaluation/metrics`.

## Alignment Review Queue

Open "Alignment Review" in the top bar, or visit `/?mode=alignment-review`. By default, it steps continuously through complete Prediction / GT pairs in the current data source ordered by case, pose, method, source, and numeric frame count. You can combine filters across those dimensions as well as review status ("Unchecked / OK / Problem", expanded via "Filters"). The red prediction and green GT are overlaid in the same viewport using their original aligned coordinates. Six evaluation metrics remain pinned on the right, displaying `-` when missing or invalid.

- Use "Previous / Next" or the arrow keys to navigate, stopping at boundaries; failed groups can still be stepped past.
- Press `1` to mark OK or `2` to mark Problem; saving advances automatically to the next group, while a save failure stays on the current group.
- "Reset to Unchecked" only clears the verdict; marking is enabled only after the full overlay finishes loading.
- "Open Main Page for This Frame" opens the reconstruction / post-processing view for the exact same experiment in a new tab.
- Filters and queue position are saved in the browser per account; the server stores a single shared review verdict per experiment.
- "Show Only My Assigned Tasks" displays experiments assigned by an admin to the current account; unchecking it allows annotating all experiments.
- Below the overlay, the original GT and segmented Seg are displayed, following the current group and supporting independent inspection and download.

Verdicts are stored in `/home/dell/.local/share/meshscope/alignment_reviews.sqlite3`, separate from experiment directories and the model cache. Back up this database during deployment. You can override the path with `MESHSCOPE_REVIEW_DB`; the default is `~/.local/share/meshscope/` under the service user. Records are bound to the path ID, file size, and nanosecond modification time of both PLY files; if a file changes or goes missing, the group reverts to unchecked and prompts for re-review. The page refreshes the current group and review records every 15 seconds; new experiments are added via "Rescan".

Endpoints: `GET /api/alignment-reviews` returns `reviews`; `PUT /api/groups/<group_id>/alignment-review` accepts `{"status":"ok|problem|unchecked","pairVersion":"<pairVersion returned by current evaluation>"}`. A version mismatch returns HTTP 409 and a save failure returns HTTP 503. Each record includes `groupId`, `status`, `pairVersion`, `currentPairVersion`, `stale`, `userId`, and UTC `updatedAt`; when the same user makes concurrent updates, the last successfully saved verdict wins. `GET` also returns `assignedGroupIds` for the current account.

Direct links: `/?mode=inspect&group=<groupId>` and `/?mode=alignment-review&group=<groupId>`. Existing case / frames links remain supported.

Verification: `python3 -m unittest test_evaluation test_download test_alignment_review.AlignmentReviewTests test_user_tasks.UserTaskTests -v`; queue logic: `node --test test_alignment_review.mjs`. Tests use temporary directories and databases.

## Authentication, Accounts, and Task Assignment

Visiting the site opens the login page first; all users retain identical access to experiment browsing, evaluation, raw models, and measurement views. Only the `admin` role can enter "Admin - Task Management" to create regular accounts, reset passwords, enable or disable users, batch-assign or revoke tasks by data source / case / pose / method / source / frame, and view each user's completion progress and full annotation history. The same group can be assigned to multiple users, who share a single current verdict. Task assignments act only as a to-do list and do not restrict users from annotating other experiments. When source files change, tasks are counted again as pending re-review.

For initial deployment, initialize the admin account via `user_tasks.py --database <sqlite_path> --credentials <private_credentials_file>`. This only runs when no accounts exist yet; a random temporary password is written to a file with `0600` permissions, and a password change is required on first login. Regular accounts created by an admin also use a one-time temporary password shown once. Open registration is not enabled. Resetting a password or disabling an account revokes existing sessions; users can also update their own password via "Change Password" in the sidebar.

The database adds the `users`, `auth_sessions`, `label_assignments`, and `user_alignment_reviews` tables. The legacy `alignment_reviews` table is kept as-is and exposed to admins as "Legacy Records (No Username)"; it is not automatically attributed to any individual user. Backups must use the SQLite backup API rather than copying a live database file directly. Login cookies are `HttpOnly` with `SameSite=Lax`; sessions are stored server-side and expire after 7 days; write requests require the current session's CSRF token. Passwords are stored using Werkzeug scrypt hashes.

Endpoints: `/api/auth/me`, `/api/auth/login`, `/api/auth/logout`, `/api/auth/password`; admins use `/api/admin/users`, `/api/admin/assignments`, `/api/admin/users/<user_id>/reviews`, and `/api/admin/legacy-reviews`.

## Manual Cropping and Alignment

Click "Manual Correction - Crop & Align" in "Alignment Review". The editor loads the full segmented Seg against a fixed GT, prioritizing the original evaluation's automatic alignment matrix as the starting pose. When no valid matrix is present, it uses bounding-box centering and uniform scaling as a coarse starting alignment that still requires manual inspection.

- `V` for view/orbit, `W` to translate, `E` to rotate, and `R` for uniform scale; you can drag the 3D gizmo or enter numeric values in the right panel and press Enter or click "Apply Values". Transforms apply only to the red Seg.
- `B` for box selection: the blue highlight includes geometry on both the front and back of the selection box; click "Delete Selection" to confirm. Hits are determined by the face centroids of the original Seg, with up to 64 selection regions; no hole filling or remeshing is performed.
- Under "Clean Up Extra Mesh", check "Highlight Disconnected Small Pieces", verify the yellow-highlighted faces and count, and click "Delete All Highlighted Small Pieces". Only currently yellow-highlighted triangles are removed, and any active blue box selection is cleared. A single undo restores all pieces removed in that action. You can also enter from "Clean Up Small Pieces in Correction" under the raw Seg panel below, in which case the editor re-runs detection on the latest corrected revision. The delete button is disabled when highlighting is off, detection is running, no small pieces are found, or in read-only mode.
- "Undo / Redo" (or `Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z`) supports up to 50 recent steps. "Reset to Initial Model & Alignment" restores the current source Seg and automatic coarse alignment.
- Supports adjusting GT opacity, hiding GT, and fitting the view. The optional "Local Fine Alignment" runs rigid ICP near the current pose; small local refinements still require manual confirmation and can be undone.
- "Save Shared Correction" or "Save & Next" generates a full PLY and GLB preview, preserving vertex colors and baking textured materials into vertex colors. The original Seg, GT, aligned point clouds, and evaluation files always remain read-only. Cuts, transforms, source versions, and metrics are saved in the shared correction record; each save creates a new immutable revision.
- Closing the editor after saving defaults the queue overlay to "My Correction" against the fixed GT; unchecking it switches back to the original evaluation overlay. Review verdicts bind to either the original version or a specific correction revision currently being viewed; saving a model alone does not submit a verdict. When a correction revision differs from an older verdict, the UI prompts for reconfirmation.
- Admins can view or download a user's corrected mesh in read-only mode from the user review list; regular users can only access their own correction files. Task assignments still serve only as to-do lists and do not restrict users from correcting other experiments.

Earlier correction revisions included a standalone fast geometry check: deterministic sampling of 20,000 surface points on both meshes, CD-L2 as the sum of bidirectional mean squared nearest-neighbor distances, F-score threshold at 1% of the GT bounding-box diagonal, and NC as the bidirectional mean absolute cosine of nearest-neighbor face normals. Because its sampling and threshold settings may differ from legacy eval, those values cannot be compared directly. PSNR, LPIPS, and SSIM were not re-rendered and displayed `-` for corrected revisions.

The database adds the `mesh_corrections` table and `user_alignment_reviews.correction_id`; revision files are stored alongside the database under `mesh-corrections/user_<id>/`. Operational backups must preserve both the SQLite database and this directory. Save and ICP jobs share a single background processing slot to avoid exhausting memory when multiple users process large meshes concurrently; other pages remain browsable during processing. Changes to the source Seg, GT, or initial alignment reject stale edits, keep older corrections downloadable, and mark related verdicts for re-review; concurrent saves across tabs are protected against version conflicts.

Added endpoints: `GET`/`POST /api/groups/<groupId>/mesh-corrections`, `POST /api/groups/<groupId>/mesh-corrections/refine`, `GET /api/mesh-correction-jobs/<jobId>`, and `GET /api/mesh-corrections/<id>`, `/model`, `/download`. All inherit account authentication and CSRF validation. Three.js `TransformControls` is pinned to `r170` to match the existing viewer, with its license located at `static/vendor/three-LICENSE.txt`.

Tests: `python3 -m unittest test_evaluation test_download test_alignment_review.AlignmentReviewTests test_user_tasks.UserTaskTests test_mesh_corrections.GeometryTests test_mesh_corrections.CorrectionApiTests -q`; `node --test test_alignment_review.mjs test_mesh_editor_math.mjs`.

## Original Seg Snapshots and Standalone ArchMVS Re-evaluation

Manual edits never overwrite the original Seg in the experiment directory. Every successful correction save now also backs up the exact bytes of the source Seg at save time under `mesh-corrections/original-seg/` next to the database, deduplicated by SHA-256 and preserving original coordinates, format, and file contents; all users share the same content snapshot. "Download Original Seg at Save Time" in the editor reads from this snapshot, so even if an external rerun overwrites the original file, the Seg corresponding to a saved revision can still be recovered. Older revisions saved prior to this feature do not fabricate historical snapshots; if an old source file has already been overwritten, it cannot be restored retroactively. OBJ/GLTF snapshots back up only the mesh file itself, so external material files must be retained separately with the raw data; current Seg PLY files already include vertex colors in the same file.

Saving persists only the mesh and evaluation job, then automatically runs ArchMVS in the background. A "Resubmit Background Evaluation" button is also provided to retry failed jobs or recompute saved revisions. Admin inspection of another user's correction remains read-only. GPU evaluation can continue in the background after closing the editor, does not submit or modify review verdicts, and does not block users from saving new mesh revisions. Results bind to the specific revision that initiated the evaluation; failures preserve prior evaluations and the saved correction.

The new `archmvs_evaluate.py` script computes all six metrics via the original `eval3d.eval_geo.evaluate_geo`, `eval3d.eval_texture.evaluate_texture`, `generate_camera_params`, and `utils.mesh_io.read_mesh`. It reads the container's current `config/eval/default.yaml`, currently configured with F-score threshold 2, 30,000 sampled points, 15 views at 256x256, exact rasterization, and foreground intersection masking. Camera positions replicate the GT-based framing in the original `EvalMesh`. The only intentionally omitted step is re-running automatic alignment: the corrected mesh already uses the manually confirmed GT coordinate frame, so evaluation uses that pose directly. Each result records parameters, random seed, and original source SHA-256; sampled numbers are not expected to match previous randomized runs bit-for-bit.

**The container's original ArchMVS entrypoints, auto-alignment code, and configuration are never modified.** It does not invoke `main.py` or `align_and_evaluate`, nor does it overwrite any experiment `evaluation` directory. The new adapter works inside a private container directory `/tmp/meshscope-correction-evaluations/<job_id>/`, passing the corrected mesh and standalone runner script via Docker stdin while reading GT from its registered original path. After evaluation, JSON metrics and rendered views are saved back into the correction's private `.evaluations/<revision_id>/` directory. "Download Evaluation Metrics & Renders" provides a ZIP archive. Original Seg, GT, corrected meshes, and original evaluations all remain read-only.

The host adapter is `archmvs_adapter.py`; scheduling and permissions are in `correction_evaluations.py`; environment configuration is in `archmvs_evaluation.json`. By default it uses `/home/mvs/miniconda3/envs/eval3d/bin/python` and `/home/mvs/archmvs` inside container `mvs-cui`. The host service user requires existing Docker access permissions. It selects only idle GPUs with sufficient free VRAM without interrupting other jobs; native evaluations run serially per service instance and separately from fast save jobs. The host private job directory is `~/.local/share/meshscope/archmvs-jobs/`, avoiding writing private correction files onto the NTFS `/data2` working directory where Unix private permissions cannot be guaranteed.

The new `mesh_correction_evaluations` table appends evaluation records, while legacy fast checks remain on the original `mesh_corrections` rows. Added endpoints: `POST /api/mesh-corrections/<id>/evaluate`, `GET /api/mesh-corrections/<id>/original-seg`, and `GET /api/mesh-corrections/<id>/evaluations/<evaluationId>/metrics|download`. All routes inherit login authentication and CSRF checks; all saved revisions are shared across authenticated users.

Additional verification: `python3 -m unittest test_correction_evaluations.NativeEvaluationTests -q`. Tests cover original Seg snapshots, download permissions, evaluation persistence, immutability of source data, source file updates, evaluation failures, and saving new revisions while background evaluation is running.

## Continuous Correction and Automatic Background Evaluation

The default workflow is: Edit -> "Save & Next" -> immediately open the next group in the review queue. Saving only waits for Seg cropping, transforms, original Seg snapshotting, and writing the corrected PLY/GLB files, without reading the full GT or running geometric sampling or GPU rendering. The mesh record and background job are committed in the same SQLite transaction; if any step fails, the UI does not advance. Saving alone does not automatically change the review verdict.

The background worker reads GT independently and computes all six metrics with native ArchMVS. A user can submit multiple groups consecutively, and multiple correction revisions can be saved for the same experiment; each is queued independently and results bind strictly to the corresponding revision. Clicking the evaluate button repeatedly for the same revision returns the existing active job. Clicking "Next" after saving does not re-save or re-queue. Jobs continue running after closing the editor, switching pages, or closing the browser.

The queue is persisted in the `mesh_correction_evaluation_jobs` table. `gunicorn.conf.py` adds only a `post_worker_init` hook so the queue recovers automatically after service restarts without changing existing service parameters or ArchMVS code. Jobs are claimed transactionally with a process identifier and lease; abnormally terminated jobs are re-queued, and each run writes to an isolated output directory to prevent leftover processes from previous restarts from mixing results. When no idle GPU with sufficient memory is available, jobs automatically re-queue and retry. Evaluation failures preserve both the corrected mesh and previously completed metrics; you can retry in the editor or continue correcting other items.

Both the editor and the main overlay show queued, running, completed, or failed status for the currently saved revision; pending metrics display `-`. The user's own background job count is shown under the Alignment Review header. Status refreshes in the editor never overwrite an in-progress mesh edit or numeric inputs, and never accept results belonging to a different revision. `GET /api/mesh-evaluation-queue` returns counts across all four states for the current user; the existing job polling endpoint also supports persisted evaluation jobs. Fast geometry metrics on earlier revisions are preserved, while new saves no longer run synchronous fast checks.

Verification: backend tests cover atomic enqueueing, consecutive saves, job deduplication, GPU-busy retries, restart recovery, and permissions; frontend `test_background_evaluation.mjs` verifies that save failures do not advance, saving does not wait for GPU, already-saved items are not resubmitted, and stale poll responses do not overwrite newer revisions.


Manual Correction Display and Disconnected Piece Helper:
- Successfully saved shared corrections appear as "Manual Correction" in the queue, status filters, and admin task progress, and count toward completion even while background evaluation is still running. Historical corrections are recognized automatically without needing to re-save. Review verdicts are still stored separately, and resetting a verdict does not delete the corrected mesh. If the source Seg, GT, or initial alignment parameters update, the group reverts to unchecked and prompts for re-review.
- "Highlight Disconnected Small Pieces" inspects the current Seg in a dedicated Web Worker, keeps the largest connected component, and highlights in yellow all other connected components with no more than 1% of its face count (minimum threshold 1 face). Checking the box only toggles highlighting; cropping, undoing, or redoing re-runs detection. After manual deletion and clicking "Save Shared Correction", the corrected PLY, GLB, and background evaluation use the cleaned mesh.


Auto-Alignment Strength (Standalone Suggestion Module):
- `POST /api/groups/<id>/alignment-suggestions` accepts the current `matrix`, `cuts`, `sourceVersion`, and `strength` (finite number in `0-1`); `GET`/`DELETE /api/alignment-suggestion-jobs/<id>` queries or cancels the job. Jobs are isolated per account, run on a dedicated CPU queue, and do not write correction revisions or review records.
- Strength `0` uses the same sampling, thresholds, iterations, and validity checks as the existing browser point-to-point rigid ICP. Strength `1` invokes `eval3d.meshalign.align_meshes` read-only inside `mvs-cui` using the container's current `config/eval/default.yaml`, starting from the currently cropped and posed Seg.
- Intermediate values continuously adjust pose search bounds, scale range, ICP thresholds, and compute budget. `0.5` limits rotation to 60 deg relative to the current pose, Seg center shift to 50% of the GT diagonal, and relative scale to `0.8-1.2`, gradually relaxing toward the original global method beyond `0.5`. Candidate counts and iteration counts are rounded to integers, and transformation matrices themselves are never linearly blended.
- Results are preview-only and support candidate switching, apply/discard, and undo; saving is disabled while unapplied, closing/canceling ignores late-arriving results, and source file updates reject stale results. Saving still uses the existing background evaluation queue.
- New files: `alignment_suggestions.py` / `alignment_adapter.py` / `alignment_search.py`. Job inputs are stored in private home-directory temp files and container private `/tmp`, and cleaned up on completion. CPU usage is capped at 4 threads with a 900-second per-job limit, and cancellation terminates matching container processes. Service restarts do not resume unapplied suggestions (they can be resubmitted); original ArchMVS files, configs, and entrypoints remain untouched.


Shared Annotations and Post-Annotation Eval:
- `shared_alignment_reviews` uses `group_id` as its unique key so all accounts share the current verdict. Initial migration merges legacy user records and historical records (taking the latest timestamp on overlap) while keeping original tables intact; subsequent saves update both the shared verdict and the original author record for task and provenance tracking. A migration marker ensures old verdicts never overwrite newer ones.
- For each experiment, the latest saved correction across all accounts is selected. Existing model and evaluation files are neither moved nor overwritten; `user_N` directories serve purely as storage locations for existing revisions. Opening the editor normally continues editing the shared latest revision, and saves check `expectedRevision` globally so stale tabs cannot overwrite a newer revision just saved by someone else. Explicit admin history view links remain read-only.
- Both admins and regular users see shared results, review status, and corresponding new metrics by default across Alignment Review, Evaluation, Reconstruction/Post-processing, and Post-processing/GT views, and can uncheck "Show Annotated Results" to view original data. Downloads of saved models, original Seg snapshots, and evaluations are available only to logged-in accounts; unsaved edit and alignment-suggestion jobs remain isolated per account.
- The Eval statistics overview replaces original metrics with the latest valid corrected revision's metrics by default. New revisions whose evaluation has not finished yet do not reuse numbers from older revisions; "Aggregate Annotated Results" toggles back to the original summary. New corrections, new evaluations, shared verdicts, and source file version changes all invalidate the shared statistics cache. Original automatic alignment, evaluation directories, and `metrics.json` remain read-only.
- Task assignments remain per-user to-do lists while completion is tracked from shared results; admins can still inspect each user's assigned tasks and contribution provenance. Background evaluation queue counts are shared site-wide.
