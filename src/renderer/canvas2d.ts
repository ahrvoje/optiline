/** Canvas 2D renderer for the shared ordered display list. */
import { applyAffine, worldToScreenMatrix } from "@/renderer/camera";
import { BACKGROUND_COLOR, buildDisplayList } from "@/renderer/display-list";
import { TessellationCache } from "@/renderer/ph-tessellate";
import type { RenderScene, TrackRenderer } from "@/renderer/scene";
import { layoutBox, pixelRatio } from "@/ui-view";

export class Canvas2DRenderer implements TrackRenderer {
  readonly kind = "canvas2d" as const;
  readonly #canvas: HTMLCanvasElement;
  readonly #ctx: CanvasRenderingContext2D;
  readonly #cache = new TessellationCache();

  constructor(canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D is not available");
    this.#canvas = canvas;
    this.#ctx = ctx;
  }

  render(scene: RenderScene): void {
    const rect = layoutBox(this.#canvas);
    const width = Math.max(1, rect.width), height = Math.max(1, rect.height);
    const dpr = pixelRatio();
    const pixelW = Math.round(width * dpr), pixelH = Math.round(height * dpr);
    if (this.#canvas.width !== pixelW || this.#canvas.height !== pixelH) {
      this.#canvas.width = pixelW; this.#canvas.height = pixelH;
    }
    const ctx = this.#ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = BACKGROUND_COLOR; ctx.fillRect(0, 0, width, height);
    const m = worldToScreenMatrix(scene.camera, width, height);
    if (scene.workLabel) {
      ctx.save();
      ctx.fillStyle = scene.workLabel === "OPTIMIZING" ? "#ff9a4218" : "#6ed9eb18";
      ctx.font = `800 ${Math.max(34, Math.min(76, width / 10))}px system-ui`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(scene.workLabel, width / 2, height / 2);
      ctx.restore();
    }
    for (const primitive of buildDisplayList(scene, width, height, this.#cache)) {
      if (primitive.kind === "line") {
        if (primitive.pts.length < 4) continue;
        ctx.beginPath();
        for (let i = 0; i + 1 < primitive.pts.length; i += 2) {
          const p = applyAffine(m, primitive.pts[i]!, primitive.pts[i + 1]!);
          if (i === 0) ctx.moveTo(p[0], p[1]); else ctx.lineTo(p[0], p[1]);
        }
        ctx.strokeStyle = primitive.color; ctx.lineWidth = primitive.widthPx;
        ctx.setLineDash(primitive.dash ?? []); ctx.lineJoin = "round"; ctx.lineCap = primitive.flat ? "butt" : "round"; ctx.stroke();
      } else {
        ctx.fillStyle = primitive.color; ctx.setLineDash([]);
        for (let i = 0; i + 5 < primitive.tris.length; i += 6) {
          const a = applyAffine(m, primitive.tris[i]!, primitive.tris[i + 1]!);
          const b = applyAffine(m, primitive.tris[i + 2]!, primitive.tris[i + 3]!);
          const c = applyAffine(m, primitive.tris[i + 4]!, primitive.tris[i + 5]!);
          ctx.beginPath();ctx.moveTo(a[0],a[1]);ctx.lineTo(b[0],b[1]);ctx.lineTo(c[0],c[1]);ctx.closePath();ctx.fill();
        }
      }
    }
    if (scene.editNodes && scene.editNodes.length > 0) {
      ctx.setLineDash([]); ctx.lineWidth = 1; ctx.strokeStyle = "#ff9a4277";
      ctx.beginPath();
      for (let i = 0; i <= scene.editNodes.length; i++) {
        const node = scene.editNodes[i % scene.editNodes.length]!;
        const p = applyAffine(m, node[0], node[1]);
        if (i === 0) ctx.moveTo(p[0], p[1]); else ctx.lineTo(p[0], p[1]);
      }
      ctx.stroke();
      for (const node of scene.editNodes) {
        const p = applyAffine(m, node[0], node[1]);
        ctx.beginPath(); ctx.arc(p[0], p[1], 4.5, 0, 2 * Math.PI);
        ctx.fillStyle = "#12161b"; ctx.fill();
        ctx.strokeStyle = "#ffad66"; ctx.lineWidth = 1.5; ctx.stroke();
      }
    }
    if (scene.zones) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.font = "700 11px system-ui"; ctx.textBaseline = "middle"; ctx.textAlign = "center";
      for (const label of scene.zones.labels) {
        const p = applyAffine(m, label.x, label.y), w = ctx.measureText(label.text).width;
        ctx.fillStyle = label.selected ? "#ffffff" : "#0c1015cc"; ctx.fillRect(p[0] - w / 2 - 4, p[1] - 8, w + 8, 16);
        ctx.fillStyle = label.selected ? "#0c1015" : "#9fd0ff"; ctx.fillText(label.text, p[0], p[1]);
      }
      ctx.textAlign = "start";
    }
    ctx.setTransform(dpr,0,0,dpr,0,0);ctx.font="700 12px system-ui";ctx.textBaseline="middle";
    for (const label of scene.labels) {const p=applyAffine(m,label.x,label.y),x=p[0]+14,y=p[1]-20,w=ctx.measureText(label.text).width;ctx.fillStyle="#0c1015dd";ctx.fillRect(x-4,y-9,w+8,18);ctx.fillStyle="#f6f8fa";ctx.fillText(label.text,x,y);}
  }

  dispose(): void { /* no retained GPU resources */ }
}
