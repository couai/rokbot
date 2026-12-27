#!/usr/bin/env python3
"""
Cleanroom deterministic generator for RokBot.xcodeproj.
Links the local Swift package `RokBotCore` (at `.`) and compiles:
- `RokBot` app target (`App/Sources/*.swift`, `App/Info.plist`, `App/Assets.xcassets`, `App/Resources/Sounds/*.wav`)
- `RokBotWidgetExtension` WidgetKit extension target (`WidgetExtension/*.swift`) when present, embedded in `RokBot.app/PlugIns`.
"""
import hashlib
import json
import plistlib
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP_DIR = ROOT / "App"
WIDGET_DIR = ROOT / "WidgetExtension"
ASSETS_DIR = APP_DIR / "Assets.xcassets"
PROJ_DIR = ROOT / "RokBot.xcodeproj"
SCHEME_DIR = PROJ_DIR / "xcshareddata" / "xcschemes"


def oid(seed: str) -> str:
    return hashlib.sha1(seed.encode("utf-8")).hexdigest()[:24].upper()


def setup_assets() -> None:
    appicon = ASSETS_DIR / "AppIcon.appiconset"
    appicon.mkdir(parents=True, exist_ok=True)
    icon_1024 = APP_DIR / "Resources" / "Logo" / "rokbot-icon-1024.png"
    shutil.copy2(icon_1024, appicon / "rokbot-icon-1024.png")
    (appicon / "Contents.json").write_text(json.dumps({
        "images": [{
            "filename": "rokbot-icon-1024.png",
            "idiom": "universal",
            "platform": "ios",
            "size": "1024x1024",
        }],
        "info": {"author": "xcode", "version": 1},
    }, indent=2))

    logo_set = ASSETS_DIR / "rokbot-icon-192.imageset"
    logo_set.mkdir(parents=True, exist_ok=True)
    shutil.copy2(APP_DIR / "Resources" / "Logo" / "rokbot-icon-192.png", logo_set / "rokbot-icon-192.png")
    shutil.copy2(APP_DIR / "Resources" / "Logo" / "rokbot-icon-512.png", logo_set / "rokbot-icon-512.png")
    (logo_set / "Contents.json").write_text(json.dumps({
        "images": [
            {"filename": "rokbot-icon-192.png", "idiom": "universal", "scale": "1x"},
            {"filename": "rokbot-icon-512.png", "idiom": "universal", "scale": "2x"},
        ],
        "info": {"author": "xcode", "version": 1},
    }, indent=2))

    (ASSETS_DIR / "Contents.json").write_text(json.dumps({
        "info": {"author": "xcode", "version": 1},
    }, indent=2))


def generate_pbxproj() -> None:
    swift_files = sorted(p.name for p in (APP_DIR / "Sources").glob("*.swift"))
    sound_files = sorted(p.name for p in (APP_DIR / "Resources" / "Sounds").glob("*.wav"))
    widget_swift_files = sorted(p.name for p in WIDGET_DIR.glob("*.swift")) if WIDGET_DIR.exists() else []
    has_widget_ext = len(widget_swift_files) > 0 and (WIDGET_DIR / "Info.plist").exists()
    has_tailcat_ios_lib = (ROOT / ".runtime" / "tailcat-ios" / "libRokTailcat.a").exists()
    tailcat_app_settings = (
        '\t\t\t\t"LIBRARY_SEARCH_PATHS[sdk=iphoneos*]" = (\n'
        '\t\t\t\t\t"$(inherited)",\n'
        '\t\t\t\t\t"$(PROJECT_DIR)/.runtime/tailcat-ios",\n'
        '\t\t\t\t);\n'
        '\t\t\t\t"OTHER_LDFLAGS[sdk=iphoneos*]" = (\n'
        '\t\t\t\t\t"$(inherited)",\n'
        '\t\t\t\t\t"-lRokTailcat",\n'
        '\t\t\t\t\t"-lresolv",\n'
        '\t\t\t\t);\n'
        '\t\t\t\t"SWIFT_ACTIVE_COMPILATION_CONDITIONS[sdk=iphoneos*]" = "$(inherited) ROKBOT_HAS_TAILCAT_IOS";\n'
        if has_tailcat_ios_lib
        else ""
    )

    id_project = oid("project")
    id_main_group = oid("group:main")
    id_sources_group = oid("group:sources")
    id_resources_group = oid("group:resources")
    id_products_group = oid("group:products")

    info_plist = plistlib.loads((APP_DIR / "Info.plist").read_bytes())
    marketing_version = str(info_plist.get("CFBundleShortVersionString") or "0.2.0")
    build_number = str(info_plist.get("CFBundleVersion") or "55")

    id_app_target = oid("target:RokBot")
    id_app_product = oid("product:RokBot.app")
    id_sources_phase = oid("phase:sources")
    id_frameworks_phase = oid("phase:frameworks")
    id_resources_phase = oid("phase:resources")

    id_proj_config_list = oid("configs:project")
    id_proj_debug = oid("config:project:debug")
    id_proj_release = oid("config:project:release")
    id_app_config_list = oid("configs:app")
    id_app_debug = oid("config:app:debug")
    id_app_release = oid("config:app:release")

    id_local_pkg = oid("pkg:local:RokBotCore")
    id_pkg_prod = oid("pkgprod:RokBotCore")
    id_pkg_build = oid("pkgbuild:RokBotCore")
    id_la_pkg_prod_app = oid("pkgprod:app:RokBotLiveActivityKit")
    id_la_pkg_build_app = oid("pkgbuild:app:RokBotLiveActivityKit")
    id_la_pkg_prod_widget = oid("pkgprod:widget:RokBotLiveActivityKit")
    id_la_pkg_build_widget = oid("pkgbuild:widget:RokBotLiveActivityKit")
    id_app_widget_intents_build = oid("build:app:widget-intents")

    id_assets_ref = oid("file:Assets.xcassets")
    id_assets_build = oid("build:Assets.xcassets")
    id_info_plist_ref = oid("file:Info.plist")
    id_privacy_ref = oid("file:PrivacyInfo.xcprivacy")
    id_privacy_build = oid("build:PrivacyInfo.xcprivacy")
    id_entitlements_ref = oid("file:RokBot.entitlements")

    # WidgetKit extension IDs
    id_widget_group = oid("group:widget")
    id_widget_target = oid("target:RokBotWidgetExtension")
    id_widget_product = oid("product:RokBotWidgetExtension.appex")
    id_widget_sources_phase = oid("phase:widget:sources")
    id_widget_frameworks_phase = oid("phase:widget:frameworks")
    id_widget_resources_phase = oid("phase:widget:resources")
    id_widget_config_list = oid("configs:widget")
    id_widget_debug = oid("config:widget:debug")
    id_widget_release = oid("config:widget:release")
    id_widget_pkg_prod = oid("pkgprod:widget:RokBotCore")
    id_widget_pkg_build = oid("pkgbuild:widget:RokBotCore")
    id_widget_info_ref = oid("file:widget:Info.plist")
    id_widget_entitlements_ref = oid("file:widget:RokBotWidgetExtension.entitlements")
    id_widget_embed_build = oid("build:embed:RokBotWidgetExtension.appex")
    id_embed_ext_phase = oid("phase:embed_extensions")
    id_widget_proxy = oid("proxy:widget")
    id_widget_dep = oid("dep:widget")

    file_refs = []
    build_files = [
        f"\t\t{id_assets_build} /* Assets.xcassets in Resources */ = {{isa = PBXBuildFile; fileRef = {id_assets_ref} /* Assets.xcassets */; }};",
        f"\t\t{id_privacy_build} /* PrivacyInfo.xcprivacy in Resources */ = {{isa = PBXBuildFile; fileRef = {id_privacy_ref} /* PrivacyInfo.xcprivacy */; }};",
        f"\t\t{id_pkg_build} /* RokBotCore in Frameworks */ = {{isa = PBXBuildFile; productRef = {id_pkg_prod} /* RokBotCore */; }};",
        f"\t\t{id_la_pkg_build_app} /* RokBotLiveActivityKit in Frameworks */ = {{isa = PBXBuildFile; productRef = {id_la_pkg_prod_app} /* RokBotLiveActivityKit */; }};",
    ]
    source_build_ids = []
    source_file_refs = []
    resource_build_ids = [id_assets_build, id_privacy_build]

    for name in swift_files:
        fref = oid(f"file:src:{name}")
        bref = oid(f"build:src:{name}")
        file_refs.append(f'\t\t{fref} /* {name} */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = "{name}"; sourceTree = "<group>"; }};')
        build_files.append(f"\t\t{bref} /* {name} in Sources */ = {{isa = PBXBuildFile; fileRef = {fref} /* {name} */; }};")
        source_file_refs.append((fref, name))
        source_build_ids.append((bref, name))

    for name in sound_files:
        fref = oid(f"file:snd:{name}")
        bref = oid(f"build:snd:{name}")
        file_refs.append(f'\t\t{fref} /* {name} */ = {{isa = PBXFileReference; lastKnownFileType = audio.wav; path = "{name}"; sourceTree = "<group>"; }};')
        build_files.append(f"\t\t{bref} /* {name} in Resources */ = {{isa = PBXBuildFile; fileRef = {fref} /* {name} */; }};")
        resource_build_ids.append(bref)

    file_refs.append(f'\t\t{id_assets_ref} /* Assets.xcassets */ = {{isa = PBXFileReference; lastKnownFileType = folder.assetcatalog; path = "App/Assets.xcassets"; sourceTree = "<group>"; }};')
    file_refs.append(f'\t\t{id_info_plist_ref} /* Info.plist */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = "App/Info.plist"; sourceTree = "<group>"; }};')
    file_refs.append(f'\t\t{id_privacy_ref} /* PrivacyInfo.xcprivacy */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = "App/PrivacyInfo.xcprivacy"; sourceTree = "<group>"; }};')
    file_refs.append(f'\t\t{id_entitlements_ref} /* RokBot.entitlements */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.entitlements; path = "App/RokBot.entitlements"; sourceTree = "<group>"; }};')
    file_refs.append(f'\t\t{id_app_product} /* RokBot.app */ = {{isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = RokBot.app; sourceTree = BUILT_PRODUCTS_DIR; }};')

    widget_source_file_refs = []
    widget_source_build_ids = []
    if has_widget_ext:
        build_files.append(
            f"\t\t{id_widget_pkg_build} /* RokBotCore in Frameworks */ = {{isa = PBXBuildFile; productRef = {id_widget_pkg_prod} /* RokBotCore */; }};"
        )
        build_files.append(
            f"\t\t{id_la_pkg_build_widget} /* RokBotLiveActivityKit in Frameworks */ = {{isa = PBXBuildFile; productRef = {id_la_pkg_prod_widget} /* RokBotLiveActivityKit */; }};"
        )
        build_files.append(
            f"\t\t{id_widget_embed_build} /* RokBotWidgetExtension.appex in Embed Foundation Extensions */ = {{isa = PBXBuildFile; fileRef = {id_widget_product} /* RokBotWidgetExtension.appex */; settings = {{ATTRIBUTES = (RemoveHeadersOnCopy, ); }}; }};"
        )
        for name in widget_swift_files:
            fref = oid(f"file:widget:src:{name}")
            bref = oid(f"build:widget:src:{name}")
            file_refs.append(f'\t\t{fref} /* {name} */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = "{name}"; sourceTree = "<group>"; }};')
            build_files.append(f"\t\t{bref} /* {name} in Sources */ = {{isa = PBXBuildFile; fileRef = {fref} /* {name} */; }};")
            widget_source_file_refs.append((fref, name))
            widget_source_build_ids.append((bref, name))
            if name == "RokBotLiveActivityIntents.swift":
                build_files.append(
                    f"\t\t{id_app_widget_intents_build} /* {name} in Sources */ = {{isa = PBXBuildFile; fileRef = {fref} /* {name} */; }};"
                )
                source_build_ids.append((id_app_widget_intents_build, name))
        file_refs.append(f'\t\t{id_widget_info_ref} /* Info.plist */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = "Info.plist"; sourceTree = "<group>"; }};')
        file_refs.append(f'\t\t{id_widget_entitlements_ref} /* RokBotWidgetExtension.entitlements */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.entitlements; path = "RokBotWidgetExtension.entitlements"; sourceTree = "<group>"; }};')
        file_refs.append(f'\t\t{id_widget_product} /* RokBotWidgetExtension.appex */ = {{isa = PBXFileReference; explicitFileType = "wrapper.app-extension"; includeInIndex = 0; path = RokBotWidgetExtension.appex; sourceTree = BUILT_PRODUCTS_DIR; }};')

    src_group_children = "\n".join(f"\t\t\t\t{fref} /* {name} */," for fref, name in source_file_refs)
    res_group_children = "\n".join(
        f"\t\t\t\t{oid(f'file:snd:{name}')} /* {name} */," for name in sound_files
    )
    src_phase_files = "\n".join(f"\t\t\t\t{bref} /* {name} in Sources */," for bref, name in source_build_ids)
    res_phase_files = "\n".join(f"\t\t\t\t{bid}," for bid in resource_build_ids)

    widget_group_children = "\n".join(
        [f"\t\t\t\t{fref} /* {name} */," for fref, name in widget_source_file_refs]
        + [
            f"\t\t\t\t{id_widget_info_ref} /* Info.plist */,",
            f"\t\t\t\t{id_widget_entitlements_ref} /* RokBotWidgetExtension.entitlements */,",
        ]
    )
    widget_src_phase_files = "\n".join(
        f"\t\t\t\t{bref} /* {name} in Sources */," for bref, name in widget_source_build_ids
    )

    main_group_widget_line = f"\t\t\t\t{id_widget_group} /* WidgetExtension */,\n" if has_widget_ext else ""
    products_group_widget_line = f"\t\t\t\t{id_widget_product} /* RokBotWidgetExtension.appex */,\n" if has_widget_ext else ""
    app_embed_phase_line = f"\t\t\t\t{id_embed_ext_phase} /* Embed Foundation Extensions */,\n" if has_widget_ext else ""
    app_dep_line = f"\t\t\t\t{id_widget_dep} /* PBXTargetDependency */,\n" if has_widget_ext else ""
    proj_target_widget_line = f"\t\t\t\t{id_widget_target} /* RokBotWidgetExtension */,\n" if has_widget_ext else ""
    proj_target_attr_widget = (
        f"\t\t\t\t\t{id_widget_target} = {{\n\t\t\t\t\t\tCreatedOnToolsVersion = 26.0;\n\t\t\t\t\t}};\n"
        if has_widget_ext
        else ""
    )

    container_proxy_section = (
        f"""/* Begin PBXContainerItemProxy section */
\t\t{id_widget_proxy} /* PBXContainerItemProxy */ = {{
\t\t\tisa = PBXContainerItemProxy;
\t\t\tcontainerPortal = {id_project} /* Project object */;
\t\t\tproxyType = 1;
\t\t\tremoteGlobalIDString = {id_widget_target};
\t\t\tremoteInfo = RokBotWidgetExtension;
\t\t}};
/* End PBXContainerItemProxy section */

/* Begin PBXCopyFilesBuildPhase section */
\t\t{id_embed_ext_phase} /* Embed Foundation Extensions */ = {{
\t\t\tisa = PBXCopyFilesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tdstPath = "";
\t\t\tdstSubfolderSpec = 13;
\t\t\tfiles = (
\t\t\t\t{id_widget_embed_build} /* RokBotWidgetExtension.appex in Embed Foundation Extensions */,
\t\t\t);
\t\t\tname = "Embed Foundation Extensions";
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
/* End PBXCopyFilesBuildPhase section */

"""
        if has_widget_ext
        else ""
    )

    widget_frameworks_block = (
        f"""\t\t{id_widget_frameworks_phase} /* Frameworks */ = {{
\t\t\tisa = PBXFrameworksBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t\t{id_widget_pkg_build} /* RokBotCore in Frameworks */,
\t\t\t\t{id_la_pkg_build_widget} /* RokBotLiveActivityKit in Frameworks */,
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
"""
        if has_widget_ext
        else ""
    )

    widget_group_block = (
        f"""\t\t{id_widget_group} /* WidgetExtension */ = {{
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
{widget_group_children}
\t\t\t);
\t\t\tpath = WidgetExtension;
\t\t\tsourceTree = "<group>";
\t\t}};
"""
        if has_widget_ext
        else ""
    )

    widget_target_block = (
        f"""\t\t{id_widget_target} /* RokBotWidgetExtension */ = {{
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = {id_widget_config_list} /* Build configuration list for PBXNativeTarget "RokBotWidgetExtension" */;
\t\t\tbuildPhases = (
\t\t\t\t{id_widget_sources_phase} /* Sources */,
\t\t\t\t{id_widget_frameworks_phase} /* Frameworks */,
\t\t\t\t{id_widget_resources_phase} /* Resources */,
\t\t\t);
\t\t\tbuildRules = (
\t\t\t);
\t\t\tdependencies = (
\t\t\t);
\t\t\tname = RokBotWidgetExtension;
\t\t\tpackageProductDependencies = (
\t\t\t\t{id_widget_pkg_prod} /* RokBotCore */,
\t\t\t\t{id_la_pkg_prod_widget} /* RokBotLiveActivityKit */,
\t\t\t);
\t\t\tproductName = RokBotWidgetExtension;
\t\t\tproductReference = {id_widget_product} /* RokBotWidgetExtension.appex */;
\t\t\tproductType = "com.apple.product-type.app-extension";
\t\t}};
"""
        if has_widget_ext
        else ""
    )

    widget_resources_block = (
        f"""\t\t{id_widget_resources_phase} /* Resources */ = {{
\t\t\tisa = PBXResourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
"""
        if has_widget_ext
        else ""
    )

    widget_sources_block = (
        f"""\t\t{id_widget_sources_phase} /* Sources */ = {{
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
{widget_src_phase_files}
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
"""
        if has_widget_ext
        else ""
    )

    target_dependency_section = (
        f"""/* Begin PBXTargetDependency section */
\t\t{id_widget_dep} /* PBXTargetDependency */ = {{
\t\t\tisa = PBXTargetDependency;
\t\t\ttarget = {id_widget_target} /* RokBotWidgetExtension */;
\t\t\ttargetProxy = {id_widget_proxy} /* PBXContainerItemProxy */;
\t\t}};
/* End PBXTargetDependency section */

"""
        if has_widget_ext
        else ""
    )

    widget_build_configs_block = (
        f"""\t\t{id_widget_debug} /* Debug */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tAPPLICATION_EXTENSION_API_ONLY = YES;
\t\t\t\tCODE_SIGN_ENTITLEMENTS = WidgetExtension/RokBotWidgetExtension.entitlements;
\t\t\t\tCODE_SIGN_STYLE = Automatic;
\t\t\t\tCURRENT_PROJECT_VERSION = {build_number};
\t\t\t\tDEVELOPMENT_TEAM = 33R6USA42W;
\t\t\t\tENABLE_DEBUG_DYLIB = NO;
\t\t\t\tGENERATE_INFOPLIST_FILE = NO;
\t\t\t\tINFOPLIST_FILE = WidgetExtension/Info.plist;
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 17.0;
\t\t\t\tLD_RUNPATH_SEARCH_PATHS = (
\t\t\t\t\t"$(inherited)",
\t\t\t\t\t"@executable_path/Frameworks",
\t\t\t\t\t"@executable_path/../../Frameworks",
\t\t\t\t);
\t\t\t\tMARKETING_VERSION = {marketing_version};
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = dev.rokbot.app.widgets;
\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";
\t\t\t\tSKIP_INSTALL = YES;
\t\t\t\tSWIFT_EMIT_LOC_STRINGS = YES;
\t\t\t\tSWIFT_VERSION = 6.0;
\t\t\t\tTARGETED_DEVICE_FAMILY = "1,2";
\t\t\t}};
\t\t\tname = Debug;
\t\t}};
\t\t{id_widget_release} /* Release */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tAPPLICATION_EXTENSION_API_ONLY = YES;
\t\t\t\tCODE_SIGN_ENTITLEMENTS = WidgetExtension/RokBotWidgetExtension.entitlements;
\t\t\t\tCODE_SIGN_STYLE = Automatic;
\t\t\t\tCURRENT_PROJECT_VERSION = {build_number};
\t\t\t\tDEVELOPMENT_TEAM = 33R6USA42W;
\t\t\t\tENABLE_DEBUG_DYLIB = NO;
\t\t\t\tGENERATE_INFOPLIST_FILE = NO;
\t\t\t\tINFOPLIST_FILE = WidgetExtension/Info.plist;
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 17.0;
\t\t\t\tLD_RUNPATH_SEARCH_PATHS = (
\t\t\t\t\t"$(inherited)",
\t\t\t\t\t"@executable_path/Frameworks",
\t\t\t\t\t"@executable_path/../../Frameworks",
\t\t\t\t);
\t\t\t\tMARKETING_VERSION = {marketing_version};
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = dev.rokbot.app.widgets;
\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";
\t\t\t\tSKIP_INSTALL = YES;
\t\t\t\tSWIFT_EMIT_LOC_STRINGS = YES;
\t\t\t\tSWIFT_VERSION = 6.0;
\t\t\t\tTARGETED_DEVICE_FAMILY = "1,2";
\t\t\t}};
\t\t\tname = Release;
\t\t}};
"""
        if has_widget_ext
        else ""
    )

    widget_config_list_block = (
        f"""\t\t{id_widget_config_list} /* Build configuration list for PBXNativeTarget "RokBotWidgetExtension" */ = {{
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\t{id_widget_debug} /* Debug */,
\t\t\t\t{id_widget_release} /* Release */,
\t\t\t);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t}};
"""
        if has_widget_ext
        else ""
    )

    widget_pkg_prod_block = (
        f"""\t\t{id_widget_pkg_prod} /* RokBotCore */ = {{
\t\t\tisa = XCSwiftPackageProductDependency;
\t\t\tpackage = {id_local_pkg} /* XCLocalSwiftPackageReference "." */;
\t\t\tproductName = RokBotCore;
\t\t}};
\t\t{id_la_pkg_prod_widget} /* RokBotLiveActivityKit */ = {{
\t\t\tisa = XCSwiftPackageProductDependency;
\t\t\tpackage = {id_local_pkg} /* XCLocalSwiftPackageReference "." */;
\t\t\tproductName = RokBotLiveActivityKit;
\t\t}};
"""
        if has_widget_ext
        else ""
    )

    pbxproj = f"""// !$*UTF8*$!
{{
\tarchiveVersion = 1;
\tclasses = {{
\t}};
\tobjectVersion = 56;
\tobjects = {{

/* Begin PBXBuildFile section */
{chr(10).join(build_files)}
/* End PBXBuildFile section */

{container_proxy_section}/* Begin PBXFileReference section */
{chr(10).join(file_refs)}
/* End PBXFileReference section */

/* Begin PBXFrameworksBuildPhase section */
\t\t{id_frameworks_phase} /* Frameworks */ = {{
\t\t\tisa = PBXFrameworksBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t\t{id_pkg_build} /* RokBotCore in Frameworks */,
\t\t\t\t{id_la_pkg_build_app} /* RokBotLiveActivityKit in Frameworks */,
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
{widget_frameworks_block}/* End PBXFrameworksBuildPhase section */

/* Begin PBXGroup section */
\t\t{id_main_group} = {{
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
\t\t\t\t{id_sources_group} /* Sources */,
{main_group_widget_line}\t\t\t\t{id_resources_group} /* Sounds */,
\t\t\t\t{id_assets_ref} /* Assets.xcassets */,
\t\t\t\t{id_info_plist_ref} /* Info.plist */,
\t\t\t\t{id_privacy_ref} /* PrivacyInfo.xcprivacy */,
\t\t\t\t{id_entitlements_ref} /* RokBot.entitlements */,
\t\t\t\t{id_products_group} /* Products */,
\t\t\t);
\t\t\tsourceTree = "<group>";
\t\t}};
\t\t{id_sources_group} /* Sources */ = {{
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
{src_group_children}
\t\t\t);
\t\t\tpath = App/Sources;
\t\t\tsourceTree = "<group>";
\t\t}};
{widget_group_block}\t\t{id_resources_group} /* Sounds */ = {{
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
{res_group_children}
\t\t\t);
\t\t\tpath = App/Resources/Sounds;
\t\t\tsourceTree = "<group>";
\t\t}};
\t\t{id_products_group} /* Products */ = {{
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
\t\t\t\t{id_app_product} /* RokBot.app */,
{products_group_widget_line}\t\t\t);
\t\t\tname = Products;
\t\t\tsourceTree = "<group>";
\t\t}};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
\t\t{id_app_target} /* RokBot */ = {{
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = {id_app_config_list} /* Build configuration list for PBXNativeTarget "RokBot" */;
\t\t\tbuildPhases = (
\t\t\t\t{id_sources_phase} /* Sources */,
\t\t\t\t{id_frameworks_phase} /* Frameworks */,
\t\t\t\t{id_resources_phase} /* Resources */,
{app_embed_phase_line}\t\t\t);
\t\t\tbuildRules = (
\t\t\t);
\t\t\tdependencies = (
{app_dep_line}\t\t\t);
\t\t\tname = RokBot;
\t\t\tpackageProductDependencies = (
\t\t\t\t{id_pkg_prod} /* RokBotCore */,
\t\t\t\t{id_la_pkg_prod_app} /* RokBotLiveActivityKit */,
\t\t\t);
\t\t\tproductName = RokBot;
\t\t\tproductReference = {id_app_product} /* RokBot.app */;
\t\t\tproductType = "com.apple.product-type.application";
\t\t}};
{widget_target_block}/* End PBXNativeTarget section */

/* Begin PBXProject section */
\t\t{id_project} /* Project object */ = {{
\t\t\tisa = PBXProject;
\t\t\tattributes = {{
\t\t\t\tBuildIndependentTargetsInParallel = 1;
\t\t\t\tLastSwiftUpdateCheck = 2600;
\t\t\t\tLastUpgradeCheck = 2600;
\t\t\t\tTargetAttributes = {{
\t\t\t\t\t{id_app_target} = {{
\t\t\t\t\t\tCreatedOnToolsVersion = 26.0;
\t\t\t\t\t}};
{proj_target_attr_widget}\t\t\t\t}};
\t\t\t}};
\t\t\tbuildConfigurationList = {id_proj_config_list} /* Build configuration list for PBXProject "RokBot" */;
\t\t\tcompatibilityVersion = "Xcode 14.0";
\t\t\tdevelopmentRegion = en;
\t\t\thasScannedForEncodings = 0;
\t\t\tknownRegions = (
\t\t\t\ten,
\t\t\t\tzh-Hans,
\t\t\t\tBase,
\t\t\t);
\t\t\tmainGroup = {id_main_group};
\t\t\tpackageReferences = (
\t\t\t\t{id_local_pkg} /* XCLocalSwiftPackageReference "." */,
\t\t\t);
\t\t\tproductRefGroup = {id_products_group} /* Products */;
\t\t\tprojectDirPath = "";
\t\t\tprojectRoot = "";
\t\t\ttargets = (
\t\t\t\t{id_app_target} /* RokBot */,
{proj_target_widget_line}\t\t\t);
\t\t}};
/* End PBXProject section */

/* Begin PBXResourcesBuildPhase section */
\t\t{id_resources_phase} /* Resources */ = {{
\t\t\tisa = PBXResourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
{res_phase_files}
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
{widget_resources_block}/* End PBXResourcesBuildPhase section */

/* Begin PBXSourcesBuildPhase section */
\t\t{id_sources_phase} /* Sources */ = {{
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
{src_phase_files}
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
{widget_sources_block}/* End PBXSourcesBuildPhase section */

{target_dependency_section}/* Begin XCBuildConfiguration section */
\t\t{id_proj_debug} /* Debug */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tALWAYS_SEARCH_USER_PATHS = NO;
\t\t\t\tCLANG_ENABLE_OBJC_ARC = YES;
\t\t\t\tDEBUG_INFORMATION_FORMAT = dwarf;
\t\t\t\tENABLE_STRICT_OBJC_MSGSEND = YES;
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 17.0;
\t\t\t\tMTL_ENABLE_DEBUG_INFO = INCLUDE_SOURCE;
\t\t\t\tONLY_ACTIVE_ARCH = YES;
\t\t\t\tSDKROOT = iphoneos;
\t\t\t\tSUPPORTED_PLATFORMS = "iphoneos iphonesimulator";
\t\t\t\tSWIFT_ACTIVE_COMPILATION_CONDITIONS = DEBUG;
\t\t\t\tSWIFT_OPTIMIZATION_LEVEL = "-Onone";
\t\t\t\tSWIFT_VERSION = 6.0;
\t\t\t}};
\t\t\tname = Debug;
\t\t}};
\t\t{id_proj_release} /* Release */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tALWAYS_SEARCH_USER_PATHS = NO;
\t\t\t\tCLANG_ENABLE_OBJC_ARC = YES;
\t\t\t\tDEBUG_INFORMATION_FORMAT = "dwarf-with-dsym";
\t\t\t\tENABLE_NS_ASSERTIONS = NO;
\t\t\t\tENABLE_STRICT_OBJC_MSGSEND = YES;
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 17.0;
\t\t\t\tSDKROOT = iphoneos;
\t\t\t\tSUPPORTED_PLATFORMS = "iphoneos iphonesimulator";
\t\t\t\tSWIFT_COMPILATION_MODE = wholemodule;
\t\t\t\tSWIFT_VERSION = 6.0;
\t\t\t}};
\t\t\tname = Release;
\t\t}};
\t\t{id_app_debug} /* Debug */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;
\t\t\t\tCODE_SIGN_ENTITLEMENTS = App/RokBot.entitlements;
\t\t\t\tCODE_SIGN_STYLE = Automatic;
\t\t\t\tDEVELOPMENT_TEAM = 33R6USA42W;
\t\t\t\tCURRENT_PROJECT_VERSION = {build_number};
\t\t\t\tGENERATE_INFOPLIST_FILE = NO;
\t\t\t\tINFOPLIST_FILE = App/Info.plist;
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 17.0;
{tailcat_app_settings}\t\t\t\tLD_RUNPATH_SEARCH_PATHS = (
\t\t\t\t\t"$(inherited)",
\t\t\t\t\t"@executable_path/Frameworks",
\t\t\t\t);
\t\t\t\tMARKETING_VERSION = {marketing_version};
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = dev.rokbot.app;
\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";
\t\t\t\tSWIFT_EMIT_LOC_STRINGS = YES;
\t\t\t\tSWIFT_VERSION = 6.0;
\t\t\t\tTARGETED_DEVICE_FAMILY = "1,2";
\t\t\t}};
\t\t\tname = Debug;
\t\t}};
\t\t{id_app_release} /* Release */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;
\t\t\t\tCODE_SIGN_ENTITLEMENTS = App/RokBot.entitlements;
\t\t\t\tCODE_SIGN_STYLE = Automatic;
\t\t\t\tDEVELOPMENT_TEAM = 33R6USA42W;
\t\t\t\tCURRENT_PROJECT_VERSION = {build_number};
\t\t\t\tGENERATE_INFOPLIST_FILE = NO;
\t\t\t\tINFOPLIST_FILE = App/Info.plist;
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 17.0;
{tailcat_app_settings}\t\t\t\tLD_RUNPATH_SEARCH_PATHS = (
\t\t\t\t\t"$(inherited)",
\t\t\t\t\t"@executable_path/Frameworks",
\t\t\t\t);
\t\t\t\tMARKETING_VERSION = {marketing_version};
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = dev.rokbot.app;
\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";
\t\t\t\tSWIFT_EMIT_LOC_STRINGS = YES;
\t\t\t\tSWIFT_VERSION = 6.0;
\t\t\t\tTARGETED_DEVICE_FAMILY = "1,2";
\t\t\t}};
\t\t\tname = Release;
\t\t}};
{widget_build_configs_block}/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
\t\t{id_proj_config_list} /* Build configuration list for PBXProject "RokBot" */ = {{
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\t{id_proj_debug} /* Debug */,
\t\t\t\t{id_proj_release} /* Release */,
\t\t\t);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t}};
\t\t{id_app_config_list} /* Build configuration list for PBXNativeTarget "RokBot" */ = {{
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\t{id_app_debug} /* Debug */,
\t\t\t\t{id_app_release} /* Release */,
\t\t\t);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t}};
{widget_config_list_block}/* End XCConfigurationList section */

/* Begin XCLocalSwiftPackageReference section */
\t\t{id_local_pkg} /* XCLocalSwiftPackageReference "." */ = {{
\t\t\tisa = XCLocalSwiftPackageReference;
\t\t\trelativePath = .;
\t\t}};
/* End XCLocalSwiftPackageReference section */

/* Begin XCSwiftPackageProductDependency section */
\t\t{id_pkg_prod} /* RokBotCore */ = {{
\t\t\tisa = XCSwiftPackageProductDependency;
\t\t\tpackage = {id_local_pkg} /* XCLocalSwiftPackageReference "." */;
\t\t\tproductName = RokBotCore;
\t\t}};
\t\t{id_la_pkg_prod_app} /* RokBotLiveActivityKit */ = {{
\t\t\tisa = XCSwiftPackageProductDependency;
\t\t\tpackage = {id_local_pkg} /* XCLocalSwiftPackageReference "." */;
\t\t\tproductName = RokBotLiveActivityKit;
\t\t}};
{widget_pkg_prod_block}/* End XCSwiftPackageProductDependency section */
\t}};
\trootObject = {id_project} /* Project object */;
}}
"""

    PROJ_DIR.mkdir(parents=True, exist_ok=True)
    (PROJ_DIR / "project.pbxproj").write_text(pbxproj)

    SCHEME_DIR.mkdir(parents=True, exist_ok=True)
    scheme_xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<Scheme
   LastUpgradeVersion = "2600"
   version = "1.7">
   <BuildAction
      parallelizeBuildables = "YES"
      buildImplicitDependencies = "YES"
      buildArchitectures = "Automatic">
      <BuildActionEntries>
         <BuildActionEntry
            buildForTesting = "YES"
            buildForRunning = "YES"
            buildForProfiling = "YES"
            buildForArchiving = "YES"
            buildForAnalyzing = "YES">
            <BuildableReference
               BuildableIdentifier = "primary"
               BlueprintIdentifier = "{id_app_target}"
               BuildableName = "RokBot.app"
               BlueprintName = "RokBot"
               ReferencedContainer = "container:RokBot.xcodeproj">
            </BuildableReference>
         </BuildActionEntry>
      </BuildActionEntries>
   </BuildAction>
   <LaunchAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      launchStyle = "0"
      useCustomWorkingDirectory = "NO"
      ignoresPersistentStateOnLaunch = "NO"
      debugDocumentVersioning = "YES"
      debugServiceExtension = "internal"
      allowLocationSimulation = "YES">
      <BuildableProductRunnable
         runnableDebuggingMode = "0">
         <BuildableReference
            BuildableIdentifier = "primary"
            BlueprintIdentifier = "{id_app_target}"
            BuildableName = "RokBot.app"
            BlueprintName = "RokBot"
            ReferencedContainer = "container:RokBot.xcodeproj">
         </BuildableReference>
      </BuildableProductRunnable>
   </LaunchAction>
</Scheme>
"""
    (SCHEME_DIR / "RokBot.xcscheme").write_text(scheme_xml)


if __name__ == "__main__":
    setup_assets()
    generate_pbxproj()
    print("Generated RokBot.xcodeproj successfully.")
