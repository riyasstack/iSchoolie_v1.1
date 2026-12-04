"use client";
/** Workspace screens for academic structure, classes, announcements and class resources. */
import Link from "next/link";
import { useState } from "react";
import { ArrowLeft, FileText, Link2, Trash2 } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { ButtonTabs } from "@/components/ui/misc";
import { del, patch, post, put } from "@/lib/api";
import type { StructureKind } from "@/lib/institutions";
import type { getClass, listAnnouncements, listClasses, structure } from "@/server/institutions/academics";
import type { listMembers } from "@/server/institutions/members";
import { FormDialog, Loaded, Notice, Panel, Row, SelectField, shortDate, Status, uploadPrivate, useAction, usePrivate, type Field, type Json } from "./kit";
import { EnrollmentList, Roster } from "./people-ui";
import { useInstitution } from "./workspace-context";

export type Structure = Awaited<ReturnType<typeof structure>>;
export type ClassItem = Awaited<ReturnType<typeof listClasses>>[number];
type ClassDetail = Json<Awaited<ReturnType<typeof getClass>>>;
type Announcement = Awaited<ReturnType<typeof listAnnouncements>>[number];
type Resource = ClassDetail["resources"][number];

const opt = (l: { id: string; name: string }[]) => l.map((x) => ({ value: x.id, label: x.name }));

// ------------------------------------------------------------------ structure

const KINDS: { kind: StructureKind; title: string; one: string; empty: string }[] = [
  { kind: "years", title: "Academic years", one: "academic year", empty: "Classes belong to an academic year, so start here." },
  { kind: "terms", title: "Terms", one: "term", empty: "Optional: split a year into terms." },
  { kind: "departments", title: "Departments", one: "department", empty: "Optional: group programs and subjects." },
  { kind: "programs", title: "Programs", one: "program", empty: "Optional: for example Science stream or B.Sc. Physics." },
  { kind: "subjects", title: "Subjects", one: "subject", empty: "Needed to assign subject teachers." },
];

export function StructureSection() {
  const i = useInstitution();
  const q = usePrivate<Structure>(`${i.api}/structure`);
  const { run, busy } = useAction();
  const [edit, setEdit] = useState<{ kind: StructureKind; item: Record<string, unknown> | null } | null>(null);
  const manage = i.can("institution.structure.manage") && i.writable;
  return (
    <Loaded q={q}>
      {(s) => {
        const fields = (kind: StructureKind, item: Record<string, unknown> | null): Field[] => {
          const init = (k: string) => (item?.[k] as string | undefined) ?? "";
          const name: Field = { name: "name", label: "Name", required: true, initial: init("name"), placeholder: { years: "2026–2027", terms: "Term 1", departments: "Sciences", programs: "Science stream", subjects: "Mathematics" }[kind] };
          const range: Field[] = [{ name: "startsOn", label: "Starts", type: "date", required: true, initial: init("startsOn") }, { name: "endsOn", label: "Ends", type: "date", required: true, initial: init("endsOn") }];
          const dept: Field = { name: "departmentId", label: "Department", type: "select", placeholder: "None", options: opt(s.departments), initial: init("departmentId") };
          if (kind === "years") return [name, ...range, { name: "isCurrent", label: "This is the current year", type: "check", initial: item ? !!item.isCurrent : !s.years.length }];
          if (kind === "terms") return [{ name: "yearId", label: "Academic year", type: "select", required: true, options: opt(s.years), initial: init("yearId") }, name, ...range];
          if (kind === "departments") return [name];
          if (kind === "programs") return [name, dept];
          return [name, { name: "code", label: "Code (optional)", initial: init("code") }, dept];
        };
        const detail = (kind: StructureKind, x: Record<string, unknown>) =>
          kind === "years" || kind === "terms" ? `${shortDate(x.startsOn as string)} – ${shortDate(x.endsOn as string)}` : [x.code, s.departments.find((d) => d.id === x.departmentId)?.name].filter(Boolean).join(" · ");
        return (
          <div className="flex flex-col gap-4">
            {KINDS.map((k) => (
              <Panel key={k.kind} title={k.title} action={manage && (k.kind !== "terms" || s.years.length > 0) && <Button size="sm" variant="neutral" onClick={() => setEdit({ kind: k.kind, item: null })}>Add {k.one}</Button>}>
                {!s[k.kind].length && <p className="px-5 pb-4 text-sm text-fg2">{k.empty}</p>}
                {s[k.kind].map((x) => (
                  <Row key={x.id}>
                    <span className="min-w-0 flex-1"><span className="font-semibold">{x.name}</span> <span className="text-sm text-fg2">{detail(k.kind, x)}</span></span>
                    {"isCurrent" in x && x.isCurrent && <Status value="ACTIVE" label="Current" />}
                    {manage && (
                      <>
                        <Button size="sm" variant="ghost" onClick={() => setEdit({ kind: k.kind, item: x })}>Edit</Button>
                        <IconButton label={`Remove ${x.name}`} disabled={busy} onClick={() => run(() => del(`${i.api}/structure/${k.kind}/${x.id}`), "Removed")}><Trash2 size={16} /></IconButton>
                      </>
                    )}
                  </Row>
                ))}
              </Panel>
            ))}
            {edit && (
              <FormDialog
                title={`${edit.item ? "Edit" : "Add"} ${KINDS.find((k) => k.kind === edit.kind)!.one}`}
                fields={fields(edit.kind, edit.item)}
                onSubmit={(v) => {
                  const body = "departmentId" in v ? { ...v, departmentId: v.departmentId || null } : v;
                  return run(() => (edit.item ? put(`${i.api}/structure/${edit.kind}/${edit.item.id}`, body) : post(`${i.api}/structure/${edit.kind}`, body)), "Saved");
                }}
                onClose={() => setEdit(null)}
              />
            )}
          </div>
        );
      }}
    </Loaded>
  );
}

// ------------------------------------------------------------------ classes

export function ClassesSection() {
  const i = useInstitution();
  const [year, setYear] = useState(i.years.find((y) => y.isCurrent)?.id ?? "");
  const q = usePrivate<ClassItem[]>(`${i.api}/classes${year ? `?year=${year}` : ""}`);
  const s = usePrivate<Structure>(`${i.api}/structure`, i.can("institution.classes.create"));
  const { run } = useAction();
  const [add, setAdd] = useState(false);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="-mx-4 w-[260px]">{i.years.length > 0 && <SelectField label="Academic year" value={year} onChange={setYear} placeholder="All years" options={opt(i.years)} />}</div>
        {i.can("institution.classes.create") && i.writable && i.years.length > 0 && <Button onClick={() => setAdd(true)}>Create class</Button>}
      </div>
      <Panel>
        <Loaded q={q}>
          {(rows) =>
            rows.length ? (
              rows.map((c) => (
                <Link key={c.id} href={`${i.href}/classes/${c.id}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line px-5 py-3.5 first:border-t-0 hover:bg-hover">
                  <span className="min-w-0 flex-1"><span className="font-semibold">{c.label}</span><span className="block text-sm text-fg2">{c.year} · {c.classTeacher ? `Class teacher: ${c.classTeacher}` : "No class teacher yet"}</span></span>
                  <span className="text-sm text-fg2">{c.students} student{c.students === 1 ? "" : "s"}</span>
                  <Status value={c.status} />
                </Link>
              ))
            ) : (
              <Notice title="No classes yet" action={!i.years.length && i.can("institution.structure.manage") ? <Link href={`${i.href}/structure`} className="font-semibold text-accent-text hover:underline">Add an academic year first</Link> : undefined}>{i.can("institution.classes.create") ? "Create a class for each grade and section." : "Classes you teach appear here once you’re assigned."}</Notice>
            )
          }
        </Loaded>
      </Panel>
      {add && s.data && (
        <FormDialog
          title="Create class"
          fields={[
            { name: "yearId", label: "Academic year", type: "select", required: true, options: opt(s.data.years), initial: year || s.data.years[0]?.id },
            { name: "grade", label: "Grade or program year", placeholder: "Grade 10", required: true },
            { name: "section", label: "Section", placeholder: "A", required: true },
            ...(s.data.programs.length ? [{ name: "programId", label: "Program", type: "select" as const, placeholder: "None", options: opt(s.data.programs) }] : []),
          ]}
          submit="Create"
          onSubmit={(v) => run(() => post(`${i.api}/classes`, { ...v, programId: v.programId || null }), "Class created as a draft")}
          onClose={() => setAdd(false)}
        />
      )}
    </div>
  );
}

const TABS = { overview: "Overview", students: "Students", enrollment: "Enrollment requests", announcements: "Announcements", resources: "Resources" } as const;

export function ClassView({ classId }: { classId: string }) {
  const i = useInstitution();
  const q = usePrivate<ClassDetail>(`${i.api}/classes/${classId}`);
  const [tab, setTab] = useState<keyof typeof TABS>("overview");
  const { run, busy } = useAction();
  const [edit, setEdit] = useState(false);
  return (
    <Loaded q={q}>
      {(c) => {
        const tabs = (Object.keys(TABS) as (keyof typeof TABS)[]).filter((t) => (t === "students" ? c.can.roster : t === "enrollment" ? c.can.reviewEnrollment : true));
        return (
          <div>
            <Link href={`${i.href}/classes`} className="inline-flex items-center gap-1.5 text-sm text-fg2 hover:text-fg"><ArrowLeft size={15} /> Classes</Link>
            <div className="mb-4 mt-2 flex flex-wrap items-center gap-3">
              <h1 className="text-[1.5rem] font-bold">{c.label}</h1>
              <Status value={c.status} />
              <span className="text-fg2">{[c.year, c.program].filter(Boolean).join(" · ")}</span>
              {c.can.update && i.writable && (
                <span className="ml-auto flex gap-2">
                  {c.status !== "ACTIVE" && <Button size="sm" disabled={busy} onClick={() => run(() => patch(`${i.api}/classes/${c.id}`, { status: "ACTIVE" }), "Class activated")}>Activate class</Button>}
                  <Button size="sm" variant="neutral" onClick={() => setEdit(true)}>Class settings</Button>
                </span>
              )}
            </div>
            <Panel className="overflow-hidden">
              <ButtonTabs label="Class" active={tab} onChange={setTab} tabs={tabs.map((key) => ({ key, label: TABS[key] }))} />
              {tab === "overview" && <Teachers c={c} />}
              {tab === "students" && <Roster classId={c.id} />}
              {tab === "enrollment" && <EnrollmentList classId={c.id} />}
              {tab === "announcements" && <AnnouncementList items={c.announcements} classId={c.id} canPost={c.can.publish} />}
              {tab === "resources" && <Resources c={c} />}
            </Panel>
            {edit && (
              <FormDialog
                title="Class settings"
                fields={[{ name: "grade", label: "Grade or program year", initial: c.grade, required: true }, { name: "section", label: "Section", initial: c.section, required: true }, { name: "status", label: "Status", type: "select", required: true, initial: c.status, options: [{ value: "DRAFT", label: "Draft" }, { value: "ACTIVE", label: "Active" }, { value: "ARCHIVED", label: "Archived" }], hint: "Teachers lose access to archived classes. Students can only ask to join active ones." }]}
                onSubmit={(v) => run(() => patch(`${i.api}/classes/${c.id}`, v), "Saved")}
                onClose={() => setEdit(false)}
              />
            )}
          </div>
        );
      }}
    </Loaded>
  );
}

function Teachers({ c }: { c: ClassDetail }) {
  const i = useInstitution();
  const { run, busy } = useAction();
  const [assign, setAssign] = useState(false);
  const assignable = c.can.assign && i.writable && c.status !== "ARCHIVED";
  const members = usePrivate<Json<Awaited<ReturnType<typeof listMembers>>>>(`${i.api}/members`, assignable && i.can("institution.members.read"));
  const s = usePrivate<Structure>(`${i.api}/structure`, assignable);
  const has = c.teachers.some((t) => t.kind === "CLASS_TEACHER");
  return (
    <div>
      <div className="flex items-center justify-between px-5 py-4">
        <h2 className="font-bold">Teachers</h2>
        {assignable && <Button size="sm" variant="neutral" disabled={!members.data || !s.data} onClick={() => setAssign(true)}>Assign teacher</Button>}
      </div>
      {!c.teachers.length && <p className="px-5 pb-5 text-fg2">No teachers are assigned yet.</p>}
      {c.teachers.map((t) => (
        <Row key={t.id}>
          <span className="min-w-0 flex-1 font-semibold">{t.name}</span>
          <span className="text-sm text-fg2">{t.kind === "CLASS_TEACHER" ? "Class teacher" : t.subject}</span>
          {assignable && <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => del(`${i.api}/classes/${c.id}/teachers/${t.id}`), "Assignment ended")}>End</Button>}
        </Row>
      ))}
      {assign && members.data && s.data && (
        <FormDialog
          title="Assign teacher"
          fields={[
            { name: "membershipId", label: "Staff member", type: "select", required: true, options: members.data.filter((m) => m.status === "ACTIVE").map((m) => ({ value: m.id, label: `${m.professionalName || m.user.displayName} — ${m.title}` })) },
            { name: "kind", label: "Responsibility", type: "select", required: true, initial: has ? "SUBJECT_TEACHER" : "CLASS_TEACHER", options: [{ value: "CLASS_TEACHER", label: has ? "Class teacher (replaces the current one)" : "Class teacher" }, { value: "SUBJECT_TEACHER", label: "Subject teacher" }] },
            { name: "subjectId", label: "Subject", type: "select", required: true, options: opt(s.data.subjects), when: (v) => v.kind === "SUBJECT_TEACHER", hint: s.data.subjects.length ? undefined : "Add subjects under Departments and subjects first." },
          ]}
          submit="Assign"
          onSubmit={(v) => run(() => post(`${i.api}/classes/${c.id}/teachers`, { ...v, subjectId: v.kind === "SUBJECT_TEACHER" ? v.subjectId : null }), "Teacher assigned")}
          onClose={() => setAssign(false)}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ announcements

const AUDIENCE = { PUBLIC: "Public page", MEMBERS: "Staff, students and guardians", STAFF: "Staff only", CLASS: "Class" } as const;

export function AnnouncementsSection() {
  const i = useInstitution();
  const q = usePrivate<Announcement[]>(`${i.api}/announcements`);
  return <Panel><Loaded q={q}>{(items) => <AnnouncementList items={items} canPost={i.can("institution.announcements.publish")} />}</Loaded></Panel>;
}

function AnnouncementList({ items, classId, canPost }: { items: Announcement[]; classId?: string; canPost: boolean }) {
  const i = useInstitution();
  const { run, busy } = useAction();
  const [add, setAdd] = useState(false);
  return (
    <div>
      {canPost && i.writable && <div className="flex justify-end px-5 py-4"><Button size="sm" onClick={() => setAdd(true)}>New announcement</Button></div>}
      {!items.length && <Notice title="No announcements yet" />}
      {items.map((a) => (
        <article key={a.id} className="flex items-start gap-3 border-t border-line px-5 py-4 first:border-t-0">
          <div className="min-w-0 flex-1"><h3 className="font-semibold">{a.title}</h3><p className="text-sm text-fg2">{a.className ?? AUDIENCE[a.audience]} · {a.author} · {shortDate(a.createdAt)}</p><p className="mt-1.5 max-w-[65ch] whitespace-pre-line break-anywhere">{a.body}</p></div>
          {canPost && i.writable && <IconButton label={`Delete ${a.title}`} disabled={busy} onClick={() => run(() => del(`${i.api}/announcements/${a.id}`), "Announcement deleted")}><Trash2 size={16} /></IconButton>}
        </article>
      ))}
      {add && (
        <FormDialog
          title="New announcement"
          fields={[...(classId ? [] : [{ name: "audience", label: "Who sees it", type: "select" as const, required: true, options: (["PUBLIC", "MEMBERS", "STAFF"] as const).map((v) => ({ value: v, label: AUDIENCE[v] })) }]), { name: "title", label: "Title", required: true, max: 140 }, { name: "body", label: "Message", type: "multiline", required: true }]}
          submit="Publish"
          onSubmit={(v) => run(() => post(`${i.api}/announcements`, { ...v, audience: classId ? "CLASS" : v.audience, classId: classId ?? null }), "Published")}
          onClose={() => setAdd(false)}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ resources

/** Read-only resource list, shared with the student and guardian workspaces. */
export function ResourceRows({ items, onRemove }: { items: Resource[]; onRemove?: (id: string) => void }) {
  return (
    <>
      {items.map((r) => (
        <Row key={r.id}>
          {r.file ? <FileText size={18} className="text-fg2" aria-hidden="true" /> : <Link2 size={18} className="text-fg2" aria-hidden="true" />}
          <span className="min-w-0 flex-1">
            <a href={r.file ? `/api/private-files/${r.file.id}` : r.url!} {...(r.file ? {} : { target: "_blank", rel: "noopener noreferrer nofollow" })} className="font-semibold hover:underline">{r.title}</a>
            <span className="block text-sm text-fg2 break-anywhere">{[r.subject, r.description, r.file?.name].filter(Boolean).join(" · ")}</span>
            {r.file && r.url && <a href={r.url} target="_blank" rel="noopener noreferrer nofollow" className="text-sm text-accent-text hover:underline">Open link</a>}
          </span>
          {onRemove && <IconButton label={`Remove ${r.title}`} onClick={() => onRemove(r.id)}><Trash2 size={16} /></IconButton>}
        </Row>
      ))}
    </>
  );
}

function Resources({ c }: { c: ClassDetail }) {
  const i = useInstitution();
  const s = usePrivate<Structure>(`${i.api}/structure`, c.can.publish);
  const { run } = useAction();
  const [add, setAdd] = useState(false);
  const edit = c.can.publish && i.writable;
  const base = `${i.api}/classes/${c.id}/resources`;
  return (
    <div>
      {edit && <div className="flex justify-end px-5 py-4"><Button size="sm" disabled={!s.data} onClick={() => setAdd(true)}>Add resource</Button></div>}
      {!c.resources.length && <Notice title="No resources yet">Add links and documents for this class.</Notice>}
      <ResourceRows items={c.resources} onRemove={edit ? (id) => run(() => del(`${base}/${id}`), "Removed") : undefined} />
      {add && s.data && (
        <FormDialog
          title="Add resource"
          fields={[
            { name: "title", label: "Title", required: true },
            { name: "description", label: "Description", type: "multiline" },
            ...(s.data.subjects.length ? [{ name: "subjectId", label: "Subject", type: "select" as const, placeholder: "None", options: opt(s.data.subjects) }] : []),
            { name: "url", label: "Link", type: "url" },
            { name: "file", label: "File", type: "file", hint: "PDF or image, up to 4 MB." },
          ]}
          submit="Add"
          onSubmit={({ file, ...v }) => run(() => uploadPrivate(base, v, file || undefined), "Resource added")}
          onClose={() => setAdd(false)}
        />
      )}
    </div>
  );
}
