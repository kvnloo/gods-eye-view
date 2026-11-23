<script setup>
defineProps({
  points: { type: String, required: true },
  width: { type: Number, required: true },
  height: { type: Number, required: true },
});
</script>

<template>
  <svg class="city-plot-highlight" aria-hidden="true" :viewBox="`0 0 ${width} ${height}`">
    <polygon class="city-plot-highlight-glow" :points="points" />
    <polygon class="city-plot-highlight-edge" :points="points" />
  </svg>
</template>

<style scoped>
.city-plot-highlight {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  color: #2ec8e8;
}
.city-plot-highlight-glow {
  fill: none;
  stroke: currentColor;
  stroke-width: 5;
  opacity: 0.5;
  filter: blur(4px);
}
.city-plot-highlight-edge {
  fill: currentColor;
  fill-opacity: 0.15;
  stroke: currentColor;
  stroke-opacity: 0.88;
  stroke-width: 1.5;
  stroke-linejoin: round;
}
</style>
