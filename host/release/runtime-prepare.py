#!/usr/bin/env python3
"""Prepare a private, versioned runtime volume from the patch-only image."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
# The repository may contain dots, dashes and underscores, so pin by digest rather than by shape.
DIGEST = re.compile(r'^[^\s@]+@sha256:[0-9a-f]{64}$')




def cache_key(image_ref):
    """Identify the patch image.

    A registry reference carries its own digest. A locally built archive image is built by
    build-patch-image.sh, which records a digest of its build inputs in this label; the
    reference itself does not change when the project code changes (`local` is not a tag).
    """
    explicit = os.environ.get('ROKBOT_PATCH_IMAGE_ID')
    if explicit:
        return explicit
    tag = re.sub(r'@sha256:.+$', '', image_ref)
    if ':' not in tag.rsplit('/', 1)[-1]:
        tag += ':latest'
    try:
        inspect = subprocess.run(['docker', 'image', 'inspect', '--format',
                                  '{{json .Config.Labels}}', tag],
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                 text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        inspect = None
    if inspect is not None and inspect.returncode == 0:
        labels = json.loads(inspect.stdout or '{}') or {}
        inputs = labels.get('dev.rokbot.patch-inputs-sha256')
        if inputs:
            return 'docker:' + inputs
    if DIGEST.match(image_ref):
        return 'image:' + image_ref.split('@', 1)[1]
    raise ValueError('Cannot identify the patch image: pin it by sha256 digest, or set '
                     'ROKBOT_PATCH_IMAGE_ID to the digest of what actually prepared the volume')


def identity_of(spec, image_ref):
    # Only the patch image and the original archive decide the result: patch-host.py and the
    # manifest are part of the patch image, and hashing them here makes a test that rewrites
    # patch-host.py (a failure, then a fix) look like a new build it should not reuse.
    inputs = [image_ref, spec['archive']['sha256'], spec['archive']['version']]
    return {'cacheKey': cache_key(image_ref), 'image': image_ref,
            'inputsSha256': hashlib.sha256('\n'.join(inputs).encode()).hexdigest()}


def prepared_generations(volume):
    """Generations under `app/r<x>`, oldest first, chosen by the numeric suffix."""
    generations = []
    if not volume.is_dir():
        return generations
    for entry in volume.iterdir():
        suffix = entry.name[1:]
        if entry.name[:1] == 'r' and suffix.isdigit() and entry.is_dir() and not entry.is_symlink():
            generations.append((int(suffix), entry))
    return [entry for _, entry in sorted(generations)]


def live_generation(volume, app):
    """The generation `app` points at, which is also the one a rollback returns to.

    A previous prepare switches `app` with an atomic symlink swap, so the link is the record of
    what is serving now; the marker only has to agree that it was written by a complete run.
    """
    try:
        name = os.readlink(app)
    except OSError:
        return None
    candidate = volume / name
    if (not name[:1] == 'r' or not name[1:].isdigit() or not candidate.is_dir()
            or not (candidate / '.prepared.json').is_file()):
        return None
    return candidate


def read_marker(directory):
    try:
        return json.loads((directory / '.prepared.json').read_text())
    except (OSError, ValueError):
        return None


def link(app, name, previous=None):
    """Point `app` at `name` in one rename, and remember the generation being replaced."""
    os.symlink(name, str(app) + '.next')
    os.replace(str(app) + '.next', str(app))
    # `app.previous` is what rollback should return to, which is not always the generation's own
    # `previous`: rolling back to r1 while r3 is live replaces r3 with r1, and the next rollback
    # must then reach r2 rather than r1 again.
    if previous is not None:
        os.symlink(previous, str(app) + '.previous.next')
        os.replace(str(app) + '.previous.next', str(app) + '.previous')


def rollback_target(app, target):
    """The generation to roll back to: the named one, or the one the live release replaced.

    `app.previous` is written by whichever link() last switched `app`, so rolling back twice walks
    back through the history rather than bouncing between the same two generations.
    """
    if target:
        return target
    if os.path.islink(str(app) + '.previous'):
        return os.readlink(str(app) + '.previous')
    try:
        return os.readlink(app)
    except OSError:
        return None


def rollback(volume, app, target, clean, log):
    """Serve an earlier generation of this volume again, optionally dropping the newer ones."""
    name = rollback_target(app, target)
    wanted = volume / name if name else None
    marker = read_marker(wanted) if wanted is not None else None
    if marker is None or not name[:1] == 'r' or not name[1:].isdigit() or not wanted.is_dir():
        raise ValueError('Not a prepared generation: %s' % name)
    live = live_generation(volume, app)
    live_marker = read_marker(live) if live else None
    # The rollback target is normally a different patch image; it must at least patch the same
    # original archive, since a prepared tree is only valid against the archive it was made for.
    if live_marker and marker.get('inputsSha256') != live_marker.get('inputsSha256'):
        raise ValueError('Generation %s was prepared for another original archive' % name)
    if wanted != live:
        link(app, wanted.name, live.name if live else None)
        log('switched app back to %s (rollback from %s)' % (wanted.name, live.name))
    else:
        log('the volume already serves ' + wanted.name)
    if clean:
        kept = {wanted.name}
        if live is not None and live != wanted:
            kept.add(live.name)
        for newer in prepared_generations(volume):
            if newer.name not in kept and int(newer.name[1:]) > int(wanted.name[1:]):
                shutil.rmtree(newer)
                log('removed newer generation ' + newer.name)


def prepare(source, volume, image_ref, archive=None, log=None, target=None, clean=False):
    """Make `volume/app` a complete application for this release, or leave it as it was.

    The cache key identifies the patch image (its digest, or the local build inputs digest);
    the input digest pins the original archive it patches. A cached generation is reused only
    when both match; anything else is prepared into a new generation under the lock.
    """
    # A registry image is pinned by its digest; a locally built one keeps the `@local` reference and
    # names itself through ROKBOT_PATCH_IMAGE_ID (or the build-inputs label, which build-patch-image.sh
    # writes). Anything else is a mutable tag, which prepare refuses to key a volume on. Identifying a
    # `@local` image without either is cache_key()'s job, so its message is the one a local build sees.
    if not (DIGEST.match(image_ref) or image_ref.endswith('@local')):
        raise ValueError('ROKBOT_PATCH_IMAGE must be pinned by sha256 digest '
                         '(a local build uses <name>@local with ROKBOT_PATCH_IMAGE_ID)')
    log = log or (lambda message: print('prepare: ' + message, file=sys.stderr, flush=True))
    spec = json.loads((source / 'recipes/host/manifest.json').read_text())
    identity = identity_of(spec, image_ref)
    volume.mkdir(parents=True, exist_ok=True)
    # The lock is per volume, and staging is a private mkdtemp, so concurrent prepares never
    # touch each other's half-built trees. flock survives exec: patch-host.py inherits it.
    with (volume / '.prepare.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            log('acquired the volume lock')
        except BlockingIOError:
            log('another prepare is running; waiting for the volume lock')
            fcntl.flock(lock, fcntl.LOCK_EX)
            log('acquired the volume lock')
        app = volume / 'app'
        for path in volume.glob('.prepare-*'):
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path)
                log('removed staging directory left by an interrupted prepare: ' + path.name)
        live = live_generation(volume, app)
        if live is not None:
            marker = read_marker(live)
            # Only the live generation decides whether the volume is current. `app.previous` is the
            # rollback target, and a prepare that replaced a differently-built generation leaves it
            # pointing at that older one; reading it here made every prepare after such a switch look
            # stale and rebuild all patches for nothing.
            if marker is None:
                log('the prepared volume has no readable marker; preparing again')
            elif (marker.get('cacheKey') == identity['cacheKey']
                  and marker.get('inputsSha256') == identity['inputsSha256']
                  and (live / 'seed').is_dir()):
                log('the prepared volume is current: ' + live.name)
                return True
            else:
                log('the patch image or its inputs changed; preparing a new generation')
        elif app.exists() or app.is_symlink():
            log('the prepared volume has no generation to fall back on; preparing again')
        else:
            live = None
        stage = Path(tempfile.mkdtemp(prefix='.prepare-', dir=volume))
        started = time.monotonic()
        try:
            generated = stage / 'generated'
            cmd = [sys.executable, str(source / 'release/patch-host.py'), '--output', str(generated)]
            if archive:
                cmd.extend(['--archive', str(archive)])
            subprocess.run(cmd, check=True, pass_fds=(lock.fileno(),))
            tree = stage / 'app'
            shutil.copytree(source, tree, symlinks=True)
            original = tree / 'artifacts' / ('host-' + spec['archive']['version'])
            original.mkdir(parents=True)
            shutil.move(str(generated / 'original'), str(original / 'sand-host'))
            shutil.move(str(generated / 'seed'), str(tree / 'seed'))
            # patch-host.py creates a private output directory; the runtime user
            # must be able to traverse the generated directories after mounting.
            for directory in (original / 'sand-host', tree / 'seed'):
                directory.chmod(0o755)
            (tree / 'web-bundle').mkdir(exist_ok=True)
            previous = live.name if live else None
            # Numbered under the lock from the generations present now, so concurrent runs of
            # different releases land in different directories and the latest switch wins.
            generations = prepared_generations(volume)
            name = 'r%d' % ((int(generations[-1].name[1:]) + 1) if generations else 1)
            # The copied tree is complete; it becomes a generation by getting a name of its own.
            tree.rename(stage / name)
            tree = stage / name
            (tree / '.prepared.json').write_text(json.dumps(dict(
                identity, generation=name, previous=previous,
                preparedAt=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))) + '\n')
            # Atomic across a bind-mounted directory, unlike a read-only mount that sees it.
            os.replace(str(tree), str(volume / name))
            # One generation is a lot of patches; keep the live one and the one before it.
            # They share no files, and the original archive is downloaded again for each.
            for old in prepared_generations(volume)[:-2]:
                shutil.rmtree(old)
                log('removed an old generation to keep two for rollback: ' + old.name)
        finally:
            shutil.rmtree(stage, ignore_errors=True)
        if live is not None:
            log('kept the previous generation ' + live.name + ' as the rollback copy')
        # A directory left by an earlier layout cannot be replaced by a symlink; move it aside.
        if app.is_dir() and not app.is_symlink():
            os.replace(str(app), str(volume / '.app.before-generations'))
            log('moved the previous layout aside to .app.before-generations')
        # The switch creates a new inode rather than replacing the old one, so a bind mount of
        # the previous directory keeps serving it. The Host must be created after this step.
        link(app, name, live.name if live else None)
        log('switched app to ' + name + ' in %.1fs' % (time.monotonic() - started))
        return False


def switch(volume, generation=None, clean=False, log=None):
    """Roll back to a generation on the volume, under the same lock prepare uses."""
    log = log or (lambda message: print('prepare: ' + message, file=sys.stderr, flush=True))
    with (volume / '.prepare.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        rollback(volume, volume / 'app', generation, clean, log)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--volume', type=Path, default=Path('/prepared'))
    parser.add_argument('--archive', type=Path)
    parser.add_argument('--generation', help='Switch to this generation instead of the patch image')
    parser.add_argument('--clean', action='store_true', help='With --generation, delete newer generations')
    args = parser.parse_args()
    if args.generation or args.clean:
        switch(args.volume, args.generation, args.clean)
    else:
        prepare(ROOT, args.volume, os.environ['ROKBOT_PATCH_IMAGE'], args.archive)


if __name__ == '__main__':
    main()
