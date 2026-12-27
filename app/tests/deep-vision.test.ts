import assert from "node:assert/strict";
import { test } from "node:test";
import { visionEvidence } from "../packages/core/vision.ts";

test("本地 CNN 的分类与检测框作为独立辅助证据保留", () => {
  const evidence = visionEvidence(0, {
    ok: true,
    text: "保存失败：HTTP 401",
    engine: "Windows OCR",
    quality: 0.9,
    trusted: true
  }, "<transcript>保存失败：HTTP 401</transcript><scene>页面有提示框</scene>", undefined, {
    ok: true,
    engine: "torchvision MobileNetV3 + SSDLite",
    device: "cpu",
    image: { width: 1280, height: 720 },
    quality: { brightness: 151.2, contrast: 48.6 },
    classification: [{ label: "desktop computer", score: 0.81 }],
    detections: [{ label: "laptop", score: 0.72, box: { x1: 20, y1: 30, x2: 800, y2: 500 } }]
  });

  assert.match(evidence, /本地 CNN 辅助观察/);
  assert.match(evidence, /desktop computer：81\.0%/);
  assert.match(evidence, /laptop：72\.0%/);
  assert.match(evidence, /不是事实概率/);
});
