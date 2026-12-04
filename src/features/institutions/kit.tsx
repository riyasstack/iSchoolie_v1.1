"use client";
/** Shared building blocks of the institution screens: private data loading, forms and states. */
import { useId, useState, type ReactNode } from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import clsx from "clsx";
import { BadgeCheck, Building2 } from "lucide-react";
import { ApiError, errorMessage, get } from "@/lib/api";
import { BADGE_MEANING } from "@/lib/institutions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogFooter } from "@/components/ui/dialog";
import { Checkbox, ErrorState, TextField } from "@/components/ui/misc";
import { Spinner } from "@/components/ui/spinner";
import { useToast } from "@/components/ui/toast";

/** A server return type as the browser receives it (dates become strings). */
export type Json<T> = T extends Date ? string : T extends (infer U)[] ? Json<U>[] : T extends object ? { [K in keyof T]: Json<T[K]> } : T;

/**
 * Loads private data that must not outlive the screen showing it: nothing stays cached after
 * leaving, so switching institution or child always starts from a fresh, re-authorized request.
 */
export function usePrivate<T>(path: string, enabled = true) {
  return useQuery({ queryKey: ["private", path], queryFn: ({ signal }) => get<T>(path, signal), gcTime: 0, staleTime: 0, enabled });
}

/** Runs a change, reports the outcome, and refreshes what's on screen. Resolves undefined on failure. */
export function useAction() {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = async <T,>(fn: () => Promise<T>, done?: string): Promise<T | undefined> => {
    setBusy(true);
    try {
      const r = await fn();
      await qc.invalidateQueries({ queryKey: ["private"] });
      if (done) toast({ text: done });
      return r;
    } catch (e) {
      toast({ text: errorMessage(e), tone: "error" });
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

export function Loaded<T>({ q, children }: { q: UseQueryResult<T>; children: (data: T) => ReactNode }) {
  if (q.data !== undefined) return <>{children(q.data)}</>;
  if (q.isError) {
    const denied = q.error instanceof ApiError && (q.error.status === 403 || q.error.status === 404);
    return denied ? <Notice title={q.error instanceof ApiError && q.error.status === 403 ? "You don’t have access" : "Not found"}>{errorMessage(q.error)}</Notice> : <ErrorState message={errorMessage(q.error)} onRetry={() => q.refetch()} />;
  }
  return <Spinner className="py-12" />;
}

export function Notice({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="mx-auto max-w-[460px] px-6 py-12 text-center">
      <h2 className="text-heading font-bold">{title}</h2>
      {children && <p className="mt-2 text-fg2">{children}</p>}
      {action && <div className="mt-5 flex justify-center">{action}</div>}
    </div>
  );
}

export function Panel({ title, description, action, children, className }: { title?: ReactNode; description?: ReactNode; action?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <section className={clsx("rounded-2xl border border-line bg-bg shadow-card", className)}>
      {title && (
        <div className="flex flex-wrap items-start justify-between gap-3 px-5 pb-3 pt-4">
          <div className="min-w-0">
            <h2 className="text-heading font-bold">{title}</h2>
            {description && <p className="mt-0.5 text-sm text-fg2">{description}</p>}
          </div>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

export function Row({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx("flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line px-5 py-3", className)}>{children}</div>;
}

const TONES: Record<string, string> = {
  good: "bg-[color-mix(in_srgb,var(--success)_14%,transparent)] text-[color-mix(in_srgb,var(--success)_85%,var(--fg))]",
  wait: "bg-accent-soft text-accent-text",
  bad: "bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-danger",
  off: "bg-hover-strong text-fg2",
};
const STATUS: Record<string, [string, keyof typeof TONES]> = {
  DRAFT: ["Draft", "off"], SUBMITTED: ["Submitted", "wait"], UNDER_REVIEW: ["Under review", "wait"], MORE_INFO: ["More information required", "bad"], APPROVED: ["Approved", "good"], REJECTED: ["Not approved", "bad"], WITHDRAWN: ["Withdrawn", "off"],
  VERIFIED: ["Verified", "good"], SUSPENDED: ["Suspended", "bad"], REVOKED: ["Ended", "off"],
  INVITED: ["Invited", "wait"], REQUESTED: ["Requested", "wait"], ACTIVE: ["Active", "good"], DECLINED: ["Declined", "off"], LEFT: ["Left", "off"], EXPIRED: ["Expired", "off"],
  ARCHIVED: ["Archived", "off"], PENDING: ["Pending verification", "wait"], NEEDS_INFO: ["Needs information", "bad"], DUPLICATE: ["Duplicate", "off"], CANCELED: ["Canceled", "off"], PENDING_REVIEW: ["Pending verification", "wait"],
};
export function Status({ value, label }: { value: string; label?: string }) {
  const [text, tone] = STATUS[value] ?? [value, "off"];
  return <span className={clsx("inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-xs font-semibold", TONES[tone])}>{label ?? text}</span>;
}

/** iSchoolie's verification mark. Identity and representation only: not accreditation. */
export function VerifiedMark({ size = 18, text }: { size?: number; text?: boolean }) {
  return (
    <span title={BADGE_MEANING} className="inline-flex shrink-0 items-center gap-1 text-accent-text">
      <BadgeCheck size={size} aria-label={text ? undefined : "Verified institution"} aria-hidden={text ? true : undefined} />
      {text && <span className="text-sm font-semibold">Verified institution</span>}
    </span>
  );
}

export function InstitutionLogo({ url, size = 48 }: { url: string | null; size?: number }) {
  return (
    <span className="grid shrink-0 place-items-center overflow-hidden rounded-xl border border-line bg-subtle text-fg2" style={{ width: size, height: size }}>
      {url ? <img src={url} alt="" width={size} height={size} className="h-full w-full object-cover" /> : <Building2 size={size * 0.5} aria-hidden="true" />}
    </span>
  );
}

// ------------------------------------------------------------------ forms

export interface Option {
  value: string;
  label: string;
}

export function SelectField({ label, value, onChange, options, placeholder, hint }: { label: string; value: string; onChange: (v: string) => void; options: Option[]; placeholder?: string; hint?: string }) {
  const id = useId();
  return (
    <div className="px-4 py-3">
      <div className="rounded-xl border border-line-strong px-3 pt-1.5 focus-within:border-accent-text">
        <label htmlFor={id} className="block text-xs text-fg2">{label}</label>
        <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className="w-full bg-transparent pb-2 pt-1 text-post outline-none [&>option]:bg-bg [&>option]:text-fg">
          {placeholder !== undefined && <option value="">{placeholder}</option>}
          {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </div>
      {hint && <p className="mt-1 text-xs text-fg2">{hint}</p>}
    </div>
  );
}

export interface Field {
  name: string;
  label: string;
  type?: "text" | "multiline" | "select" | "date" | "check" | "checks" | "email" | "tel" | "url" | "file";
  options?: Option[];
  placeholder?: string;
  hint?: string;
  initial?: string | boolean | string[];
  required?: boolean;
  max?: number;
  /** Show only when this returns true for the current values. */
  when?: (v: Values) => boolean;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- values are validated by the API's schema
export type Values = Record<string, any>;

const blank = (f: Field) => f.initial ?? (f.type === "check" ? false : f.type === "checks" ? [] : "");

/** A dialog form. `onSubmit` returns false (or undefined from useAction) to stay open. */
export function FormDialog({ title, intro, fields, submit = "Save", danger, onSubmit, onClose }: { title: string; intro?: ReactNode; fields: Field[]; submit?: string; danger?: boolean; onSubmit: (v: Values) => Promise<unknown>; onClose: () => void }) {
  const [values, setValues] = useState<Values>(() => Object.fromEntries(fields.map((f) => [f.name, blank(f)])));
  const [busy, setBusy] = useState(false);
  const shown = fields.filter((f) => !f.when || f.when(values));
  const set = (name: string, v: unknown) => setValues((p) => ({ ...p, [name]: v }));
  const incomplete = shown.some((f) => f.required && (f.type === "check" ? !values[f.name] : f.type === "file" ? !values[f.name] : !String(values[f.name]).trim()));
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={title} width={520}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || incomplete) return;
          setBusy(true);
          const ok = await onSubmit(values);
          setBusy(false);
          if (ok !== undefined && ok !== false) onClose();
        }}
      >
        {intro && <div className="px-5 pt-4 text-fg2">{intro}</div>}
        <div className="px-1 py-2">
          {shown.map((f) => {
            const v = values[f.name];
            if (f.type === "select") return <SelectField key={f.name} label={f.label} value={v} onChange={(x) => set(f.name, x)} options={f.options ?? []} placeholder={f.placeholder ?? "Choose…"} hint={f.hint} />;
            if (f.type === "check") return <Checkbox key={f.name} checked={v} onChange={(x) => set(f.name, x)} label={f.label} description={f.hint} />;
            if (f.type === "checks")
              return (
                <fieldset key={f.name} className="px-4 py-2">
                  <legend className="text-sm font-semibold">{f.label}</legend>
                  {f.hint && <p className="mt-0.5 text-xs text-fg2">{f.hint}</p>}
                  <div className="mt-2 grid gap-1 sm:grid-cols-2">
                    {f.options!.map((o) => (
                      <label key={o.value} className="flex min-h-[32px] items-center gap-2.5 text-sm">
                        <input type="checkbox" className="h-4 w-4 accent-[var(--accent)]" checked={v.includes(o.value)} onChange={(e) => set(f.name, e.target.checked ? [...v, o.value] : v.filter((x: string) => x !== o.value))} />
                        {o.label}
                      </label>
                    ))}
                  </div>
                </fieldset>
              );
            if (f.type === "file")
              return (
                <label key={f.name} className="block px-4 py-3 text-sm font-semibold">
                  {f.label}
                  <input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" onChange={(e) => set(f.name, e.target.files?.[0] ?? "")} className="mt-1 block w-full text-sm font-normal text-fg2 file:mr-3 file:rounded-xl file:border-0 file:bg-hover-strong file:px-3 file:py-2 file:font-semibold file:text-fg" />
                  {f.hint && <span className="mt-1 block text-xs font-normal text-fg2">{f.hint}</span>}
                </label>
              );
            return <TextField key={f.name} label={f.label} value={v} onChange={(x) => set(f.name, x)} multiline={f.type === "multiline"} max={f.max} hint={f.hint} placeholder={f.placeholder} {...(f.type === "multiline" ? {} : { type: f.type ?? "text" })} />;
          })}
        </div>
        <DialogFooter>
          <Button variant="neutral" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant={danger ? "danger" : "primary"} disabled={busy || incomplete}>{busy ? "Saving…" : submit}</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** A one-time code: shown once, because only its hash is stored. */
export function CodeDialog({ code, expiresAt, who, onClose }: { code: string; expiresAt: string; who: string; onClose: () => void }) {
  const toast = useToast();
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="One-time code" width={420}>
      <div className="px-6 py-6 text-center">
        <p className="text-fg2">Give this code to {who} in person or through the contact on your records. You won’t see it again.</p>
        <p className="mt-4 select-all rounded-xl bg-subtle py-4 font-mono text-[1.35rem] font-bold tracking-wider" data-testid="one-time-code">{code}</p>
        <p className="mt-2 text-sm text-fg2">Works once, until {new Date(expiresAt).toLocaleDateString(undefined, { dateStyle: "long" })}.</p>
        <div className="mt-5 flex justify-center gap-2">
          <Button variant="neutral" onClick={() => navigator.clipboard.writeText(code).then(() => toast({ text: "Copied" }), () => toast({ text: "Select the code to copy it.", tone: "error" }))}>Copy</Button>
          <Button onClick={onClose}>Done</Button>
        </div>
      </div>
    </Dialog>
  );
}

/** Uploads a document for staff or reviewers to read (never public). */
export async function uploadPrivate<T>(path: string, fields: Record<string, string>, file?: File): Promise<T> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  if (file) form.append("file", file);
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method: "POST", credentials: "same-origin", headers: { "x-ischoolie-csrf": "1" }, body: form });
  } catch {
    throw new ApiError("NETWORK", "Upload failed — check your connection and retry.", 0);
  }
  const body = (await res.json().catch(() => null)) as { data: T; error?: { code: string; message: string } } | null;
  if (!res.ok || !body) throw new ApiError(body?.error?.code ?? "INTERNAL", body?.error?.message ?? "Upload failed. Try again.", res.status);
  return body.data;
}

export const options = (o: Record<string, string | { label: string }>): Option[] => Object.entries(o).map(([value, l]) => ({ value, label: typeof l === "string" ? l : l.label }));
export const shortDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });
