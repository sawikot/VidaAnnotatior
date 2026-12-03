import { useEffect, useMemo, useState } from "react";
import { listSlideAnnotations } from "../../services/api";
import type { AnnotationClass, GeometryAnnotation } from "../../types/api";
import { toLevel0Shape } from "../../utils/slideProjection";
import { ShapeLayer } from "./ShapeLayer";
import { ShapeMarkers, useViewCulling } from "./useViewCulling";
import type { ViewportBbox } from "../viewer/WsiViewer";

const nothing = () => {};

/**
 * Every annotation of a slide (uploaded, drawn on the whole slide or in a patch), shown read-only over the
 * slide viewer -- so Slide Processing can show where "Annotated area" will cut patches. Only the shapes in
 * view are drawn; ones too small at this zoom become dots, as in the workspace, so busy slides stay smooth.
 * `classIds`: only these classes (empty: all). `visible` false hides them but keeps them loaded.
 */
export function SlideAnnotationsOverlay({
  slideId,
  width,
  height,
  bbox,
  scale,
  classes,
  classIds,
  refreshKey,
  visible = true,
}: {
  slideId: number;
  width: number;
  height: number;
  bbox: ViewportBbox | null;
  scale: number;
  classes: AnnotationClass[];
  classIds: number[];
  refreshKey?: unknown;
  visible?: boolean;
}) {
  const [annotations, setAnnotations] = useState<GeometryAnnotation[] | null>(null);
  useEffect(() => {
    let live = true;
    listSlideAnnotations(slideId, "all", { light: true, onPage: (soFar) => live && setAnnotations(soFar) })
      .then((all) => live && setAnnotations(all))
      .catch(() => live && setAnnotations([]));
    return () => {
      live = false;
    };
  }, [slideId, refreshKey]);

  const shapes = useMemo(
    () => (annotations ?? []).filter((a) => !classIds.length || (a.class_id != null && classIds.includes(a.class_id))).map(toLevel0Shape),
    [annotations, classIds],
  );
  const culled = useViewCulling(shapes, bbox, scale, null);

  if (!visible) return null;
  return (
    <>
      <ShapeMarkers markers={culled.markers} classes={classes} size={culled.markerSize} />
      <ShapeLayer
        width={width}
        height={height}
        scale={scale}
        tool="pan"
        shapes={shapes}
        drawnShapes={culled.detailed}
        classes={classes}
        selectedId={null}
        onSelect={nothing}
        onShapeComplete={nothing}
        onShapeEdit={nothing}
        onDeleteSelected={nothing}
      />
    </>
  );
}
