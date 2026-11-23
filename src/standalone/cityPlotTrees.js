import { inPolygon, segDist } from '../data/cityDioramaMesh.js';

const PLOT_CLEARANCE = 1;
const MIN_TREE_SCALE = 0.25;

export function plotTreeScale(center, radius, corners) {
  if (inPolygon(center, corners)) return 0;
  const distance = Math.min(...corners.map((corner, i) =>
    segDist(center, corner, corners[(i + 1) % corners.length])));
  const scale = (distance - PLOT_CLEARANCE) / radius;
  // Leave the space empty when only a tiny tree could fit beside the plot.
  return scale < MIN_TREE_SCALE ? 0 : Math.min(scale, 1);
}

export function trimPlotTrees(built, corners) {
  if (built.protos.size) {
    let count = 0;
    const protos = new Map();
    for (const [key, proto] of built.protos) {
      const instances = [];
      for (const instance of proto.instances) {
        const [x, y, z, size, angle] = instance;
        const scale = plotTreeScale([x, y], proto.crownRadius * size, corners);
        if (scale === 1) instances.push(instance);
        else {
          count++;
          if (scale > 0) instances.push([x, y, z, size * scale, angle]);
        }
      }
      protos.set(key, { ...proto, instances });
    }
    return count ? { objects: built.soup, protos, count } : null;
  }

  const scaled = built.trees.flatMap((tree) => {
    const scale = plotTreeScale([tree.x, tree.y], tree.crownRadius, corners);
    return scale === 1 ? [] : [{ ...tree, scale }];
  });
  if (!scaled.length) return null;

  const { p, n, c } = built.soup;
  const objects = { p: [], n: [], c: [] };
  let previous = 0;
  const append = (end, tree) => {
    for (let i = previous; i < end; i++) {
      for (let axis = 0; axis < 3; axis++) {
        const index = i * 3 + axis;
        const origin = tree?.origin[axis];
        objects.p.push(tree ? origin + (p[index] - origin) * tree.scale : p[index]);
        objects.n.push(n[index]);
      }
      for (let channel = 0; channel < 4; channel++) objects.c.push(c[i * 4 + channel]);
    }
    previous = end;
  };
  for (const tree of scaled) {
    append(tree.start);
    if (tree.scale > 0) append(tree.end, { origin: [tree.x, tree.y, tree.z], scale: tree.scale });
    else previous = tree.end;
  }
  append(p.length / 3);
  return { objects, protos: built.protos, count: scaled.length };
}
