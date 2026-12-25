#!/usr/bin/env python3
"""
Cleanroom deterministic generator for RokBot.xcodeproj.
Links the local Swift package `RokBotCore` (at `.`) and compiles `App/Sources/*.swift`
with `App/Info.plist`, `App/Assets.xcassets`, and `App/Resources/Sounds/*.wav`.
"""
import hashlib
import json
import os
import plistlib
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP_DIR = ROOT / "App"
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

    id_project = oid("project")
    id_main_group = oid("group:main")
    id_sources_group = oid("group:sources")
    id_resources_group = oid("group:resources")
    id_products_group = oid("group:products")

    info_plist = plistlib.loads((APP_DIR / "Info.plist").read_bytes())
    marketing_version = str(info_plist.get("CFBundleShortVersionString") or "0.1.44")
    build_number = str(info_plist.get("CFBundleVersion") or "44")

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

    id_assets_ref = oid("file:Assets.xcassets")
    id_assets_build = oid("build:Assets.xcassets")
    id_info_plist_ref = oid("file:Info.plist")
    id_privacy_ref = oid("file:PrivacyInfo.xcprivacy")
    id_privacy_build = oid("build:PrivacyInfo.xcprivacy")
    id_entitlements_ref = oid("file:RokBot.entitlements")

    file_refs = []
    build_files = [
        f"\t\t{id_assets_build} /* Assets.xcassets in Resources */ = {{isa = PBXBuildFile; fileRef = {id_assets_ref} /* Assets.xcassets */; }};",
        f"\t\t{id_privacy_build} /* PrivacyInfo.xcprivacy in Resources */ = {{isa = PBXBuildFile; fileRef = {id_privacy_ref} /* PrivacyInfo.xcprivacy */; }};",
        f"\t\t{id_pkg_build} /* RokBotCore in Frameworks */ = {{isa = PBXBuildFile; productRef = {id_pkg_prod} /* RokBotCore */; }};",
    ]
    source_build_ids = []
    source_file_refs = []
    resource_build_ids = [id_assets_build, id_privacy_build]
    resource_file_refs = [id_assets_ref, id_privacy_ref]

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
        resource_file_refs.append(fref)
        resource_build_ids.append(bref)

    file_refs.append(f'\t\t{id_assets_ref} /* Assets.xcassets */ = {{isa = PBXFileReference; lastKnownFileType = folder.assetcatalog; path = "App/Assets.xcassets"; sourceTree = "<group>"; }};')
    file_refs.append(f'\t\t{id_info_plist_ref} /* Info.plist */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = "App/Info.plist"; sourceTree = "<group>"; }};')
    file_refs.append(f'\t\t{id_privacy_ref} /* PrivacyInfo.xcprivacy */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = "App/PrivacyInfo.xcprivacy"; sourceTree = "<group>"; }};')
    file_refs.append(f'\t\t{id_entitlements_ref} /* RokBot.entitlements */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.entitlements; path = "App/RokBot.entitlements"; sourceTree = "<group>"; }};')
    file_refs.append(f'\t\t{id_app_product} /* RokBot.app */ = {{isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = RokBot.app; sourceTree = BUILT_PRODUCTS_DIR; }};')

    src_group_children = "\n".join(f"\t\t\t\t{fref} /* {name} */," for fref, name in source_file_refs)
    res_group_children = "\n".join(
        f"\t\t\t\t{oid(f'file:snd:{name}')} /* {name} */," for name in sound_files
    )
    src_phase_files = "\n".join(f"\t\t\t\t{bref} /* {name} in Sources */," for bref, name in source_build_ids)
    res_phase_files = "\n".join(f"\t\t\t\t{bid}," for bid in resource_build_ids)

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

/* Begin PBXFileReference section */
{chr(10).join(file_refs)}
/* End PBXFileReference section */

/* Begin PBXFrameworksBuildPhase section */
\t\t{id_frameworks_phase} /* Frameworks */ = {{
\t\t\tisa = PBXFrameworksBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t\t{id_pkg_build} /* RokBotCore in Frameworks */,
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
/* End PBXFrameworksBuildPhase section */

/* Begin PBXGroup section */
\t\t{id_main_group} = {{
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
\t\t\t\t{id_sources_group} /* Sources */,
\t\t\t\t{id_resources_group} /* Sounds */,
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
\t\t{id_resources_group} /* Sounds */ = {{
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
\t\t\t);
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
\t\t\t);
\t\t\tbuildRules = (
\t\t\t);
\t\t\tdependencies = (
\t\t\t);
\t\t\tname = RokBot;
\t\t\tpackageProductDependencies = (
\t\t\t\t{id_pkg_prod} /* RokBotCore */,
\t\t\t);
\t\t\tproductName = RokBot;
\t\t\tproductReference = {id_app_product} /* RokBot.app */;
\t\t\tproductType = "com.apple.product-type.application";
\t\t}};
/* End PBXNativeTarget section */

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
\t\t\t\t}};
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
\t\t\t);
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
/* End PBXResourcesBuildPhase section */

/* Begin PBXSourcesBuildPhase section */
\t\t{id_sources_phase} /* Sources */ = {{
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
{src_phase_files}
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
/* End PBXSourcesBuildPhase section */

/* Begin XCBuildConfiguration section */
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
\t\t\t\tLD_RUNPATH_SEARCH_PATHS = (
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
\t\t\t\tLD_RUNPATH_SEARCH_PATHS = (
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
/* End XCBuildConfiguration section */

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
/* End XCConfigurationList section */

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
/* End XCSwiftPackageProductDependency section */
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
