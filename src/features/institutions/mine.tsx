"use client";
/** The signed-in person's own institution relationships: switcher, student and guardian workspaces. */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ChevronRight, Compass, ShieldCheck } from "lucide-react";
import { PageHeader } from "@/components/layout/app-shell";
import { Button } from "@/components/ui/button";
import { del, post } from "@/lib/api";
import { GUARDIAN_SCOPES } from "@/lib/institutions";
import type { myWorkspaces } from "@/server/institutions/me";
import type { studentWorkspace } from "@/server/institutions/students";
import type { guardianWorkspace } from "@/server/institutions/guardians";
import { ResourceRows } from "./academics-ui";
import { ctaPlain, ctaPrimary } from "./directory";
import { FormDialog, InstitutionLogo, Loaded, Notice, Panel, Row, shortDate, Status, uploadPrivate, useAction, usePrivate, type Json } from "./kit";

type Mine = Awaited<ReturnType<typeof myWorkspaces>>;
type StudentWs = Json<Awaited<ReturnType<typeof studentWorkspace>>>;
type GuardianWs = Json<Awaited<ReturnType<typeof guardianWorkspace>>>;

export function MyWorkspacesView() {
  const q = usePrivate<Mine>("/me/workspaces");
  const { run, busy } = useAction();
  const router = useRouter();
  const [dialog, setDialog] = useState<{ kind: "guardian" } | { kind: "answer"; id: string } | { kind: "evidence"; id: string } | { kind: "leave"; id: string; name: string } | null>(null);
  const member = (id: string, action: string, done: string) => run(() => post(`/me/memberships/${id}`, { action }), done);
  return (
    <div>
      <PageHeader title="My workspaces" right={<Button size="sm" variant="neutral" onClick={() => setDialog({ kind: "guardian" })}>I have a guardian code</Button>} />
      <Loaded q={q}>
        {(d) => {
          const empty = !d.staff.length && !d.student.length && !d.claims.length && !d.guardian.length && !d.applications.length;
          return (
            <div className="flex flex-col gap-4 p-4 sm:p-6">
              {d.platform && <Link href="/admin/institutions" className="flex items-center gap-3 rounded-2xl border border-line bg-bg px-5 py-4 font-semibold shadow-card hover:border-line-strong"><ShieldCheck size={20} /> <span className="flex-1">iSchoolie institution verification</span><ChevronRight size={18} /></Link>}
              {empty && <Notice title="No institutions yet" action={<Link href="/institutions" className={ctaPrimary}><Compass size={17} className="mr-2" /> Find your institution</Link>}>Join as staff, verify your enrollment, or enter a guardian code from your child’s institution.</Notice>}
              {d.staff.length > 0 && (
                <Panel title="Staff">
                  {d.staff.map((m) => {
                    const open = m.status === "ACTIVE";
                    return (
                      <Row key={m.id}>
                        <InstitutionLogo url={m.institution.logoUrl} size={42} />
                        <span className="min-w-0 flex-1 basis-[180px]">{open ? <Link href={`/workspace/institution/${m.institution.id}`} className="font-semibold hover:underline">{m.institution.name}</Link> : <span className="font-semibold">{m.institution.name}</span>}<span className="block text-sm text-fg2">{m.title}{m.note && ` · ${m.note}`}</span></span>
                        <Status value={m.status} />
                        {m.status === "INVITED" && <><Button size="sm" disabled={busy} onClick={() => member(m.id, "accept", "You joined the staff")}>Accept</Button><Button size="sm" variant="neutral" disabled={busy} onClick={() => member(m.id, "decline", "Invitation declined")}>Decline</Button></>}
                        {m.status === "REQUESTED" && <Button size="sm" variant="neutral" disabled={busy} onClick={() => member(m.id, "cancel", "Request canceled")}>Cancel request</Button>}
                        {open && <><Link href={`/workspace/institution/${m.institution.id}`} className={`${ctaPrimary} !min-h-[30px] !px-3 text-sm`}>Open</Link><Button size="sm" variant="ghost" onClick={() => setDialog({ kind: "leave", id: m.id, name: m.institution.name })}>Leave</Button></>}
                      </Row>
                    );
                  })}
                </Panel>
              )}
              {(d.student.length > 0 || d.claims.length > 0) && (
                <Panel title="Student">
                  {d.student.map((s) => (
                    <Row key={s.institution.id}>
                      <InstitutionLogo url={s.institution.logoUrl} size={42} />
                      <span className="min-w-0 flex-1 font-semibold">{s.institution.name}</span>
                      <Status value={s.status} label={s.status === "WITHDRAWN" ? "Left" : undefined} />
                      {s.status === "ACTIVE" && <Link href={`/workspace/student/${s.institution.id}`} className={`${ctaPrimary} !min-h-[30px] !px-3 text-sm`}>Open</Link>}
                    </Row>
                  ))}
                  {d.claims.map((c) => (
                    <Row key={c.id}>
                      <InstitutionLogo url={c.institution.logoUrl} size={42} />
                      <span className="min-w-0 flex-1 basis-[180px] font-semibold">{c.institution.name}{c.message && <span className="block whitespace-pre-line text-sm font-normal text-fg2 break-anywhere">{c.message}</span>}</span>
                      <Status value={c.status} />
                      {c.status === "NEEDS_INFO" && <Button size="sm" onClick={() => setDialog({ kind: "answer", id: c.id })}>Answer</Button>}
                      {c.status !== "REJECTED" && <Button size="sm" variant="neutral" disabled={busy} onClick={() => run(() => post(`/me/enrollment-claims/${c.id}`, { action: "cancel" }), "Request canceled")}>Cancel request</Button>}
                    </Row>
                  ))}
                </Panel>
              )}
              {d.guardian.length > 0 && (
                <Panel title="Guardian">
                  {d.guardian.map((g) => (
                    <Row key={g.id}>
                      <InstitutionLogo url={g.institution.logoUrl} size={42} />
                      <span className="min-w-0 flex-1 basis-[180px] font-semibold">{g.student ?? "Waiting for verification"}<span className="block text-sm font-normal text-fg2">{g.institution.name}</span></span>
                      <Status value={g.status} />
                      {g.status === "ACTIVE" ? <Link href={`/workspace/guardian/${g.id}`} className={`${ctaPrimary} !min-h-[30px] !px-3 text-sm`}>Open</Link> : <Button size="sm" variant="neutral" onClick={() => setDialog({ kind: "evidence", id: g.id })}>Add a document</Button>}
                    </Row>
                  ))}
                </Panel>
              )}
              {d.applications.length > 0 && <Panel title="Institution applications">{d.applications.map((a) => <Row key={a.id}><Link href={`/institutions/applications/${a.id}`} className="min-w-0 flex-1 font-semibold hover:underline">{a.name}</Link><Status value={a.status} /></Row>)}</Panel>}
              {!empty && <Link href="/institutions" className={`${ctaPlain} self-start`}>Find an institution</Link>}
            </div>
          );
        }}
      </Loaded>
      {dialog?.kind === "guardian" && (
        <FormDialog
          title="Link to your child"
          intro="Enter the one-time code your child’s institution gave you. They’ll verify your contact and relationship before anything is shared."
          fields={[{ name: "code", label: "One-time code", placeholder: "XXXX-XXXX-XXXX", required: true }, { name: "relationship", label: "Your relationship to the student", placeholder: "e.g. Mother, legal guardian", required: true }, { name: "consent", label: "I am this student’s parent or legal guardian, and I agree to my account being linked to their record", hint: "You can withdraw at any time, which ends your access.", type: "check", required: true }]}
          submit="Continue"
          onSubmit={(v) => run(() => post("/me/guardian", v), "Sent for verification")}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "answer" && <FormDialog title="Answer your institution" fields={[{ name: "note", label: "Your answer", type: "multiline", required: true }]} submit="Send" onSubmit={(v) => run(() => post(`/me/enrollment-claims/${dialog.id}`, { action: "answer", ...v }), "Answer sent")} onClose={() => setDialog(null)} />}
      {dialog?.kind === "evidence" && <FormDialog title="Add a document" intro="Only the institution’s guardian reviewers can open it. Cover national identity numbers." fields={[{ name: "file", label: "Document", type: "file", required: true, hint: "PDF or image, up to 4 MB." }]} submit="Upload" onSubmit={(v) => run(() => uploadPrivate(`/me/guardian/${dialog.id}/files`, {}, v.file), "Document added")} onClose={() => setDialog(null)} />}
      {dialog?.kind === "leave" && <FormDialog title={`Leave ${dialog.name}?`} intro="You lose access to its workspace and your classes there. Your iSchoolie account isn’t affected." fields={[]} submit="Leave" danger onSubmit={async () => { const r = await member(dialog.id, "leave", "You left the institution"); if (r) router.refresh(); return r; }} onClose={() => setDialog(null)} />}
    </div>
  );
}

// ------------------------------------------------------------------ shared class view

interface ClassInfo { label: string; year: string; teachers: { kind: string; name: string; subject: string | null }[] }

function ClassPanel({ c }: { c: ClassInfo }) {
  return (
    <Panel title={c.label} description={c.year}>
      {!c.teachers.length && <p className="px-5 pb-5 text-fg2">Teachers haven’t been assigned yet.</p>}
      {c.teachers.map((t, i) => <Row key={i}><span className="min-w-0 flex-1 font-semibold">{t.name}</span><span className="text-sm text-fg2">{t.kind === "CLASS_TEACHER" ? "Class teacher" : t.subject}</span></Row>)}
    </Panel>
  );
}
function News({ items }: { items: StudentWs["announcements"] }) {
  return (
    <Panel title="Announcements">
      {!items.length && <p className="px-5 pb-5 text-fg2">Nothing new.</p>}
      {items.map((a) => <article key={a.id} className="border-t border-line px-5 py-4"><h3 className="font-semibold">{a.title}</h3><p className="text-sm text-fg2">{a.className ?? "Whole institution"} · {shortDate(a.createdAt)}</p><p className="mt-1.5 max-w-[65ch] whitespace-pre-line break-anywhere">{a.body}</p></article>)}
    </Panel>
  );
}
function ResourcePanel({ items }: { items: StudentWs["resources"] }) {
  return <Panel title="Learning resources">{items.length ? <ResourceRows items={items} /> : <p className="px-5 pb-5 text-fg2">No resources yet.</p>}</Panel>;
}

// ------------------------------------------------------------------ student

export function StudentWorkspaceView({ institutionId }: { institutionId: string }) {
  const q = usePrivate<StudentWs>(`/me/student/${institutionId}`);
  const { run, busy } = useAction();
  const [add, setAdd] = useState(false);
  const base = `/me/student/${institutionId}/guardians`;
  return (
    <div>
      <PageHeader title={q.data?.institution.name ?? "Student workspace"} subtitle="Student" back="/workspace" />
      <Loaded q={q}>
        {(d) => (
          <div className="flex flex-col gap-4 p-4 sm:p-6">
            <div><h2 className="text-[1.35rem] font-bold">{d.student.fullName}</h2><p className="mt-1 text-fg2">Admission {d.student.admissionNo}{d.student.rollNumber && ` · Roll ${d.student.rollNumber}`}</p></div>
            {d.class ? <ClassPanel c={d.class} /> : <Panel title="No class yet" description="Your institution hasn’t placed you in a class." className="pb-2" />}
            <News items={d.announcements} />
            <ResourcePanel items={d.resources} />
            <Panel title="Guardians" description="Ask your institution to invite a parent or guardian. They see only what the institution approves, never your messages." action={<Button size="sm" variant="neutral" onClick={() => setAdd(true)}>Add a guardian</Button>}>
              {d.guardians.map((g) => (
                <Row key={g.id}>
                  <span className="min-w-0 flex-1 font-semibold">{g.name} <span className="font-normal text-fg2">· {g.relationship}</span></span>
                  <Status value={g.status} />
                  {!g.consented && <Button size="sm" disabled={busy} onClick={() => run(() => post(`${base}/${g.id}`, { consent: true }), "Agreed")}>Agree</Button>}
                  {g.consented && <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => post(`${base}/${g.id}`, { consent: false }), "Access ended")}>End access</Button>}
                </Row>
              ))}
            </Panel>
          </div>
        )}
      </Loaded>
      {add && (
        <FormDialog
          title="Add a guardian"
          fields={[{ name: "guardianName", label: "Guardian’s name", required: true }, { name: "relationship", label: "Relationship", placeholder: "e.g. Father, aunt, legal guardian", required: true }, { name: "phone", label: "Phone", type: "tel", hint: "Include the country code. A phone or email is enough." }, { name: "email", label: "Email", type: "email" }]}
          submit="Send to my institution"
          onSubmit={(v) => run(() => post(base, v), "Sent to your institution")}
          onClose={() => setAdd(false)}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ guardian

export function GuardianWorkspaceView({ linkId }: { linkId: string }) {
  const q = usePrivate<GuardianWs>(`/me/guardian/${linkId}`);
  const mine = usePrivate<Mine>("/me/workspaces");
  const router = useRouter();
  const { run } = useAction();
  const [leave, setLeave] = useState(false);
  const children = mine.data?.guardian.filter((g) => g.status === "ACTIVE") ?? [];
  return (
    <div>
      <PageHeader title={q.data?.student.fullName ?? "Guardian workspace"} subtitle="Guardian" back="/workspace" />
      {children.length > 1 && (
        <nav aria-label="Children" className="flex gap-2 overflow-x-auto border-b border-line px-4 py-3">
          {children.map((c) => <Link key={c.id} href={`/workspace/guardian/${c.id}`} aria-current={c.id === linkId ? "page" : undefined} className={`min-h-[34px] shrink-0 rounded-xl px-3 py-1.5 text-sm font-semibold ${c.id === linkId ? "bg-fg text-bg" : "border border-line-strong"}`}>{c.student}</Link>)}
        </nav>
      )}
      <Loaded q={q}>
        {(d) => (
          <div className="flex flex-col gap-4 p-4 sm:p-6">
            <p className="text-fg2">{d.institution.name} · You’re linked as {d.relationship.toLowerCase()}. You can see: {d.scopes.map((s) => GUARDIAN_SCOPES[s as keyof typeof GUARDIAN_SCOPES].toLowerCase()).join(", ") || "basic details"}.</p>
            {d.class && <ClassPanel c={d.class} />}
            {d.announcements && <News items={d.announcements} />}
            {d.resources && <ResourcePanel items={d.resources} />}
            <Button variant="danger-outline" className="self-start" onClick={() => setLeave(true)}>Withdraw consent</Button>
          </div>
        )}
      </Loaded>
      {leave && <FormDialog title="Withdraw consent?" intro="Your access to this student ends now. You’d need a new code from the institution to link again." fields={[]} submit="Withdraw" danger onSubmit={async () => { const r = await run(() => del(`/me/guardian/${linkId}`), "Access ended"); if (r) router.push("/workspace"); return r; }} onClose={() => setLeave(false)} />}
    </div>
  );
}
