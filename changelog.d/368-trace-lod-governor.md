- Add a Google 3D LOD governor tuned on real Cesium traces and a 4-chip TPU
  search. It changes the tileset streaming knobs while the camera moves and
  restores them once the view has loaded. Its n=8 Spot L4 certification
  rejected it: tile-miss stall fell 49%, but zoom dive settle did not
  significantly improve and orbit p95 frame time rose from 39 to 57 ms
  (kvnloo, #368).
