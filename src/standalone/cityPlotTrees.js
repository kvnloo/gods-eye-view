import { inPolygon } from '../data/cityDioramaMesh.js';

export function crownOverlapsPlot(x, y, radius, corners) {
  if (inPolygon([x, y], corners)) return true;
  const reach = (radius + 1) ** 2;
  return corners.some(([ax, ay], i) => {
    const [bx, by] = corners[(i + 1) % corners.length];
    const dx = bx - ax;
    const dy = by - ay;
    const fraction = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    return (x - ax - fraction * dx) ** 2 + (y - ay - fraction * dy) ** 2 <= reach;
  });
}

export function clearPlotTrees(built, corners) {
  const overlaps = (x, y, radius) => crownOverlapsPlot(x, y, radius, corners);
  if (built.protos.size) {
    const protos = new Map();
    let removed = 0;
    for (const [key, proto] of built.protos) {
      const instances = proto.instances.filter(([x, y, , scale]) => !overlaps(x, y, proto.crownRadius * scale));
      removed += proto.instances.length - instances.length;
      protos.set(key, { ...proto, instances });
    }
    return removed ? { objects: built.soup, protos, removed } : null;
  }

  const hidden = built.trees.filter(({ x, y, crownRadius }) => overlaps(x, y, crownRadius));
  if (!hidden.length) return null;
  const objects = {};
  for (const [attribute, stride] of [['p', 3], ['n', 3], ['c', 4]]) {
    const source = built.soup[attribute];
    const kept = new Float32Array(source.length - hidden.reduce((total, tree) => total + (tree.end - tree.start) * stride, 0));
    let start = 0;
    let offset = 0;
    for (const tree of hidden) {
      const chunk = source.slice(start, tree.start * stride);
      kept.set(chunk, offset);
      offset += chunk.length;
      start = tree.end * stride;
    }
    kept.set(source.slice(start), offset);
    objects[attribute] = kept;
  }
  return { objects, protos: built.protos, removed: hidden.length };
}
