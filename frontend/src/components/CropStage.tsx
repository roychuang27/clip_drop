import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { clamp, type NormCrop } from '../lib/imagePipeline';

interface CropStageProps {
  sourceCanvas: HTMLCanvasElement | null;
  imageKey: string;
  fineAngle: number;
  crop: NormCrop;
  aspectRatio: number | null;
  outputW: number;
  outputH: number;
  onCropChange: (next: NormCrop) => void;
  onCropComplete: () => void;
}

type HandleDir = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

interface ViewTransform {
  scale: number;
  tx: number;
  ty: number;
}

interface Point {
  x: number;
  y: number;
}

const SETTLE_DELAY_MS = 280;
const ANIM_DURATION_MS = 320;
const FULL_CROP: NormCrop = { x: 0, y: 0, w: 1, h: 1 };

function easeOutQuart(t: number): number {
  return 1 - Math.pow(1 - t, 3.5);
}

function getStagePadding(stageW: number): { padX: number; padY: number } {
  return {
    padX: stageW < 500 ? 22 : 44,
    padY: stageW < 500 ? 32 : 44,
  };
}

function getScaleBounds(imgW: number, imgH: number, stageW: number, stageH: number) {
  const { padX, padY } = getStagePadding(stageW);
  const availW = Math.max(80, stageW - padX * 2);
  const availH = Math.max(80, stageH - padY * 2);
  const baseScale = Math.min(availW / imgW, availH / imgH);
  const maxScale = Math.max(baseScale * 8, 4);
  return { availW, availH, baseScale, maxScale };
}

function computeFitView(
  targetCrop: NormCrop,
  imgW: number,
  imgH: number,
  stageW: number,
  stageH: number
): ViewTransform {
  const { availW, availH, baseScale, maxScale } = getScaleBounds(imgW, imgH, stageW, stageH);
  const cropImgW = Math.max(1, targetCrop.w * imgW);
  const cropImgH = Math.max(1, targetCrop.h * imgH);
  const scale = clamp(Math.min(availW / cropImgW, availH / cropImgH), baseScale, maxScale);
  const cx = (targetCrop.x + targetCrop.w / 2) * imgW;
  const cy = (targetCrop.y + targetCrop.h / 2) * imgH;
  return {
    scale,
    tx: stageW / 2 - cx * scale,
    ty: stageH / 2 - cy * scale,
  };
}

function cropNearlyEqual(a: NormCrop, b: NormCrop): boolean {
  return (
    Math.abs(a.x - b.x) < 1e-4 &&
    Math.abs(a.y - b.y) < 1e-4 &&
    Math.abs(a.w - b.w) < 1e-4 &&
    Math.abs(a.h - b.h) < 1e-4
  );
}

export function CropStage({
  sourceCanvas,
  imageKey,
  fineAngle,
  crop,
  aspectRatio,
  outputW,
  outputH,
  onCropChange,
  onCropComplete,
}: CropStageProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const displayCanvasRef = useRef<HTMLCanvasElement>(null);

  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [view, setView] = useState<ViewTransform>({ scale: 1, tx: 0, ty: 0 });
  const [isInteracting, setIsInteracting] = useState(false);
  const [activeHandle, setActiveHandle] = useState<HandleDir | null>(null);
  const [showFullOverview, setShowFullOverview] = useState(false);

  // Refs for smooth 60fps pointer & animation math without stale closures
  const viewRef = useRef<ViewTransform>(view);
  const cropRef = useRef<NormCrop>(crop);
  const stageSizeRef = useRef(stageSize);
  const sourceCanvasRef = useRef(sourceCanvas);
  const aspectRatioRef = useRef(aspectRatio);
  const isInteractingRef = useRef(false);
  const lastEmittedCropRef = useRef<NormCrop | null>(null);

  const animFrameRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const wheelSettleTimerRef = useRef<number | null>(null);
  const edgeZoomFrameRef = useRef<number | null>(null);

  // Active gesture refs
  const pointersRef = useRef<Map<number, Point>>(new Map());
  const gestureRef = useRef<
    | {
        mode: 'handle';
        handle: HandleDir;
        pointerId: number;
        startClientX: number;
        startClientY: number;
        lastClientX: number;
        lastClientY: number;
        startCrop: NormCrop;
        startView: ViewTransform;
      }
    | {
        mode: 'pan';
        pointerId: number;
        startClientX: number;
        startClientY: number;
        startCrop: NormCrop;
        startView: ViewTransform;
      }
    | {
        mode: 'pinch';
        prevDist: number;
        prevMidX: number;
        prevMidY: number;
      }
    | null
  >(null);

  // Track previous imageKey / fineAngle / sourceCanvas for instant vs animated fit
  const prevImageKeyRef = useRef(imageKey);
  const prevFineAngleRef = useRef(fineAngle);
  const prevSourceCanvasRef = useRef(sourceCanvas);
  const showFullOverviewRef = useRef(showFullOverview);
  const hasInitializedViewRef = useRef(false);

  cropRef.current = crop;
  stageSizeRef.current = stageSize;
  sourceCanvasRef.current = sourceCanvas;
  aspectRatioRef.current = aspectRatio;
  showFullOverviewRef.current = showFullOverview;

  const setViewImmediate = useCallback((next: ViewTransform) => {
    viewRef.current = next;
    setView(next);
  }, []);

  const cancelTimersAndAnim = useCallback(() => {
    if (animFrameRef.current !== null) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    if (wheelSettleTimerRef.current !== null) {
      window.clearTimeout(wheelSettleTimerRef.current);
      wheelSettleTimerRef.current = null;
    }
    if (edgeZoomFrameRef.current !== null) {
      cancelAnimationFrame(edgeZoomFrameRef.current);
      edgeZoomFrameRef.current = null;
    }
  }, []);

  const animateViewTo = useCallback(
    (target: ViewTransform, durationMs = ANIM_DURATION_MS) => {
      if (animFrameRef.current !== null) {
        cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = null;
      }
      const from = viewRef.current;
      const dist =
        Math.abs(target.tx - from.tx) +
        Math.abs(target.ty - from.ty) +
        Math.abs(target.scale - from.scale) * 200;

      if (durationMs <= 0 || dist < 0.6) {
        setViewImmediate(target);
        return;
      }

      const startTime = performance.now();
      const tick = (now: number) => {
        const rawT = clamp((now - startTime) / durationMs, 0, 1);
        const t = easeOutQuart(rawT);
        const next: ViewTransform = {
          scale: from.scale + (target.scale - from.scale) * t,
          tx: from.tx + (target.tx - from.tx) * t,
          ty: from.ty + (target.ty - from.ty) * t,
        };
        setViewImmediate(next);
        if (rawT < 1) {
          animFrameRef.current = requestAnimationFrame(tick);
        } else {
          animFrameRef.current = null;
        }
      };
      animFrameRef.current = requestAnimationFrame(tick);
    },
    [setViewImmediate]
  );

  const fitToCrop = useCallback(
    (targetCrop: NormCrop, animate: boolean) => {
      const sc = sourceCanvasRef.current;
      const { width: stageW, height: stageH } = stageSizeRef.current;
      if (!sc || stageW <= 0 || stageH <= 0) return;
      const target = computeFitView(targetCrop, sc.width, sc.height, stageW, stageH);
      animateViewTo(target, animate ? ANIM_DURATION_MS : 0);
    },
    [animateViewTo]
  );

  const scheduleSettleFit = useCallback(
    (delayMs = SETTLE_DELAY_MS) => {
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current);
      }
      settleTimerRef.current = window.setTimeout(() => {
        settleTimerRef.current = null;
        if (isInteractingRef.current) return;
        setShowFullOverview(false);
        fitToCrop(cropRef.current, true);
      }, delayMs);
    },
    [fitToCrop]
  );

  // Cleanup animations/timers on unmount
  useEffect(() => cancelTimersAndAnim, [cancelTimersAndAnim]);

  // Observe stage container size
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      setStageSize({ width: rect.width, height: rect.height });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Paint sourceCanvas into displayCanvas whenever source changes or canvas mounts
  const hasStageSize = stageSize.width > 0 && stageSize.height > 0;
  useEffect(() => {
    const target = displayCanvasRef.current;
    if (!target || !sourceCanvas) return;
    if (target.width !== sourceCanvas.width || target.height !== sourceCanvas.height) {
      target.width = sourceCanvas.width;
      target.height = sourceCanvas.height;
    }
    const ctx = target.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, target.width, target.height);
    ctx.drawImage(sourceCanvas, 0, 0);
  }, [sourceCanvas, hasStageSize]);

  // Auto-fit on mount, new image, straighten slider, rotate, or external crop preset
  useEffect(() => {
    const { width: stageW, height: stageH } = stageSizeRef.current;
    if (!sourceCanvas || stageW <= 0 || stageH <= 0) return;

    const imageChanged = prevImageKeyRef.current !== imageKey;
    const angleChanged = Math.abs(prevFineAngleRef.current - fineAngle) > 1e-4;
    const sourceChanged = prevSourceCanvasRef.current !== sourceCanvas;
    prevImageKeyRef.current = imageKey;
    prevFineAngleRef.current = fineAngle;
    prevSourceCanvasRef.current = sourceCanvas;

    if (!hasInitializedViewRef.current || imageChanged) {
      hasInitializedViewRef.current = true;
      cancelTimersAndAnim();
      setShowFullOverview(false);
      fitToCrop(crop, false);
      return;
    }

    if (angleChanged) {
      cancelTimersAndAnim();
      fitToCrop(showFullOverviewRef.current ? FULL_CROP : crop, false);
      return;
    }

    if (!isInteractingRef.current) {
      const fromSelf =
        !sourceChanged &&
        lastEmittedCropRef.current !== null &&
        cropNearlyEqual(lastEmittedCropRef.current, crop);
      if (!fromSelf) {
        setShowFullOverview(false);
        fitToCrop(crop, true);
      }
    }
  }, [sourceCanvas, imageKey, fineAngle, crop, cancelTimersAndAnim, fitToCrop]);

  // Snap fit on stage resize (e.g. orientation change / window resize / initial layout)
  useEffect(() => {
    if (!sourceCanvasRef.current || stageSize.width <= 0 || stageSize.height <= 0) return;
    if (isInteractingRef.current) return;
    hasInitializedViewRef.current = true;
    fitToCrop(showFullOverviewRef.current ? FULL_CROP : cropRef.current, false);
  }, [stageSize.width, stageSize.height, fitToCrop]);

  const emitCrop = useCallback(
    (next: NormCrop) => {
      lastEmittedCropRef.current = next;
      cropRef.current = next;
      onCropChange(next);
    },
    [onCropChange]
  );

  // Compute updated crop from handle drag in image pixel coordinates
  const applyHandleDrag = useCallback(
    (
      handle: HandleDir,
      clientX: number,
      clientY: number,
      startClientX: number,
      startClientY: number,
      startCrop: NormCrop,
      startView: ViewTransform,
      currentView: ViewTransform
    ) => {
      const sc = sourceCanvasRef.current;
      const stageEl = containerRef.current;
      if (!sc || !stageEl) return;

      const imgW = sc.width;
      const imgH = sc.height;
      const rect = stageEl.getBoundingClientRect();

      // Convert start and current pointer positions to image pixels
      // (using startView for start point and currentView for current point so edge-zoom stays locked to cursor!)
      const startImgX = (startClientX - rect.left - startView.tx) / startView.scale;
      const startImgY = (startClientY - rect.top - startView.ty) / startView.scale;
      const currImgX = (clientX - rect.left - currentView.tx) / currentView.scale;
      const currImgY = (clientY - rect.top - currentView.ty) / currentView.scale;

      const dxImg = currImgX - startImgX;
      const dyImg = currImgY - startImgY;

      const startL = startCrop.x * imgW;
      const startT = startCrop.y * imgH;
      const startR = (startCrop.x + startCrop.w) * imgW;
      const startB = (startCrop.y + startCrop.h) * imgH;

      const minPx = Math.min(Math.max(12, 28 / currentView.scale), Math.min(imgW, imgH) * 0.45);
      const R = aspectRatioRef.current;

      let left = startL;
      let top = startT;
      let right = startR;
      let bottom = startB;

      if (!R) {
        // Free aspect ratio
        if (handle.includes('w')) left = clamp(startL + dxImg, 0, startR - minPx);
        if (handle.includes('e')) right = clamp(startR + dxImg, startL + minPx, imgW);
        if (handle.includes('n')) top = clamp(startT + dyImg, 0, startB - minPx);
        if (handle.includes('s')) bottom = clamp(startB + dyImg, startT + minPx, imgH);
      } else {
        // Locked aspect ratio (R = w / h in image pixels)
        const isCorner = handle.length === 2;
        if (isCorner) {
          const anchorX = handle.includes('w') ? startR : startL;
          const anchorY = handle.includes('n') ? startB : startT;
          const maxW = handle.includes('w') ? anchorX : imgW - anchorX;
          const maxH = handle.includes('n') ? anchorY : imgH - anchorY;
          const effectiveMaxW = Math.min(maxW, maxH * R);
          const effectiveMinW = Math.min(Math.max(minPx, minPx * R), effectiveMaxW);

          const rawW = handle.includes('w') ? anchorX - (startL + dxImg) : startR + dxImg - anchorX;
          const rawH = handle.includes('n') ? anchorY - (startT + dyImg) : startB + dyImg - anchorY;
          const chosenW = Math.abs(dxImg) >= Math.abs(dyImg) * R ? rawW : rawH * R;

          const w = clamp(chosenW, effectiveMinW, effectiveMaxW);
          const h = w / R;
          left = handle.includes('w') ? anchorX - w : anchorX;
          right = left + w;
          top = handle.includes('n') ? anchorY - h : anchorY;
          bottom = top + h;
        } else if (handle === 'w' || handle === 'e') {
          const anchorX = handle === 'w' ? startR : startL;
          const cy = (startT + startB) / 2;
          const maxW = Math.min(handle === 'w' ? anchorX : imgW - anchorX, imgH * R);
          const effectiveMinW = Math.min(Math.max(minPx, minPx * R), maxW);
          const rawW = handle === 'w' ? anchorX - (startL + dxImg) : startR + dxImg - anchorX;
          const w = clamp(rawW, effectiveMinW, maxW);
          const h = w / R;
          left = handle === 'w' ? anchorX - w : anchorX;
          right = left + w;
          top = clamp(cy - h / 2, 0, imgH - h);
          bottom = top + h;
        } else {
          // 'n' or 's'
          const anchorY = handle === 'n' ? startB : startT;
          const cx = (startL + startR) / 2;
          const maxH = Math.min(handle === 'n' ? anchorY : imgH - anchorY, imgW / R);
          const effectiveMinH = Math.min(Math.max(minPx, minPx / R), maxH);
          const rawH = handle === 'n' ? anchorY - (startT + dyImg) : startB + dyImg - anchorY;
          const h = clamp(rawH, effectiveMinH, maxH);
          const w = h * R;
          top = handle === 'n' ? anchorY - h : anchorY;
          bottom = top + h;
          left = clamp(cx - w / 2, 0, imgW - w);
          right = left + w;
        }
      }

      const next: NormCrop = {
        x: clamp(left / imgW, 0, 1),
        y: clamp(top / imgH, 0, 1),
        w: clamp((right - left) / imgW, 0.01, 1),
        h: clamp((bottom - top) / imgH, 0.01, 1),
      };
      emitCrop(next);
    },
    [emitCrop]
  );

  // Smart edge-push zoom-out loop while dragging a handle toward the viewport edge when zoomed in
  const startEdgeZoomLoop = useCallback(() => {
    if (edgeZoomFrameRef.current !== null) return;

    const step = () => {
      const g = gestureRef.current;
      const sc = sourceCanvasRef.current;
      const stageEl = containerRef.current;
      if (!g || g.mode !== 'handle' || !sc || !stageEl) {
        edgeZoomFrameRef.current = null;
        return;
      }

      const { width: stageW, height: stageH } = stageSizeRef.current;
      const { baseScale } = getScaleBounds(sc.width, sc.height, stageW, stageH);
      const v = viewRef.current;

      if (v.scale > baseScale * 1.02) {
        const rect = stageEl.getBoundingClientRect();
        const sx = g.lastClientX - rect.left;
        const sy = g.lastClientY - rect.top;
        const margin = 28;
        const c = cropRef.current;

        const pushingLeft = g.handle.includes('w') && sx < margin && c.x > 0.002;
        const pushingRight = g.handle.includes('e') && sx > stageW - margin && c.x + c.w < 0.998;
        const pushingTop = g.handle.includes('n') && sy < margin && c.y > 0.002;
        const pushingBottom = g.handle.includes('s') && sy > stageH - margin && c.y + c.h < 0.998;

        if (pushingLeft || pushingRight || pushingTop || pushingBottom) {
          const nextScale = Math.max(baseScale, v.scale * 0.982);
          const ratio = nextScale / v.scale;
          // Zoom out gently toward stage center so the surrounding image smoothly comes into view
          const cx = stageW / 2;
          const cy = stageH / 2;
          const nextView: ViewTransform = {
            scale: nextScale,
            tx: cx - (cx - v.tx) * ratio,
            ty: cy - (cy - v.ty) * ratio,
          };
          setViewImmediate(nextView);
          applyHandleDrag(
            g.handle,
            g.lastClientX,
            g.lastClientY,
            g.startClientX,
            g.startClientY,
            g.startCrop,
            g.startView,
            nextView
          );
        }
      }

      edgeZoomFrameRef.current = requestAnimationFrame(step);
    };

    edgeZoomFrameRef.current = requestAnimationFrame(step);
  }, [applyHandleDrag, setViewImmediate]);

  // Apply zoom (pinch or mouse wheel) around a screen focal point while keeping crop frame anchored
  const applyZoomAroundPoint = useCallback(
    (factor: number, focalX: number, focalY: number, panDx = 0, panDy = 0) => {
      const sc = sourceCanvasRef.current;
      const { width: stageW, height: stageH } = stageSizeRef.current;
      if (!sc || stageW <= 0 || stageH <= 0) return;

      const imgW = sc.width;
      const imgH = sc.height;
      const { baseScale, maxScale } = getScaleBounds(imgW, imgH, stageW, stageH);
      const v = viewRef.current;
      const c = cropRef.current;

      // Current crop frame in screen space
      const boxL = v.tx + c.x * imgW * v.scale;
      const boxT = v.ty + c.y * imgH * v.scale;

      // Desired new scale clamped by zoom bounds AND by image bounds (newW <= 1, newH <= 1)
      const minScaleForCrop = v.scale * Math.max(c.w, c.h); // zooming out can't make crop > 1.0
      const minAllowedScale = Math.max(baseScale, minScaleForCrop);
      const maxScaleForMinCrop = v.scale * Math.min(c.w / 0.05, c.h / 0.05);
      const maxAllowedScale = Math.min(maxScale, maxScaleForMinCrop);

      const nextScale = clamp(v.scale * factor, minAllowedScale, Math.max(minAllowedScale, maxAllowedScale));
      const actualF = nextScale / v.scale;

      const newW = clamp(c.w / actualF, 0.01, 1);
      const newH = clamp(c.h / actualF, 0.01, 1);

      const rawTx = focalX - (focalX - v.tx) * actualF + panDx;
      const rawTy = focalY - (focalY - v.ty) * actualF + panDy;

      const newX = clamp((boxL - rawTx) / (imgW * nextScale), 0, 1 - newW);
      const newY = clamp((boxT - rawTy) / (imgH * nextScale), 0, 1 - newH);

      // Re-sync tx/ty so the crop box stays rock-solid on screen while image slides/zooms inside it
      const syncedTx = boxL - newX * imgW * nextScale;
      const syncedTy = boxT - newY * imgH * nextScale;

      setShowFullOverview(false);
      setViewImmediate({ scale: nextScale, tx: syncedTx, ty: syncedTy });
      emitCrop({ x: newX, y: newY, w: newW, h: newH });
    },
    [emitCrop, setViewImmediate]
  );

  // Start dragging a specific handle
  const handleHandlePointerDown = (dir: HandleDir, e: React.PointerEvent) => {
    e.stopPropagation();
    const stageEl = containerRef.current;
    if (!stageEl || !sourceCanvasRef.current) return;

    cancelTimersAndAnim();
    stageEl.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    isInteractingRef.current = true;
    setIsInteracting(true);
    setActiveHandle(dir);

    gestureRef.current = {
      mode: 'handle',
      handle: dir,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      lastClientX: e.clientX,
      lastClientY: e.clientY,
      startCrop: { ...cropRef.current },
      startView: { ...viewRef.current },
    };

    startEdgeZoomLoop();
  };

  // Stage pointer down (pan image inside crop frame, or 2-finger pinch)
  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return;
    const stageEl = containerRef.current;
    if (!stageEl || !sourceCanvasRef.current) return;

    cancelTimersAndAnim();
    stageEl.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    isInteractingRef.current = true;
    setIsInteracting(true);

    if (pointersRef.current.size === 2) {
      setActiveHandle(null);
      const pts = Array.from(pointersRef.current.values());
      const rect = stageEl.getBoundingClientRect();
      const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      gestureRef.current = {
        mode: 'pinch',
        prevDist: dist,
        prevMidX: (pts[0].x + pts[1].x) / 2 - rect.left,
        prevMidY: (pts[0].y + pts[1].y) / 2 - rect.top,
      };
    } else if (pointersRef.current.size === 1) {
      gestureRef.current = {
        mode: 'pan',
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startCrop: { ...cropRef.current },
        startView: { ...viewRef.current },
      };
    }
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    const g = gestureRef.current;
    const sc = sourceCanvasRef.current;
    const stageEl = containerRef.current;
    if (!g || !sc || !stageEl) return;

    if (g.mode === 'pinch' && pointersRef.current.size >= 2) {
      const pts = Array.from(pointersRef.current.values());
      const rect = stageEl.getBoundingClientRect();
      const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
      const midY = (pts[0].y + pts[1].y) / 2 - rect.top;

      const factor = dist / g.prevDist;
      const panDx = midX - g.prevMidX;
      const panDy = midY - g.prevMidY;

      applyZoomAroundPoint(factor, midX, midY, panDx, panDy);

      g.prevDist = dist;
      g.prevMidX = midX;
      g.prevMidY = midY;
      return;
    }

    if (g.mode === 'handle' && g.pointerId === e.pointerId) {
      g.lastClientX = e.clientX;
      g.lastClientY = e.clientY;
      applyHandleDrag(
        g.handle,
        e.clientX,
        e.clientY,
        g.startClientX,
        g.startClientY,
        g.startCrop,
        g.startView,
        viewRef.current
      );
      return;
    }

    if (g.mode === 'pan' && g.pointerId === e.pointerId) {
      const dx = e.clientX - g.startClientX;
      const dy = e.clientY - g.startClientY;
      const imgW = sc.width;
      const imgH = sc.height;
      const s = g.startView.scale;

      // Slide the image 1:1 under the finger while keeping the crop frame fixed on screen
      const nextX = clamp(g.startCrop.x - dx / (imgW * s), 0, 1 - g.startCrop.w);
      const nextY = clamp(g.startCrop.y - dy / (imgH * s), 0, 1 - g.startCrop.h);

      const boxL = g.startView.tx + g.startCrop.x * imgW * s;
      const boxT = g.startView.ty + g.startCrop.y * imgH * s;
      const syncedTx = boxL - nextX * imgW * s;
      const syncedTy = boxT - nextY * imgH * s;

      setViewImmediate({ scale: s, tx: syncedTx, ty: syncedTy });
      emitCrop({
        x: nextX,
        y: nextY,
        w: g.startCrop.w,
        h: g.startCrop.h,
      });
    }
  };

  const handleStagePointerUpOrCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(e.pointerId);

    if (pointersRef.current.size === 0) {
      if (edgeZoomFrameRef.current !== null) {
        cancelAnimationFrame(edgeZoomFrameRef.current);
        edgeZoomFrameRef.current = null;
      }
      const hadGesture = gestureRef.current !== null;
      gestureRef.current = null;
      isInteractingRef.current = false;
      setIsInteracting(false);
      setActiveHandle(null);

      if (hadGesture) {
        onCropComplete();
        scheduleSettleFit(SETTLE_DELAY_MS);
      }
    } else if (pointersRef.current.size === 1 && gestureRef.current?.mode === 'pinch') {
      // Transition cleanly from 2-finger pinch back to 1-finger pan
      const [remainingId, pt] = Array.from(pointersRef.current.entries())[0];
      gestureRef.current = {
        mode: 'pan',
        pointerId: remainingId,
        startClientX: pt.x,
        startClientY: pt.y,
        startCrop: { ...cropRef.current },
        startView: { ...viewRef.current },
      };
    }
  };

  // Mouse wheel zoom (desktop ergonomics matching smartphone pinch-to-zoom)
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const stageEl = containerRef.current;
    if (!stageEl || !sourceCanvasRef.current) return;

    cancelTimersAndAnim();
    const rect = stageEl.getBoundingClientRect();
    const focalX = e.clientX - rect.left;
    const focalY = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;

    applyZoomAroundPoint(factor, focalX, focalY);

    wheelSettleTimerRef.current = window.setTimeout(() => {
      wheelSettleTimerRef.current = null;
      onCropComplete();
      fitToCrop(cropRef.current, true);
    }, 320);
  };

  // Toggle between Full Image overview and Auto-Fitted Crop view
  const toggleOverview = () => {
    cancelTimersAndAnim();
    if (showFullOverview) {
      setShowFullOverview(false);
      fitToCrop(cropRef.current, true);
    } else {
      setShowFullOverview(true);
      fitToCrop(FULL_CROP, true);
    }
  };

  // Derived screen geometry for rendering
  const geometry = useMemo(() => {
    if (!sourceCanvas || stageSize.width <= 0 || stageSize.height <= 0) {
      return null;
    }
    const imgW = sourceCanvas.width;
    const imgH = sourceCanvas.height;
    const { baseScale } = getScaleBounds(imgW, imgH, stageSize.width, stageSize.height);
    const zoomRatio = baseScale > 0 ? view.scale / baseScale : 1;

    const cropX = view.tx + crop.x * imgW * view.scale;
    const cropY = view.ty + crop.y * imgH * view.scale;
    const cropW = crop.w * imgW * view.scale;
    const cropH = crop.h * imgH * view.scale;

    const isCroppedRegion = crop.x > 0.004 || crop.y > 0.004 || crop.w < 0.996 || crop.h < 0.996;

    return {
      imgW,
      imgH,
      zoomRatio,
      cropX,
      cropY,
      cropW,
      cropH,
      isCroppedRegion,
    };
  }, [sourceCanvas, stageSize, view, crop]);

  return (
    <div
      ref={containerRef}
      onPointerDown={handleStagePointerDown}
      onPointerMove={handleStagePointerMove}
      onPointerUp={handleStagePointerUpOrCancel}
      onPointerCancel={handleStagePointerUpOrCancel}
      onWheel={handleWheel}
      className="relative flex-1 min-h-0 w-full overflow-hidden touch-none select-none cursor-grab active:cursor-grabbing"
      style={{
        background: 'radial-gradient(circle at center, var(--color-ctp-base) 0%, var(--color-ctp-crust) 100%)',
      }}
    >
      {/* Top-left live crop dimensions & zoom HUD */}
      <div className="pointer-events-none absolute top-2.5 left-3 z-20 flex items-center gap-1.5">
        <span className="rounded-full bg-ctp-base/85 backdrop-blur-md border border-ctp-surface1/80 px-2.5 py-1 text-[11px] font-medium tabular-nums text-ctp-subtext1 shadow-sm">
          {isInteracting ? 'Cropping · ' : ''}
          {outputW} × {outputH} px
        </span>
        {geometry && geometry.zoomRatio > 1.06 && (
          <span className="rounded-full bg-ctp-base/85 backdrop-blur-md border border-ctp-mauve/40 px-2 py-1 text-[11px] font-semibold tabular-nums text-ctp-mauve shadow-sm">
            {geometry.zoomRatio.toFixed(1)}×
          </span>
        )}
      </div>

      {/* Top-right Full Image / Fit Crop toggle when cropped */}
      {geometry && geometry.isCroppedRegion && (
        <div className="absolute top-2.5 right-3 z-20">
          <button
            type="button"
            onClick={toggleOverview}
            className="inline-flex items-center gap-1.5 rounded-full bg-ctp-base/85 backdrop-blur-md border border-ctp-surface1 px-2.5 py-1 text-[11px] font-medium text-ctp-text hover:bg-ctp-surface0 active:scale-95 transition cursor-pointer shadow-sm"
            title={showFullOverview ? 'Zoom to fit crop area' : 'Zoom out to full image'}
          >
            {showFullOverview || geometry.zoomRatio <= 1.06 ? (
              <>
                <Maximize2 className="w-3 h-3 text-ctp-mauve" />
                <span>Fit Crop</span>
              </>
            ) : (
              <>
                <Minimize2 className="w-3 h-3 text-ctp-mauve" />
                <span>Full Image</span>
              </>
            )}
          </button>
        </div>
      )}

      {/* GPU-accelerated transformed image canvas */}
      {sourceCanvas && (
        <canvas
          ref={displayCanvasRef}
          className={`pointer-events-none absolute top-0 left-0 will-change-transform ${
            geometry ? '' : 'invisible'
          }`}
          style={
            geometry
              ? {
                  width: `${geometry.imgW}px`,
                  height: `${geometry.imgH}px`,
                  transformOrigin: '0 0',
                  transform: `translate3d(${view.tx}px, ${view.ty}px, 0) scale(${view.scale})`,
                }
              : undefined
          }
        />
      )}

      {/* Screen-space crisp crop frame overlay (handles & borders never bloat when zoomed!) */}
      {geometry && (
        <div
          className="pointer-events-none absolute z-10"
          style={{
            left: `${geometry.cropX}px`,
            top: `${geometry.cropY}px`,
            width: `${Math.max(1, geometry.cropW)}px`,
            height: `${Math.max(1, geometry.cropH)}px`,
            boxShadow: isInteracting
              ? '0 0 0 9999px rgba(0, 0, 0, 0.48)'
              : '0 0 0 9999px rgba(0, 0, 0, 0.66)',
            transition: 'box-shadow 180ms ease-out',
          }}
        >
          {/* Crisp 1.5px frame border */}
          <div className="absolute inset-0 border-[1.5px] border-ctp-text/90" />

          {/* Rule-of-thirds grid (brighter while interacting, subtle when idle) */}
          <div
            className={`absolute inset-0 transition-opacity duration-200 ${
              isInteracting ? 'opacity-100' : 'opacity-45'
            }`}
          >
            <div className="absolute left-1/3 top-0 bottom-0 w-px bg-white/35" />
            <div className="absolute left-2/3 top-0 bottom-0 w-px bg-white/35" />
            <div className="absolute top-1/3 left-0 right-0 h-px bg-white/35" />
            <div className="absolute top-2/3 left-0 right-0 h-px bg-white/35" />
          </div>

          {/* 4 Corner L-Bracket Handles (iOS Photos / Google Photos style, 44px touch targets) */}
          {/* NW */}
          <div
            onPointerDown={(e) => handleHandlePointerDown('nw', e)}
            className="pointer-events-auto absolute -top-5 -left-5 w-11 h-11 cursor-nwse-resize"
            aria-label="Resize top-left corner"
          >
            <span
              className={`absolute top-[18.5px] left-[18.5px] block w-5 h-5 border-t-[3.5px] border-l-[3.5px] rounded-tl-[2px] transition-transform ${
                activeHandle === 'nw'
                  ? 'border-ctp-mauve scale-110'
                  : 'border-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.85)]'
              }`}
            />
          </div>

          {/* NE */}
          <div
            onPointerDown={(e) => handleHandlePointerDown('ne', e)}
            className="pointer-events-auto absolute -top-5 -right-5 w-11 h-11 cursor-nesw-resize"
            aria-label="Resize top-right corner"
          >
            <span
              className={`absolute top-[18.5px] right-[18.5px] block w-5 h-5 border-t-[3.5px] border-r-[3.5px] rounded-tr-[2px] transition-transform ${
                activeHandle === 'ne'
                  ? 'border-ctp-mauve scale-110'
                  : 'border-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.85)]'
              }`}
            />
          </div>

          {/* SW */}
          <div
            onPointerDown={(e) => handleHandlePointerDown('sw', e)}
            className="pointer-events-auto absolute -bottom-5 -left-5 w-11 h-11 cursor-nesw-resize"
            aria-label="Resize bottom-left corner"
          >
            <span
              className={`absolute bottom-[18.5px] left-[18.5px] block w-5 h-5 border-b-[3.5px] border-l-[3.5px] rounded-bl-[2px] transition-transform ${
                activeHandle === 'sw'
                  ? 'border-ctp-mauve scale-110'
                  : 'border-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.85)]'
              }`}
            />
          </div>

          {/* SE */}
          <div
            onPointerDown={(e) => handleHandlePointerDown('se', e)}
            className="pointer-events-auto absolute -bottom-5 -right-5 w-11 h-11 cursor-nwse-resize"
            aria-label="Resize bottom-right corner"
          >
            <span
              className={`absolute bottom-[18.5px] right-[18.5px] block w-5 h-5 border-b-[3.5px] border-r-[3.5px] rounded-br-[2px] transition-transform ${
                activeHandle === 'se'
                  ? 'border-ctp-mauve scale-110'
                  : 'border-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.85)]'
              }`}
            />
          </div>

          {/* 4 Edge Pill Handles (44px touch targets along the midpoints) */}
          {/* N */}
          <div
            onPointerDown={(e) => handleHandlePointerDown('n', e)}
            className="pointer-events-auto absolute -top-5 left-7 right-7 h-10 cursor-ns-resize flex items-center justify-center"
            aria-label="Resize top edge"
          >
            <span
              className={`block w-7 h-[3.5px] rounded-full transition-colors ${
                activeHandle === 'n'
                  ? 'bg-ctp-mauve'
                  : 'bg-white/95 shadow-[0_1px_3px_rgba(0,0,0,0.85)]'
              }`}
            />
          </div>

          {/* S */}
          <div
            onPointerDown={(e) => handleHandlePointerDown('s', e)}
            className="pointer-events-auto absolute -bottom-5 left-7 right-7 h-10 cursor-ns-resize flex items-center justify-center"
            aria-label="Resize bottom edge"
          >
            <span
              className={`block w-7 h-[3.5px] rounded-full transition-colors ${
                activeHandle === 's'
                  ? 'bg-ctp-mauve'
                  : 'bg-white/95 shadow-[0_1px_3px_rgba(0,0,0,0.85)]'
              }`}
            />
          </div>

          {/* W */}
          <div
            onPointerDown={(e) => handleHandlePointerDown('w', e)}
            className="pointer-events-auto absolute -left-5 top-7 bottom-7 w-10 cursor-ew-resize flex items-center justify-center"
            aria-label="Resize left edge"
          >
            <span
              className={`block h-7 w-[3.5px] rounded-full transition-colors ${
                activeHandle === 'w'
                  ? 'bg-ctp-mauve'
                  : 'bg-white/95 shadow-[0_1px_3px_rgba(0,0,0,0.85)]'
              }`}
            />
          </div>

          {/* E */}
          <div
            onPointerDown={(e) => handleHandlePointerDown('e', e)}
            className="pointer-events-auto absolute -right-5 top-7 bottom-7 w-10 cursor-ew-resize flex items-center justify-center"
            aria-label="Resize right edge"
          >
            <span
              className={`block h-7 w-[3.5px] rounded-full transition-colors ${
                activeHandle === 'e'
                  ? 'bg-ctp-mauve'
                  : 'bg-white/95 shadow-[0_1px_3px_rgba(0,0,0,0.85)]'
              }`}
            />
          </div>
        </div>
      )}
    </div>
  );
}
