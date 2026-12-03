import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from '../../components/Icon.js';

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
  badge?: string;
  disabled?: boolean;
  icon?: IconName;
}

interface SelectMenuProps {
  label: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  icon: IconName;
  disabled?: boolean;
  placeholder?: string;
  width?: number;
  className?: string;
  title?: string;
}

interface Position {
  left: number;
  width: number;
  maxHeight: number;
  above: boolean;
  top?: number;
  bottom?: number;
}

/**
 * A portaled select menu. Composer controls sit at the bottom of the window and
 * inside an overflow-hidden composer, so a native select / absolutely positioned
 * menu would clip. This always measures the trigger and prefers opening upward,
 * clamped to the viewport with an internal scroll area.
 */
export function SelectMenu({
  label,
  value,
  options,
  onChange,
  icon,
  disabled,
  placeholder = 'Select',
  width = 300,
  className,
  title,
}: SelectMenuProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [closing, setClosing] = useState(false);
  const [position, setPosition] = useState<Position | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const menuId = useId();
  const selectedIndex = options.findIndex((option) => option.value === value);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;

  const place = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const menuWidth = Math.min(width, Math.max(180, window.innerWidth - 24));
    const spaceAbove = rect.top - 12;
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const above = spaceAbove >= 180 || spaceAbove >= spaceBelow;
    const maxHeight = Math.max(120, Math.min(360, above ? spaceAbove : spaceBelow));
    setPosition({
      left: Math.max(12, Math.min(rect.left, window.innerWidth - menuWidth - 12)),
      width: menuWidth,
      maxHeight,
      above,
      ...(above
        ? { bottom: Math.max(8, window.innerHeight - rect.top + 8) }
        : { top: rect.bottom + 8 }),
    });
  }, [width]);

  useLayoutEffect(() => {
    if (!open) return;
    place();
    const update = () => place();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, place]);

  // Keep the menu mounted briefly so its exit animation can finish.
  useEffect(() => {
    if (open) {
      setMounted(true);
      setClosing(false);
      return;
    }
    if (!mounted) return;
    setClosing(true);
    const timer = window.setTimeout(() => {
      setMounted(false);
      setClosing(false);
    }, 110);
    return () => window.clearTimeout(timer);
  }, [open, mounted]);

  useEffect(() => {
    if (!open) return;
    const enabledIndex = options.findIndex((option) => !option.disabled);
    setActiveIndex(selectedIndex >= 0 && !options[selectedIndex]?.disabled ? selectedIndex : enabledIndex);
    const frame = window.requestAnimationFrame(() => {
      const index = selectedIndex >= 0 && !options[selectedIndex]?.disabled ? selectedIndex : enabledIndex;
      optionRefs.current[index]?.focus();
      menuRef.current?.scrollTo({ top: Math.max(0, (optionRefs.current[index]?.offsetTop ?? 0) - 80) });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const move = (direction: 1 | -1) => {
    if (!options.length) return;
    let index = activeIndex;
    for (let step = 0; step < options.length; step++) {
      index = (index + direction + options.length) % options.length;
      if (!options[index]?.disabled) {
        setActiveIndex(index);
        optionRefs.current[index]?.focus();
        return;
      }
    }
  };

  const choose = (index: number) => {
    const option = options[index];
    if (!option || option.disabled) return;
    onChange(option.value);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const menu = mounted && position
    ? createPortal(
        <div
          ref={menuRef}
          id={menuId}
          className={`select-menu ${position.above ? 'opens-up' : 'opens-down'} ${closing ? 'is-closing' : ''}`}
          style={{
            left: position.left,
            width: position.width,
            maxHeight: position.maxHeight,
            ...(position.above ? { bottom: position.bottom } : { top: position.top }),
          }}
          role="listbox"
          aria-label={label}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              move(1);
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              move(-1);
            } else if (event.key === 'Home') {
              event.preventDefault();
              setActiveIndex(options.findIndex((option) => !option.disabled));
            } else if (event.key === 'End') {
              event.preventDefault();
              for (let index = options.length - 1; index >= 0; index--) {
                if (!options[index]?.disabled) {
                  setActiveIndex(index);
                  optionRefs.current[index]?.focus();
                  break;
                }
              }
            } else if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              choose(activeIndex);
            } else if (event.key === 'Tab') {
              setOpen(false);
            }
          }}
        >
          <div className="select-menu-label">{label}</div>
          {options.length === 0 ? <div className="select-menu-empty">Nothing available</div> : null}
          {options.map((option, index) => (
            <button
              key={option.value}
              ref={(element) => { optionRefs.current[index] = element; }}
              type="button"
              role="option"
              aria-selected={option.value === value}
              tabIndex={index === activeIndex ? 0 : -1}
              disabled={option.disabled}
              className={`select-menu-option ${option.value === value ? 'is-selected' : ''} ${option.disabled ? 'is-disabled' : ''}`}
              onPointerEnter={() => { if (!option.disabled) setActiveIndex(index); }}
              onClick={() => choose(index)}
            >
              <span className="select-menu-icon">
                <Icon name={option.icon ?? (option.value === value ? 'check' : icon)} size={13} />
              </span>
              <span className="select-menu-copy">
                <span className="select-menu-option-label">
                  {option.label}
                  {option.badge ? <span className="select-menu-badge">{option.badge}</span> : null}
                </span>
                {option.hint ? <span className="select-menu-hint">{option.hint}</span> : null}
              </span>
              {option.value === value ? <Icon name="check" size={13} /> : null}
            </button>
          ))}
        </div>,
        document.body
      )
    : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`composer-chip ${disabled ? 'is-disabled' : ''} ${className ?? ''}`}
        disabled={disabled}
        title={title ?? label}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => { if (!disabled) setOpen((current) => !current); }}
        onKeyDown={(event) => {
          if (disabled) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Icon name={icon} size={13} />
        <span className="composer-chip-text">{selected?.label ?? placeholder}</span>
        {selected?.badge ? <span className="composer-chip-badge">{selected.badge}</span> : null}
        <Icon name="chevron-down" size={11} />
      </button>
      {menu}
    </>
  );
}
