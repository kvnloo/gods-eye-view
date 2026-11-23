import { inPolygon, segDist } from '../data/cityDioramaMesh.js';

function trimScale(x, y, radius, corners) {
  const center = [x, y];
  if (inPolygon(center, corners)) return 0;
  const distance = Math.min(...corners.map((a, i) => segDist(center, a, corners[(i + 1) % corners.length])));
  return Math.max(0, Math.min(1, (distance - 1) / radius));
}

export function trimPlotTrees(built, corners) {
  if (built.protos.size) {
    const protos = new Map();
    let changed = 0;
    for (const [key, proto] of built.protos) {
      const instances = [];
      for (const instance of proto.instances) {
        const [x, y, z, scale, angle] = instance;
        const trim = trimScale(x, y, proto.crownRadius * scale, corners);
        if (trim < 1) changed++;
        if (trim > 0) instances.push(trim === 1 ? instance : [x, y, z, scale * trim, angle]);
      }
      protos.set(key, { ...proto, instances });
    }
    return changed ? { objects: built.soup, protos, changed } : null;
  }

  const trimmed = built.trees
    .map((tree) => ({ ...tree, scale: trimScale(tree.x, tree.y, tree.crownRadius, corners) }))
    .filter(({ scale }) => scale < 1);
  if (!trimmed.length) return null;

  const objects = {};
  for (const [attribute, stride] of [['p', 3], ['n', 3], ['c', 4]]) {
    const source = built.soup[attribute];
    const removed = trimmed.reduce((count, tree) => count + (tree.scale === 0 ? tree.end - tree.start : 0), 0);
    const kept = new Float32Array(source.length - removed * stride);
    let start = 0;
    let offset = 0;
    for (const { x, y, z, start: first, end, scale } of trimmed) {
      const chunk = source.slice(start, first * stride);
      kept.set(chunk, offset);
      offset += chunk.length;
      if (scale > 0) {
        const vertices = source.slice(first * stride, end * stride);
        kept.set(vertices, offset);
        if (attribute === 'p') {
          for (let i = 0; i < vertices.length; i += 3) {
            kept[offset + i] = x + (vertices[i] - x) * scale;
            kept[offset + i + 1] = y + (vertices[i + 1] - y) * scale;
            kept[offset + i + 2] = z + (vertices[i + 2] - z) * scale;
          }
        }
        offset += vertices.length;
      }
      start = end * stride;
    }
    kept.set(source.slice(start), offset);
    objects[attribute] = kept;
  }
  return { objects, protos: built.protos, changed: trimmed.length };
}
