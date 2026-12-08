# Experimental runtime patch deployment (amd64)

This mode distributes only RokBot's patch stage, project code and dependencies. The original execution image is pulled directly from its pinned upstream registry and the original Host archive is downloaded and verified by the existing patch-host.py on the deployment machine. Generated files stay in a local volume; do not publish or redistribute them.

## Test locally

From the repository root, on a Linux amd64 Docker host:

```bash
python3 -m unittest discover -s host/tests -p runtime_prepare_test.py
bash host/release/build-patch-image.sh
```

For a local test without publishing the patch image, create a local Compose override that uses the local image for the prepare service. `build-patch-image.sh` labels the image with a digest of its build inputs, and prepare keys the prepared volume on that label, so a locally rebuilt patch image is a new release even though its reference stays `local`:

```bash
export ROKBOT_PATCH_IMAGE="local/rokbot-patch@local"
export ROKBOT_PATCH_REVISION="$(git rev-parse --short HEAD)"
cat > /tmp/rokbot-patch-local.yaml <<'EOF'
services:
  prepare:
    image: rokbot-patch:local
    pull_policy: never
EOF
docker compose -f host/release/compose.runtime-patch.yaml -f /tmp/rokbot-patch-local.yaml config --quiet
docker compose -f host/release/compose.runtime-patch.yaml -f /tmp/rokbot-patch-local.yaml up -d
docker compose -f host/release/compose.runtime-patch.yaml -f /tmp/rokbot-patch-local.yaml ps -a
docker compose -f host/release/compose.runtime-patch.yaml -f /tmp/rokbot-patch-local.yaml logs prepare host
```

The local reference `local` is not a tag, so prepare cannot read a digest from it: set ROKBOT_PATCH_IMAGE_ID to the image ID (`docker image inspect --format '{{.Id}}' rokbot-patch:local`) when you build the image by other means than `build-patch-image.sh`. For a registry deployment set ROKBOT_PATCH_IMAGE to the published immutable repository digest instead, choose a new ROKBOT_PATCH_REVISION for each release (it labels Host so Compose recreates it), and omit the local override. The workflow can publish only the patch image on version tags if the maintainer sets ROKBOT_PUBLISH_PATCH_IMAGE=1 after reviewing redistribution permissions.

The default admin endpoint is http://127.0.0.1:18080/admin. Read the setup key using the same Compose files with `exec -T host cat /data/setup-key`. Configure the model and test a conversation and execution desktop. Restart the stack and confirm prepare reuses the same volume. Use a fresh Compose project for initial testing and keep production volumes until migration has been verified.

## Upgrade

The prepared volume is one volume per Compose project (`<project>_prepared`) and holds numbered
generations under `app/` with `app` pointing at the live one:

```
<project>_prepared/
  app -> r2                 # symlink, switched atomically by prepare
  r2/                       # the release currently serving
  r1/                       # the previous release, kept for rollback
```

`prepare` decides from the volume itself, not from the volume name:

| volume state | what prepare does |
| --- | --- |
| no generation yet | patches into `r1` and points `app` at it |
| live generation built from the same patch image and archive | reuses it, does not patch again |
| live generation built from another patch image (new digest, new revision, rebuilt local image) or archive | patches into the next generation under the lock, points `app` at it, keeps the previous one |
| Host already created from the new generation | reuses it; restarting the stack does not patch again |

To upgrade, change `ROKBOT_PATCH_IMAGE` (and `ROKBOT_PATCH_REVISION`) and re-run prepare against
the same project and volume. Host is recreated afterwards because the revision is a Host label:

```bash
export ROKBOT_PATCH_IMAGE=ghcr.io/<owner>/rokbot-patch@sha256:<new digest>
export ROKBOT_PATCH_REVISION=vYYYY.MM.DD
docker compose -f host/release/compose.runtime-patch.yaml run --rm -T --no-deps prepare &&
  docker compose -f host/release/compose.runtime-patch.yaml up -d
```

For a local image, include the same local override in both commands. The first command prints
which generation it kept (`kept the previous generation r1 as the rollback copy`) and switches
`app` only after the new generation is complete; if it fails, the running Host is untouched and
`app` still points at the previous generation. Two prepares started at the same time take turns
on a per-volume `fcntl` lock and each stages in its own `.prepare-*` directory, so neither
removes the other's work. A `.prepare-*` directory that is still there is from a killed run and is
removed by the next prepare that holds the lock.

To roll back, re-run prepare for the previous `ROKBOT_PATCH_IMAGE` and `ROKBOT_PATCH_REVISION`:
the previous generation is still on the volume, so prepare reuses it, points `app` back at it and
Host is recreated for the old revision. `down` without `-v` keeps the volume and the data volumes.

Because `app` is a symlink, a Host container that is already running keeps the generation it was
created with: upgrading replaces the directory a bind mount resolves to, it does not change the
files of the running container. Restart Host (the `up -d` above) to serve the new generation.

### macOS with Colima

The topology also runs on an Apple Silicon Mac with Colima in an amd64 (QEMU) Docker VM; the unit
tests above run on macOS as they do on Linux. Whether the runtime user can see `app` through the
read-only bind mount was checked there when the volume was mounted at `/prepared` and Host at the
prepared directory, which the Compose file below does.

This experimental topology has been exercised with the pinned upstream runtime. The official web client and direct Docker socket management remain outside its scope.
