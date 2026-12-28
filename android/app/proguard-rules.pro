# ---- RokBot App Core & JNI ----
-keep class dev.rokbot.nativeapp.** { *; }
-keep class dev.grokbot.local.** { *; }
-keep class dev.rokbot.app.BuildConfig { *; }
-keep class dev.rokbot.app.RokBotApp { *; }
-keep class dev.rokbot.app.NativeActivityLauncher { *; }

# Keep all native JNI methods
-keepclasseswithmembers class * {
    native <methods>;
}

# ---- App Data, Model, Protocol & Network Packages ----
-keep class dev.rokbot.app.data.model.** { *; }
-keep class dev.rokbot.app.data.local.** { *; }
-keep class dev.rokbot.app.data.remote.** { *; }
-keep class dev.rokbot.app.data.repo.** { *; }
-keep class dev.rokbot.design.tokens.** { *; }
-keep class dev.rokbot.app.ui.chat.MarkdownBlock** { *; }
-keep class dev.rokbot.app.ui.chat.TableAlign { *; }

# ---- Attributes for Serialization, Room & Stack Traces ----
-keepattributes *Annotation*, InnerClasses, Signature, EnclosingMethod, Exceptions, SourceFile, LineNumberTable

# ---- Kotlinx Serialization ----
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class dev.rokbot.app.**$$serializer { *; }
-keepclassmembers class dev.rokbot.app.** {
    *** Companion;
}
-keepclasseswithmembers class dev.rokbot.app.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep @kotlinx.serialization.Serializable class * { *; }
-keepclassmembers class * {
    @kotlinx.serialization.Serializable <fields>;
    @kotlinx.serialization.SerialName <fields>;
}
-if @kotlinx.serialization.Serializable class **
-keepclassmembers class <1> {
    static <1>$Companion Companion;
}
-if @kotlinx.serialization.Serializable class **
-keepclassmembers class <1>$Companion {
    kotlinx.serialization.KSerializer serializer(...);
}
-if @kotlinx.serialization.Serializable class **
-keep,includedescriptorclasses class <1>$$serializer { *; }

# Preserve enums used by serialization, state machines, and UI models
-keepclassmembers enum * {
    public static **[] values();
    public static ** valueOf(java.lang.String);
}

# ---- Room Database, Entities & DAOs ----
-keep class * extends androidx.room.RoomDatabase { *; }
-keep @androidx.room.Entity class * { *; }
-keep @androidx.room.Dao interface * { *; }
-keep @androidx.room.Dao class * { *; }
-keep class dev.rokbot.app.data.local.*_Impl { *; }
-keepclassmembers class * {
    @androidx.room.* <methods>;
    @androidx.room.* <fields>;
}
-dontwarn androidx.room.**

# ---- Coroutines ----
-keepnames class kotlinx.coroutines.internal.MainDispatcherFactory {}
-keepnames class kotlinx.coroutines.CoroutineExceptionHandler {}
-keepclassmembers class kotlinx.coroutines.** {
    volatile <fields>;
}
-dontwarn kotlinx.coroutines.**
-dontwarn kotlinx.serialization.**
-dontwarn kotlin.reflect.**

# ---- OkHttp / Okio / Retrofit / TLS Providers ----
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn retrofit2.**
-dontwarn javax.annotation.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
-dontwarn org.codehaus.mojo.animal_sniffer.**

# ---- Jetpack Glance ActionCallbacks (instantiated via reflection) ----
-keep class * implements androidx.glance.appwidget.action.ActionCallback {
    public <init>();
}

# ---- Coil 3 / Media3 / Markdown ----
-dontwarn coil3.**
-dontwarn androidx.media3.**
-dontwarn com.mikepenz.markdown.**
-dontwarn org.intellij.markdown.**
