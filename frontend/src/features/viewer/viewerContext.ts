import type OpenSeadragon from "openseadragon";
import { createContext } from "react";

/** The open slide viewer, for layers drawn over the slide that must move with it frame by frame. */
export const ViewerContext = createContext<OpenSeadragon.Viewer | null>(null);
