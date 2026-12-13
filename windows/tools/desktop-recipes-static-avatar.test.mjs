// Static Bot avatars (the "+ New group chat" recipient picker, its chips and footer marks,
// mentions, the chat header) follow the RokBot avatar style like the sidebar does.
//
// The official Bv (AgentAvatar) draws a static avatar without a picture as an <img> of the
// official still mark (X_), bypassing GrokBotMark ($m / XW), the only component the avatar style
// replaces. spec.mjs sends that case through $m (XW in eagerPlatform) unless the style is "official".
//
// The last test runs the real patched Bv taken from the official renderer when
// ROKBOT_DESKTOP_TEST_EAGER_APP points at the original 1.7.0 Windows
// dist/renderer/assets/index.eager-app-BDcuaw5P.js (skipped otherwise).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { gunzipSync } from 'node:zlib';
import { applyByteRecipe } from '../../mac/patchers/desktop/release-recipes.mjs';
import { buildRecipe } from './desktop-recipes/build.mjs';
import { specForTarget, targetMeta } from './desktop-recipes/spec.mjs';

const HOOK = 'function Jg(e){let rokStyledStill=globalThis.__rokUseAvatarStyle?.()!==`official`;Jg.d=1375299093;';
const BRANCH = 'if(P!=null||v&&!b&&!rokStyledStill){';
const eagerApp = target => specForTarget(target).find(entry => entry.path === `dist/renderer/assets/${targetMeta(target).chunks.eagerApp}`);
const eagerPlatform = target => specForTarget(target).find(entry => entry.path === `dist/renderer/assets/${targetMeta(target).chunks.eagerPlatform}`);

for (const target of ['windows', 'mac']) {
  test(`${target}: Jg reads the avatar style unconditionally and keeps the official still only for "official"`, async () => {
    const entry = eagerApp(target);
    const edits = entry.edits.filter(edit => edit.replace?.startsWith('function Jg(') || edit.replace?.startsWith('if(P!=null||v&&!b)'));
    assert.deepEqual(edits.map(edit => edit.text), [HOOK, BRANCH]);
    // PB/FB replacement and avatar-style.js extension now live in eagerPlatform and export __rokUseAvatarStyle.
    const platform = eagerPlatform(target);
    assert.ok(platform.edits.some(edit => edit.replace === 'function PB(e){PB.d=1348371184;'));
    assert.ok(platform.edits.some(edit => edit.append?.includes('function RokUseAvatarStyle()')));

    const meta = targetMeta(target);
    const recipesDir = new URL(`../../${meta.recipesRelativeDir}/`, import.meta.url);
    const manifest = JSON.parse(await readFile(new URL('manifest.json', recipesDir), 'utf8'));
    const file = manifest.files.find(item => item.path === entry.path);
    const recipe = JSON.parse(gunzipSync(await readFile(new URL(file.recipe, recipesDir))).toString('utf8'));
    const added = recipe.ops.filter(op => op[0] === 'add').map(op => Buffer.from(op[1], 'base64').toString('utf8')).join('\n');
    assert.ok(added.includes('let rokStyledStill=globalThis.__rokUseAvatarStyle?.()!==`official`;'), `${target} recipe carries the style hook`);
    assert.ok(added.includes('&&!rokStyledStill'), `${target} recipe carries the static branch guard`);
  });
}

// A stand-in with the official Jg's anchors and branch order (picture or static still,
// live mark by agent, GrokBotMark), patched by the real spec edits.
const STAND_IN = 'function Jg(e){Jg.d=1375299093;let{avatarKey:n,dataUrl:r,shape:s,color:c,isStatic:l,isMorphingShape:f}=e,'
  + 'v=l===void 0||l,b=f!==void 0&&f,P=r!=null&&r.length>0?r:null;'
  + 'if(P!=null||v&&!b){return{type:`img`,src:P??X_(n,{shape:s??re(n),color:c??sa(n)})}}'
  + 'if(!v){return{type:`live`}}'
  + 'return $m({color:c??sa(n),shape:s??re(n),isPaused:!0})}';

function standIn(style) {
  const entry = { path: 'eo.js', edits: eagerApp('windows').edits.filter(edit => edit.replace?.startsWith('function Jg(') || edit.replace?.startsWith('if(P!=null||v&&!b)')) };
  const source = Buffer.from(STAND_IN);
  const patched = buildRecipe(entry, source).target.toString('utf8');
  const context = vm.createContext({
    __rokUseAvatarStyle: () => style,
    X_: (id, look) => `official:${look.shape}:${look.color}`,
    re: () => 'blob', sa: () => 'blue',
    $m: props => ({ type: 'mark', style, ...props }),
  });
  context.globalThis = context;
  vm.runInContext(`${patched};globalThis.Jg=Jg;`, context);
  return context.Jg;
}

test('a static Bot avatar without a picture is drawn in the RokBot style with its own shape and color', () => {
  const Bv = standIn('antenna');
  assert.deepEqual({ ...Bv({ avatarKey: 'b1', shape: 'star', color: 'orange', isStatic: true }) },
    { type: 'mark', style: 'antenna', color: 'orange', shape: 'star', isPaused: true });
  // isStatic defaults to true (Bv, the picker rows): same path.
  assert.equal(Bv({ avatarKey: 'b1', shape: 'heart', color: 'magenta' }).shape, 'heart');
});

test('a Bot without a shape or color falls back to the default look; a custom picture stays a picture', () => {
  const Bv = standIn('chassis');
  assert.deepEqual({ ...Bv({ avatarKey: 'b2' }) }, { type: 'mark', style: 'chassis', color: 'blue', shape: 'blob', isPaused: true });
  assert.deepEqual({ ...Bv({ avatarKey: 'b3', dataUrl: 'data:image/png;base64,AA', shape: 'star' }) },
    { type: 'img', src: 'data:image/png;base64,AA' });
});

test('the "official" style keeps the official still image', () => {
  const Bv = standIn('official');
  assert.deepEqual({ ...Bv({ avatarKey: 'b1', shape: 'star', color: 'orange' }) }, { type: 'img', src: 'official:star:orange' });
  assert.deepEqual({ ...Bv({ avatarKey: 'b2' }) }, { type: 'img', src: 'official:blob:blue' });
});

const realSource = process.env.ROKBOT_DESKTOP_TEST_EAGER_APP;
test('the real patched Bv from the official 1.7.0 renderer', { skip: !realSource && 'set ROKBOT_DESKTOP_TEST_EAGER_APP' }, async () => {
  const meta = targetMeta('windows');
  const recipesDir = new URL(`../../${meta.recipesRelativeDir}/`, import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('manifest.json', recipesDir), 'utf8'));
  const file = manifest.files.find(item => item.path === eagerApp('windows').path);
  const recipe = JSON.parse(gunzipSync(await readFile(new URL(file.recipe, recipesDir))).toString('utf8'));
  const patched = applyByteRecipe(await readFile(realSource), recipe).toString('utf8');
  const from = patched.indexOf('function Jg(e){'), to = patched.indexOf('function Vv(e){', from);
  assert.ok(from >= 0 && to > from);

  const run = (style, props) => {
    const calls = [];
    const jsx = (type, p) => ({ type, props: p });
    const context = vm.createContext({
      $: { c: size => new Array(size) }, Q: { jsx },
      Z: { useContext: () => null, useState: value => [value, () => {}] },
      ei: id => id, jv: () => null, BCe: () => false, Rv: {}, zv: { xs: 16, sm: 22, md: 28, lg: 36, xl: 72 }, fv: 'idle',
      re: () => 'blob', sa: () => 'blue',
      X_: (id, look) => `official:${look.shape}:${look.color}`,
      ov: 'Img', Pv: 'LiveMark', $m: 'GrokBotMark',
      __rokUseAvatarStyle: () => { calls.push(style); return style; },
    });
    context.globalThis = context;
    vm.runInContext(`${patched.slice(from, to)};globalThis.Jg=Jg;`, context);
    return { tree: context.Jg(props), calls };
  };

  const styled = run('pixel', { avatarKey: 'b1', shape: 'star', color: 'orange', isStatic: true, size: 'sm' });
  assert.equal(styled.tree.type, 'GrokBotMark');
  assert.equal(styled.tree.props.shape, 'star');
  assert.equal(styled.tree.props.color, 'orange');
  assert.equal(styled.tree.props.isPaused, true);
  assert.equal(styled.tree.props.sizePx, 22);
  assert.deepEqual(styled.calls, ['pixel']);

  const fallback = run('chassis', { avatarKey: 'b2', isStatic: true });
  assert.equal(fallback.tree.type, 'GrokBotMark');
  assert.equal(fallback.tree.props.shape, 'blob');
  assert.equal(fallback.tree.props.color, 'blue');

  const photo = run('chassis', { avatarKey: 'b3', dataUrl: 'data:image/png;base64,AA', isStatic: true });
  assert.equal(photo.tree.type, 'Img');
  assert.equal(photo.tree.props.src, 'data:image/png;base64,AA');

  const official = run('official', { avatarKey: 'b1', shape: 'star', color: 'orange', isStatic: true });
  assert.equal(official.tree.type, 'Img');
  assert.equal(official.tree.props.src, 'official:star:orange');
  // The hook runs on every path, so switching styles never changes the hook order.
  assert.deepEqual(photo.calls, ['chassis']);
  assert.deepEqual(official.calls, ['official']);
});
