#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "$0")/.." && pwd)"
: "${CAMERA_JAVA_HOME:=${JAVA_HOME:-}}"
: "${CAMERA_ANDROID_JAR:?Set CAMERA_ANDROID_JAR to Android 16 system API stubs or android-all.jar}"
: "${CAMERA_R8_JAR:?Set CAMERA_R8_JAR to r8.jar}"
phone_java="${CAMERA_JAVA_HOME:+$CAMERA_JAVA_HOME/bin/}java"
phone_javac="${CAMERA_JAVA_HOME:+$CAMERA_JAVA_HOME/bin/}javac"
phone_jar="${CAMERA_JAVA_HOME:+$CAMERA_JAVA_HOME/bin/}jar"
build_dir="$(mktemp -d)"
trap 'rm -rf "$build_dir"' EXIT
mkdir -p "$build_dir/classes" "$build_dir/tests" "$build_dir/dex" "$project_dir/src/web/public/phone"
find "$project_dir/native/android/phone/src" -name '*.java' -print > "$build_dir/sources"
"$phone_javac" --release 17 -Xlint:deprecation -cp "$CAMERA_ANDROID_JAR" -d "$build_dir/classes" @"$build_dir/sources"
"$phone_javac" --release 17 -cp "$build_dir/classes:$CAMERA_ANDROID_JAR" \
  -d "$build_dir/tests" "$project_dir/native/android/phone/test/com/webadb/phone/AudioPolicyRouteTest.java"
"$phone_java" -cp "$build_dir/tests:$build_dir/classes:$CAMERA_ANDROID_JAR" com.webadb.phone.AudioPolicyRouteTest
"$phone_jar" --create --file "$build_dir/classes.jar" --no-manifest --date=2020-01-01T00:00:00Z -C "$build_dir/classes" .
jdk_lib=()
if [[ -n "$CAMERA_JAVA_HOME" ]]; then jdk_lib=(--lib "$CAMERA_JAVA_HOME"); fi
"$phone_java" -cp "$CAMERA_R8_JAR" com.android.tools.r8.D8 --min-api 30 \
  --lib "$CAMERA_ANDROID_JAR" "${jdk_lib[@]}" --output "$build_dir/dex" "$build_dir/classes.jar"
"$phone_jar" --create --file "$project_dir/src/web/public/phone/webadb-phone.jar" --no-manifest --date=2020-01-01T00:00:00Z -C "$build_dir/dex" .
echo "Built $project_dir/src/web/public/phone/webadb-phone.jar"
