set -eu
cd "$(dirname "$0")"
sdk=${ANDROID_HOME:?}
export PATH="$sdk/build-tools/34.0.0:$PATH"
jar="$sdk/platforms/android-34/android.jar"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
javac --release 11 -cp "$jar" -d "$out" Probe.java
d8 --min-api 26 --lib "$jar" --output "$out" "$out"/ai/opencode/remote/probe/*.class
aapt package -M AndroidManifest.xml -I "$jar" -S res -A assets -F "$out/base.apk"
(cd "$out"; aapt add base.apk classes.dex)
zipalign 4 "$out/base.apk" "$out/aligned.apk"
apksigner sign --ks "$HOME/.android/debug.keystore" --ks-pass pass:android --out probe.apk "$out/aligned.apk"
apksigner verify probe.apk
