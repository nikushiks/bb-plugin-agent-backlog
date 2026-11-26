// Small controls in bb's own look: host tokens only, no custom colors.
import { experimental_Icon as HostIcon } from "@get-bb/plugin-sdk/app";
import { clsx, type ClassValue } from "clsx";
import { forwardRef, useEffect, useRef, useState } from "react";
import type { ButtonHTMLAttributes, ReactNode, TextareaHTMLAttributes } from "react";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function Icon({ name, className }: { name: string; className?: string }) {
  return <HostIcon name={name} className={cn("size-3.5 shrink-0", className)} aria-hidden />;
}

type Variant = "primary" | "outline" | "ghost" | "danger";
type Size = "xs" | "sm" | "icon";

const VARIANT: Record<Variant, string> = {
  primary: "bg-foreground text-background hover:bg-foreground/90",
  outline: "border border-border bg-transparent text-foreground hover:bg-state-hover",
  ghost: "text-muted-foreground hover:bg-state-hover hover:text-foreground",
  danger: "text-destructive hover:bg-destructive/10",
};
const SIZE: Record<Size, string> = {
  xs: "h-6 gap-1 rounded-md px-2 text-xs",
  sm: "h-7 gap-1.5 rounded-md px-2.5 text-xs",
  icon: "size-7 rounded-md",
};

export const Button = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: Size }
>(function Button({ variant = "outline", size = "sm", className, type, ...props }, ref) {
  return (
    <button
      ref={ref}
      type={type ?? "button"}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center justify-center whitespace-nowrap font-medium transition-colors duration-150 hover:duration-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
        VARIANT[variant],
        SIZE[size],
        className,
      )}
      {...props}
    />
  );
});

export function Textarea({
  className,
  onSubmit,
  ...props
}: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "onSubmit"> & { onSubmit?: () => void }) {
  return (
    <textarea
      className={cn(
        "block min-h-[64px] w-full resize-y rounded-md border border-border bg-background px-2.5 py-2 text-[13px] leading-5 text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring",
        className,
      )}
      onKeyDown={(event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && onSubmit) {
          event.preventDefault();
          onSubmit();
        }
      }}
      {...props}
    />
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex h-7 items-center rounded-md bg-muted p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          onClick={() => onChange(o.value)}
          className={cn(
            "h-6 cursor-pointer rounded-[5px] px-2.5 text-xs font-medium transition-colors",
            o.value === value
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full transition-colors disabled:opacity-50",
        checked ? "bg-foreground" : "bg-muted-foreground/30",
      )}
    >
      <span
        className={cn(
          "block size-3 rounded-full bg-background shadow-xs transition-transform",
          checked ? "translate-x-3.5" : "translate-x-0.5",
        )}
      />
    </button>
  );
}

/** Linear-style priority bars: three for high, two medium, one low. */
export function PriorityGlyph({ priority }: { priority: "high" | "medium" | "low" | null }) {
  if (priority === null) return null;
  const filled = priority === "high" ? 3 : priority === "medium" ? 2 : 1;
  const label = priority === "high" ? "High priority" : priority === "medium" ? "Medium priority" : "Low priority";
  return (
    <svg
      viewBox="0 0 12 12"
      className={cn("mt-[3px] size-3 shrink-0", priority === "high" ? "text-foreground" : "text-muted-foreground")}
      role="img"
      aria-label={label}
    >
      <title>{label}</title>
      {[0, 1, 2].map((i) => (
        <rect
          key={i}
          x={1 + i * 4}
          y={8 - i * 3}
          width={2.5}
          height={3 + i * 3}
          rx={0.75}
          fill="currentColor"
          opacity={i < filled ? 1 : 0.25}
        />
      ))}
    </svg>
  );
}

export function Pill({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-[18px] items-center rounded px-1.5 text-[11px] font-medium leading-none",
        className ?? "bg-muted text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

/** A small panel anchored under its trigger, closed by Escape or an outside click. */
export function Popover({
  trigger,
  children,
  align = "end",
  width = "w-80",
}: {
  trigger: (props: { open: boolean; toggle: () => void }) => ReactNode;
  children: ReactNode | ((props: { close: () => void }) => ReactNode);
  align?: "start" | "end";
  width?: string;
}) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <div ref={ref} className="relative">
      {trigger({ open, toggle: () => setOpen((v) => !v) })}
      {open ? (
        <div
          className={cn(
            "absolute top-full z-50 mt-1.5 rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-lg",
            align === "end" ? "right-0" : "left-0",
            width,
          )}
        >
          {typeof children === "function" ? children({ close }) : children}
        </div>
      ) : null}
    </div>
  );
}

export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
