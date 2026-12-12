import type { Slot } from './toolbarLayout';

type Action = 'crop' | 'undo' | 'redo' | 'clear' | 'copy' | 'pin' | 'save' | 'confirm' | 'enter' | 'ocr' | 'translate' | 'settings' | 'grip';

const paths: Record<Slot | Action, string> = {
  select: 'M4 4.7a.6.6 0 0 1 .8-.7l15 6.1a.6.6 0 0 1 0 1.1l-6 2.1a1 1 0 0 0-.6.6l-2.1 6a.6.6 0 0 1-1.1 0Z M13.5 13.5 20 20',
  rect: 'M6.5 5h11A3 3 0 0 1 20.5 8v8a3 3 0 0 1-3 3h-11a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3Z',
  ellipse: 'M21 12a9 7.25 0 1 1-18 0 9 7.25 0 1 1 18 0Z',
  arrow: 'M4.5 19.5 19 5M8.5 5H19v10.5',
  line: 'M4.5 19.5 19.5 4.5',
  brush: 'M8.5 13 17 4a2.12 2.12 0 0 1 3 3l-9 8.5M8.5 13c-2 .1-3.2 1.3-3.4 3.5-.1 1.3-.7 2.3-1.6 3 4.7 1.3 8-.3 8-4Z',
  highlighter: 'M6 13 15 4a2 2 0 0 1 3 0l2 2a2 2 0 0 1 0 3l-9 9Zm1.5 1.5-3 3 2 2 3-3M12 20.5h8',
  eraser: 'M4 13.5 13.5 4a2 2 0 0 1 3 0l3.5 3.5a2 2 0 0 1 0 3l-9 9H7l-3-3a2 2 0 0 1 0-3ZM8 9.5l6.5 6.5M11 19.5h9.5',
  text: 'M4.5 8V6a1 1 0 0 1 1-1h13a1 1 0 0 1 1 1v2M12 5v14M8.5 19h7',
  callout: 'M6.5 4.5h11a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H12L7 20v-3.5h-.5a3 3 0 0 1-3-3v-6a3 3 0 0 1 3-3ZM8 9h8M8 12h5',
  watermark: 'M12 3C9 7 5 11 5 14a7 7 0 0 0 14 0c0-3-4-7-7-11ZM8.5 14a3.5 3.5 0 0 0 3.5 3.5',
  step: 'M20.5 12a8.5 8.5 0 1 1-17 0 8.5 8.5 0 1 1 17 0ZM9.8 9.8l2.6-1.7v8M10 16.1h4.8',
  mosaic: 'M6.5 4h11A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5v-11A2.5 2.5 0 0 1 6.5 4Z',
  blur: 'M8 4.5h8M4.5 8.25h7M15.5 8.25h4M3 12h18M4.5 15.75h4M12.5 15.75h7M8 19.5h8',
  solid: 'M6.5 5h11a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-11a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3ZM4 12l7-7M5 18 18 5M11 19l9-9',
  magnifier: 'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15.5 15.5l5 5M7.75 10.5h5.5M10.5 7.75v5.5',
  spotlight: 'M16.5 12a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0ZM12 3v1.5M12 19.5V21M3 12h1.5M19.5 12H21M5.6 5.6l1.1 1.1M17.3 17.3l1.1 1.1M18.4 5.6l-1.1 1.1M6.7 17.3l-1.1 1.1',
  gif: 'M6 5h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3ZM10 9l5 3-5 3Z',
  scroll: 'M8 3.5h8A2.5 2.5 0 0 1 18.5 6v12a2.5 2.5 0 0 1-2.5 2.5H8A2.5 2.5 0 0 1 5.5 18V6A2.5 2.5 0 0 1 8 3.5ZM12 7.5v9m-3-3 3 3 3-3',
  crop: 'M7 3v11a3 3 0 0 0 3 3h11M3 7h11a3 3 0 0 1 3 3v11',
  undo: 'M9 4.5 3.5 10 9 15.5M4 10h9.5a7 7 0 0 1 7 7v2',
  redo: 'M15 4.5 20.5 10 15 15.5M20 10h-9.5a7 7 0 0 0-7 7v2',
  clear: 'M4 6.5h16M9 6.5V5a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 5v1.5M6 6.5l.8 12a2 2 0 0 0 2 2h6.4a2 2 0 0 0 2-2l.8-12M10 10.5v6M14 10.5v6',
  copy: 'M10.5 8H18a2.5 2.5 0 0 1 2.5 2.5V18a2.5 2.5 0 0 1-2.5 2.5h-7.5A2.5 2.5 0 0 1 8 18v-7.5A2.5 2.5 0 0 1 10.5 8ZM4 15V6a2 2 0 0 1 2-2h9',
  pin: 'M13 3l8 8M14 4l-5 5-4 1 9 9 1-4 5-5M9.5 14.5l-6 6',
  save: 'M12 3.5v11m-4.5-4 4.5 4.5 4.5-4.5M4 15v2.5A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V15',
  confirm: 'M4 12l5 5L20 6',
  enter: 'M20 5v7a3 3 0 0 1-3 3H4m5-5-5 5 5 5',
  ocr: 'M3.5 8V6a2.5 2.5 0 0 1 2.5-2.5h2m8 0h2A2.5 2.5 0 0 1 20.5 6v2m0 8v2a2.5 2.5 0 0 1-2.5 2.5h-2m-8 0H6A2.5 2.5 0 0 1 3.5 18v-2M8 8h8m-4 0v8m-2 0h4',
  translate: 'M3 6h10M8 3.5V6M11.5 6Q10 13 3 16M5 9.5q1.7 3 5 5M12 20l4.5-11L21 20M13.5 16.5h6',
  settings: 'M3.5 7.5H6m5 0h9.5M3.5 16.5H13m5 0h2.5M11 7.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M18 16.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
  grip: 'M9.5 6.5h.1M14.5 6.5h.1M9.5 12h.1M14.5 12h.1M9.5 17.5h.1M14.5 17.5h.1',
};

export function ToolIcon({ name }: { name: keyof typeof paths }) {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name === 'grip' ? 2.2 : 1.6}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path d={paths[name]} />
      {name === 'mosaic' && <path fill="currentColor" fillOpacity=".85" stroke="none" d="M9.3 4h5.4v5.3H9.3zM4 9.3h5.3v5.4H4zM14.7 9.3H20v5.4h-5.3zM9.3 14.7h5.4V20H9.3z" />}
    </svg>
  );
}
