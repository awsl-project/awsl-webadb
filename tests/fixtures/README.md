# Test fixtures

Run the fixture tests from the repository root.

```bash
bun test tests/android-xml.test.ts tests/camera-source.test.ts
```

| File | Purpose | Requirements |
| --- | --- | --- |
| [multiple-namespaces.xml.gz](multiple-namespaces.xml.gz) | [Android XML tests](../android-xml.test.ts) decompress a binary Android manifest, read namespaced attributes and verify resource references. | Keep the binary encoding and gzip wrapper. A text XML export cannot exercise the binary parser. |
| [camera-red.png](camera-red.png) | [Camera source tests](../camera-source.test.ts) use a solid red 16 × 8 image to distinguish the source from black padding and check output dimensions. | Put `ffmpeg` on PATH. Tests that encode or decode media are skipped when it is unavailable. |

The manifest comes from [xdevl/node-apk](https://github.com/xdevl/node-apk/blob/master/test/resources/AndroidManifest.xml). Copyright 2019 XdevL. Distributed under the [MIT license](LICENSE.node-apk).

Keep private captures, messages, pairing codes and credentials out of fixtures. For documentation images, see the [screenshot checklist](../../docs/verification.md#截图维护).
