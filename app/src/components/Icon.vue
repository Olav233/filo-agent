<script setup>
defineProps({ name: String, size: { type: Number, default: 16 } });
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path v-if="name === 'plus'" d="M12 4v16M4 12h16" />
    <g v-else-if="name === 'locate'"><circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2.5"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/></g>
    <path v-else-if="name === 'expand'" d="M14 5h5v5m0-5-6 6M10 19H5v-5m0 5 6-6" />
    <path v-else-if="name === 'warning'" d="M12 4 2.8 20h18.4ZM12 10v4.5m0 2.6v.1" />
    <path v-else-if="name === 'reply'" d="M9.5 6 4 11.5 9.5 17M4 11.5h10a6 6 0 0 1 6 6V19" />
    <path v-else-if="name === 'back'" d="M19 12H5m6-6-6 6 6 6" />
    <path v-else-if="name === 'arrow-down'" d="M12 4.5v15m-6.5-6.5 6.5 6.5 6.5-6.5" />
    <path v-else-if="name === 'arrow-up'" d="M12 19.5v-15M5.5 11 12 4.5l6.5 6.5" />
    <path v-else-if="name === 'sort'" d="M4 7h16M7 12h10M10 17h4" />
    <g v-else-if="name === 'more'" fill="currentColor" stroke="none"><circle cx="5.5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="18.5" cy="12" r="1.6"/></g>
    <g v-else-if="name === 'trash'"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13M10 11v5m4-5v5"/></g>
    <g v-else-if="name === 'export'"><path d="M12 15V3.5M7.5 8 12 3.5 16.5 8"/><path d="M5 13v5.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V13"/></g>
    <path v-else-if="name === 'shield'" d="M12 3.5 5 6v5.5c0 4.2 2.9 7.6 7 9 4.1-1.4 7-4.8 7-9V6Z" />
    <g v-else-if="name === 'globe'"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c-2.6 2.4-3.8 5.2-3.8 8.5s1.2 6.1 3.8 8.5c2.6-2.4 3.8-5.2 3.8-8.5S14.6 5.9 12 3.5Z"/></g>
    <path v-else-if="name === 'bolt'" d="M13 3 5 13.5h6L10 21l8-10.5h-6Z" />
    <g v-else-if="name === 'attach'"><path d="m20 11.5-7.8 7.8a5 5 0 0 1-7-7L13 4.5a3.3 3.3 0 0 1 4.7 4.7l-7.8 7.8a1.7 1.7 0 0 1-2.3-2.4L14.8 7.5"/></g>
    <g v-else-if="name === 'eye'"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.8"/></g>
    <g v-else-if="name === 'archive'"><rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/></g>
    <g v-else-if="name === 'model'"><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/></g>
    <g v-else-if="name === 'appearance'"><rect x="3" y="4.5" width="18" height="13" rx="2"/><path d="M8 21h8m-4-3.5V21"/></g>
    <g v-else-if="name === 'hub'"><circle cx="12" cy="12" r="2.6"/><circle cx="5" cy="5.5" r="1.8"/><circle cx="19" cy="5.5" r="1.8"/><circle cx="5" cy="18.5" r="1.8"/><circle cx="19" cy="18.5" r="1.8"/><path d="m6.4 6.8 3.7 3.4m7.5-3.4-3.7 3.4m-7.5 7 3.7-3.4m7.5 3.4-3.7-3.4"/></g>
    <path v-else-if="name === 'code'" d="m8.5 7-5 5 5 5m7-10 5 5-5 5M13.5 4.5l-3 15" />
    <path v-else-if="name === 'chat'" d="M4 4.5h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-9l-5 3v-3H4a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Z"/>
    <g v-else-if="name === 'usage'"><path d="M4 4v16h16M9 16v-4m4 4V7m4 9v-6"/></g>
    <g v-else-if="name === 'settings'"><path d="m9.5 4 .6-1.5h3.8l.6 1.5 1.9 1.1 1.6-.2 1.9 3.2-1 1.4v2.3l1 1.4-1.9 3.3-1.7-.2-1.8 1.1-.6 1.6h-3.8l-.6-1.6-1.9-1.1-1.6.2-1.9-3.3 1-1.4V9.5l-1-1.4L6 4.9l1.6.2Z" transform="translate(0 1)"/><circle cx="12" cy="12" r="3"/></g>
    <g v-else-if="name === 'folder-plus'"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M12 10v6m-3-3h6"/></g>
    <g v-else-if="name === 'context'"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M15 4v16M6.5 9H11m-4.5 4H11"/></g>
    <template v-else-if="name === 'compose'">
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </template>
    <path v-else-if="name === 'folder-open'" d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
    <path v-else-if="name === 'folder'" d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
    <template v-else-if="name === 'send'">
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
    </template>
    <rect v-else-if="name === 'stop'" x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none" />
    <path v-else-if="name === 'chevron'" d="m9 6 6 6-6 6" />
    <path v-else-if="name === 'check'" d="M5 12.5 10 17 19 7" />
    <g v-else-if="name === 'copy'"><rect x="8" y="8" width="12" height="13" rx="2.5"/><path d="M16 8V5.5A2.5 2.5 0 0 0 13.5 3h-8A2.5 2.5 0 0 0 3 5.5v8A2.5 2.5 0 0 0 5.5 16H8"/></g>
    <g v-else-if="name === 'branch'"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="6" r="2"/><path d="M6 7v10m0-2c0-5 12 0 12-7"/></g>
    <template v-else-if="name === 'x'">
      <path d="M6 6l12 12" />
      <path d="M18 6 6 18" />
    </template>
    <template v-else-if="name === 'terminal'">
      <path d="m5 8 4 4-4 4" />
      <path d="M12 16h7" />
    </template>
    <template v-else-if="name === 'file'">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
      <path d="M14 3v5h5" />
    </template>
    <template v-else-if="name === 'pencil'">
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </template>
    <template v-else-if="name === 'search'">
      <circle cx="11" cy="11" r="6.5" />
      <path d="m20 20-4.2-4.2" />
    </template>
    <template v-else-if="name === 'tool'">
      <path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4Z" />
    </template>
    <template v-else-if="name === 'refresh'">
      <path d="M20 11a8 8 0 1 0-2.3 5.7" />
      <path d="M20 4v7h-7" />
    </template>
    <template v-else-if="name === 'sidebar'">
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M9 4v16" />
    </template>
  </svg>
</template>
