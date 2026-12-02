// Herdr's overlay calls and viewport scale. The shared test renderer's herdr mock has no
// overlays or settings, so the panel's tests replace this module instead of the host.
import { settings } from "herdr";
export { closeOverlay, openOverlay } from "herdr";

/**
 * Scale from element style units to the window pixels reported by on_size_change.
 * @returns The active Herdr zoom, or one if the host does not report a usable value.
 */
export const viewportScale = (): number => {
  const zoom = settings().zoom;
  return typeof zoom === "number" && Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
};
