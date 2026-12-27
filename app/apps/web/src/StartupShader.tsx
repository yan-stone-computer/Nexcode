import { useEffect, useRef } from "react";
import {
  ShaderFitOptions,
  ShaderMount,
  getShaderColorFromString,
  meshGradientFragmentShader
} from "@paper-design/shaders";

function shaderPixelBudget() {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  const device = navigator as Navigator & { deviceMemory?: number };
  if (connection?.saveData || (device.deviceMemory || 8) <= 2 || (navigator.hardwareConcurrency || 8) <= 2) return 0;

  const probe = document.createElement("canvas");
  const gl = probe.getContext("webgl2", { failIfMajorPerformanceCaveat: true });
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  if (gl) return 1_500_000;

  // 桌面壳为稳定性关闭了硬件 GPU，启动页允许短暂使用 SwiftShader；应用加载后组件会立即销毁。
  if (navigator.userAgent.includes("Electron")) {
    const softwareProbe = document.createElement("canvas");
    const software = softwareProbe.getContext("webgl2");
    software?.getExtension("WEBGL_lose_context")?.loseContext();
    if (software) return 650_000;
  }
  return 0;
}

export function StartupShader() {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const maxPixelCount = shaderPixelBudget();
    if (!host.current || !maxPixelCount) return;
    let mount: ShaderMount | undefined;
    try {
      const colors = ["#fafaf9", "#ededeb", "#d4d4d1", "#e2e2df", "#f6f6f4"];
      mount = new ShaderMount(
        host.current,
        meshGradientFragmentShader,
        {
          u_colors: colors.map(getShaderColorFromString),
          u_colorsCount: colors.length,
          u_distortion: 0.53,
          u_swirl: 0.2,
          u_grainMixer: 0.015,
          u_grainOverlay: 0.02,
          u_fit: ShaderFitOptions.cover,
          u_scale: 1.05,
          u_rotation: 0,
          u_offsetX: 0,
          u_offsetY: 0,
          u_originX: 0.5,
          u_originY: 0.5,
          u_worldWidth: 0,
          u_worldHeight: 0
        },
        { alpha: true, antialias: false, depth: false, stencil: false, powerPreference: "low-power" },
        0.065,
        0,
        1,
        maxPixelCount
      );
      host.current.classList.add("is-live");
    } catch {
      mount = undefined;
    }
    return () => mount?.dispose();
  }, []);

  return <div ref={host} className="startup-atmosphere" aria-hidden="true" />;
}
