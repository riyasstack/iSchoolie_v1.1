"use client";
/** An institution application: the applicant's form and status page, and iSchoolie's review screens. */
import Link from "next/link";
import { useState } from "react";
import { FileText, Trash2 } from "lucide-react";
import { PageHeader } from "@/components/layout/app-shell";
import { Button, IconButton } from "@/components/ui/button";
import { Checkbox, RouteTabs, TextField } from "@/components/ui/misc";
import { api, ApiError, del, errorMessage, patch, post, uploadFile } from "@/lib/api";
import { APPLICATION_REQUIRED, EVIDENCE_KINDS, INSTITUTION_TYPES } from "@/lib/institutions";
import { fullTime } from "@/shared/format";
import type { MediaDTO } from "@/shared/types";
import type { getApplication, platformInstitutions, reviewQueue } from "@/server/institutions/applications";
import { useToast } from "@/components/ui/toast";
import { ctaPrimary } from "./directory";
import { FormDialog, InstitutionLogo, Loaded, Notice, options, Panel, Row, SelectField, shortDate, Status, uploadPrivate, useAction, usePrivate, type Json, type Values } from "./kit";

type Application = Json<Awaited<ReturnType<typeof getApplication>>>;

export function ApplicationView({ id }: { id: string }) {
  const q = usePrivate<Application>(`/institution-applications/${id}`);
  return (
    <div>
      <PageHeader title={q.data?.kind === "OWNERSHIP_CLAIM" ? "Ownership request" : "Institution application"} back="/workspace" />
      <Loaded q={q}>{(a) => <ApplicationBody key={a.id} a={a} />}</Loaded>
    </div>
  );
}

const NEXT: Record<string, string> = {
  DRAFT: "Fill in each section, attach a document and submit. Your progress is saved as you go.",
  SUBMITTED: "Waiting for a reviewer at iSchoolie. You’ll get an alert when it changes.",
  UNDER_REVIEW: "A reviewer is checking your application.",
  MORE_INFO: "Answer the reviewer below, then submit again.",
  REJECTED: "You can correct the application and submit it again.",
  APPROVED: "Your institution is verified and its workspace is ready.",
  WITHDRAWN: "You withdrew this application.",
};

function ApplicationBody({ a }: { a: Application }) {
  const { run, busy } = useAction();
  return (
    <div className="flex flex-col gap-4 p-4 sm:p-6">
      <Panel>
        <div className="flex flex-wrap items-center justify-between gap-3 p-5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2"><h2 className="text-heading font-bold">{a.name || "Untitled application"}</h2><Status value={a.status} /></div>
            <p className="mt-1 text-fg2">{NEXT[a.status]}</p>
          </div>
          {a.status === "APPROVED" && a.institution && <Link href={`/workspace/institution/${a.institution.id}`} className={ctaPrimary}>Open workspace</Link>}
        </div>
        {a.reviewMessage && (a.status === "MORE_INFO" || a.status === "REJECTED") && <div className="border-t border-line px-5 py-4"><p className="text-sm font-semibold">Message from iSchoolie</p><p className="mt-1 whitespace-pre-line break-anywhere">{a.reviewMessage}</p></div>}
      </Panel>
      {a.editable ? <ApplicationForm a={a} /> : <ApplicationDetails a={a} />}
      <History a={a} />
      {!["APPROVED", "WITHDRAWN"].includes(a.status) && <Button variant="danger-outline" className="self-start" disabled={busy} onClick={() => run(() => post(`/institution-applications/${a.id}/withdraw`), "Application withdrawn")}>Withdraw application</Button>}
    </div>
  );
}

type FormField = [name: keyof Application & string, label: string, type?: "multiline" | "email" | "tel" | "url", hint?: string];
const SECTIONS: { title: string; fields: FormField[] }[] = [
  { title: "Institution", fields: [["legalName", "Registered name"], ["name", "Display name"], ["description", "Description", "multiline"], ["website", "Official website", "url"], ["officialEmail", "Official email", "email"], ["officialPhone", "Official phone", "tel", "Include the country code, e.g. +44 20 7946 0958."]] },
  { title: "Location", fields: [["address", "Address", undefined, "Used for verification only. Your public page shows city and region."], ["city", "City"], ["state", "State or region"], ["country", "Country"]] },
  { title: "Representative", fields: [["repName", "Your name"], ["repPosition", "Your position"], ["repEmail", "Your work email", "email"], ["repPhone", "Your phone (optional)", "tel", "Include the country code."], ["repAuthority", "How you’re authorized to represent the institution", "multiline"]] },
];
const ALL = SECTIONS.flatMap((s) => s.fields.map(([n]) => n));

function ApplicationForm({ a }: { a: Application }) {
  const { run, busy } = useAction();
  const toast = useToast();
  const [v, setV] = useState<Values>(() => ({ type: a.type, ...Object.fromEntries(ALL.map((n) => [n, a[n] ?? ""])) }));
  const [kind, setKind] = useState("registration");
  const [agree, setAgree] = useState(false);
  const [dupes, setDupes] = useState<{ slug: string; name: string; city: string }[] | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const set = (n: string, x: unknown) => setV((p) => ({ ...p, [n]: x }));
  const save = () => patch(`/institution-applications/${a.id}`, v);
  const missing = Object.entries(APPLICATION_REQUIRED).filter(([k]) => !String(v[k]).trim()).map(([, l]) => l);

  const submit = async (notDuplicate = false) => {
    setSubmitting(true);
    try {
      await save();
      const r = await run(async () => {
        try {
          return await post(`/institution-applications/${a.id}/submit`, { acknowledged: true, notDuplicate });
        } catch (e) {
          const found = e instanceof ApiError && e.code === "CONFLICT" ? (e.details as { institutions?: { slug: string; name: string; city: string }[] } | undefined)?.institutions : undefined;
          if (!found) throw e;
          setDupes(found);
          return null;
        }
      });
      if (r) toast({ text: "Application submitted" });
    } catch (e) {
      toast({ text: errorMessage(e), tone: "error" });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <Panel title="Type and logo">
        <div className="flex flex-wrap items-center gap-3 px-1 pb-4">
          <div className="min-w-[240px] flex-1"><SelectField label="Institution type" value={v.type} onChange={(x) => set("type", x)} options={options(INSTITUTION_TYPES)} /></div>
          <div className="px-4"><LogoPicker url={a.logoUrl} onPick={(mediaId) => run(() => patch(`/institution-applications/${a.id}`, { ...v, logoMediaId: mediaId }), "Logo saved")} /></div>
        </div>
      </Panel>
      {SECTIONS.map((s) => (
        <Panel key={s.title} title={s.title}>
          <div className="grid px-1 pb-3 sm:grid-cols-2">
            {s.fields.map(([n, label, type, hint]) => (
              <div key={n} className={type === "multiline" ? "sm:col-span-2" : undefined}>
                <TextField label={label} value={v[n]} onChange={(x) => set(n, x)} hint={hint} multiline={type === "multiline"} {...(type && type !== "multiline" ? { type } : {})} />
              </div>
            ))}
          </div>
        </Panel>
      ))}
      <Panel title="Verification documents" description="PDF or image, up to 4 MB each. Only iSchoolie reviewers can open them. Cover national identity numbers.">
        {a.files.map((f) => (
          <Row key={f.id}>
            <FileText size={18} className="text-fg2" aria-hidden="true" />
            <span className="min-w-0 flex-1"><a href={`/api/private-files/${f.id}`} className="font-semibold hover:underline break-anywhere">{f.name}</a><span className="block text-sm text-fg2">{EVIDENCE_KINDS[f.kind as keyof typeof EVIDENCE_KINDS]}</span></span>
            <IconButton label={`Remove ${f.name}`} disabled={busy} onClick={() => run(() => del(`/institution-applications/${a.id}/files/${f.id}`))}><Trash2 size={17} /></IconButton>
          </Row>
        ))}
        <div className="flex flex-wrap items-end gap-x-2 border-t border-line px-1 py-2">
          <div className="min-w-[240px] flex-1"><SelectField label="What does the document show?" value={kind} onChange={setKind} options={options(EVIDENCE_KINDS)} /></div>
          <label className="mx-4 mb-3 inline-flex min-h-[40px] cursor-pointer items-center rounded-xl border border-line-strong px-4 font-semibold hover:bg-hover-strong focus-within:outline focus-within:outline-2">
            {busy ? "Working…" : "Add document"}
            <input
              type="file"
              className="sr-only"
              accept="application/pdf,image/jpeg,image/png,image/webp"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void run(async () => { await save(); return uploadPrivate(`/institution-applications/${a.id}/files`, { kind }, file); }, "Document added");
              }}
            />
          </label>
        </div>
      </Panel>
      <Panel title="Review and submit">
        {missing.length > 0 && <p className="px-5 text-sm text-fg2">Still needed: {missing.join(", ")}.</p>}
        {!a.files.length && <p className="px-5 text-sm text-fg2">Attach at least one document.</p>}
        <Checkbox checked={agree} onChange={setAgree} label="Everything here is accurate, and I’m authorized to represent this institution." description="iSchoolie may contact the institution to confirm. The verification badge isn’t government accreditation." />
        <div className="flex flex-wrap justify-end gap-2 px-5 pb-5">
          <Button variant="neutral" disabled={busy} onClick={() => run(save, "Progress saved")}>Save progress</Button>
          <Button disabled={busy || submitting || !agree || missing.length > 0 || !a.files.length} onClick={() => submit()}>{submitting ? "Submitting…" : a.status === "DRAFT" ? "Submit application" : "Submit again"}</Button>
        </div>
      </Panel>
      {dupes && (
        <FormDialog
          title="Is this already on iSchoolie?"
          intro={<>{dupes.map((d) => <p key={d.slug} className="mb-2"><Link href={`/institutions/${d.slug}`} className="font-semibold text-accent-text hover:underline">{d.name}</Link>, {d.city}</p>)}<p>If this is your institution, open its page and request ownership instead.</p></>}
          fields={[{ name: "different", label: "Mine is a different institution", type: "check", required: true }]}
          submit="Submit anyway"
          onSubmit={async () => { await submit(true); return true; }}
          onClose={() => setDupes(null)}
        />
      )}
    </>
  );
}

export function LogoPicker({ url, onPick, label = "logo" }: { url: string | null; onPick: (mediaId: string | null) => void; label?: string }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex items-center gap-3">
      <InstitutionLogo url={url} size={56} />
      <label className="inline-flex min-h-[36px] cursor-pointer items-center rounded-xl border border-line-strong px-3 text-sm font-semibold hover:bg-hover-strong focus-within:outline focus-within:outline-2">
        {busy ? "Uploading…" : url ? `Change ${label}` : `Add ${label}`}
        <input
          type="file"
          className="sr-only"
          accept="image/jpeg,image/png,image/webp"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            setBusy(true);
            try {
              onPick((await uploadFile<MediaDTO>(file, { scope: "INSTITUTION" }, () => {}).promise).id);
            } catch (err) {
              toast({ text: errorMessage(err), tone: "error" });
            } finally {
              setBusy(false);
            }
          }}
        />
      </label>
      {url && <Button size="sm" variant="ghost" onClick={() => onPick(null)}>Remove</Button>}
    </div>
  );
}

function ApplicationDetails({ a }: { a: Application }) {
  return (
    <>
      {SECTIONS.map((s) => (
        <Panel key={s.title} title={s.title}>
          <dl className="grid gap-x-6 gap-y-3 px-5 pb-5 sm:grid-cols-2">
            {s.title === "Institution" && <div><dt className="text-sm text-fg2">Type</dt><dd>{INSTITUTION_TYPES[a.type]}</dd></div>}
            {s.fields.filter(([n]) => a[n]).map(([n, label]) => <div key={n}><dt className="text-sm text-fg2">{label}</dt><dd className="whitespace-pre-line break-anywhere">{String(a[n])}</dd></div>)}
          </dl>
        </Panel>
      ))}
      <Panel title="Documents">
        {a.files.map((f) => <Row key={f.id}><FileText size={18} className="text-fg2" aria-hidden="true" /><a href={`/api/private-files/${f.id}`} className="min-w-0 flex-1 font-semibold hover:underline break-anywhere">{f.name}</a><span className="text-sm text-fg2">{EVIDENCE_KINDS[f.kind as keyof typeof EVIDENCE_KINDS]}</span></Row>)}
      </Panel>
    </>
  );
}

function History({ a }: { a: Application }) {
  if (!a.events.length) return null;
  return (
    <Panel title="History">
      {a.events.map((e, i) => (
        <Row key={i}>
          <div className="min-w-0 flex-1">
            <p><span className="font-semibold first-letter:uppercase inline-block">{e.action}</span>{e.by && <span className="text-fg2"> · {e.by}</span>}{e.internal && <span className="text-fg2"> · internal</span>}</p>
            {e.note && <p className="mt-0.5 whitespace-pre-line text-fg2 break-anywhere">{e.note}</p>}
          </div>
          <time className="text-sm text-fg2" dateTime={e.createdAt}>{fullTime(e.createdAt)}</time>
        </Row>
      ))}
    </Panel>
  );
}

// ------------------------------------------------------------------ iSchoolie verification center

type QueueData = Json<Awaited<ReturnType<typeof reviewQueue>>>;
type Listed = Json<Awaited<ReturnType<typeof platformInstitutions>>>;
const QUEUES: [string, string][] = [["pending", "Pending"], ["review", "Under review"], ["info", "Information requested"], ["disputes", "Ownership"], ["approved", "Approved"], ["rejected", "Not approved"], ["institutions", "Institutions"]];

export function PlatformView({ tab }: { tab: string }) {
  const active = QUEUES.some(([k]) => k === tab) ? tab : "pending";
  const tabs = QUEUES.map(([key, label]) => ({ key, label, href: `/admin/institutions?queue=${key}` }));
  return (
    <div>
      <PageHeader title="Institution verification" subtitle="iSchoolie platform staff" />
      <RouteTabs active={active} tabs={tabs} />
      {active === "institutions" ? <PlatformInstitutions /> : <Queue queue={active} />}
    </div>
  );
}

function Queue({ queue }: { queue: string }) {
  const q = usePrivate<QueueData>(`/platform/applications?queue=${queue}`);
  return (
    <Loaded q={q}>
      {(d) => (
        <div>
          <p className="px-5 py-3 text-sm text-fg2">{d.counts.pending} pending · {d.counts.review} under review · {d.counts.info} waiting for information · {d.counts.disputes} ownership requests</p>
          {!d.items.length && <Notice title="Nothing here" />}
          {d.items.map((a) => (
            <Link key={a.id} href={`/admin/institutions/${a.id}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line px-5 py-3.5 hover:bg-hover">
              <span className="min-w-0 flex-1"><span className="font-semibold">{a.name}</span><span className="block text-sm text-fg2">{a.kind === "OWNERSHIP_CLAIM" ? "Ownership request" : INSTITUTION_TYPES[a.type]} · {a.city}, {a.state} · by {a.applicant}</span></span>
              {a.submittedAt && <span className="text-sm text-fg2">{shortDate(a.submittedAt)}</span>}
              <Status value={a.status} />
            </Link>
          ))}
        </div>
      )}
    </Loaded>
  );
}

function PlatformInstitutions() {
  const q = usePrivate<Listed>("/platform/institutions");
  const { run } = useAction();
  const [act, setAct] = useState<{ id: string; name: string; action: "suspend" | "reinstate" | "revoke" } | null>(null);
  return (
    <Loaded q={q}>
      {(rows) => (
        <div>
          {!rows.length && <Notice title="No institutions yet" />}
          {rows.map((i) => (
            <Row key={i.id} className="first:border-t-0">
              <span className="min-w-0 flex-1"><span className="font-semibold">{i.name}</span><span className="block text-sm text-fg2">{INSTITUTION_TYPES[i.type]} · {i.city} · verified {shortDate(i.verifiedAt)}</span></span>
              <Status value={i.status} />
              {i.status === "VERIFIED" && <Button size="sm" variant="neutral" onClick={() => setAct({ ...i, action: "suspend" })}>Suspend</Button>}
              {i.status === "SUSPENDED" && <Button size="sm" variant="neutral" onClick={() => setAct({ ...i, action: "reinstate" })}>Reinstate</Button>}
              {i.status !== "REVOKED" && <Button size="sm" variant="danger-outline" onClick={() => setAct({ ...i, action: "revoke" })}>Revoke</Button>}
            </Row>
          ))}
          {act && (
            <FormDialog
              title={`${{ suspend: "Suspend", reinstate: "Reinstate", revoke: "Revoke" }[act.action]} ${act.name}?`}
              intro={{ suspend: "The badge and public page disappear now, and the workspace becomes read-only.", reinstate: "The badge, public page and workspace come back.", revoke: "The badge, public page and all workspaces close. This can’t be undone here." }[act.action]}
              fields={[{ name: "note", label: "Reason", type: "multiline", required: true }]}
              submit={{ suspend: "Suspend", reinstate: "Reinstate", revoke: "Revoke" }[act.action]}
              danger={act.action !== "reinstate"}
              onSubmit={(v) => run(() => post(`/platform/institutions/${act.id}/status`, { action: act.action, note: v.note }), "Done")}
              onClose={() => setAct(null)}
            />
          )}
        </div>
      )}
    </Loaded>
  );
}

type Decision = "approve" | "reject" | "request-info" | "note";
const DECISIONS: Record<Decision, { title: string; submit: string; label: string; intro: string }> = {
  approve: { title: "Approve and verify?", submit: "Approve", label: "Why this is verified (internal)", intro: "This creates the institution, shows the badge and gives the applicant the owner role." },
  reject: { title: "Don’t approve?", submit: "Send decision", label: "Reason (the applicant sees this)", intro: "The applicant can correct the application and submit it again." },
  "request-info": { title: "Ask for more information", submit: "Send", label: "What’s needed (the applicant sees this)", intro: "The applicant can edit the application and submit it again." },
  note: { title: "Add an internal note", submit: "Add note", label: "Note", intro: "Only iSchoolie reviewers see notes." },
};

export function ReviewView({ id }: { id: string }) {
  const q = usePrivate<Application>(`/institution-applications/${id}`);
  const { run, busy } = useAction();
  const [act, setAct] = useState<Decision | null>(null);
  return (
    <div>
      <PageHeader title="Review application" back="/admin/institutions" />
      <Loaded q={q}>
        {(a) => {
          const r = a.review;
          if (!r) return <Notice title="This is your own application" action={<Link href={`/institutions/applications/${a.id}`} className={ctaPrimary}>Open it</Link>}>Another reviewer has to decide on it.</Notice>;
          return (
            <div className="flex flex-col gap-4 p-4 sm:p-6">
              <Panel>
                <div className="p-5">
                  <div className="flex flex-wrap items-center gap-2"><h2 className="text-heading font-bold">{a.name}</h2><Status value={a.status} /></div>
                  <p className="mt-1 text-fg2">{a.kind === "OWNERSHIP_CLAIM" ? `Ownership request for ${a.institution?.name ?? "an institution"}` : "New institution"} by {a.applicant.displayName} (@{a.applicant.handle}){r.reviewer ? ` · reviewer: ${r.reviewer}` : ""}</p>
                  <div className="mt-4 flex flex-wrap gap-2">
                    {(a.status === "SUBMITTED" || (a.status === "UNDER_REVIEW" && !r.assignedToMe)) && <Button disabled={busy} onClick={() => run(() => post(`/platform/applications/${a.id}/assign`))}>{a.status === "SUBMITTED" ? "Start review" : "Take over review"}</Button>}
                    {a.status === "UNDER_REVIEW" && r.assignedToMe && (
                      <>
                        <Button onClick={() => setAct("approve")}>Approve</Button>
                        <Button variant="neutral" onClick={() => setAct("request-info")}>Request information</Button>
                        <Button variant="danger-outline" onClick={() => setAct("reject")}>Reject</Button>
                      </>
                    )}
                    <Button variant="ghost" onClick={() => setAct("note")}>Add note</Button>
                  </div>
                </div>
              </Panel>
              {(r.duplicates.institutions.length > 0 || r.duplicates.applications.length > 0) && (
                <Panel title="Possible duplicates">
                  {r.duplicates.institutions.map((d) => <Row key={d.slug}><Link href={`/institutions/${d.slug}`} className="font-semibold text-accent-text hover:underline">{d.name}</Link><span className="text-fg2">{d.city} · on iSchoolie</span></Row>)}
                  {r.duplicates.applications.map((d) => <Row key={d.id}><Link href={`/admin/institutions/${d.id}`} className="font-semibold text-accent-text hover:underline">{d.name}</Link><span className="text-fg2">{d.city} · another open application</span></Row>)}
                </Panel>
              )}
              <ApplicationDetails a={a} />
              <History a={a} />
              {act && (
                <FormDialog
                  title={DECISIONS[act].title}
                  intro={DECISIONS[act].intro}
                  submit={DECISIONS[act].submit}
                  danger={act === "reject"}
                  fields={[{ name: "note", label: DECISIONS[act].label, type: "multiline", required: true }, ...(act === "approve" && a.kind === "OWNERSHIP_CLAIM" ? [{ name: "replaceOwners", label: "Remove the owner role from current owners", type: "check" as const }] : [])]}
                  onSubmit={(v) => run(() => api(`/platform/applications/${a.id}/${act}`, { method: "POST", body: v }), act === "approve" ? "Institution verified" : "Done")}
                  onClose={() => setAct(null)}
                />
              )}
            </div>
          );
        }}
      </Loaded>
    </div>
  );
}
