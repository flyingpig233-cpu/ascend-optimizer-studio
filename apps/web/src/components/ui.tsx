import { Slot } from "@radix-ui/react-slot";
import { cva } from "class-variance-authority";
import type { VariantProps } from "class-variance-authority";
import { clsx } from "clsx";
import type { ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CircleDot,
  LoaderCircle,
} from "lucide-react";
import type { ButtonHTMLAttributes, ReactNode } from "react";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
const buttonVariants = cva("button", {
  variants: {
    variant: {
      default: "button-primary",
      outline: "button-outline",
      ghost: "button-ghost",
      destructive: "button-danger",
    },
    size: { default: "button-md", sm: "button-sm", icon: "button-icon" },
  },
  defaultVariants: { variant: "default", size: "default" },
});
export function Button({
  variant = "default",
  size = "default",
  className,
  type = "button",
  asChild = false,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> &
  VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Component = asChild ? Slot : "button";
  return (
    <Component
      data-slot="button"
      data-variant={variant}
      data-size={size}
      type={asChild ? undefined : type}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}
export function Card({
  title,
  caption,
  action,
  className,
  children,
}: {
  title?: string;
  caption?: string;
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={cn("panel", className)}>
      {(title || caption || action) && (
        <header className="panel-head">
          <div>
            {title && <h2>{title}</h2>}
            {caption && <p>{caption}</p>}
          </div>
          {action && <div>{action}</div>}
        </header>
      )}
      <div className="panel-body">{children}</div>
    </section>
  );
}
export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="page-head">
      <div>
        {eyebrow && <div className="eyebrow">{eyebrow}</div>}
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}
export function Badge({
  tone = "neutral",
  children,
}: {
  tone?: "neutral" | "green" | "amber" | "red" | "blue";
  children: ReactNode;
}) {
  return <span className={"badge badge-" + tone}>{children}</span>;
}
export function Status({ value }: { value: string }) {
  const upper = value.toUpperCase();
  const tone = [
    "RUNNING",
    "ACCEPTED",
    "COMPLETED",
    "HEALTHY",
    "ONLINE",
    "CORRECT",
    "PASSED",
    "SUCCESS",
  ].includes(upper)
    ? "green"
    : [
          "FAILED",
          "REJECTED",
          "BUILD_FAILED",
          "INCORRECT",
          "ERROR",
          "OFFLINE",
        ].includes(upper)
      ? "red"
      : ["PAUSED", "DEGRADED", "WARN", "STOPPED"].includes(upper)
        ? "amber"
        : ["QUEUED", "BENCHMARKING", "BUILDING", "INFO"].includes(upper)
          ? "blue"
          : "neutral";
  return <Badge tone={tone}>{value.replaceAll("_", " ")}</Badge>;
}
export function Empty({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="state-block">
      <CircleDot size={20} aria-hidden="true" />
      <strong>{title}</strong>
      {description && <p>{description}</p>}
      {action}
    </div>
  );
}
export function ErrorState({
  error,
  retry,
}: {
  error: unknown;
  retry?: () => void;
}) {
  return (
    <div className="state-block state-error" role="alert">
      <AlertTriangle size={20} aria-hidden="true" />
      <strong>Request failed</strong>
      <p>
        {error instanceof Error
          ? error.message
          : "Try again when the connection recovers."}
      </p>
      {retry && (
        <Button size="sm" variant="outline" onClick={retry}>
          Retry
        </Button>
      )}
    </div>
  );
}
export function Loading({ label = "Loading data" }: { label?: string }) {
  return (
    <div className="state-block" role="status">
      <LoaderCircle size={20} className="animate-spin" aria-hidden="true" />
      <span>{label}…</span>
    </div>
  );
}
export function Pager({
  offset,
  nextOffset,
  onChange,
  pageSize = 50,
}: {
  offset: number;
  nextOffset: number | null;
  onChange: (offset: number) => void;
  pageSize?: number;
}) {
  if (!offset && nextOffset === null) return null;
  return (
    <nav className="pager" aria-label="Pagination">
      <Button
        variant="outline"
        size="sm"
        disabled={offset === 0}
        onClick={() => onChange(Math.max(0, offset - pageSize))}
      >
        <ArrowLeft size={13} /> Previous
      </Button>
      <span>
        Offset <strong>{offset}</strong>
      </span>
      <Button
        variant="outline"
        size="sm"
        disabled={nextOffset === null}
        onClick={() => nextOffset !== null && onChange(nextOffset)}
      >
        Next <ArrowRight size={13} />
      </Button>
    </nav>
  );
}
export const shortId = (id: string | null | undefined) =>
  id ? (id.length > 10 ? id.slice(0, 8) + "…" : id) : "—";
export const number = (value: number | null | undefined, digits = 2) =>
  value === null || value === undefined
    ? "—"
    : value.toLocaleString(undefined, { maximumFractionDigits: digits });
const time = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZone: "UTC",
  hourCycle: "h23",
});
export const clock = (value: string | null | undefined) =>
  value ? time.format(new Date(value)) : "—";
