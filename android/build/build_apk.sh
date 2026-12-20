#!/bin/sh
# Сборка LoliCode-1.0.apk из android/ (запускать внутри Alpine с Java 17 и нашими инструментами).
set -eu

ROOT="${LOLICODE_ROOT:-/storage/emulated/0/LoliCode}"
PROJ="$ROOT/android"
WORK="${BUILD_WORK:-/tmp/apkbuild/build}"
TU="${TERMUX_PREFIX:-/tmp/apkbuild/tu/data/data/com.termux/files/usr}"
ANDROID_JAR="${ANDROID_JAR:-/tmp/apkbuild/platform-35/android.jar}"
KEYSTORE="$PROJ/lolicode-demo.keystore"
OUT="$ROOT/LoliCode-1.0.apk"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
VERSION_CODE=8
VERSION_NAME=1.0

rm -rf "$WORK"
mkdir -p "$WORK/compiled" "$WORK/gen" "$WORK/classes" "$WORK/dex"

echo "[1/7] aapt2 compile"
LD_LIBRARY_PATH="$TU/lib" "$TU/bin/aapt2" compile --dir "$PROJ/res" -o "$WORK/compiled/res.zip"

echo "[2/7] aapt2 link"
LD_LIBRARY_PATH="$TU/lib" "$TU/bin/aapt2" link \
  -o "$WORK/base.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$PROJ/AndroidManifest.xml" \
  -A "$PROJ/assets" \
  -R "$WORK/compiled/res.zip" \
  --java "$WORK/gen" \
  --min-sdk-version 24 \
  --target-sdk-version 34 \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION_NAME" \
  -0 gz -0 tgz -0 webp -0 woff2 \
  --auto-add-overlay

echo "[3/7] javac"
find "$WORK/gen" "$PROJ/src" -name '*.java' > "$WORK/sources.txt"
javac -encoding UTF-8 -source 8 -target 8 -bootclasspath "$ANDROID_JAR" -d "$WORK/classes" @"$WORK/sources.txt"

echo "[4/7] d8"
find "$WORK/classes" -name '*.class' > "$WORK/classes.txt"
java -cp "$TU/share/java/d8.jar" com.android.tools.r8.D8 \
  --min-api 24 --lib "$ANDROID_JAR" --output "$WORK/dex" @"$WORK/classes.txt"

echo "[5/7] pack + align"
python3 "$SCRIPT_DIR/pack_apk.py" "$WORK/base.apk" "$WORK/dex/classes.dex" classes.dex "$WORK/unsigned.apk" "$PROJ/jniLibs/arm64-v8a"

if [ ! -f "$KEYSTORE" ]; then
  echo "[6/7] keytool: создаю ключ"
  keytool -genkeypair -v \
    -keystore "$KEYSTORE" -storepass lolicode -keypass lolicode \
    -alias lolicode -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=LoliCode, OU=App, O=LoliCode, L=Mobile, C=RU" >/dev/null
fi
echo "[6/7] apksigner sign"
rm -f "$OUT" "$OUT.idsig"
java -jar "$TU/share/java/apksigner.jar" sign \
  --ks "$KEYSTORE" --ks-key-alias lolicode \
  --ks-pass pass:lolicode --key-pass pass:lolicode \
  --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true \
  --v4-signing-enabled false \
  --alignment-preserved true \
  --out "$OUT" "$WORK/unsigned.apk"
rm -f "$OUT.idsig"

echo "[7/7] apksigner verify"
java -jar "$TU/share/java/apksigner.jar" verify --verbose --min-sdk-version 21 --print-certs "$OUT" | head -30
ls -lh "$OUT"
