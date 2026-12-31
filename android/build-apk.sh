#!/usr/bin/env bash
# Build a debug G7gram APK (WebView wrapper) without Gradle.
# Needs: JDK 17 (JAVA_HOME) + Android SDK platform 34 & build-tools 34 (ANDROID_SDK_ROOT).
set -euo pipefail
cd "$(dirname "$0")"
: "${JAVA_HOME:?set JAVA_HOME to a JDK 17}"
: "${ANDROID_SDK_ROOT:?set ANDROID_SDK_ROOT to the Android SDK}"
export PATH="$JAVA_HOME/bin:$PATH"
BT="$ANDROID_SDK_ROOT/build-tools/34.0.0"
AJAR="$ANDROID_SDK_ROOT/platforms/android-34/android.jar"
OUT="${1:-$HOME/workspace/your_files/G7gram-debug.apk}"
WORK="$(mktemp -d)"
mkdir -p "$WORK/assets" "$WORK/classes" "$(dirname "$OUT")"
cp ../index.html ../logo.svg ../logo.png "$WORK/assets/"
"$BT/aapt2" compile --dir res -o "$WORK/res.zip"
"$BT/aapt2" link -o "$WORK/unsigned.apk" -I "$AJAR" --manifest AndroidManifest.xml \
  -A "$WORK/assets" "$WORK/res.zip" --min-sdk-version 24 --target-sdk-version 34 --version-code 10 --version-name 0.10
"$JAVA_HOME/bin/javac" -encoding UTF-8 -source 8 -target 8 -bootclasspath "$AJAR" -d "$WORK/classes" src/com/g7gram/app/MainActivity.java
"$BT/d8" --lib "$AJAR" --output "$WORK" "$WORK"/classes/com/g7gram/app/*.class
(cd "$WORK" && zip -q unsigned.apk classes.dex)
"$BT/zipalign" -f 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"
if [ ! -f debug.keystore ]; then
  "$JAVA_HOME/bin/keytool" -genkeypair -keystore debug.keystore -storepass android -keypass android \
    -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=G7gram Debug,O=G7gram,C=IQ"
fi
"$BT/apksigner" sign --ks debug.keystore --ks-pass pass:android --key-pass pass:android --out "$OUT" "$WORK/aligned.apk"
"$BT/apksigner" verify --verbose "$OUT"
ls -lh "$OUT"
