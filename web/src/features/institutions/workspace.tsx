"use client";
/**
 * The institution workspace: its own shell, with navigation built from what this person may do.
 * Hiding a link is only a convenience; the API checks every request (src/server/institutions).
 */
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import clsx from "clsx";
import { Dialog as R } from "radix-ui";
import { ArrowLeft, Bell, BookOpen, Building2, ChevronsUpDown, ClipboardCheck, GraduationCap, HeartHandshake, LayoutDashboard, Layers, Megaphone, Menu as MenuIcon, School, ScrollText, ShieldCheck, Users, X, type LucideIcon } from "lucide-react";
import { useSession } from "@/components/providers";
import { Avatar, Menu, MenuItem } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { RealtimeBridge } from "@/features/common/realtime";
import { del, patch, put } from "@/lib/api";
import { BADGE_MEANING, INSTITUTION_TYPES, ROLE_TEMPLATES, type Permission, type RoleKey } from "@/lib/institutions";
import type { overview } from "@/server/institutions/academics";
import type { myWorkspaces } from "@/server/institutions/me";
import { LogoPicker } from "./application";
import { ctaPlain, ctaPrimary } from "./directory";
import { FormDialog, InstitutionLogo, Loaded, Notice, Panel, Row, shortDate, Status, useAction, usePrivate, VerifiedMark, type Json } from "./kit";
import { AnnouncementsSection, ClassesSection, ClassView, StructureSection } from "./academics-ui";
import { AuditSection, EnrollmentSection, GuardiansSection, MembersSection, StudentsSection } from "./people-ui";
import { InstitutionContext, useInstitution, type Info } from "./workspace-context";

interface Section {
  key: string;
  label: string;
  icon: LucideIcon;
  show: (i: Info, can: (p: Permission) => boolean) => boolean;
  render: () => ReactNode;
}
const SECTIONS: Section[] = [
  { key: "", label: "Overview", icon: LayoutDashboard, show: () => true, render: () => <Overview /> },
  { key: "members", label: "Staff and memberships", icon: Users, show: (_, can) => can("institution.members.read"), render: () => <MembersSection /> },
  { key: "students", label: "Students", icon: GraduationCap, show: (_, can) => can("institution.students.read"), render: () => <StudentsSection /> },
  { key: "classes", label: "Classes and sections", icon: School, show: (i, can) => i.teaches > 0 || can("institution.classes.read"), render: () => <ClassesSection /> },
  { key: "structure", label: "Departments and subjects", icon: Layers, show: () => true, render: () => <StructureSection /> },
  { key: "announcements", label: "Announcements", icon: Megaphone, show: () => true, render: () => <AnnouncementsSection /> },
  { key: "enrollment", label: "Enrollment requests", icon: ClipboardCheck, show: (i, can) => i.classTeacherOf.length > 0 || can("institution.students.verify_enrollment"), render: () => <EnrollmentSection /> },
  { key: "guardians", label: "Guardian requests", icon: HeartHandshake, show: (_, can) => can("institution.guardians.review"), render: () => <GuardiansSection /> },
  { key: "profile", label: "Profile and settings", icon: Building2, show: (_, can) => can("institution.profile.update"), render: () => <ProfileSection /> },
  { key: "trust", label: "Verification and trust", icon: ShieldCheck, show: () => true, render: () => <TrustSection /> },
  { key: "activity", label: "Activity log", icon: ScrollText, show: (_, can) => can("institution.audit.read"), render: () => <AuditSection /> },
];

export function InstitutionWorkspace({ institutionId, section }: { institutionId: string; section: string[] }) {
  const q = usePrivate<Info>(`/workspace/institutions/${institutionId}`);
  if (!q.data)
    return (
      <main className="mx-auto max-w-[560px] px-4 py-16">
        <Loaded q={q}>{() => null}</Loaded>
        {q.isError && <div className="text-center"><Link href="/workspace" className={ctaPrimary}>My workspaces</Link></div>}
      </main>
    );
  return (
    <InstitutionContext.Provider value={q.data}>
      <Shell section={section} />
      <RealtimeBridge />
    </InstitutionContext.Provider>
  );
}

function Shell({ section }: { section: string[] }) {
  const i = useInstitution();
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const visible = SECTIONS.filter((s) => s.show(i, i.can));
  const current = visible.find((s) => s.key === (section[0] ?? ""));
  const classId = section[0] === "classes" ? section[1] : undefined;
  const valid = current && (section.length <= 1 || (classId && section.length === 2));
  const nav = (
    <nav aria-label="Institution" className="flex flex-col gap-0.5">
      {visible.map((s) => (
        <Link key={s.key} href={s.key ? `${i.href}/${s.key}` : i.href} onClick={() => setOpen(false)} aria-current={s === current ? "page" : undefined} className={clsx("flex min-h-[42px] items-center gap-3 rounded-xl px-3 text-sm", s === current ? "bg-hover-strong font-semibold text-fg" : "text-fg2 hover:bg-hover hover:text-fg")}>
          <s.icon size={19} strokeWidth={s === current ? 2.2 : 1.6} aria-hidden="true" />
          {s.label}
        </Link>
      ))}
    </nav>
  );
  return (
    <div className="min-h-dvh">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-[200] focus:rounded-lg focus:bg-accent focus:px-3 focus:py-2 focus:text-accent-on">Skip to content</a>
      <header role="banner" className="topbar-blur sticky top-0 z-40 border-b border-line">
        <div className="mx-auto flex h-[var(--h-topbar)] max-w-[1260px] items-center gap-2 px-4">
          <button type="button" aria-label="Open navigation" onClick={() => setOpen(true)} className="-ml-2 grid h-10 w-10 shrink-0 place-items-center rounded-xl hover:bg-hover-strong md:hidden"><MenuIcon size={21} /></button>
          <WorkspaceSwitcher />
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <Link href="/home" className="hidden min-h-[40px] items-center gap-2 rounded-xl px-3 text-sm font-semibold text-fg2 hover:bg-hover-strong hover:text-fg sm:flex"><ArrowLeft size={16} /> iSchoolie feed</Link>
            <NotificationsLink />
            <AccountLink />
          </div>
        </div>
      </header>
      {i.status === "SUSPENDED" && <p role="status" className="border-b border-line bg-like-soft px-4 py-2.5 text-center text-sm font-semibold">iSchoolie suspended this institution’s verification. The workspace is read-only.</p>}
      <div className="mx-auto flex max-w-[1260px] gap-6 px-4 py-5">
        <aside className="sticky top-[calc(var(--h-topbar)+20px)] hidden w-[236px] shrink-0 self-start md:block">{nav}</aside>
        <main id="main" key={pathname} className="min-w-0 flex-1 pb-16">
          {!valid ? <Notice title="Not available" action={<Link href={i.href} className={ctaPrimary}>Back to overview</Link>}>This page doesn’t exist, or your role doesn’t include it.</Notice> : classId ? <ClassView classId={classId} /> : (
            <>
              <h1 className="mb-4 text-[1.5rem] font-bold">{current.label}</h1>
              {current.render()}
            </>
          )}
        </main>
      </div>
      <R.Root open={open} onOpenChange={setOpen}>
        <R.Portal>
          <R.Overlay className="motion-fade fixed inset-0 z-50 bg-overlay" />
          <R.Content aria-describedby={undefined} className="drawer-left safe-top fixed inset-y-0 left-0 z-50 w-[290px] max-w-[86vw] overflow-y-auto rounded-r-3xl bg-bg p-3 outline-none">
            <div className="mb-2 flex items-center justify-between pl-3">
              <R.Title className="truncate font-bold">{i.name}</R.Title>
              <R.Close aria-label="Close" className="grid h-9 w-9 shrink-0 place-items-center rounded-xl hover:bg-hover-strong"><X size={20} /></R.Close>
            </div>
            {nav}
            <Link href="/home" className="mt-2 flex min-h-[42px] items-center gap-3 border-t border-line px-3 pt-2 text-sm text-fg2"><ArrowLeft size={19} /> iSchoolie feed</Link>
          </R.Content>
        </R.Portal>
      </R.Root>
    </div>
  );
}

function WorkspaceSwitcher() {
  const i = useInstitution();
  const q = usePrivate<Json<Awaited<ReturnType<typeof myWorkspaces>>>>("/me/workspaces");
  const others = q.data?.staff.filter((m) => m.status === "ACTIVE" && m.institution.id !== i.id) ?? [];
  return (
    <Menu
      align="start"
      label="Switch workspace"
      trigger={
        <button type="button" aria-label={`${i.name}. Switch workspace`} className="flex min-w-0 items-center gap-2.5 rounded-xl py-1 pl-1 pr-2 text-left hover:bg-hover-strong">
          <InstitutionLogo url={i.logoUrl} size={38} />
          <span className="min-w-0"><span className="flex items-center gap-1 font-bold"><span className="truncate">{i.name}</span>{i.status === "VERIFIED" && <VerifiedMark size={16} />}</span><span className="block truncate text-xs text-fg2">{i.roles.map((r) => ROLE_TEMPLATES[r as RoleKey]?.label).filter(Boolean).join(", ") || "Staff"}</span></span>
          <ChevronsUpDown size={15} className="shrink-0 text-fg2" aria-hidden="true" />
        </button>
      }
    >
      {others.map((m) => <MenuItem key={m.id} icon={<Building2 />} href={`/workspace/institution/${m.institution.id}`}>{m.institution.name}</MenuItem>)}
      <MenuItem icon={<LayoutDashboard />} href="/workspace">All my workspaces</MenuItem>
      <MenuItem icon={<BookOpen />} href={`/institutions/${i.slug}`}>Public page</MenuItem>
    </Menu>
  );
}

function NotificationsLink() {
  const n = useSession().badges.notifications;
  return <Link href="/notifications" aria-label={n ? `Alerts, ${n} unread` : "Alerts"} className="relative grid h-10 w-10 place-items-center rounded-xl text-fg2 hover:bg-hover-strong hover:text-fg"><Bell size={20} />{n > 0 && <span className="absolute right-2 top-2 h-2 w-2 rounded-full bg-danger" />}</Link>;
}
function AccountLink() {
  const s = useSession();
  return <Link href={`/${s.actor.handle}`} aria-label="Your profile" className="rounded-full p-1"><Avatar user={s.actor} size={32} /></Link>;
}

// ------------------------------------------------------------------ overview

function Overview() {
  const i = useInstitution();
  const q = usePrivate<Awaited<ReturnType<typeof overview>>>(`${i.api}/overview`);
  return (
    <Loaded q={q}>
      {(d) => {
        const todo = ([["claims", "enrollment requests to verify", "enrollment"], ["staffRequests", "staff requests to review", "members"], ["guardians", "guardian requests to review", "guardians"]] as const).filter(([k]) => d[k]);
        const stats = ([["students", "Students", "students"], ["linkedStudents", "With a linked account", "students"], ["staff", "Staff", "members"], ["classes", "Active classes", "classes"]] as const).filter(([k]) => d[k] !== null);
        const setup = i.can("institution.structure.manage") && !i.years.length;
        return (
          <div className="flex flex-col gap-4">
            {setup && <Panel title="Set up your institution" description="Start with an academic year. Then add subjects, create classes, invite teachers and add students." action={<Link href={`${i.href}/structure`} className={ctaPrimary}>Add an academic year</Link>} className="pb-2" />}
            <Panel title="Needs attention">
              {todo.length ? todo.map(([k, label, to]) => <Link key={k} href={`${i.href}/${to}`} className="flex items-center gap-3 border-t border-line px-5 py-3.5 hover:bg-hover"><b className="min-w-[2ch] text-heading">{d[k]}</b> {label}</Link>) : <p className="px-5 pb-5 text-fg2">Nothing is waiting for you.</p>}
            </Panel>
            {stats.length > 0 && <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">{stats.map(([k, label, to]) => <Link key={k} href={`${i.href}/${to}`} className="flex flex-col-reverse rounded-2xl border border-line bg-bg p-4 shadow-card hover:border-line-strong"><dt className="text-sm text-fg2">{label}</dt><dd className="text-[1.6rem] font-bold tabular-nums">{d[k]}</dd></Link>)}</dl>}
            {i.teaches > 0 && <Panel title="Your classes" action={<Link href={`${i.href}/classes`} className={ctaPlain}>Open classes</Link>} description={`You teach ${i.teaches} class${i.teaches === 1 ? "" : "es"}.`} className="pb-2" />}
          </div>
        );
      }}
    </Loaded>
  );
}

// ------------------------------------------------------------------ profile & trust

function ProfileSection() {
  const i = useInstitution();
  const { run, busy } = useAction();
  const [edit, setEdit] = useState(false);
  const p = i.profile;
  const save = (data: object, done = "Saved") => run(() => patch(`${i.api}/profile`, data), done);
  const rows: [string, string][] = [["Description", p.description], ["Website", p.website], ["Public email", p.publicEmail], ["Public phone", p.publicPhone], ["Programs", p.programsOffered.join(", ")], ["Staff requests", p.acceptsStaffRequests ? "Anyone can ask to join" : "Invitation only"], ["Student requests", p.acceptsEnrollmentClaims ? "Open" : "Closed"]];
  return (
    <div className="flex flex-col gap-4">
      <Panel title="Images">
        <div className="flex flex-wrap gap-6 px-5 pb-5">
          <LogoPicker url={i.logoUrl} onPick={(m) => save({ logoMediaId: m })} />
          <LogoPicker url={i.coverUrl} label="cover" onPick={(m) => save({ coverMediaId: m })} />
        </div>
      </Panel>
      <Panel title="Public profile" description="Shown on your public page and in the directory." action={<Button size="sm" variant="neutral" disabled={!i.writable} onClick={() => setEdit(true)}>Edit</Button>}>
        {rows.map(([k, v]) => <Row key={k}><span className="w-[140px] text-sm text-fg2">{k}</span><span className="min-w-0 flex-1 whitespace-pre-line break-anywhere">{v || <span className="text-fg2">Not set</span>}</span></Row>)}
      </Panel>
      <Panel title="Official account" description="Its public posts appear on your institution’s page and carry the verified badge.">
        <Row>
          <span className="min-w-0 flex-1">{i.official ? <>@{i.official.handle} {i.official.mine && "(you)"}</> : "No official account yet. Sign in with the institution’s own iSchoolie account, invited as staff, and link it here."}</span>
          {i.official?.mine ? null : <Button size="sm" variant="neutral" disabled={busy || !i.writable} onClick={() => run(() => put(`${i.api}/official-account`), "This account now represents the institution")}>Use the account I’m signed in with</Button>}
          {i.official && <Button size="sm" variant="danger-outline" disabled={busy || !i.writable} onClick={() => run(() => del(`${i.api}/official-account`), "Official account removed")}>Remove</Button>}
        </Row>
      </Panel>
      {edit && (
        <FormDialog
          title="Edit public profile"
          fields={[
            { name: "description", label: "Description", type: "multiline", initial: p.description },
            { name: "website", label: "Website", type: "url", initial: p.website },
            { name: "publicEmail", label: "Public email", type: "email", initial: p.publicEmail },
            { name: "publicPhone", label: "Public phone", type: "tel", initial: p.publicPhone, hint: "Include the country code." },
            { name: "programsOffered", label: "Programs", initial: p.programsOffered.join(", "), hint: "Separate with commas." },
            { name: "acceptsStaffRequests", label: "Let people ask to join as staff", type: "check", initial: p.acceptsStaffRequests },
            { name: "acceptsEnrollmentClaims", label: "Let students ask to verify their enrollment", type: "check", initial: p.acceptsEnrollmentClaims },
          ]}
          onSubmit={(v) => save({ ...v, programsOffered: v.programsOffered.split(",").map((s: string) => s.trim()).filter(Boolean) })}
          onClose={() => setEdit(false)}
        />
      )}
    </div>
  );
}

function TrustSection() {
  const i = useInstitution();
  return (
    <Panel title={<span className="flex items-center gap-2">{i.name} <Status value={i.status} /></span>} description={BADGE_MEANING}>
      <Row><span className="w-[140px] text-sm text-fg2">Registered name</span>{i.legalName}</Row>
      <Row><span className="w-[140px] text-sm text-fg2">Type</span>{INSTITUTION_TYPES[i.type]}</Row>
      <Row><span className="w-[140px] text-sm text-fg2">Verified</span>{shortDate(i.verifiedAt)}</Row>
      <Row className="text-sm text-fg2">Verified staff membership shows that someone belongs to this institution. It doesn’t certify a professional qualification. Student enrollment and guardian links are never shown publicly.</Row>
    </Panel>
  );
}
