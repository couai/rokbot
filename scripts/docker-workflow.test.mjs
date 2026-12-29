import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_PATH = path.join(REPO_ROOT, '.github/workflows/publish-docker.yml');
const DOCKERFILE_PATH = path.join(REPO_ROOT, 'packages/host/Dockerfile');
const DOCKERIGNORE_PATH = path.join(REPO_ROOT, '.dockerignore');
const COMPOSE_PATH = path.join(REPO_ROOT, 'box/docker-compose.yml');

function parseDockerignore(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((raw) => {
      const negated = raw.startsWith('!');
      const pattern = negated ? raw.slice(1) : raw;
      const escaped = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '__DOUBLE_STAR__')
        .replace(/\*/g, '[^/]*')
        .replace(/__DOUBLE_STAR__/g, '.*');
      return {
        negated,
        regex: new RegExp(`^${escaped}(?:/.*)?$`),
      };
    });
}

function isIgnoredByDockerignore(relPath, rules) {
  let ignored = false;
  for (const rule of rules) {
    if (rule.regex.test(relPath)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

test('publish-docker.yml triggers on main host/web/box paths, v* tags, and workflow_dispatch', () => {
  const yml = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  const requiredPaths = [
    'box/daemon/**',
    'box/docker/**',
    'tailcat/**',
    'packages/host/**',
    'packages/protocol/**',
    'packages/web-ui/**',
    'packages/design-tokens/**',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'tsconfig.base.json',
    '.dockerignore',
    '.github/workflows/publish-docker.yml',
  ];
  for (const p of requiredPaths) {
    assert.ok(yml.includes(`'${p}'`), `Expected on.push.paths to include ${p}`);
  }
  assert.match(yml, /tags:\s*\r?\n\s*-\s*'v\*'/);
  assert.match(yml, /workflow_dispatch:/);
  assert.match(yml, /publish_version_tag:/);
});

test('publish-docker.yml path filters separate Box-only and Host-only changes cleanly', () => {
  const yml = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  const boxReMatch = yml.match(/grep -Eq '([^']+)' <<< "\$CHANGED"; then\r?\n\s*BUILD_BOX="true"/);
  const hostReMatch = yml.match(/grep -Eq '([^']+)' <<< "\$CHANGED"; then\r?\n\s*BUILD_HOST="true"/);
  assert.ok(boxReMatch, 'Expected Box path-filter regex in changes job');
  assert.ok(hostReMatch, 'Expected Host path-filter regex in changes job');

  const boxRe = new RegExp(boxReMatch[1]);
  const hostRe = new RegExp(hostReMatch[1]);

  assert.equal(boxRe.test('box/daemon/cmd/boxd/main.go'), true);
  assert.equal(hostRe.test('box/daemon/cmd/boxd/main.go'), false);

  assert.equal(hostRe.test('packages/host/src/index.ts'), true);
  assert.equal(boxRe.test('packages/host/src/index.ts'), false);

  assert.equal(hostRe.test('packages/web-ui/src/App.tsx'), true);
  assert.equal(boxRe.test('packages/web-ui/src/App.tsx'), false);

  assert.equal(hostRe.test('packages/protocol/src/schemas/index.ts'), true);
  assert.equal(hostRe.test('packages/design-tokens/tokens.json'), true);
  assert.equal(hostRe.test('tailcat/cmd/rokbot-tailcat/main.go'), true);
  assert.equal(hostRe.test('pnpm-lock.yaml'), true);

  assert.equal(boxRe.test('.github/workflows/publish-docker.yml'), true);
  assert.equal(hostRe.test('.github/workflows/publish-docker.yml'), true);

  // Version tags must only be emitted when PUBLISH_VERSION_TAG is true, never unconditionally.
  assert.doesNotMatch(yml, /-t "ghcr\.io\/hongfaqiu\/rokbot-(?:host|box):v\$\{HOST_VER\}"/);
  assert.match(yml, /if \[ "\$\{PUBLISH_VERSION_TAG\}" = "true" \] && \[ -n "\$\{VERSION_TAG\}" \]; then/);
});

test('packages/host/Dockerfile uses Node 24, self-builds missing dist, and aligns with .dockerignore and docker-compose.yml', () => {
  const dockerfile = fs.readFileSync(DOCKERFILE_PATH, 'utf8');
  const dockerignore = fs.readFileSync(DOCKERIGNORE_PATH, 'utf8');
  const compose = fs.readFileSync(COMPOSE_PATH, 'utf8');

  assert.doesNotMatch(dockerfile, /node:22/);
  assert.match(dockerfile, /FROM node:24-bookworm-slim AS build/);
  assert.match(dockerfile, /FROM node:24-bookworm-slim AS runtime/);
  assert.match(dockerfile, /pnpm install --frozen-lockfile --filter @rokbot\/host\.\.\. --filter @rokbot\/web-ui\.\.\./);
  assert.match(dockerfile, /pnpm --filter @rokbot\/protocol build/);
  assert.match(dockerfile, /pnpm --filter @rokbot\/design-tokens build/);
  assert.match(dockerfile, /pnpm --filter @rokbot\/host build/);
  assert.match(dockerfile, /pnpm --filter @rokbot\/web-ui build/);

  assert.match(compose, /context:\s*\.\.\r?\n\s*dockerfile:\s*packages\/host\/Dockerfile/);

  const rules = parseDockerignore(dockerignore);
  const requiredInContext = [
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'tsconfig.base.json',
    'desktop/package.json',
    'packages/cli/package.json',
    'packages/design-tokens/package.json',
    'packages/design-tokens/scripts/build-tokens.mjs',
    'packages/protocol/package.json',
    'packages/host/package.json',
    'packages/host/start-container.mjs',
    'packages/host/dist/cli.standalone.mjs',
    'packages/web-ui/package.json',
    'packages/web-ui/dist/index.html',
    'tailcat/go.mod',
  ];
  for (const rel of requiredInContext) {
    assert.equal(
      isIgnoredByDockerignore(rel, rules),
      false,
      `.dockerignore must NOT exclude ${rel}`,
    );
  }

  const shouldBeIgnored = [
    'node_modules/foo',
    'packages/host/node_modules/ws/index.js',
    'desktop/src/main.ts',
    'desktop/release/app.dmg',
    'android/app/build.gradle.kts',
    'ios/App/Info.plist',
    'box/docker/Dockerfile',
  ];
  for (const rel of shouldBeIgnored) {
    assert.equal(
      isIgnoredByDockerignore(rel, rules),
      true,
      `.dockerignore should exclude ${rel}`,
    );
  }
});
