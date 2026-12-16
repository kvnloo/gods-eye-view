- Photoreal tiles settle sooner on 4K and 8K screens. The Google 3D Tiles root
  is fetched while the renderer loads instead of after it, and a viewport of
  4K pixels or more on a desktop skips intermediate tile levels, drops
  sibling-tile loads and raises Cesium's request limits for Google's HTTP/2
  tile host. Phones, tablets and 4 GB devices, and smaller viewports, load as
  before (kvnloo, #2504).
