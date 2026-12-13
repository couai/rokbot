// Changes to the official Windows, macOS, and Linux Grok Bot 1.11.1 app.asar, built into
// windows/patchers/desktop/recipes, mac/patchers/desktop/recipes, and
// linux/patchers/desktop/{x64,arm64}/recipes by build.mjs.
// Each anchor must occur exactly once in its source; a different official build is
// refused instead of being half patched. Code that the recipes append lives in
// extensions/ (it is the source, not dead code).
//
// Edits: { prepend | append | replaceAll: text }, { insertBefore | insertAfter: anchor, text },
// { replace: anchor, text }, { cutFrom: anchor, text } (drops the rest of the file),
// { removeThrough: [startAnchor, endAnchor], text }.
import { readFileSync } from 'node:fs';

const extension = name => readFileSync(new URL(`./extensions/${name}`, import.meta.url), 'utf8');
// The session list grouping shared with the Web client and the Android build (a plain script: the
// extension reads RokBotListGroups from the same module scope).
const listGroupsSource = readFileSync(new URL('../../../mac/clients/desktop/list-groups.cjs', import.meta.url), 'utf8');
// The admin page's count formatter and usage charts, shipped to the settings (Usage section).
const publicFile = name => readFileSync(new URL(`../../../host/server/public/${name}`, import.meta.url), 'utf8');
const usageFormat = () => publicFile('usage-format.js');
// rok-usage-charts.js: usage-charts.js importing the renderer's copy of the formatter, with
// usage-charts.css as a string (the admin page links it; the settings add it in a <style>).
export function usageCharts() {
  const source = publicFile('usage-charts.js'), from = "from './usage-format.js';";
  if (source.split(from).length !== 2) throw new Error('usage-charts.js must import usage-format.js once');
  return source.replace(from, "from './rok-usage-format.js';") + `\nexport const ROK_USAGE_CHART_CSS = ${JSON.stringify(publicFile('usage-charts.css'))};\n`;
}
// rok-usage-dashboard.js: usage-dashboard.js importing the renderer's copies of both, with
// usage-dashboard.css as a string.
export function usageDashboard() {
  let source = publicFile('usage-dashboard.js');
  for (const [from, to] of [["from './usage-format.js';", "from './rok-usage-format.js';"], ["from './usage-charts.js';", "from './rok-usage-charts.js';"]]) {
    if (source.split(from).length !== 2) throw new Error(`usage-dashboard.js must import ${from} once`);
    source = source.replace(from, to);
  }
  return source + `\nexport const ROK_USAGE_DASHBOARD_CSS = ${JSON.stringify(publicFile('usage-dashboard.css'))};\n`;
}
const USAGE_FORMAT = "import { formatCount as rokFormatCount, formatExactCount as rokFormatExactCount, withRequestUnit as rokWithRequestUnit } from './rok-usage-format.js';\n"
  + "import { usageView as rokUsageView, attachUsageTooltip as rokAttachUsageTooltip, ROK_USAGE_CHART_CSS } from './rok-usage-charts.js';\n"
  + "import { mountUsageDashboard as rokMountUsageDashboard, ROK_USAGE_DASHBOARD_CSS } from './rok-usage-dashboard.js';\n";
const asset = name => `dist/renderer/assets/${name}`;
const edit = (name, edits) => ({ path: asset(name), source: asset(name), edits });
const I18N = "import { grokText } from './grok-local-i18n.js';\n";

export const TARGETS = Object.freeze({
  windows: Object.freeze({
    target: 'windows',
    version: '1.11.1',
    architecture: 'x64',
    label: 'Windows x64',
    recipesRelativeDir: 'windows/patchers/desktop/recipes',
    cacheRelativeDir: 'windows/.cache',
    archive: Object.freeze({
      url: 'https://downloads.cursor.com/grokbot/stable/win32-x64/1.11.1/Grok_Bot_1.11.1_Setup.exe',
      bytes: 130859272,
      sha256: 'f828e9046dfb9bc29e52d33644f4fd6925d104567a8373722fe3046e3dc4675e',
    }),
    payload: Object.freeze({
      name: 'app-64.7z',
      bytes: 129934254,
      sha256: '3cdfe392d39920598b32ea69cf7f489fa833241fc641845c56bdf4543b7e7795',
    }),
    asarSha256: '8d035deba58475aa7f53840948f7d42457ea474998819197059b64b9bf938731',
    asarHeaderSha256: '4c892f52db649fab1e20b3b84c25b6bfa0745a0cd2af12f0342637a0a425bc45',
    chunks: Object.freeze({
      sentrySdk: 'chunk-sentry-sdk-CPuTbzUG.js',
      eagerCommon: 'index.eager-common-DZW8WKOm.js',
      eagerPlatform: 'index.eager-platform-CgGM5ypA.js',
      connectedApps: 'chunk-view-BPtFNVSb.js',
      connectedAppsEmpty: 'chunk-view-D6OIV-G5.js',
      library: 'chunk-bot-store-files-library-D1yYe6-Y.js',
      generalPane: 'chunk-general-pane-Q16uu6SR.js',
      accountSection: 'chunk-account-section-BLnucdLW.js',
      referencePhotos: 'chunk-reference-photos-section-CKGqkAnN.js',
      settingsRow: 'chunk-settings-row-CQNHiwkL.js',
      computerView: 'chunk-view-BnG-DHEJ.js',
      marketplaceModel: 'chunk-marketplace-browse-model-BgQyuzlq.js',
      pluginDetail: 'chunk-plugin-detail-view-wGa769SJ.js',
      eagerApp: 'index.eager-app-C0Zy4N4H.js',
    }),
  }),
  mac: Object.freeze({
    target: 'mac',
    version: '1.11.1',
    bundleId: 'com.anysphere.sand',
    architecture: 'arm64',
    label: 'macOS arm64',
    recipesRelativeDir: 'mac/patchers/desktop/recipes',
    cacheRelativeDir: 'mac/.cache',
    archive: Object.freeze({
      url: 'https://downloads.cursor.com/grokbot/stable/darwin-arm64/1.11.1/Grok_Bot_1.11.1.dmg',
      bytes: 165453578,
      sha256: 'b9f6587275f23a8626d1e55325296aaf1012a72fbaec06e96c36b97e321c8779',
    }),
    asarSha256: 'e586af806d749e131851832ea76639124a7a3e2445aaf7c25507cfbe62c53a14',
    asarHeaderSha256: '018b597635312630d34589c5fd7e3e739817611a5870b29cfe7356468b934d25',
    frameworkSha256: '00bf30058195930313876a5ef1840fd0ce4741df16b559eda0413ca6d066ec48',
    chunks: Object.freeze({
      sentrySdk: 'chunk-sentry-sdk-C4NGxGf0.js',
      eagerCommon: 'index.eager-common-DZW8WKOm.js',
      eagerPlatform: 'index.eager-platform-CL6xatcQ.js',
      connectedApps: 'chunk-view-DnhlEz7m.js',
      connectedAppsEmpty: 'chunk-view-BK8be5mZ.js',
      library: 'chunk-bot-store-files-library-fE7FqHqf.js',
      generalPane: 'chunk-general-pane-CrTO1oVM.js',
      accountSection: 'chunk-account-section-CkERqkse.js',
      referencePhotos: 'chunk-reference-photos-section-CWOFPRoE.js',
      settingsRow: 'chunk-settings-row-bTXpsrGj.js',
      computerView: 'chunk-view-BDsCUzfX.js',
      marketplaceModel: 'chunk-marketplace-browse-model-BmaMn4p0.js',
      pluginDetail: 'chunk-plugin-detail-view-DvlQaFlr.js',
      eagerApp: 'index.eager-app-CUWpadg2.js',
    }),
  }),
  'linux-x64': Object.freeze({
    target: 'linux-x64',
    version: '1.11.1',
    architecture: 'x64',
    debArchitecture: 'amd64',
    label: 'Linux x64',
    recipesRelativeDir: 'linux/patchers/desktop/x64/recipes',
    cacheRelativeDir: 'linux/.cache',
    archive: Object.freeze({
      url: 'https://downloads.cursor.com/grokbot/stable/67ecf8bbbfe86f0920c3e9f52850c082312efed2/linux/x64/grok-bot_1.11.1_amd64.deb',
      bytes: 120727012,
      sha256: '006c9de2975afadd68fefec6a7a108a9304c50566786d327526f60639c8aaf83',
    }),
    asarSha256: '3bdba267e4fe2c19531f0b6901a133d4efd3e1d3006382565818832811397c3b',
    asarHeaderSha256: '650215648f65a9f845241d1a9f5635811ffdd4e4f9b1d50eec5b48f6eb5dec20',
    chunks: Object.freeze({
      sentrySdk: 'chunk-sentry-sdk-C4NGxGf0.js',
      eagerCommon: 'index.eager-common-DZW8WKOm.js',
      eagerPlatform: 'index.eager-platform-CL6xatcQ.js',
      connectedApps: 'chunk-view-j9UrORmp.js',
      connectedAppsEmpty: 'chunk-view-D2aYSxfz.js',
      library: 'chunk-bot-store-files-library-B244JTay.js',
      generalPane: 'chunk-general-pane-DXqsk4ek.js',
      accountSection: 'chunk-account-section-CFq30wMn.js',
      referencePhotos: 'chunk-reference-photos-section-LWToTVWd.js',
      settingsRow: 'chunk-settings-row-CCWwbz_I.js',
      computerView: 'chunk-view-ju-_zPBN.js',
      marketplaceModel: 'chunk-marketplace-browse-model-CMizCKJn.js',
      pluginDetail: 'chunk-plugin-detail-view-1tXfPZJY.js',
      eagerApp: 'index.eager-app-T92gaXz1.js',
    }),
  }),
  'linux-arm64': Object.freeze({
    target: 'linux-arm64',
    version: '1.11.1',
    architecture: 'arm64',
    debArchitecture: 'arm64',
    label: 'Linux arm64',
    recipesRelativeDir: 'linux/patchers/desktop/arm64/recipes',
    cacheRelativeDir: 'linux/.cache',
    archive: Object.freeze({
      url: 'https://downloads.cursor.com/grokbot/stable/67ecf8bbbfe86f0920c3e9f52850c082312efed2/linux/arm64/grok-bot_1.11.1_arm64.deb',
      bytes: 116757348,
      sha256: '12a474242bb3ff56cec3846a98f41d7c803e02b7d363cfc53fd204a224a133e1',
    }),
    asarSha256: '793789d97e1afe42ef6567605f5050d0e695e6e5cb15fec32c41f296ab14e047',
    asarHeaderSha256: '3cbd0d488b217a37e685844eb074439430939776a22e64c65245f0565e0aa5d2',
    chunks: Object.freeze({
      sentrySdk: 'chunk-sentry-sdk-C4NGxGf0.js',
      eagerCommon: 'index.eager-common-DZW8WKOm.js',
      eagerPlatform: 'index.eager-platform-CL6xatcQ.js',
      connectedApps: 'chunk-view-B3Tbjlde.js',
      connectedAppsEmpty: 'chunk-view-BdblmqHr.js',
      library: 'chunk-bot-store-files-library-Bsw9E0JQ.js',
      generalPane: 'chunk-general-pane-Bnjh67um.js',
      accountSection: 'chunk-account-section-Dl6c3FDx.js',
      referencePhotos: 'chunk-reference-photos-section-RVj4av9H.js',
      settingsRow: 'chunk-settings-row-X9XRDpam.js',
      computerView: 'chunk-view-B9FlU65A.js',
      marketplaceModel: 'chunk-marketplace-browse-model-BzskVJEe.js',
      pluginDetail: 'chunk-plugin-detail-view-BVKKihqK.js',
      eagerApp: 'index.eager-app-By5Y1Pql.js',
    }),
  }),
});

export function targetMeta(target = 'windows') {
  const meta = TARGETS[target];
  if (!meta) throw new Error(`Unsupported recipe target: ${target}`);
  return meta;
}

// The local-exec daemon of each official build this repository patches: 1.11.1 (spec targets)
// and the retained 1.7.0, 1.3.0, 1.2.3, and 0.71.2 recipes (build-retained-local-exec.mjs). `tail`
// is the daemon's own start-up, replaced by the extension and the exports the local client uses.
//
// The official path resolver (1.11.1 a5, 1.7.0 TS, 1.3.0 j4, 1.2.3 f4, 0.71.2 X8) refuses every path
// outside the local-exec workspace ("Path is outside the allowed local-exec root and was refused").
// Read, ls and download (CopyToBox) use rokbotLocalReadPath instead: anywhere on the computer except
// a fixed deny list of credential stores (extensions/local-exec-transfer.js). Upload
// (CopyFromBox) keeps the original resolver, with a refusal that names the workspace. Shell is
// not affected: it only resolves a working directory. Every call site runs after
// isLocalUseBlocked (approval or auto-review).
const readSide = (resolver, anchors) => anchors.map(anchor => [anchor, anchor.replace(`await ${resolver}(`, 'await rokbotLocalReadPath(')]);
const refusals = (error, requested, root) => [
  [`throw new ${error}(\`Path is outside the allowed local-exec root and was refused: \${${requested}}\`)`, `throw new ${error}(rokbotLocalWriteRefusal(${requested},${root}))`],
  [`throw new ${error}(\`Path resolves through a symlink to outside the allowed local-exec root and was refused: \${${requested}}\`)`, `throw new ${error}(rokbotLocalWriteRefusal(${requested},${root},!0))`],
];
export const LOCAL_EXEC_DAEMON = Object.freeze({
  '1.11.1': Object.freeze({
    reads: readSide('a5', ['let g=await a5({root:r,path:h.path});h.path=g;', '(h.path=await a5({root:r,path:h.path}),await d.execute(p,h))',
      'async download(e,t){let n=await a5({root:this.root,path:t})']),
    refusals: refusals('cb', 't', 'e'),
    tail: ['sCr().catch(r=>{let e=r instanceof Error?r:new Error(String(r));process.stderr.write(`[sand-local-exec-daemon] fatal:',
      'finally(()=>process.exit(1))});'],
    exports: 'module.exports={Provider:rokbotEnhanceLocalExecProvider(Xb),ComputerUse:Eb,findComputerHelper:Vu,decideLocalUse:Ase,isLocalUseBlocked:oNe,retireApproval:rNe,parseApproval:ITt};',
  }),
  '1.7.0': Object.freeze({
    reads: readSide('TS', ['let g=await TS({root:r,path:h.path});h.path=g;', '(h.path=await TS({root:r,path:h.path}),await d.execute(p,h))',
      'async download(e,t){let n=await TS({root:this.root,path:t})']),
    refusals: refusals('lA', 't', 'e'),
    tail: ['Xrr().catch(r=>{let e=r instanceof Error?r:new Error(String(r));process.stderr.write(`[sand-local-exec-daemon] fatal:',
      'finally(()=>process.exit(1))});'],
    exports: 'module.exports={Provider:rokbotEnhanceLocalExecProvider(TA),ComputerUse:AA,findComputerHelper:Hc,decideLocalUse:IX,isLocalUseBlocked:ixe,retireApproval:sxe,parseApproval:Jmt};',
  }),
  '1.3.0': Object.freeze({
    reads: readSide('j4', ['let g=await j4({root:r,path:h.path});h.path=g;', '(h.path=await j4({root:r,path:h.path}),await d.execute(p,h))',
      'async download(e,t){let n=await j4({root:this.root,path:t})']),
    refusals: refusals('Bx', 't', 'e'),
    tail: ['pZt().catch(r=>{let e=r instanceof Error?r:new Error(String(r));process.stderr.write(`[sand-local-exec-daemon] fatal:',
      'finally(()=>process.exit(1))});'],
    exports: 'module.exports={Provider:rokbotEnhanceLocalExecProvider(Xx),ComputerUse:Zx,findComputerHelper:QUe,decideLocalUse:jK,isLocalUseBlocked:gEe,retireApproval:mEe,parseApproval:Uft};',
  }),
  '1.2.3': Object.freeze({
    reads: readSide('f4', ['let g=await f4({root:r,path:h.path});h.path=g;', '(h.path=await f4({root:r,path:h.path}),await d.execute(p,h))',
      'async download(e,t){let n=await f4({root:this.root,path:t})']),
    refusals: refusals('Mw', 't', 'e'),
    tail: ['$Ht().catch(r=>{let e=r instanceof Error?r:new Error(String(r));process.stderr.write(`[sand-local-exec-daemon] fatal:',
      'finally(()=>process.exit(1))});'],
    exports: 'module.exports={Provider:rokbotEnhanceLocalExecProvider(Xw),ComputerUse:Zw,findComputerHelper:tDe,decideLocalUse:jW,isLocalUseBlocked:p9e,retireApproval:d9e,parseApproval:Rct};',
  }),
  '0.71.2': Object.freeze({
    reads: readSide('X8', ['let h=await X8({root:t,path:m.path}),g=await ihe(h);', '(await X8({root:t,path:m.path}),await d.execute(p,m))',
      'async download(e,r){let n=await X8({root:this.root,path:r})']),
    refusals: refusals('eN', 'r', 'e'),
    tail: ['n7r().catch(t=>{let e=t instanceof Error?t:new Error(String(t));process.stderr.write(`[sand-local-exec-daemon] fatal:',
      'finally(()=>process.exit(1))})'],
    exports: 'module.exports={Provider:rokbotEnhanceLocalExecProvider(oN),ComputerUse:sN,findComputerHelper:p6,decideLocalUse:qQ,isLocalUseBlocked:yTe,retireApproval:_Te,parseApproval:Ybt}',
  }),
});

export function localExecDaemonEntry(version) {
  const daemon = LOCAL_EXEC_DAEMON[version];
  if (!daemon) throw new Error(`No local-exec daemon anchors for ${version}`);
  return {
    path: 'dist/local-exec-daemon/main.cjs', source: 'dist/local-exec-daemon/main.cjs',
    edits: [
      ...[...daemon.reads, ...daemon.refusals].map(([anchor, text]) => ({ replace: anchor, text })),
      { removeThrough: daemon.tail, text: `${extension('local-exec-transfer.js')}\n${daemon.exports}` },
    ],
  };
}

export function specForTarget(target = 'windows') {
  const { chunks } = targetMeta(target);
  const relyingParty = target === 'mac' ? 'y6' : 'yY';
  const coordinatorEntry = {
    path: 'dist/node-agent-coordinator/local-browser.cjs', source: 'dist/node-agent-coordinator/main.cjs',
    edits: [
      { cutFrom: 'Cje().catch(r=>{process.stderr.write(`node-agent-coordinator: composition failure:',
        text: `\nmodule.exports={passkeyProvider:i_e,signer:OQ,findSigner:PQ,relyingParty:${relyingParty},interval:Ci,reconnect:Ije,deadline:dt,watchdog:Lo,delivery:sr,expiry:Xa};\n` },
    ],
  };

  return [
    // The local client (mac/clients/desktop) reuses a few original main-process modules. Each
    // copy stops before the original entry point runs and exports what the client needs.
    {
      path: 'dist/electron-main/local-browser.cjs', source: 'dist/electron-main/main-app.cjs',
      edits: [
        { prepend: 'require("./local-shared.cjs");\n' },
        { cutFrom: 'var cnn=A(Otn()),Me=(0,ann.readMainCoreHandoff)();',
          text: '\nmodule.exports={requestPasskey:imt,requestPin:amt,updatePasskey:A6n,finishPasskey:k6n};\n' },
      ],
    },
    {
      path: 'dist/electron-main/local-shared.cjs', source: 'dist/electron-main/main-core.cjs',
      edits: [
        { cutFrom: 'AZ({killSwitch:process.env.CURSOR_DISABLE_HALF_OPEN_ASYNC_ITERATOR_FIX});var c3=NIe(),Q1e=IZ({scope:"sand-desktop"});',
          text: '\nmodule.exports={activateLocale:Np};\n' },
      ],
    },
    localExecDaemonEntry(targetMeta(target).version),
    coordinatorEntry,

    { path: asset('grok-local-i18n.js'), source: null, edits: [{ append: extension('grok-local-i18n.js') }] },
    { path: asset('rok-usage-format.js'), source: null, edits: [{ append: usageFormat() }] },
    { path: asset('rok-usage-charts.js'), source: null, edits: [{ append: usageCharts() }] },
    { path: asset('rok-usage-dashboard.js'), source: null, edits: [{ append: usageDashboard() }] },

    // No crash reports leave the local client; realtime voice calls go to the Host relay
    // (host/server/voice-session.mjs) and play through a native-rate AudioContext.
    edit(chunks.sentrySdk, [
      { replaceAll: 'const noop=()=>{};export function initSandSentrySdk(){return{captureException:noop,captureMessage:noop,setTag:noop,withScope:noop}}' },
    ]),
    edit(chunks.eagerCommon, [
      { insertBefore: 'if(!xE(e[0]))return;let t=gE();t.length===0&&yE({kind:`exception`,args:e})', text: 'return;' },
      { insertBefore: 'let t=gE();t.length===0&&yE({kind:`message`,args:e})', text: 'return;' },
      { replace: 've=async(t,n)=>{t.runBy!==`xai`&&await e.source.setVoiceCallPresence({id:t.agentId,callId:t.callId,isOnTheLine:n,acceptsOverheard:t.acceptsOverheard})}',
        text: 've=async(t,n)=>Promise.resolve()' },
      { insertAfter: 'Pe=async(t,n,r,i,a)=>{if(!V.canHangUp(t.phase))return;', text: 'n===`hung-up`&&t.session?.localVoiceEndCall?.();' },
      { replace: 'w=e=>!e.didConnect||e.runBy===`xai`?null:(e.journalLine??=', text: 'w=e=>!0?null:(e.journalLine??=' },
      { insertBefore: 'let n=y();if(n===null||n.phase===`ending`||n.runBy===`xai`||n.agentId!==t.agentId||n.callId!==t.callId', text: 'return;' },
      { insertBefore: 'let i=y();if(i===null||!V.isCallerOnTheLine(i.phase)||i.runBy===`xai`||i.agentId!==t||n!==i.thread.sessionId)return;Ie(i,r);', text: 'return;' },
      // Turning realtime voice off in Settings ends the current call.
      { insertAfter: 'Be=e.transcript.observeEntriesFeed({onAppended:Re,onBaseline:ze,onFetched:({agentId:e,sessionId:t,read:n})=>ze({agentId:e,sessionId:t,entries:n})})',
        text: ',grokVoicePreferenceRelease=window.localBot.onVoicePreferenceChanged(enabled=>{enabled||void de()})' },
      { replace: 'dispose(){Be();', text: 'dispose(){grokVoicePreferenceRelease(),Be();' },
      // The local client mints a short-lived ticket for this Host; only that address is dialable.
      { replace: 'let i=await t.ports.mintVoiceCallCredential(e);',
        text: 'let i=await window.localBot.mintVoiceCredential(this.dial.agentId);grokVoiceEndpoint=i.ok?i.credential.websocketUrl:null;' },
      { replace: 'function P9(e,t){return{session:async n=>e.voiceCallHarnessSession({dial:t,args:{...n,agentId:mC(n.agentId)}}),callTool:async n=>e.voiceCallHarnessTool({dial:t,invocation:{...n,agentId:mC(n.agentId)}})}}',
        text: 'function P9(e,t){return{session:async()=>({instructions:``,tools:[],hasOverheard:!1,greeting:{direction:``,withLandedWork:``}}),callTool:async()=>{throw Error(`Voice tools are managed by the Host`)}}}' },
      { replace: ',n7=class e{static DIALABLE_ORIGIN=`wss://api.x.ai/`;static isDialableURL(t){return t.startsWith(e.DIALABLE_ORIGIN)}',
        text: ';let grokVoiceEndpoint=null;var n7=class e{static isDialableURL(t){return typeof t==`string`&&t===grokVoiceEndpoint}' },
      // Play speech directly to native hardware-rate AudioContext.destination (Chromium wide AEC
      // handles echo cancellation without a 24 kHz MediaStreamAudioDestination -> AudioElement hop),
      // and notify the Host on playback.done & session.close.
      { replace: 'let s=r.createMediaStreamDestination(),c=new e(r,a,o,s,t);return c.hold(n,i),',
        text: 'let p=new AudioContext,s=p.createMediaStreamDestination(),c=new e(r,a,o,s,t);return c.playContext=p,c.hold(n,i),' },
      { replace: 'schedule(e,t){if(e.length===0)return null;let n=this.context.createBuffer(1,e.length,d9);n.copyToChannel(e,0);let r=this.context.createBufferSource();r.buffer=n,r.connect(this.context.destination),r.connect(this.speakerTap);let i=Math.max(this.context.currentTime,this.playbackCursor);return r.start(i),this.scheduledSpeech.add(r),this.playbackCursor=i+n.duration,t!==void 0&&t.itemId!==null&&this.items.schedule(r,{itemId:t.itemId,startsAt:i,endsAt:this.playbackCursor}),r.onended=()=>{this.scheduledSpeech.delete(r),this.items.rendered(r),t?.onRendered?.(),this.scheduledSpeech.size>0||(this.speakingSpans.clear(),this.speechEnded())},{startsAt:i,endsAt:this.playbackCursor}}',
        text: 'schedule(e,t){if(e.length===0)return null;let p=this.playContext??this.context;p.state===`suspended`&&void p.resume().catch(()=>{});let n=p.createBuffer(1,e.length,d9);n.copyToChannel(e,0);let r=p.createBufferSource();r.buffer=n,r.connect(p.destination),r.connect(this.speakerTap);let c=p.currentTime,i=this.playbackCursor>c?this.playbackCursor:c+.05;return r.start(i),this.scheduledSpeech.add(r),this.playbackCursor=i+n.duration,t!==void 0&&t.itemId!==null&&this.items.schedule(r,{itemId:t.itemId,startsAt:i,endsAt:this.playbackCursor}),r.onended=()=>{r.disconnect(),this.scheduledSpeech.delete(r),this.items.rendered(r),t?.onRendered?.(),this.scheduledSpeech.size>0||(this.speakingSpans.clear(),this.speechEnded())},{startsAt:i,endsAt:this.playbackCursor}}' },
      { replace: 'unheardSpeech(){let e=this.context.currentTime,t=[];',
        text: 'unheardSpeech(){let e=(this.playContext??this.context).currentTime,t=[];' },
      { replace: 'this.captureSink.disconnect(),this.speakerTap.disconnect(),',
        text: 'this.captureSink.disconnect(),this.speakerTap.disconnect(),this.playContext?.close(),' },
      { replace: 'responseHeard=[];socket;router;responses;', text: 'responseHeard=[];localVoiceHeard=new Set;localVoiceGeneration=0;socket;router;responses;' },
      { replace: 'onCallerInterrupted:()=>{this.cancelUserFirstOpen(),', text: 'onCallerInterrupted:()=>{this.localVoiceGeneration++,this.localVoiceHeard.clear(),this.cancelUserFirstOpen(),' },
      { replace: 'onAssistantResponseEnded:e=>{this.openResponseId=void 0,this.sendTruncations(',
        text: 'onAssistantResponseEnded:e=>{this.openResponseId=void 0,e||void this.localVoicePlaybackDone(),this.sendTruncations(' },
      { replace: 't.speak(e,this.responses.speaksForNudgeId,n),this.args.handlers.onAudioReceived?.()',
        text: 't.speak(e,this.responses.speaksForNudgeId,n),e.itemId!==null&&this.localVoiceHeard.add(e.itemId),this.args.handlers.onAudioReceived?.()' },
      { insertAfter: 'thisResponseHasBeenHeard(){for(let e of this.responseHeard.splice(0))e()}',
        text: 'async localVoicePlaybackDone(){let items=[...this.localVoiceHeard],generation=this.localVoiceGeneration,audio=this.audio;if(audio===null||items.length===0)return;try{await audio.whenScheduledSpeechEnds()}catch{return}if(this.phase.kind!==`live`||generation!==this.localVoiceGeneration||this.router.callerIsSpeaking||this.socketSilentlyDiscardsFrames())return;for(let item_id of items)this.socket.send(JSON.stringify({type:`response.playback.done`,item_id}));this.localVoiceHeard.clear()}localVoiceEndCall(){this.socketSilentlyDiscardsFrames()||this.socket.send(JSON.stringify({type:`session.close`}))}' },
      { replace: 't.kind===`event`&&(t.event.type===`response.created`&&(this.openResponseId=t.event.responseId),this.router.route(t.event),',
        text: 't.kind===`event`&&((t.event.type===`response.created`||t.event.type===`response.cancelled`)&&(this.localVoiceGeneration++,this.localVoiceHeard.clear()),t.event.type===`response.created`&&(this.openResponseId=t.event.responseId),this.router.route(t.event),' },
      { replace: 'openAfterUserFirstGrace(){let e=this.pendingConnectGreeting;e!==null&&(this.pendingConnectGreeting=null,this.responses.greet({...e,instructions:e.instructions===null?null:bg.greetingIn({direction:e.instructions,spokenLanguage:this.greetingLanguage})}))}',
        text: 'openAfterUserFirstGrace(){this.cancelUserFirstOpen()}' },
      { replace: 'resumption:{enabled:!0}', text: 'resumption:{enabled:!1}' },
    ]),
    edit(chunks.eagerPlatform, [
      // No Sentry boot loader.
      { insertAfter: 'function YAt(e,t,n=JAt){', text: 'return{load:async()=>{},setTag:()=>{}};' },
      // Multi-select batch image download hooks (store registered by eagerApp's batch-image-download.js).
      { replace: 'resolveMedia:(n,r)=>e.desktop.resolveAttachmentMedia(t(n),r)',
        text: 'resolveMedia:(n,r)=>(globalThis.__rokTrackResolvedMedia??((_,p)=>p))(t(n),e.desktop.resolveAttachmentMedia(t(n),r))' },
      { replace: 'await e.desktop.setViewingAgent({agentId:r,',
        text: 'globalThis.__rokSetActiveAgentId?.(r),await e.desktop.setViewingAgent({agentId:r,' },
      // Generated list-arrangement groups are synthetic sidebar sections.
      { replace: 'isSynthetic:e.id===JE,', text: 'isSynthetic:e.id===JE||String(e.id||``).startsWith(`rokbot:`),' },
      // Bot library limits: 20 MiB per file, 100 files and 100 MiB per Bot.
      { replace: 'var aMn=26214400,oMn=1073741824;', text: 'var aMn=20971520,oMn=104857600;' },
      { replace: 'e.sizeBytes>26214400?{kind:`too-large`}:t.fileCount>=200?{kind:`too-many-files`}:t.totalBytes+e.sizeBytes>1073741824?',
        text: 'e.sizeBytes>20971520?{kind:`too-large`}:t.fileCount>=100?{kind:`too-many-files`}:t.totalBytes+e.sizeBytes>104857600?' },
      // Bot avatar style: RokBot dynamic styles by default, with user-selectable style including official.
      { replace: 'function PB(e){PB.d=1348371184;',
        text: 'function PB(e){return RokUseAvatarStyle()===`official`?(0,Y.jsx)(PB_orig,e):(0,Y.jsx)(RokGrokBotMark,e)}function PB_orig(e){PB_orig.d=1348371184;' },
      { replace: 'function FB(e){FB.d=210169673;',
        text: 'function FB(e){return RokUseAvatarStyle()===`official`?(0,Y.jsx)(FB_orig,e):(0,Y.jsx)(RokGrokBotMarkMirror,e)}function FB_orig(e){FB_orig.d=210169673;' },
      // Canonical RokBot settings deep-link anchors & usage tab remapping.
      { replace: '[`usage`,`usage`],', text: '[`usage`,`general`],' },
      { replace: '[`usage-and-billing`,`usage`],', text: '[`usage-and-billing`,`general`],' },
      { replace: '...Dg.map(e=>[e,`usage`]),[`manage-plan`,`usage`],[`personal-usage`,`usage`],[`usage-breakdown`,`usage`],',
        text: '...Dg.map(e=>[e,`general`]),[`manage-plan`,`usage`],[`personal-usage`,`general`],[`usage-breakdown`,`general`],' },
      { replace: '[`import-memory`,`general`],[`selfie`,`general`],[`texting-link-phone`,`general`],[`texting-number`,`general`]]',
        text: '[`import-memory`,`general`],[`selfie`,`general`],[`texting-link-phone`,`general`],[`texting-number`,`general`],[`input-suggestions`,`general`],[`proactive-interaction`,`general`],[`migrate`,`general`],[`about`,`updates`],[`avatar-style`,`general`],[`list-arrangement`,`general`],[`voice`,`general`],[`connection`,`general`],[`remote-desktop`,`computer`],[`rokbot-updates`,`updates`],[`rokbot-about`,`updates`]]' },
      { append: extension('avatar-style.js') },
    ]),

    // Connected apps: only apps the Host can serve, a local empty state and the Host's share link.
    edit(chunks.connectedApps, [
      { replace: 'l=i?n.filter(Bl):n,', text: 'l=n.filter(Bl),' },
      { replace: 'onSelect:()=>S(Pr(I)),children:ne', text: 'onSelect:()=>S(i.shareUrl),children:ne' },
      // #247: `.command` occurs once here; `?.` leaves the descriptor's command and failure slot
      // undefined, the "nothing to offer, nothing failed" state the page renders for `ready`.
      { replace: '.command', text: '?.command' },
    ]),
    edit(chunks.connectedAppsEmpty, [
      { prepend: I18N },
      { replace: 'o=i({id:`kxskKD`})', text: 'o=grokText(`暂无连接应用`,`No connected apps`)' },
    ]),

    // Bot library: the Host accepts 20 MiB per file, 100 files and 100 MiB per Bot. Host Bots
    // keep one shared library and no per-user store; files can be picked as well as dropped.
    edit(chunks.library, [
      { prepend: `${I18N}import { Gy as GrokButton } from './${chunks.eagerPlatform}';\n` },
      { replace: 'values:{limit:200,names:t}', text: 'values:{limit:100,names:t}' },
      { replace: 'let me;return t[55]!==q||t[56]!==$?(me=(0,B.jsxs)(B.Fragment,{children:[q,$]}),t[55]=q,t[56]=$,t[57]=me):me=t[57],me}',
        text: 'return(0,B.jsxs)(B.Fragment,{children:[k?(0,B.jsx)(GrokLibraryUpload,{upload:N,disabled:P}):null,$]})}' },
      { append: extension('library.js') },
    ]),

    // Settings > General account card: split into chunk-account-section in 1.11.1.
    edit(chunks.accountSection, [
      { prepend: `${I18N}import { _g as RokAccountToggle } from './${chunks.eagerPlatform}';\n` },
      { replace: '(X=(0,$.jsx)(`span`,{className:Y,children:U}),',
        text: '(X=typeof U==`string`?(0,$.jsx)(GrokAccountName,{className:Y,name:U,onCommit:name=>i.updateName(name)}):(0,$.jsx)(`span`,{className:Y,children:U}),' },
      { replace: '(oe=(0,$.jsx)(`span`,{className:ae,children:D}),',
        text: '(oe=(0,$.jsx)(`span`,{className:ae,children:(0,$.jsx)(GrokAccountHost,{})}),' },
      { replace: '(ue=R?(0,$.jsx)(l,{disabled:S,onClick:g?()=>void i.cancelLoginFlight():()=>void d(),size:`md`,variant:`secondary`,children:g?(0,$.jsx)(n,{id:`dEgA5A`}):(0,$.jsx)(n,{id:`MPPZ54`})}):null,',
        text: '(ue=(0,$.jsx)(GrokHostConnection,{}),' },
      { append: extension('account-section.js') },
    ]),

    // Settings > General & Updates (merged into chunk-general-pane in 1.11.1):
    // model configuration & realtime voice are local settings; the Host's token usage per model;
    // no security key proxy (drop A=ft, keep O=un); RokBot 1.11.1 local version card.
    edit(chunks.generalPane, [
      { prepend: I18N },
      { prepend: USAGE_FORMAT },
      // Notification sounds are gated upstream; show them unconditionally without DEV badges.
      { replace: 'return e[0]===t?n=e[1]:(n=t?(0,Q.jsx)(Jt,{}):null,e[0]=t,e[1]=n),n}', text: 'return(0,Q.jsx)(Jt,{})}' },
      { replace: '(_=(0,Q.jsx)(A,{children:g}),', text: '(_=g,' },
      { replace: 'label:G(n({id:`EJ5f2m`}))', text: 'label:n({id:`EJ5f2m`})' },
      { replace: '"aria-label":G(n({id:`FK/hQQ`}))', text: '"aria-label":n({id:`FK/hQQ`})' },
      { replace: 'children:[f,h,g,_,w,v,b,x,S,C,n,T,E,D,O,k,A,j]',
        text: 'children:[f,h,(0,Q.jsx)(RokAvatarStyleSettings,{}),(0,Q.jsx)(RokListArrangementSettings,{}),(0,Q.jsx)(RokModelSettings,{}),(0,Q.jsx)(RokUsageSettings,{}),(0,Q.jsx)(GrokRealtimeVoiceSettings,{}),g,_,w,v,b,x,S,C,n,T,E,D,O,k,j]' },
      { replace: '(t=(0,Q.jsx)(J,{anchorId:`grok-bot-updates`,children:(0,Q.jsx)(dr,{})}),',
        text: '(t=(0,Q.jsx)(J,{anchorId:`grok-bot-updates`,children:(0,Q.jsx)(GrokLocalVersion,{})}),' },
      { replace: '(h=(0,Q.jsx)(dr,{trackPlacement:`last`}),',
        text: '(h=(0,Q.jsx)(GrokLocalVersion,{}),' },
      { append: extension('general-pane.js') },
      { append: extension('update-view.js') },
    ]),

    // Auto-review description & team-rule hints: split into chunk-reference-photos-section in 1.11.1.
    edit(chunks.referencePhotos, [
      { prepend: I18N },
      { replace: '(g=a({id:`De8ppO`}),',
        text: '(g=grokText(`运行操作前检查，需要时询问。`,`Review actions and ask when needed.`),' },
      { replace: '(0,$.jsx)(Te,{children:(0,$.jsx)(Z,{id:`NFRGrQ`})})', text: 'null' },
      { replace: '(0,$.jsx)(R,{as:`span`,color:`tertiary`,level:`sm`,children:h})]}):null', text: 'null]}):null' },
    ]),

    // Settings > Computer: the Host manages the Bot's computer; this computer's access stays.
    edit(chunks.computerView, [
      { prepend: `${I18N}import { a as RokRemoteRow } from './${chunks.settingsRow}';\nimport { Gy as RokRemoteButton, mb as RokRemoteTypeStyles } from './${chunks.eagerPlatform}';\n` },
      { replace: '(0,h.jsxs)(`div`,{...n,children:[p,_,v,y]})',
        text: '(0,h.jsxs)(`div`,{...n,children:[(0,h.jsx)(GrokRemoteDesktop,{}),p,_,v]})' },
      { append: extension('computer-view.js') },
    ]),

    // Marketplace: apps the Host provides form their own category without public links.
    edit(chunks.marketplaceModel, [
      { replace: 'var m={credentials:{id:`D1dENt`},', text: 'var m={host:{id:`Host`,message:`Host`},credentials:{id:`D1dENt`},' },
    ]),
    edit(chunks.pluginDetail, [
      { replace: 'function Jt(e,t){if(e.marketplace?.ownership===`user`)return null;',
        text: 'function Jt(e,t){if(e.category===`Host`)return null;if(e.marketplace?.ownership===`user`)return null;' },
    ]),

    edit(chunks.eagerApp, [
      { prepend: I18N },
      { replace: 'function s1n(){s1n.d=2141;',
        text: 'function s1n(){return(0,$.jsxs)($.Fragment,{children:[(0,$.jsx)(s1n_orig,{}),(0,$.jsx)(RokNeedsModelBanner,{}),(0,$.jsx)(RokModelConfigHost,{}),(0,$.jsx)(RokBatchImageHost,{}),(0,$.jsx)(RokCanvasStageHost,{})]})}function s1n_orig(){s1n_orig.d=2141;' },
      // Canvases (extensions/canvas.js): a RokBot canvas link (`/canvas/app/<id>`) is not classified
      // as a built-in canvas/doc locator, and the link component draws it as a canvas card that opens
      // the canvas inside the app; Bot details list the Bot's canvases after its routines.
      { insertAfter: 'function xct(e,t){', text: 'if(rokCanvasLinkId(e)!=null)return null;' },
      { replace: 'function aU(e){aU.d=4159024983;', text: 'function aU(e){return rokCanvasLinkId(e.href)!=null?(0,$.jsx)(RokCanvasLinkCard,e):(0,$.jsx)(aU_orig,e)}function aU_orig(e){aU_orig.d=4159024983;' },
      { replace: 'isFeedHeld:W,upcoming:A?.upcoming}),', text: 'isFeedHeld:W,upcoming:A?.upcoming}),(0,$.jsx)(RokBotCanvasSection,{agentId:n.id,headingId:`${Ln}-canvases`}),' },
      // Multi-select batch image download: the entry sits in the chat header (only while the
      // conversation has images) and in the Media Viewer.
      { replace: '(0,yh.createPortal)((0,$.jsxs)(ja,{appearance:m.headerAppearance,children:[$t,Zt]}),m.actionsSlot)',
        text: '(0,yh.createPortal)((0,$.jsxs)(ja,{appearance:m.headerAppearance,children:[$t,(0,$.jsx)(RokMediaViewerBatchButton,{sources:n,captions:r,embedded:!0}),Zt]}),m.actionsSlot)' },
      { replace: 'stageClass:rt.mediaViewer,stageStyle:YW.stage,topBarActions:Zt,children:Mn})',
        text: 'stageClass:rt.mediaViewer,stageStyle:YW.stage,topBarActions:(0,$.jsxs)($.Fragment,{children:[(0,$.jsx)(RokMediaViewerBatchButton,{sources:n,captions:r,embedded:!1}),Zt]}),children:Mn})' },
      { replace: '(Ct=(0,$.jsxs)(`div`,{...lt,children:[bt,xt,St]}),',
        text: '(Ct=(0,$.jsxs)(`div`,{...lt,children:[(0,$.jsx)(RokChatHeaderBatchButton,{agentId:n}),bt,xt,St]}),' },
      { replace: 'var $dn=[`credentials`,', text: 'var $dn=[`host`,`credentials`,' },
      { replace: 'efn={LOGIN_AND_CREDENTIAL_MANAGEMENT:`credentials`,', text: 'efn={HOST:`host`,LOGIN_AND_CREDENTIAL_MANAGEMENT:`credentials`,' },
      { replace: 'T4={FEATURED:{id:`FkMol5`},', text: 'T4={HOST:{id:`Host`,message:`Host`},FEATURED:{id:`FkMol5`},' },
      // Account menu: connection settings instead of adding a cloud account; no mobile app offer.
      { replace: '(ht=(0,$.jsxs)(Gs.Section,{children:[lt,ut,dt,mt]}),', text: '(ht=(0,$.jsxs)(Gs.Section,{children:[ut,dt,mt]}),' },
      { replace: 'onSelect:$e,children:(0,$.jsx)($m,{id:`MPPZ54`})}):null,',
        text: 'onSelect:()=>{window.__grokLocalConnectionRequested=true;l(`general`);window.dispatchEvent(new Event(`grokbot-local:connect-request`))},children:grokText(`账户与连接`,`Account & connection`)}):null,' },
      // Signing out disconnects from the Host; nothing stays on a cloud computer.
      { replace: 'description:In(e)===null?ge._({id:`5qRD8O`}):ge._({id:`W51kAS`})', text: 'description:``' },
      // Bot settings: title, instructions and library files are kept on the Host; the Host
      // chooses the voice, so neither the Bot nor a call offers voice settings.
      { replace: 'return t[29]!==S||t[30]!==g?(C=(0,$.jsxs)(`div`,{...h,children:[g,S]}),t[29]=S,t[30]=g,t[31]=C):C=t[31],C}',
        text: 'return t[29]!==S||t[30]!==g?(C=(0,$.jsxs)(`div`,{...h,children:[g,S,(0,$.jsx)(GrokLocalSettings,{agent:n})]}),t[29]=S,t[30]=g,t[31]=C):C=t[31],C}' },
      { insertAfter: 'function yX(e){', text: 'return null;' },
      // No heap samples or idle sampling.
      { insertAfter: 'function R2n(e,t,n={}){', text: 'return()=>{};' },
      { insertAfter: 'function G2n(e,t=document){', text: 'return{sampleIdleMinutes:()=>void 0,stop:()=>{}};' },
      { append: `\nconst ROK_LIBRARY_CHUNK = './${chunks.library}';\nconst ROK_GENERAL_PANE_CHUNK = './${chunks.generalPane}';\n` },
      // Session list arrangement: "activity" ranks Bots on their last message in the four groups
      // of the Android client, Needs attention / In progress / Unread / Read
      // (extensions/list-arrangement.js). The membership rule is the Android one and lives in
      // mac/clients/desktop/list-groups.cjs, which is appended right before the extension so the
      // two lists cannot drift apart. The generated groups are sections the user cannot rename or
      // delete, and open cards also mark a row.
      { replace: '{visibleAgents:re,hiddenAgents:ie}=J?iDe(Y,n):Y,ae=jm(tb),',
        text: '{visibleAgents:re,hiddenAgents:ie}=J?iDe(Y,n):Y;({visibleAgents:re,sidebarSections:L,setSectionCollapsed:V,editSections:R}=RokUseArrangedSidebar({visibleAgents:re,sidebarSections:L,setSectionCollapsed:V,editSections:R}));let ae=jm(tb),' },
      { replace: 'function kC(e,t){let n=null;return e.awaitingUserResponse==null?',
        text: 'function kC(e,t){let n=null;return e.awaitingUserResponse==null&&e.pendingAction==null?' },
      // The wind chime toggle sits left of Search in the list header (Web phones: left of the
      // Search field, web/client/android.css).
      { replace: '}):null,m,p,v?null:T]})',
        text: '}):null,(0,$.jsx)(RokListModeButton,{}),m,p,v?null:T]})' },
      // A generated group has no section menu: it cannot be renamed, moved or deleted.
      { replace: '_e=(0,$.jsxs)(bo,{children:[O,xe]})', text: '_e=(0,$.jsxs)(bo,{children:[O,rokListIsGroupId(n.id)?null:xe]})' },
      // It is neither dragged (only the drag listeners are left off, so the header stays an
      // enabled fold button) nor a drop target for Bots: the order comes from the messages.
      { replace: 'let x=a?void 0:I,T;', text: 'let x=a||rokListIsGroupId(n.id)?void 0:I,T;' },
      { replace: 'z={id:N.dndId,data:N.payload}', text: 'z={id:N.dndId,data:N.payload,disabled:rokListIsGroupId(n.id)}' },
      // Static Bot avatars (Jg with isStatic, its default): unless the style is "official", a Bot
      // without its own picture now takes the styled mark path like the sidebar does; a
      // custom picture (dataUrl) still renders as that picture. The style hook is
      // read unconditionally at the top so the hook order never changes.
      { replace: 'function Jg(e){Jg.d=1375299093;',
        text: 'function Jg(e){let rokStyledStill=globalThis.__rokUseAvatarStyle?.()!==`official`;Jg.d=1375299093;' },
      { replace: 'if(P!=null||v&&!b){', text: 'if(P!=null||v&&!b&&!rokStyledStill){' },
      // Settings deep-link pill previews, safe descriptor fallbacks, and RokBot target opening.
      { replace: 'function p$(e){return kXt(e)?f$[e]:u$[e].label}',
        text: 'function p$(e){return kXt(e)?f$[e]:(u$[e]?.label??rokSettingsLabelDescriptor(e))}' },
      { replace: 'function AXt(e){return kXt(e)?null:u$[e].description}',
        text: 'function AXt(e){return kXt(e)?null:(u$[e]?.description??null)}' },
      { replace: 'function h$(e,t,n,r){switch(e.route){case`messages`:return GXt(r);case`settings`:{',
        text: 'function h$(e,t,n,r){switch(e.route){case`messages`:return GXt(r);case`settings`:{let rokP=rokSettingsLinkPreview(e.id,e.id,r);if(rokP!=null)return rokP;' },
      { replace: 'function oEn({id:e},t,n){let r=Bu(e);return n6(o$(r,n),{focusSetting:{anchor:r,arrival:t}})}',
        text: 'function oEn({id:e},t,n){let rokO=rokPrepareSettingsOpen(e,n);if(rokO!=null)return n6(rokO.tab,{focusSetting:{anchor:rokO.anchor,arrival:t}});let r=Bu(e);return n6(o$(r,n),{focusSetting:{anchor:r,arrival:t}})}' },
      { append: extension('eager-app.js') },
      { append: `\n${listGroupsSource}\n${extension('list-arrangement.js')}` },
      { append: extension('batch-image-download.js') },
      { append: extension('canvas.js') },
      { append: extension('settings-links.js') },
    ]),

    // The render-trace hook installs a React DevTools stub for the vendor's render sampling.
    { path: 'dist/renderer/index.html', source: 'dist/renderer/index.html', edits: [
      { replace: '    <script src="./assets/dune-render-trace-hook-265eb7be.js"></script>\n', text: '' },
    ] },
  ];
}

export const SPEC = specForTarget('windows');
