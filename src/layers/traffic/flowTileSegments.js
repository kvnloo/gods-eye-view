import { clipTileLine } from '../../sources/openFreeMap.js';
import { tileToBBox } from '../../data/tomtomTiles.js';
import { decodeFlowTile } from './flowDecode.js';
import { isDrivableFlowSegment } from './roadModes.js';

/**
 * Clip a flow line to a box. Every piece keeps its uncut line as `line`, so
 * pieces of one line that doubles back are never paired with each other.
 */
export function clipFlowSegment(segment, bbox) {
  const line = segment.line || segment;
  return clipTileLine(segment.coords, bbox).map((coords) => ({
    ...segment,
    coords,
    line,
  }));
}

/**
 * One flow tile's bytes as the drivable segments clipped to the tile. Pure,
 * so it runs in a worker as well as on the main thread. Throws on a damaged
 * tile.
 */
export function decodeDrivableFlowTile(bytes, z, x, y) {
  const bbox = tileToBBox(z, x, y);
  return decodeFlowTile(bytes, z, x, y, { strict: true })
    .filter(isDrivableFlowSegment)
    .flatMap((segment) => clipFlowSegment(segment, bbox));
}
