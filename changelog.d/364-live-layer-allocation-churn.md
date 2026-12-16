- Cut the garbage the live layers make while many are on at once. Road heat
  lines rebuild into reused buffers instead of a new map, arrays and entries
  each time, point patches loop by index instead of through iterators, and a
  clamped dot is compared with the look it was built from instead of building
  a key string and a new display condition every frame. On a Spot NVIDIA L4
  with 7400 road rows drawn, the orbit p95 frame drops from 53.8 to 16.9 ms and
  long tasks from 576 to 0 ms (kvnloo, #364).
