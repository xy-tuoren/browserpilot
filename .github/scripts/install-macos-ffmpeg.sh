#!/usr/bin/env bash
set -euo pipefail

# Homebrew no longer provides an Intel macOS bottle. Use the standalone
# executable from the pinned imageio-ffmpeg wheel, only on the test runner.
case "$(uname -m)" in
  x86_64)
    url='https://files.pythonhosted.org/packages/9a/ba/3fec33193ac1ac28eb1a096d753955fa1db6cb09affc9eb935f3f6abbb2f/imageio_ffmpeg-0.8.2-py3-none-macosx_10_13_x86_64.whl'
    sha256='f9cbd6416cf0238f0e94167d91b3326b22d4588eeae1fd788c2e7cac9fc0c7c5'
    ;;
  arm64)
    url='https://files.pythonhosted.org/packages/dc/4d/6dd3d55215c69761ffcdd5042ac761cc8b70f2777f363e0e7850336523d0/imageio_ffmpeg-0.8.2-py3-none-macosx_12_0_arm64.whl'
    sha256='113f7c0b6ea4bbc67005ddb0d8b63ed27a35b01c13c79ea9c459442f627aa4f3'
    ;;
  *) echo "Unsupported macOS architecture" >&2; exit 1 ;;
esac

bin="$(mktemp -d "$RUNNER_TEMP/ffmpeg.XXXXXXXX")"
curl --fail --location --silent --show-error --retry 3 "$url" -o "$bin/ffmpeg.whl"
printf '%s  %s\n' "$sha256" "$bin/ffmpeg.whl" | shasum -a 256 -c -
unzip -p "$bin/ffmpeg.whl" 'imageio_ffmpeg/binaries/ffmpeg-*' > "$bin/ffmpeg"
chmod +x "$bin/ffmpeg"
"$bin/ffmpeg" -version
echo "$bin" >> "$GITHUB_PATH"
