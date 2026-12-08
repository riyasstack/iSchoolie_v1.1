"use client";
/** Workspace screens about people: staff, students, enrollment, guardians and the activity log. */
import { useState } from "react";
import { MoreHorizontal, Search, TriangleAlert } from "lucide-react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Button, IconButton } from "@/components/ui/button";
import { Avatar, ButtonTabs, LoadMore, Menu, MenuItem } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { del, errorMessage, get, post, put } from "@/lib/api";
import { fullTime } from "@/shared/format";
import { ENROLLMENT_METHODS, GUARDIAN_SCOPES, permissionsOf, RELATIONSHIP_METHODS, ROLE_KEYS, ROLE_TEMPLATES } from "@/lib/institutions";
import type { auditLog, listMembers } from "@/server/institutions/members";
import type { listClaims, listStudents } from "@/server/institutions/students";
import type { listGuardianLinks } from "@/server/institutions/guardians";
import type { ClassItem } from "./academics-ui";
import { CodeDialog, FormDialog, Loaded, Notice, options, Panel, Row, shortDate, Status, useAction, usePrivate, type Json } from "./kit";
import { useInstitution } from "./workspace-context";

type Member = Json<Awaited<ReturnType<typeof listMembers>>>[number];
type StudentPage = Json<Awaited<ReturnType<typeof listStudents>>>;
type Student = StudentPage["items"][number];
type Claim = Json<Awaited<ReturnType<typeof listClaims>>>[number];
type GuardianLink = Json<Awaited<ReturnType<typeof listGuardianLinks>>>[number];
type Code = { code: string; expiresAt: string };

// ------------------------------------------------------------------ staff

type MemberTab = "current" | "pending" | "past";
const inTab = (m: Member): MemberTab => (["ACTIVE", "SUSPENDED"].includes(m.status) ? "current" : ["REQUESTED", "INVITED"].includes(m.status) ? "pending" : "past");

export function MembersSection() {
  const i = useInstitution();
  const q = usePrivate<Member[]>(`${i.api}/members`);
  const { run, busy } = useAction();
  const [tab, setTab] = useState<MemberTab>("current");
  const [invite, setInvite] = useState(false);
  const [act, setAct] = useState<{ m: Member; kind: "approve" | "reject" | "roles" | "suspend" | "revoke" } | null>(null);
  const manageRoles = i.can("institution.roles.manage");
  // Roles with institution-wide access can only be given by owners; the API enforces this too.
  const roleOptions = options(ROLE_TEMPLATES).filter((o) => manageRoles || !permissionsOf([o.value]).size).map((o) => ({ ...o, value: ROLE_KEYS.find((k) => k === o.value)! as string }));
  const base = (m: Member) => `${i.api}/members/${m.id}`;
  return (
    <div className="flex flex-col gap-4">
      {i.can("institution.members.invite") && i.writable && <Button className="self-end" onClick={() => setInvite(true)}>Invite staff</Button>}
      <Panel className="overflow-hidden">
        <Loaded q={q}>
          {(all) => {
            const count = (t: MemberTab) => all.filter((m) => inTab(m) === t).length;
            const rows = all.filter((m) => inTab(m) === tab);
            return (
              <>
                <ButtonTabs label="Memberships" active={tab} onChange={setTab} tabs={[{ key: "current", label: `Current (${count("current")})` }, { key: "pending", label: `Requests and invitations (${count("pending")})` }, { key: "past", label: "Past" }]} />
                {!rows.length && <Notice title={tab === "pending" ? "No requests or invitations" : "No one here"} />}
                {rows.map((m) => (
                  <Row key={m.id} className="first:border-t-0">
                    <Avatar user={m.user} size={42} />
                    <div className="min-w-0 flex-1 basis-[200px]">
                      <p className="font-semibold">{m.professionalName || m.user.displayName}{m.isMe && <span className="font-normal text-fg2"> (you)</span>}</p>
                      <p className="text-sm text-fg2 break-anywhere">@{m.user.handle} · {m.title}{m.subjects.length ? ` · ${m.subjects.join(", ")}` : ""}{m.expiresOn ? ` · until ${shortDate(m.expiresOn)}` : ""}</p>
                      {m.roles.length > 0 && <p className="text-sm text-fg2">{m.roles.map((r) => ROLE_TEMPLATES[r].label).join(", ")}</p>}
                      {m.status === "REQUESTED" && m.application && [["Qualifications", m.application.qualifications], ["Experience", m.application.experience], ["Message", m.application.message]].filter(([, v]) => v).map(([k, v]) => <p key={k} className="mt-1 text-sm whitespace-pre-line break-anywhere"><span className="text-fg2">{k}:</span> {v}</p>)}
                    </div>
                    <Status value={m.status} />
                    {i.writable && !m.isMe && m.status === "REQUESTED" && i.can("institution.members.approve") && (
                      <span className="flex gap-2"><Button size="sm" onClick={() => setAct({ m, kind: "approve" })}>Approve</Button><Button size="sm" variant="neutral" onClick={() => setAct({ m, kind: "reject" })}>Reject</Button></span>
                    )}
                    {i.writable && !m.isMe && ["ACTIVE", "SUSPENDED", "INVITED"].includes(m.status) && i.can("institution.members.revoke") && (
                      <Menu label={`Manage ${m.user.displayName}`} trigger={<IconButton label={`Manage ${m.user.displayName}`}><MoreHorizontal size={18} /></IconButton>}>
                        {manageRoles && m.status !== "SUSPENDED" && <MenuItem onSelect={() => setAct({ m, kind: "roles" })}>Change roles</MenuItem>}
                        {m.status === "ACTIVE" && <MenuItem onSelect={() => setAct({ m, kind: "suspend" })}>Suspend</MenuItem>}
                        {m.status === "SUSPENDED" && <MenuItem disabled={busy} onSelect={() => run(() => post(`${base(m)}/status`, { action: "reinstate" }), "Membership reinstated")}>Reinstate</MenuItem>}
                        <MenuItem danger onSelect={() => setAct({ m, kind: "revoke" })}>{m.status === "INVITED" ? "Cancel invitation" : "End membership"}</MenuItem>
                      </Menu>
                    )}
                  </Row>
                ))}
              </>
            );
          }}
        </Loaded>
      </Panel>
      {invite && (
        <FormDialog
          title="Invite staff"
          intro="They accept with their own iSchoolie account."
          fields={[{ name: "handle", label: "iSchoolie username", placeholder: "@username", required: true }, { name: "title", label: "Position", required: true }, { name: "roles", label: "Roles", type: "checks", options: roleOptions, hint: "Access to a class comes from assigning them to it." }, { name: "expiresOn", label: "Membership ends (optional)", type: "date" }]}
          submit="Send invitation"
          onSubmit={(v) => run(() => post(`${i.api}/members`, { ...v, expiresOn: v.expiresOn || null }), "Invitation sent")}
          onClose={() => setInvite(false)}
        />
      )}
      {act?.kind === "approve" && <FormDialog title={`Approve ${act.m.professionalName}?`} intro="They become a member now. This confirms affiliation, not professional qualifications." fields={[{ name: "roles", label: "Roles", type: "checks", options: roleOptions }]} submit="Approve" onSubmit={(v) => run(() => post(`${base(act.m)}/review`, { approve: true, roles: v.roles }), "Member approved")} onClose={() => setAct(null)} />}
      {act?.kind === "reject" && <FormDialog title="Reject this request?" fields={[{ name: "note", label: "Reason (they see this)", type: "multiline" }]} submit="Reject" danger onSubmit={(v) => run(() => post(`${base(act.m)}/review`, { approve: false, note: v.note }), "Request rejected")} onClose={() => setAct(null)} />}
      {act?.kind === "roles" && <FormDialog title={`Roles for ${act.m.user.displayName}`} fields={[{ name: "roles", label: "Roles", type: "checks", options: roleOptions, initial: act.m.roles }]} onSubmit={(v) => run(() => put(`${base(act.m)}/roles`, v), "Roles updated")} onClose={() => setAct(null)} />}
      {(act?.kind === "suspend" || act?.kind === "revoke") && (
        <FormDialog
          title={act.kind === "suspend" ? "Suspend this membership?" : "End this membership?"}
          intro={act.kind === "suspend" ? "They lose access until you reinstate them." : "They lose access, roles and class assignments here. Their iSchoolie account and other institutions aren’t affected."}
          fields={[{ name: "note", label: "Reason (kept in the activity log)", type: "multiline" }]}
          submit={act.kind === "suspend" ? "Suspend" : "End membership"}
          danger
          onSubmit={(v) => run(() => post(`${base(act.m)}/status`, { action: act.kind, note: v.note }), "Done")}
          onClose={() => setAct(null)}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ students

export function StudentsSection() {
  const i = useInstitution();
  const classes = usePrivate<ClassItem[]>(`${i.api}/classes`);
  const { run } = useAction();
  const toast = useToast();
  const [open, setOpen] = useState<"add" | "import" | null>(null);
  const classOptions = classes.data?.filter((c) => c.status !== "ARCHIVED").map((c) => ({ value: c.id, label: `${c.label} (${c.year})` })) ?? [];
  return (
    <div className="flex flex-col gap-4">
      {i.can("institution.students.manage") && i.writable && <div className="flex justify-end gap-2"><Button variant="neutral" onClick={() => setOpen("import")}>Import list</Button><Button onClick={() => setOpen("add")}>Add student</Button></div>}
      <Panel className="overflow-hidden"><Roster /></Panel>
      {open === "add" && (
        <FormDialog
          title="Add student"
          fields={[{ name: "fullName", label: "Full name", required: true }, { name: "admissionNo", label: "Admission number", required: true }, { name: "classId", label: "Class", type: "select", placeholder: "Not in a class yet", options: classOptions }, { name: "rollNumber", label: "Roll number", when: (v) => !!v.classId }, { name: "birthDate", label: "Date of birth", type: "date", hint: "Used only to protect adult students’ data. Without it, the student must agree to guardian access." }]}
          submit="Add"
          onSubmit={(v) => run(() => post(`${i.api}/students`, { ...v, classId: v.classId || null, birthDate: v.birthDate || null }), "Student added")}
          onClose={() => setOpen(null)}
        />
      )}
      {open === "import" && (
        <FormDialog
          title="Import students"
          intro="Paste one student per line from a spreadsheet: admission number, full name, roll number, date of birth (YYYY-MM-DD). The last two are optional."
          fields={[{ name: "classId", label: "Class", type: "select", required: true, options: classOptions }, { name: "rows", label: "Students", type: "multiline", required: true, placeholder: "A-101, Jane Doe, 1, 2012-04-30" }]}
          submit="Import"
          onSubmit={(v) => {
            const rows = (v.rows as string).split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split(/\t|,/).map((c) => c.trim()));
            const bad = rows.findIndex((r) => r.length < 2 || !r[0] || !r[1] || (!!r[3] && !/^\d{4}-\d{2}-\d{2}$/.test(r[3])));
            if (bad >= 0) {
              toast({ text: `Check line ${bad + 1}: it needs an admission number, a name and a date like 2012-04-30.`, tone: "error" });
              return Promise.resolve(false);
            }
            return run(() => post(`${i.api}/students/import`, { classId: v.classId, rows: rows.map(([admissionNo, fullName, rollNumber = "", birthDate]) => ({ admissionNo, fullName, rollNumber, birthDate: birthDate || null })) }), `${rows.length} students added`);
          }}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}

/** The roster of one class, or of the whole institution for people who may see it. */
export function Roster({ classId }: { classId?: string }) {
  const i = useInstitution();
  const [text, setText] = useState("");
  const [search, setSearch] = useState("");
  const q = useInfiniteQuery({
    queryKey: ["private", `${i.api}/students`, classId, search],
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => get<StudentPage>(`${i.api}/students?${new URLSearchParams(Object.entries({ q: search, class: classId ?? "", cursor: pageParam }).filter(([, v]) => v))}`, signal),
    getNextPageParam: (l) => l.nextCursor,
    gcTime: 0,
    staleTime: 0,
  });
  const { run, busy } = useAction();
  const [code, setCode] = useState<Code | null>(null);
  const [act, setAct] = useState<{ s: Student; kind: "move" | "guardian" | "withdraw" | "unlink" } | null>(null);
  const manage = i.can("institution.students.manage") && i.writable;
  const issue = (i.can("institution.students.verify_enrollment") || (!!classId && i.classTeacherOf.includes(classId))) && i.writable;
  const guardians = i.can("institution.guardians.review") && i.writable;
  const classes = usePrivate<ClassItem[]>(`${i.api}/classes`, manage);
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const status = (s: Student, action: string, done: string) => run(() => post(`${i.api}/students/${s.id}/status`, { action }), done);
  return (
    <div>
      <form role="search" aria-label="Students" className="flex gap-2 px-5 py-4" onSubmit={(e) => { e.preventDefault(); setSearch(text); }}>
        <input aria-label="Search students" placeholder="Search by name or admission number" value={text} onChange={(e) => setText(e.target.value)} maxLength={120} className="h-[38px] min-w-0 flex-1 rounded-xl border border-line bg-input px-3.5 outline-none focus:border-accent-text" />
        <Button type="submit" variant="neutral" aria-label="Search"><Search size={16} /></Button>
      </form>
      {q.data && !items.length && <Notice title={search ? "No students match" : "No students yet"} />}
      {items.map((s) => (
        <Row key={s.id}>
          <div className="min-w-0 flex-1 basis-[200px]">
            <p className="font-semibold">{s.fullName}</p>
            <p className="text-sm text-fg2">{[s.record?.admissionNo, !classId && (s.className ?? "No class"), s.rollNumber && `Roll ${s.rollNumber}`].filter(Boolean).join(" · ")}</p>
          </div>
          {s.status !== "ACTIVE" ? <Status value={s.status} label={s.status === "WITHDRAWN" ? "Left" : undefined} /> : s.record && <Status value={s.record.account ? "ACTIVE" : s.record.codePending ? "INVITED" : "DRAFT"} label={s.record.account ? `@${s.record.account.handle}` : s.record.codePending ? "Code issued" : "No account linked"} />}
          {s.record && (manage || issue || guardians) && (
            <Menu label={`Manage ${s.fullName}`} trigger={<IconButton label={`Manage ${s.fullName}`}><MoreHorizontal size={18} /></IconButton>}>
              {issue && !s.record.account && s.status === "ACTIVE" && <MenuItem disabled={busy} onSelect={async () => setCode((await run(() => post<Code>(`${i.api}/students/${s.id}/code`))) ?? null)}>Create enrollment code</MenuItem>}
              {guardians && s.status === "ACTIVE" && <MenuItem onSelect={() => setAct({ s, kind: "guardian" })}>Invite a guardian</MenuItem>}
              {manage && s.status !== "WITHDRAWN" && <MenuItem onSelect={() => setAct({ s, kind: "move" })}>{s.classId ? "Move to another class" : "Add to a class"}</MenuItem>}
              {manage && s.record.account && <MenuItem onSelect={() => setAct({ s, kind: "unlink" })}>Unlink account</MenuItem>}
              {manage && s.status === "ACTIVE" && <MenuItem onSelect={() => status(s, "suspend", "Student suspended")}>Suspend access</MenuItem>}
              {manage && s.status !== "ACTIVE" && <MenuItem onSelect={() => status(s, "reactivate", "Student reactivated")}>Reactivate</MenuItem>}
              {manage && s.status !== "WITHDRAWN" && <MenuItem danger onSelect={() => setAct({ s, kind: "withdraw" })}>Student has left</MenuItem>}
            </Menu>
          )}
        </Row>
      ))}
      <LoadMore hasMore={!!q.hasNextPage} loading={q.isPending || q.isFetchingNextPage} onLoad={() => q.fetchNextPage()} error={q.isError ? errorMessage(q.error) : null} />
      {code && <CodeDialog {...code} who="the student" onClose={() => setCode(null)} />}
      {act?.kind === "move" && classes.data && <FormDialog title={`Move ${act.s.fullName}`} intro="They lose access to their current class and join the new one." fields={[{ name: "classId", label: "New class", type: "select", required: true, options: classes.data.filter((c) => c.status !== "ARCHIVED" && c.id !== act.s.classId).map((c) => ({ value: c.id, label: `${c.label} (${c.year})` })) }, { name: "rollNumber", label: "Roll number" }]} submit="Move" onSubmit={(v) => run(() => post(`${i.api}/students/${act.s.id}/move`, v), "Student moved")} onClose={() => setAct(null)} />}
      {act?.kind === "guardian" && (
        <FormDialog
          title={`Invite a guardian of ${act.s.fullName}`}
          intro="You’ll get a one-time code to hand over. Access starts only after you verify the contact and the relationship."
          fields={[{ name: "guardianName", label: "Guardian’s name", required: true }, { name: "relationship", label: "Relationship", placeholder: "e.g. Mother, legal guardian", required: true }, { name: "phone", label: "Phone on record", type: "tel", hint: "Include the country code." }, { name: "email", label: "Email on record", type: "email" }]}
          submit="Create invitation"
          onSubmit={async (v) => { const c = await run(() => post<Code>(`${i.api}/guardians`, { ...v, studentId: act.s.id })); if (c) setCode(c); return c; }}
          onClose={() => setAct(null)}
        />
      )}
      {act?.kind === "withdraw" && <FormDialog title={`${act.s.fullName} has left?`} intro="Their class access and their guardians’ access end now. The record is kept." fields={[]} submit="Mark as left" danger onSubmit={() => status(act.s, "withdraw", "Student marked as left")} onClose={() => setAct(null)} />}
      {act?.kind === "unlink" && <FormDialog title="Unlink this account?" intro={`@${act.s.record?.account?.handle} loses access to ${act.s.fullName}’s class. They can verify again.`} fields={[]} submit="Unlink" danger onSubmit={() => status(act.s, "unlink", "Account unlinked")} onClose={() => setAct(null)} />}
    </div>
  );
}

// ------------------------------------------------------------------ enrollment requests

export function EnrollmentSection() {
  return <Panel className="overflow-hidden"><EnrollmentList /></Panel>;
}

export function EnrollmentList({ classId }: { classId?: string }) {
  const i = useInstitution();
  const [tab, setTab] = useState<"open" | "closed">("open");
  const params = new URLSearchParams({ ...(classId ? { class: classId } : {}), ...(tab === "closed" ? { closed: "1" } : {}) });
  const q = usePrivate<Claim[]>(`${i.api}/enrollment?${params}`);
  const { run } = useAction();
  const [act, setAct] = useState<{ c: Claim; kind: "approve" | "reject" | "request_info" | "escalate" | "duplicate" | "flag" } | null>(null);
  const registrar = i.can("institution.students.verify_enrollment");
  const decide = (body: object, done: string) => run(() => post(`${i.api}/enrollment/${act!.c.id}`, body), done);
  return (
    <div>
      <ButtonTabs label="Requests" active={tab} onChange={setTab} tabs={[{ key: "open", label: "Waiting" }, { key: "closed", label: "Decided" }]} />
      <Loaded q={q}>
        {(rows) =>
          !rows.length ? <Notice title={tab === "open" ? "No requests waiting" : "Nothing decided yet"} /> : rows.map((c) => (
            <article key={c.id} className="border-t border-line px-5 py-4 first:border-t-0">
              <div className="flex flex-wrap items-start gap-3">
                <Avatar user={c.user} size={42} />
                <div className="min-w-0 flex-1 basis-[200px]">
                  <p className="font-semibold">{c.fullName}</p>
                  <p className="text-sm text-fg2">@{c.user.handle} · {c.className ?? "No class"} · {shortDate(c.createdAt)}</p>
                  <p className="text-sm text-fg2">{[c.admissionNo && `Admission ${c.admissionNo}`, c.rollNumber && `Roll ${c.rollNumber}`].filter(Boolean).join(" · ")}</p>
                  {c.note && <p className="mt-1 whitespace-pre-line text-sm break-anywhere">{c.note}</p>}
                </div>
                <Status value={c.status} label={c.status === "PENDING" && c.codeVerified ? "Code verified" : undefined} />
              </div>
              {tab === "open" && (
                <>
                  {c.matches.length > 0 && (
                    <ul className="mt-3 rounded-xl bg-subtle px-4 py-1 text-sm" aria-label="Matching roster records">
                      {c.matches.map((m) => <li key={m.id} className="border-t border-line py-2 first:border-t-0"><b>{m.fullName}</b> · {m.admissionNo}{m.className && ` · ${m.className}`}{m.rollNumber && ` · Roll ${m.rollNumber}`} <span className="text-fg2">(matches {m.on.join(", ")})</span></li>)}
                    </ul>
                  )}
                  {c.warnings.map((w) => <p key={w} className="mt-2 flex items-center gap-2 text-sm text-danger"><TriangleAlert size={15} className="shrink-0" aria-hidden="true" /> {w}</p>)}
                  {i.writable && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <Button size="sm" disabled={!c.matches.some((m) => !m.linked)} onClick={() => setAct({ c, kind: "approve" })}>Approve</Button>
                      <Button size="sm" variant="neutral" onClick={() => setAct({ c, kind: "request_info" })}>Ask for information</Button>
                      <Button size="sm" variant="neutral" onClick={() => setAct({ c, kind: "reject" })}>Reject</Button>
                      <Menu label="More actions" trigger={<IconButton label="More actions" size={30}><MoreHorizontal size={18} /></IconButton>}>
                        {!registrar && <MenuItem onSelect={() => setAct({ c, kind: "escalate" })}>Send to the registrar</MenuItem>}
                        <MenuItem onSelect={() => setAct({ c, kind: "duplicate" })}>Mark as duplicate</MenuItem>
                        {!c.flagged && <MenuItem danger onSelect={() => setAct({ c, kind: "flag" })}>Flag as suspicious</MenuItem>}
                      </Menu>
                    </div>
                  )}
                </>
              )}
              {tab === "closed" && c.method && <p className="mt-2 text-sm text-fg2">Verified by: {c.method === "code" ? "One-time code" : ENROLLMENT_METHODS[c.method as keyof typeof ENROLLMENT_METHODS]}</p>}
            </article>
          ))
        }
      </Loaded>
      {act?.kind === "approve" && (
        <FormDialog
          title={`Approve ${act.c.fullName}?`}
          intro={act.c.codeVerified ? "They entered the one-time code issued to this student." : "Check that this account really belongs to the student. A matching roll number isn’t proof."}
          fields={act.c.codeVerified ? [] : [
            { name: "studentId", label: "Roster record", type: "select", required: true, initial: act.c.matches.filter((m) => !m.linked).length === 1 ? act.c.matches.find((m) => !m.linked)!.id : "", options: act.c.matches.filter((m) => !m.linked).map((m) => ({ value: m.id, label: `${m.fullName} · ${m.admissionNo}` })) },
            { name: "method", label: "How did you confirm their identity?", type: "select", required: true, options: options(ENROLLMENT_METHODS) },
          ]}
          submit="Approve"
          onSubmit={(v) => decide({ action: "approve", ...v }, "Enrollment approved")}
          onClose={() => setAct(null)}
        />
      )}
      {act && act.kind !== "approve" && (
        <FormDialog
          title={{ reject: "Reject this request?", request_info: "Ask for information", escalate: "Send to the registrar?", duplicate: "Mark as duplicate?", flag: "Flag as suspicious?" }[act.kind]}
          intro={act.kind === "escalate" || act.kind === "flag" ? "Only the registrar will be able to decide it." : undefined}
          fields={[{ name: "message", label: act.kind === "escalate" || act.kind === "flag" ? "Note for the registrar" : "Message (the student sees this)", type: "multiline", required: act.kind === "request_info" }]}
          submit={{ reject: "Reject", request_info: "Send", escalate: "Send", duplicate: "Close request", flag: "Flag" }[act.kind]}
          danger={act.kind === "reject" || act.kind === "flag"}
          onSubmit={(v) => decide({ action: act.kind, message: v.message }, "Done")}
          onClose={() => setAct(null)}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ guardians

export function GuardiansSection() {
  const i = useInstitution();
  const q = usePrivate<GuardianLink[]>(`${i.api}/guardians`);
  const { run, busy } = useAction();
  const [code, setCode] = useState<Code | null>(null);
  const [act, setAct] = useState<{ l: GuardianLink; kind: "approve" | "reject" | "revoke" } | null>(null);
  const base = (l: GuardianLink) => `${i.api}/guardians/${l.id}`;
  return (
    <Panel className="overflow-hidden">
      <Loaded q={q}>
        {(rows) =>
          !rows.length ? <Notice title="No guardian links yet">Invite a guardian from a student’s menu on the Students page, or approve a request from a student.</Notice> : rows.map((l) => (
            <Row key={l.id} className="first:border-t-0">
              <div className="min-w-0 flex-1 basis-[240px]">
                <p className="font-semibold">{l.guardianName} <span className="font-normal text-fg2">· {l.relationship} of {l.student.name}</span></p>
                <p className="text-sm text-fg2 break-anywhere">{[l.guardian && `@${l.guardian.handle}`, l.phone, l.email].filter(Boolean).join(" · ")}</p>
                {l.status === "PENDING_REVIEW" && <p className="text-sm text-fg2">{l.contactMethod === "email" ? "Email confirmed by sign-in." : "Contact not confirmed yet."}{l.student.adult && !l.studentConsented && " Waiting for the student’s agreement."}</p>}
                {l.files.map((f) => <a key={f.id} href={`/api/private-files/${f.id}`} className="block text-sm text-accent-text hover:underline">{f.name}</a>)}
              </div>
              <Status value={l.status} />
              {i.writable && (l.status === "REQUESTED" || l.status === "INVITED") && <Button size="sm" variant="neutral" disabled={busy} onClick={async () => setCode((await run(() => post<Code>(`${base(l)}/code`))) ?? null)}>{l.status === "REQUESTED" ? "Approve and create code" : "New code"}</Button>}
              {i.writable && l.status === "PENDING_REVIEW" && <Button size="sm" onClick={() => setAct({ l, kind: "approve" })}>Verify</Button>}
              {i.writable && ["REQUESTED", "INVITED", "PENDING_REVIEW"].includes(l.status) && <Button size="sm" variant="neutral" onClick={() => setAct({ l, kind: "reject" })}>Reject</Button>}
              {i.writable && l.status === "ACTIVE" && <Button size="sm" variant="danger-outline" onClick={() => setAct({ l, kind: "revoke" })}>End access</Button>}
            </Row>
          ))
        }
      </Loaded>
      {code && <CodeDialog {...code} who="the guardian" onClose={() => setCode(null)} />}
      {act?.kind === "approve" && (
        <FormDialog
          title={`Verify ${act.l.guardianName}`}
          intro={`They will see only ${act.l.student.name}, and only what you choose here.`}
          fields={[
            ...(act.l.contactMethod ? [] : [{ name: "contactConfirmed", label: "I contacted them using the phone or email on our official record, and they confirmed", type: "check" as const, required: true }]),
            { name: "relationshipMethod", label: "How did you validate the relationship?", type: "select", required: true, options: options(RELATIONSHIP_METHODS) },
            { name: "scopes", label: "What they can see", type: "checks", options: options(GUARDIAN_SCOPES), initial: Object.keys(GUARDIAN_SCOPES) },
          ]}
          submit="Approve access"
          onSubmit={(v) => run(() => post(`${base(act.l)}/decision`, { action: "approve", ...v }), "Guardian access approved")}
          onClose={() => setAct(null)}
        />
      )}
      {act?.kind === "reject" && <FormDialog title="Reject this guardian link?" fields={[{ name: "message", label: "Reason (kept on the record)", type: "multiline" }]} submit="Reject" danger onSubmit={(v) => run(() => post(`${base(act.l)}/decision`, { action: "reject", message: v.message }), "Rejected")} onClose={() => setAct(null)} />}
      {act?.kind === "revoke" && <FormDialog title={`End ${act.l.guardianName}’s access?`} intro={`They stop seeing ${act.l.student.name} immediately.`} fields={[]} submit="End access" danger onSubmit={() => run(() => del(base(act.l)), "Access ended")} onClose={() => setAct(null)} />}
    </Panel>
  );
}

// ------------------------------------------------------------------ activity log

export function AuditSection() {
  const i = useInstitution();
  type Log = Awaited<ReturnType<typeof auditLog>>;
  const q = useInfiniteQuery({ queryKey: ["private", `${i.api}/audit`], initialPageParam: "", queryFn: ({ pageParam, signal }) => get<Log>(`${i.api}/audit${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ""}`, signal), getNextPageParam: (l) => l.nextCursor, gcTime: 0, staleTime: 0 });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Panel className="overflow-hidden">
      {items.map((e) => <Row key={e.id} className="first:border-t-0"><span className="min-w-0 flex-1 basis-[240px] break-anywhere">{e.summary}<span className="block text-sm text-fg2">{e.by}</span></span><time className="text-sm text-fg2" dateTime={e.createdAt}>{fullTime(e.createdAt)}</time></Row>)}
      <LoadMore hasMore={!!q.hasNextPage} loading={q.isPending || q.isFetchingNextPage} onLoad={() => q.fetchNextPage()} error={q.isError ? errorMessage(q.error) : null} />
    </Panel>
  );
}
