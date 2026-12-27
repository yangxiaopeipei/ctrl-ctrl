import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { api } from '../api';
import { isLightHex, stepLabel, type Annotation, type Tool } from './annotation';
import { ToolIcon } from './ToolIcon';
import { getToolDefaults } from './annotationPreferences';
import './annotationProperties.css';

export type AnnotationPropertiesProps = {
  tool: Tool;
  floating?: boolean;
  pinWidth?: number;
  value: Partial<Annotation>;
  onChange: (patch: Partial<Annotation>) => void;
  remember: boolean;
  onRememberChange: (remember: boolean) => void;
  onReset: () => void;
  onStepReset?: () => void;
  onStepRenumber?: () => void;
};

type FieldValue = string | number | boolean;
type Option = readonly [string, string];
// In a narrow pin the optional wide controls join the extra settings.
type ToolControls = { quick: ReactNode; wide?: ReactNode; more?: ReactNode };

function MoreProperties({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || panel.current?.contains(target) || trigger.current?.contains(target)) return;
      // Numeric inputs commit on blur, before the panel is removed.
      if (document.activeElement instanceof HTMLElement && panel.current?.contains(document.activeElement)) {
        document.activeElement.blur();
      }
      setOpen(false);
      if (target.closest('.pin-surface')) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
    };
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('keydown', escape, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="ann-more-trigger"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(previous => !previous)}
      >
        <ToolIcon name="settings" />
        更多
      </button>
      {open && (
        <div ref={panel} id={id} className="ann-more-panel" role="group" aria-label="更多标注设置">
          {children}
        </div>
      )}
    </>
  );
}

function NumberField({
  field,
  label,
  unit,
  slider,
  value,
  min,
  max,
  step,
  onChange,
}: {
  field: string;
  label: string;
  unit?: string;
  slider?: boolean;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}) {
  const [input, setInput] = useState(String(value));
  useEffect(() => setInput(String(value)), [value]);
  const apply = () => {
    const parsed = Number(input);
    if (input.trim() && Number.isFinite(parsed)) {
      const next = Math.max(min, Math.min(max, parsed));
      setInput(String(next));
      if (next !== value) onChange(next);
    } else setInput(String(value));
  };
  return (
    <div className={`ann-prop-field${slider ? ' ann-slider' : ''}`} data-field={field}>
      <span>{label}</span>
      {slider && (
        <input
          type="range"
          aria-label={`${label}滑杆`}
          min={min}
          max={max}
          step={Math.min(1, step)}
          style={{ backgroundSize: `${Math.max(0, Math.min(100, ((Number(input) - min) / (max - min)) * 100))}% 100%` }}
          value={Number(input) || 0}
          onChange={e => setInput(e.target.value)}
          onPointerUp={apply}
          onKeyUp={apply}
          onBlur={apply}
          onPointerCancel={() => setInput(String(value))}
        />
      )}
      <input
        aria-label={label}
        title={label}
        type="number"
        min={min}
        max={max}
        step={step}
        value={input}
        onFocus={e => e.currentTarget.select()}
        onChange={e => setInput(e.target.value)}
        onBlur={apply}
        onKeyDown={e => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            e.preventDefault();
            setInput(String(value));
            e.currentTarget.select();
          }
        }}
      />
      {unit && <small>{unit}</small>}
    </div>
  );
}

export function AnnotationProperties({
  tool,
  floating,
  pinWidth,
  value,
  onChange,
  remember,
  onRememberChange,
  onReset,
  onStepReset,
  onStepRenumber,
}: AnnotationPropertiesProps) {
  const [fonts, setFonts] = useState<string[]>([]);
  const compact = pinWidth !== undefined;
  const wide = compact && pinWidth >= 748;
  const usesFonts = tool === 'text' || tool === 'callout' || tool === 'watermark';
  useEffect(() => {
    if (!usesFonts) return;
    let active = true;
    api
      .listSystemFonts()
      .then(result => {
        if (active) setFonts(result.map(font => font.name));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [usesFonts]);
  const values = { ...getToolDefaults(tool), ...value } as Record<string, unknown>;
  const change = (key: string, next: FieldValue) => {
    if (key === 'arrowStyle') {
      onChange({
        arrowStyle: next as Annotation['arrowStyle'],
        arrowHead: next === 'filled' ? 'filled' : 'open',
        dash: next === 'dashed' ? 'dashed' : 'solid',
      });
    } else if (key === 'dash' && values.arrowStyle === 'dashed' && next !== 'dashed') {
      onChange({ arrowStyle: 'open', dash: next as Annotation['dash'] });
    } else onChange({ [key]: next } as Partial<Annotation>);
  };
  const select = (key: string, label: string, options: readonly Option[]) =>
    ((floating || compact) && ['mosaicMode', 'mosaicShape', 'textAlign', 'dash'].includes(key)) || (compact && key === 'eraserMode') ? (
      <div key={key} className={`ann-segments ann-segments-${key}`} role="group" aria-label={label}>
        {options.map(([id, title]) => (
          <button
            type="button"
            key={id}
            title={title}
            aria-label={title}
            aria-pressed={values[key] === id}
            onClick={() => change(key, id)}
          >
            {key === 'mosaicMode' ? (
              <>
                <ToolIcon name={id as 'mosaic' | 'blur' | 'solid'} />
                {title}
              </>
            ) : key === 'textAlign' ? (
              <svg
                viewBox="0 0 20 20"
                width="17"
                height="17"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M3 4h14M3 12h14" />
                <path d={id === 'left' ? 'M3 8h9M3 16h9' : id === 'right' ? 'M8 8h9M8 16h9' : 'M5.5 8h9M5.5 16h9'} />
              </svg>
            ) : key === 'dash' ? (
              <svg width="29" height="12" aria-hidden="true">
                <path
                  d="M2 6h25"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeDasharray={id === 'dotted' ? '0 5' : id === 'dashed' ? '5 5' : undefined}
                />
              </svg>
            ) : (
              title
            )}
          </button>
        ))}
      </div>
    ) : (
      <label className="ann-prop-field" key={key} data-field={key}>
        <span>{label}</span>
        <select aria-label={label} title={label} value={String(values[key] ?? options[0][0])} onChange={e => change(key, e.target.value)}>
          {options.map(([v, text]) => (
            <option key={v} value={v}>
              {text}
            </option>
          ))}
        </select>
      </label>
    );
  const number = (key: string, label: string, min: number, max: number, step = 1) => {
    const scale = max === 1 ? 100 : 1;
    const slider = floating
      ? ['opacity', 'spotlightOpacity', 'strength', 'magnification'].includes(key) ||
        (key === 'width' && ['eraser', 'highlighter'].includes(tool))
      : wide && (['spotlightOpacity', 'strength', 'magnification'].includes(key) ||
        (key === 'width' && ['brush', 'eraser', 'highlighter'].includes(tool)));
    const unit =
      scale === 100
        ? '%'
        : key === 'watermarkAngle'
          ? '°'
          : key === 'magnification'
            ? '×'
            : key === 'stepStart' || (key === 'strength' && values.mosaicMode === 'blur')
              ? undefined
              : 'px';
    return (
      <NumberField
        key={key}
        field={key}
        label={label}
        slider={slider}
        unit={floating ? unit : scale === 100 ? '%' : undefined}
        min={min * scale}
        max={max * scale}
        step={step * scale}
        value={Number((Number(values[key] ?? min) * scale).toFixed(2))}
        onChange={next => change(key, next / scale)}
      />
    );
  };
  const color = (key: string, label: string, swatch = false) =>
    (floating || compact) && !swatch && paletteKey === key ? null : (
      <label className="ann-prop-field ann-prop-color" key={key}>
        <span>{label}</span>
        <input
          aria-label={label}
          type="color"
          title={label}
          value={/^#[0-9a-f]{6}$/i.test(String(values[key])) ? String(values[key]) : '#000000'}
          onChange={e => change(key, e.target.value)}
        />
      </label>
    );
  const toggle = (key: string, label: string) =>
    (floating || compact) && ['bold', 'italic', 'underline', 'strike'].includes(key) ? (
      <button
        type="button"
        className={`ann-format ann-format-${key}`}
        key={key}
        title={label}
        aria-label={label}
        aria-pressed={Boolean(values[key])}
        onClick={() => change(key, !values[key])}
      >
        {{ bold: 'B', italic: 'I', underline: 'U', strike: 'S' }[key]}
      </button>
    ) : (
      <label className="ann-prop-toggle" key={key}>
        <input type="checkbox" checked={Boolean(values[key])} onChange={e => change(key, e.target.checked)} />
        <span>{label}</span>
      </label>
    );
  const text = (key: string, label: string) => (
    <label className="ann-prop-field" key={key}>
      <span>{label}</span>
      <input
        className="ann-prop-text"
        aria-label={label}
        type="text"
        value={String(values[key] ?? '')}
        onChange={e => change(key, e.target.value)}
      />
    </label>
  );
  const opacity = () => number('opacity', '不透明度', 0, 1, 0.05);
  const width = () =>
    tool === 'mosaic' ? (
      <NumberField
        field="width"
        label={compact ? '笔刷' : '笔刷大小'}
        unit={compact ? undefined : 'px'}
        slider={floating}
        min={10}
        max={800}
        step={1}
        value={Math.max(10, Number(values.width) * 8)}
        onChange={px => change('width', px / 8)}
      />
    ) : (
      number('width', '粗细', 1, 100)
    );
  const dash = () =>
    select('dash', '线型', [
      ['solid', '实线'],
      ['dashed', '虚线'],
      ['dotted', '点线'],
    ]);
  const font = () => {
    const families = Array.from(
      new Set([
        'system-ui',
        'Arial',
        'Microsoft YaHei',
        'SimSun',
        'serif',
        'sans-serif',
        'monospace',
        ...fonts,
        String(values.fontFamily || 'system-ui'),
      ]),
    );
    return select(
      'fontFamily',
      '字体',
      families.map(family => [family, family === 'system-ui' ? '系统默认' : family] as const),
    );
  };
  const textAlign = () => select('textAlign', '对齐', [['left', '左'], ['center', '中'], ['right', '右']]);
  const textFormat = () => (
    <div className="ann-format-row">
      {toggle('bold', '粗体')}
      {toggle('italic', '斜体')}
      {toggle('underline', '下划线')}
      {toggle('strike', '删除线')}
      {!compact && textAlign()}
    </div>
  );
  const textEffects = () => (
    <>
      {color('textOutlineColor', '描边')}
      {number('textOutlineWidth', '描边宽', 0, 20)}
      {color('textBackgroundColor', '背景')}
      {number('textBackgroundOpacity', '背景不透明度', 0, 1, 0.05)}
      {toggle('textShadow', '阴影')}
    </>
  );
  const fontSize = () => number('fontSize', '字号', 8, 200);
  const wrapWidth = () => number('wrapWidth', '换行宽', 0, 2000);
  const fill = () => (
    <>
      {color('fillColor', '填充')}
      {number('fillOpacity', '填充不透明度', 0, 1, 0.05)}
    </>
  );
  const mosaicMode = () => select('mosaicMode', '打码', [['mosaic', '马赛克'], ['blur', '模糊'], ['solid', '纯色']]);
  const eraserMode = () => select('eraserMode', '擦除模式', [['local', '局部'], ['whole', '整项']]);
  const shape = tool === 'rect' || tool === 'ellipse';
  const paletteKey =
    shape || tool === 'magnifier'
      ? 'borderColor'
      : tool === 'step'
        ? values.stepShape === 'plain' || values.stepShape === 'hollow'
          ? 'stepTextColor'
          : 'stepFillColor'
        : 'color';
  const stepSample = tool === 'step' ? stepLabel(value) : '';
  const paletteLabel = {
    borderColor: '边框',
    stepFillColor: '填充',
    stepTextColor: '文字',
    color: compact && (tool === 'callout' || tool === 'text') ? '文字' : '颜色',
  }[paletteKey];
  const palette = tool !== 'eraser' && (tool !== 'mosaic' || values.mosaicMode === 'solid') && (
    <div className="ann-prop-swatches" role="group" aria-label="预设颜色">
      {(floating || compact) && <span>{paletteLabel}</span>}
      {['#ef4444', '#f97316', '#eab308', '#22c55e', '#3b82f6', '#8b5cf6', '#ffffff', '#18181b'].map(c => (
        <button
          type="button"
          key={c}
          className="ann-prop-swatch"
          title={c.toUpperCase()}
          aria-label={`预设颜色 ${c}`}
          aria-pressed={String(values[paletteKey]).toLowerCase() === c}
          style={{ backgroundColor: c }}
          onClick={() => change(paletteKey, c)}
        />
      ))}
      {(floating || compact) && color(paletteKey, '自定义颜色', true)}
    </div>
  );
  const toolControls = (): ToolControls => {
    switch (tool) {
      case 'rect':
      case 'ellipse':
        return {
          quick: (
            <>
              {color('borderColor', '边框')}
              {number('borderWidth', '边框宽', 0, 100)}
              {fill()}
            </>
          ),
          wide: <>{tool === 'rect' && number('radius', '圆角', 0, 200)}{dash()}</>,
          more: opacity(),
        };
      case 'arrow':
        return {
          quick: (
            <>
              {color('color', '颜色')}
              {width()}
              {select('arrowStyle', compact ? '样式' : '箭头样式', [
                ['open', '普通'], ['filled', '实心'], ['double', '双向'], ['dashed', '虚线'],
                ['tapered', '渐细'], ['elbow', '折线'], ['curved', '曲线'],
              ])}
            </>
          ),
          wide: compact && <>{dash()}{opacity()}</>,
          more: (
            <>
              {select('arrowHead', '箭头', [['open', '开放'], ['filled', '实心'], ['triangle', '三角'], ['none', '无']])}
              {number('arrowHeadWidth', '箭头宽', 2, 100)}
              {!compact && dash()}
              {!compact && opacity()}
            </>
          ),
        };
      case 'line':
        return {
          quick: <>{color('color', '颜色')}{width()}{dash()}</>,
          wide: (
            <>
              {select('lineCap', '端点', [['round', '圆'], ['square', '方'], ['butt', '平']])}
              {opacity()}
            </>
          ),
        };
      case 'brush':
      case 'highlighter':
        return {
          quick: <>{color('color', '颜色')}{width()}{opacity()}</>,
          wide: (
            <>
              {tool === 'brush' && toggle('smoothing', '平滑')}
              {select('nib', '笔尖', [['round', '圆'], ['square', '方'], ['flat', '扁']])}
            </>
          ),
        };
      case 'eraser':
        return { quick: <>{!compact && eraserMode()}{values.eraserMode !== 'whole' && width()}</> };
      case 'text':
        return {
          quick: (
            <>
              {color('color', '文字')}
              {font()}
              {fontSize()}
              {!compact && wrapWidth()}
              {textFormat()}
            </>
          ),
          wide: compact && textAlign(),
          more: <>{compact && wrapWidth()}{textEffects()}{opacity()}</>,
        };
      case 'step':
        return {
          quick: (
            <>
              {select('stepShape', '形状', [
                ['circle', '圆'], ['square', '方'], ['rounded', '圆角'], ['hollow', '空心'], ['plain', '纯文字'],
              ])}
              {select('stepFormat', '编号', [
                ['number', '1, 2, 3'], ['number-padded', '01, 02, 03'], ['letter', 'A, B, C'], ['letter-lower', 'a, b, c'], ['roman', '罗马数字'],
              ])}
              {number('stepSize', '尺寸', 16, 160)}
            </>
          ),
          wide: compact && number('stepStart', '起始编号', 1, 9999),
          more: (
            <>
              {color('stepTextColor', '文字')}
              {values.stepShape !== 'plain' && values.stepShape !== 'hollow' && color('stepFillColor', '填充')}
              {values.stepShape !== 'plain' && color('stepBorderColor', '边框')}
              {!compact && number('stepStart', '起始编号', 1, 9999)}
              {toggle('stepAutoIncrement', '自动递增')}
              {toggle('stepAutoRenumber', '删除后重新编号')}
              {toggle('leader', '引线')}
              <button type="button" onClick={onStepReset} disabled={!onStepReset}>重置编号</button>
              <button type="button" onClick={onStepRenumber} disabled={!onStepRenumber}>重新编号</button>
            </>
          ),
        };
      case 'mosaic':
        return {
          quick: (
            <>
              {!compact && mosaicMode()}
              {select('mosaicShape', '区域', [['rect', '矩形'], ['free', '自由']])}
              {values.mosaicMode !== 'solid' && number('strength', values.mosaicMode === 'blur' ? '模糊强度' : '颗粒大小', 2, 100)}
              {values.mosaicShape !== 'rect' && width()}
              {values.mosaicMode === 'solid' && (wide ? palette : color('color', '颜色', compact))}
            </>
          ),
        };
      case 'magnifier':
        return {
          quick: (
            <>
              {number('magnification', '放大倍数', 1, 10, 0.25)}
              {color('borderColor', '边框')}
              {number('borderWidth', '边框宽', 0, 50)}
            </>
          ),
        };
      case 'spotlight':
        return { quick: <>{number('spotlightOpacity', '遮罩不透明度', 0, 1, 0.05)}{color('color', '遮罩颜色')}</> };
      case 'callout':
        return {
          quick: (
            <>
              {color('color', '文字')}
              {compact && fontSize()}
              {color('borderColor', '边框')}
              {!compact && number('borderWidth', '边框宽', 0, 50)}
              {color('fillColor', '填充')}
              {compact && toggle('calloutTail', '尾巴')}
            </>
          ),
          wide: compact && textFormat(),
          more: (
            <>
              {compact && number('borderWidth', '边框宽', 0, 50)}
              {number('fillOpacity', '填充不透明度', 0, 1, 0.05)}
              {number('radius', '圆角', 0, 100)}
              {!compact && toggle('calloutTail', '尾巴')}
              {font()}
              {!compact && fontSize()}
              {wrapWidth()}
              {compact ? textAlign() : textFormat()}
              {textEffects()}
              {opacity()}
            </>
          ),
        };
      case 'watermark':
        return {
          quick: (
            <>
              {text('watermarkText', '文字')}
              {color('color', '颜色')}
              {!compact && font()}
              {fontSize()}
              {number('watermarkAngle', '角度', -180, 180)}
            </>
          ),
          wide: opacity(),
          more: (
            <>
              {compact && font()}
              {toggle('watermarkTiled', '平铺')}
              {Boolean(values.watermarkTiled) && number('watermarkSpacing', '间距', 20, 2000)}
            </>
          ),
        };
    }
  };
  const preferences = (
    <>
      <button type="button" onClick={onReset}>重置样式</button>
      <label className="ann-prop-toggle">
        <input type="checkbox" checked={remember} onChange={e => onRememberChange(e.target.checked)} />
        <span>记住设置</span>
      </label>
    </>
  );
  const samples = !compact && (
    <>
      {tool === 'arrow' && (
        <div className="ann-samples" role="group" aria-label="箭头预览">
          {(
            [
              ['open', '普通'],
              ['filled', '实心'],
              ['double', '双向'],
              ['dashed', '虚线'],
              ['tapered', '渐细'],
              ['elbow', '折线'],
              ['curved', '曲线'],
            ] as const
          ).map(([style, name]) => (
            <button
              key={style}
              type="button"
              title={name}
              aria-label={`${name}箭头`}
              aria-pressed={values.arrowStyle === style}
              onClick={() => change('arrowStyle', style)}
            >
              <svg
                width="30"
                height="20"
                viewBox="0 0 30 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                {style === 'tapered' ? (
                  <path d="M2 10 18 7V4L28 10 18 16V13Z" fill="currentColor" stroke="none" />
                ) : (
                  <>
                    <path
                      d={style === 'elbow' ? 'M3 16V10H26' : style === 'curved' ? 'M3 17Q10 4 26 10' : 'M3 10H26'}
                      strokeDasharray={style === 'dashed' ? '3 4' : undefined}
                    />
                    {style === 'double' && <path d="M9 4 3 10 9 16" />}
                    <path
                      d={style === 'filled' ? 'M18 5 27 10 18 15Z' : style === 'curved' ? 'M22 3 27 10 19 13' : 'M20 4 27 10 20 16'}
                      fill={style === 'filled' ? 'currentColor' : 'none'}
                    />
                  </>
                )}
              </svg>
            </button>
          ))}
        </div>
      )}
      {tool === 'step' && (
        <div className="ann-samples" role="group" aria-label="编号预览">
          {(
            [
              ['circle', '圆'],
              ['square', '方'],
              ['rounded', '圆角'],
              ['hollow', '空心'],
              ['plain', '纯文字'],
            ] as const
          ).map(([style, name]) => (
            <button
              key={style}
              type="button"
              title={name}
              aria-label={`${name}编号`}
              className={
                style === 'hollow' || style === 'plain'
                  ? isLightHex(String(values.stepTextColor))
                    ? 'ann-on-dark'
                    : 'ann-on-light'
                  : undefined
              }
              aria-pressed={values.stepShape === style}
              onClick={() => change('stepShape', style)}
            >
              <span
                className={`ann-sample-step is-${style}`}
                style={{
                  backgroundColor: style === 'plain' || style === 'hollow' ? 'transparent' : String(values.stepFillColor),
                  color: String(values.stepTextColor),
                  borderColor: String(values.stepBorderColor),
                  fontSize: stepSample.length > 1 ? '10px' : undefined,
                  minWidth: stepSample.length > 2 ? 'max-content' : undefined,
                  paddingInline: stepSample.length > 2 ? 3 : 0,
                }}
              >
                {stepSample}
              </span>
            </button>
          ))}
        </div>
      )}
      {(shape || ['line', 'brush', 'arrow'].includes(tool)) && (
        <div className="ann-samples" role="group" aria-label="常用线宽">
          {[1, 2, 4, 6, 10].map(size => (
            <button
              key={size}
              type="button"
              title={`${size} px`}
              aria-label={`线宽 ${size} px`}
              aria-pressed={values[shape ? 'borderWidth' : 'width'] === size}
              onClick={() => change(shape ? 'borderWidth' : 'width', size)}
            >
              <span style={{ width: 24, background: 'currentColor', height: size, borderRadius: size }} />
            </button>
          ))}
        </div>
      )}
    </>
  );
  const controls = toolControls();
  return (
    <div
      className="ann-properties"
      role="group"
      aria-label="标注属性"
      onPointerDown={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
      onKeyDown={e => {
        e.stopPropagation();
        if (floating && e.key === 'Escape') void invoke('screenshot_ack_escape').catch(() => {});
      }}
    >
      {compact ? (
        <>
          <div className="ann-quick-palette">
            {tool === 'mosaic' ? mosaicMode() : tool === 'eraser' ? eraserMode() : palette}
          </div>
          <div className="ann-quick-controls">
            {controls.quick}
            {wide && controls.wide}
          </div>
          <MoreProperties>
            {!wide && controls.wide}
            {controls.more}
            <div className="ann-prop-footer">{preferences}</div>
          </MoreProperties>
        </>
      ) : (
        <>
          {palette}
          {samples}
          {controls.quick}
          {controls.wide}
          {controls.more}
          <div className="ann-prop-footer">
            <span className="ann-prop-divider" aria-hidden="true" />
            {preferences}
          </div>
        </>
      )}
    </div>
  );
}
