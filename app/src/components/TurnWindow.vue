<script>
// What each turn measured and whether it was drawn, kept while another conversation is open. Coming
// back lays the thread out as it was left, before anything is painted.
const left = new Map();
</script>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from "vue";

const props = defineProps({
  virtual: Boolean, pinned: Boolean, tail: Boolean, following: Boolean, scroller: Object, anchor: [String, Number],
});
const host = ref(null);
// A thread opens at its end, so the turns there are drawn at once instead of flashing as blanks.
const nearby = ref(left.get(props.anchor)?.nearby ?? props.tail);
const height = ref(left.get(props.anchor)?.height ?? 210);
onBeforeUnmount(() => { if (props.virtual) left.set(props.anchor, { nearby: nearby.value, height: height.value }); });
const show = computed(() => props.pinned || nearby.value);

// Keep an anchor of the measured height for navigation while heavy descendants are absent.
watch([host, () => props.scroller], ([element, root], _, cleanup) => {
  if (!element || !root) return;
  // Drawn from the start, it is already laid out at its real height: nothing to make up for below.
  if (show.value) height.value = element.getBoundingClientRect().height || height.value;
  if (!window.IntersectionObserver) { nearby.value = true; return; }
  const visibility = new IntersectionObserver(([entry]) => {
    nearby.value = entry.isIntersecting || element.contains(document.activeElement);
  }, { root, rootMargin: "1000px 0px" });
  visibility.observe(element);
  const sizes = new ResizeObserver(() => {
    if (!show.value || !element.isConnected) return;
    const box = element.getBoundingClientRect();
    if (!box.height || height.value === box.height) return;
    const before = height.value;
    height.value = box.height;
    // WebKit may not anchor the reader when an estimated turn above grows.
    if (!props.following && box.top + before <= root.getBoundingClientRect().top) root.scrollTop += box.height - before;
  });
  sizes.observe(element);
  cleanup(() => { visibility.disconnect(); sizes.disconnect(); });
}, { flush: "post" });
</script>

<template>
  <div v-if="virtual" ref="host" class="turn-window" :data-msg="show ? undefined : anchor"
    :style="show ? undefined : { height: height + 'px' }">
    <slot v-if="show" />
  </div>
  <slot v-else />
</template>

<style scoped>
.turn-window { display: flow-root; overflow-anchor: none; }
</style>
