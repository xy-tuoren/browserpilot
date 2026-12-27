/** Small line drawings used only when a panel has no content yet. */
export function PanelIllustration({ scene }: { scene: 'chat' | 'tasks' | 'flows' | 'connection' }) {
  return <div class="panel-illustration" aria-hidden="true">
    <svg viewBox="0 0 120 68" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
      {scene === 'chat' || scene === 'connection' ? <>
        <rect x="32" y="13" width="55" height="41" rx="7" fill="var(--surface-subtle)" stroke="var(--border-strong)" />
        <rect x="28" y="9" width="55" height="41" rx="7" fill="var(--surface)" />
        <path d="M28 20h55" />
        <path d="M35 14.6h.15m4.1 0h.15m4.1 0h.15" stroke-width="2.2" />
        <path d="m40 28 6 5.5-6 5.5m10 0h8" stroke-width="2.2" />
        {scene === 'chat' ? <g stroke="var(--ai)">
          <path d="m71 36 20.6 7.8-8 3.1 6.3 8-4.1 3.2-6.3-8-4.4 7.2Z" fill="var(--ai)" stroke="var(--surface)" stroke-width="4.5"/>
          <path d="m71 36 20.6 7.8-8 3.1 6.3 8-4.1 3.2-6.3-8-4.4 7.2Z" fill="var(--ai)" />
          <path d="m68 32-3.2-3.3m8.9 1.3.9-3.6M65 38l-3.7.9"/>
        </g> : <g stroke="var(--glyph)">
          <circle cx="80" cy="46" r="12" fill="var(--surface)" />
          <path d="M77.5 39v4m5-4v4M75 43h10v2a5 5 0 0 1-10 0Zm5 7v3" />
        </g>}
      </> : scene === 'tasks' ? <>
        <rect x="38.5" y="12" width="37" height="46" rx="6" transform="rotate(-9 57 35)" fill="var(--surface-subtle)" stroke="var(--glyph-quiet)" />
        <rect x="42" y="10" width="38" height="46" rx="6" fill="var(--surface)" />
        <rect x="53" y="7" width="16" height="7" rx="3" fill="var(--surface)" />
        <path d="m49.5 25 2 2 3.4-4.2m-5.4 11.7 2 2 3.4-4.2M60 25h12m-12 9.5h8M50 44h14" />
        <circle cx="79" cy="48" r="11" fill="var(--surface)" />
        <path d="M79 42v6l4 2.5" stroke-width="1.9" />
      </> : <>
        <path d="M46 22h22a8 8 0 0 1 8 8v8M55 48H40a6 6 0 0 1-6-6v-5" />
        <rect x="23" y="10" width="25" height="22" rx="5" fill="var(--surface)" />
        <path d="M23 16.5h25m-18 7h11" />
        <rect x="64" y="35" width="25" height="22" rx="5" fill="var(--surface)" />
        <path d="m73.5 41.6 7.4 4.5-7.4 4.5Z" fill="currentColor" />
        <path d="m72 27 4 4 4-4" />
        <circle cx="54" cy="48" r="2.6" fill="var(--surface)"/>
      </>}
      <path d="M16 32h5m-2.5-2.5v5M94 17h6m-3-3v6" stroke="var(--glyph-quiet)" stroke-width="1.3"/>
    </svg>
  </div>
}
