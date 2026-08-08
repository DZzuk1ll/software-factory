import { type KeyboardEvent, type ReactElement, useEffect, useId, useRef, useState } from "react";

export interface SelectOption<Value extends string> {
  readonly value: Value;
  readonly label: string;
}

export function SelectControl<Value extends string>({ value, options, onChange, disabled = false, ariaLabel }: Readonly<{
  value: Value;
  options: readonly SelectOption<Value>[];
  onChange: (value: Value) => void;
  disabled?: boolean;
  ariaLabel: string;
}>): ReactElement {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value));
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(selectedIndex);
  const [placement, setPlacement] = useState<"up" | "down">("down");
  const [menuMaxHeight, setMenuMaxHeight] = useState(260);
  const selected = options[selectedIndex];

  useEffect(() => setHighlighted(selectedIndex), [selectedIndex]);
  useEffect(() => {
    if (!open) return;
    const closeForTarget = (target: EventTarget | null): void => {
      if (target instanceof Node && !root.current?.contains(target)) setOpen(false);
    };
    const pointerdown = (event: PointerEvent): void => closeForTarget(event.target);
    const focusin = (event: FocusEvent): void => closeForTarget(event.target);
    window.addEventListener("pointerdown", pointerdown);
    window.addEventListener("focusin", focusin);
    return () => {
      window.removeEventListener("pointerdown", pointerdown);
      window.removeEventListener("focusin", focusin);
    };
  }, [open]);

  const choose = (index: number): void => {
    const option = options[index];
    if (option === undefined) return;
    onChange(option.value);
    setHighlighted(index);
    setOpen(false);
  };
  const showMenu = (): void => {
    const element = root.current;
    if (element !== null) {
      const rect = element.getBoundingClientRect();
      const bounds = visibleVerticalBounds(element);
      const desiredHeight = Math.min(260, options.length * 32 + 10);
      const above = Math.max(0, rect.top - bounds.top);
      const below = Math.max(0, bounds.bottom - rect.bottom);
      const nextPlacement = below < desiredHeight && above > below ? "up" : "down";
      setPlacement(nextPlacement);
      setMenuMaxHeight(Math.max(48, Math.min(260, nextPlacement === "up" ? above : below)));
    }
    setOpen(true);
  };
  const keydown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled || options.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        showMenu();
        return;
      }
      const offset = event.key === "ArrowDown" ? 1 : -1;
      setHighlighted((current) => (current + offset + options.length) % options.length);
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      showMenu();
      setHighlighted(event.key === "Home" ? 0 : options.length - 1);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (open) choose(highlighted);
      else showMenu();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div className={`select-control ${placement}${open ? " open" : ""}`} ref={root}>
      <button type="button" className="select-trigger" aria-label={ariaLabel} aria-haspopup="listbox" aria-expanded={open} aria-controls={`${id}-listbox`} disabled={disabled} onClick={() => { if (open) setOpen(false); else showMenu(); }} onKeyDown={keydown}><span>{selected?.label ?? "请选择"}</span><i aria-hidden="true" /></button>
      {open && <div className="select-menu" id={`${id}-listbox`} role="listbox" aria-label={ariaLabel} style={{ maxHeight: menuMaxHeight }}>{options.map((option, index) => <button type="button" role="option" tabIndex={-1} aria-selected={option.value === value} className={`select-option${index === highlighted ? " highlighted" : ""}`} key={option.value} onPointerMove={() => setHighlighted(index)} onClick={() => choose(index)}><span>{option.label}</span>{option.value === value && <b aria-hidden="true">✓</b>}</button>)}</div>}
    </div>
  );
}

function visibleVerticalBounds(element: HTMLElement): { readonly top: number; readonly bottom: number } {
  let top = 8;
  let bottom = window.innerHeight - 8;
  let parent = element.parentElement;
  while (parent !== null) {
    if (/auto|scroll|hidden|clip/.test(window.getComputedStyle(parent).overflowY)) {
      const rect = parent.getBoundingClientRect();
      top = Math.max(top, rect.top + 4);
      bottom = Math.min(bottom, rect.bottom - 4);
    }
    parent = parent.parentElement;
  }
  return { top, bottom };
}
