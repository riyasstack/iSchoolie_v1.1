"use client";
/** Public institution discovery: directory, profile pages and the explanatory pages. */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ExternalLink, GraduationCap, Mail, MapPin, Phone, Search } from "lucide-react";
import { PageHeader } from "@/components/layout/app-shell";
import { useIsGuest, useRequireAccount } from "@/components/providers";
import { Button } from "@/components/ui/button";
import { LoadMore } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { errorMessage, get, patch, post } from "@/lib/api";
import { BADGE_MEANING, INSTITUTION_TYPES } from "@/lib/institutions";
import { displayUrl } from "@/shared/text";
import { Timeline } from "../timeline/timeline";
import type { listInstitutions, publicInstitution } from "@/server/institutions/directory";
import type { enrollmentOptions } from "@/server/institutions/students";
import { FormDialog, InstitutionLogo, Loaded, Notice, options, SelectField, shortDate, Status, useAction, VerifiedMark, type Json } from "./kit";

type Page = Json<Awaited<ReturnType<typeof listInstitutions>>>;
type Card = Page["items"][number];
type Profile = Json<Awaited<ReturnType<typeof publicInstitution>>>;

const cta = "inline-flex min-h-[40px] items-center justify-center rounded-xl px-4 font-semibold";
export const ctaPrimary = `${cta} bg-accent text-accent-on hover:bg-accent-hover`;
export const ctaPlain = `${cta} border border-line-strong hover:bg-hover-strong`;

// ------------------------------------------------------------------ directory

const EMPTY = { q: "", type: "", city: "", state: "", program: "" };

export function DirectoryView() {
  const [draft, setDraft] = useState(EMPTY);
  const [f, setF] = useState(EMPTY);
  const q = useInfiniteQuery({
    queryKey: ["institutions", f],
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => get<Page>(`/institutions?${new URLSearchParams(Object.entries({ ...f, cursor: pageParam }).filter(([, v]) => v))}`, signal),
    getNextPageParam: (l) => l.nextCursor,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const filtered = Object.values(f).some(Boolean);
  const input = (k: keyof typeof EMPTY, label: string) => (
    <input aria-label={label} placeholder={label} value={draft[k]} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} maxLength={120} className="h-[42px] min-w-0 rounded-xl border border-line bg-input px-3.5 outline-none placeholder:text-fg2 focus:border-accent-text" />
  );
  return (
    <div>
      <PageHeader title="Institutions" right={<Link href="/institutions/register" className={`${ctaPrimary} !min-h-[34px] !px-3 text-sm`}>Register yours</Link>} />
      <div className="px-4 py-7 sm:px-8">
        <h2 className="text-[1.65rem] font-bold leading-tight">Discover Educational Institutions</h2>
        <p className="mt-1.5 text-fg2">Connect with trusted schools, colleges and educational organizations.</p>
        <form
          role="search"
          aria-label="Institutions"
          className="mt-5 grid grid-cols-2 gap-2 sm:grid-cols-[2fr_1fr_1fr_1fr_auto] [&>:first-child]:col-span-2 sm:[&>:first-child]:col-span-1"
          onSubmit={(e) => {
            e.preventDefault();
            setF(draft);
          }}
        >
          {input("q", "Institution name")}
          {input("city", "City")}
          {input("state", "State or region")}
          {input("program", "Program")}
          <Button type="submit" className="!min-h-[42px]"><Search size={17} /> Search</Button>
        </form>
        <div className="no-scrollbar mt-3 flex gap-2 overflow-x-auto" role="group" aria-label="Type">
          {[{ value: "", label: "All" }, ...options(INSTITUTION_TYPES)].map((t) => (
            <button key={t.value} type="button" aria-pressed={f.type === t.value} onClick={() => { const next = { ...draft, type: t.value }; setDraft(next); setF(next); }} className={`press min-h-[34px] shrink-0 rounded-xl border px-3 text-sm font-semibold ${f.type === t.value ? "border-fg bg-fg text-bg" : "border-line-strong text-fg2 hover:text-fg"}`}>
              {t.label}
            </button>
          ))}
        </div>
      </div>
      {q.isPending && <div className="grid gap-3 px-4 pb-6 sm:grid-cols-2 sm:px-8">{[0, 1, 2, 3].map((i) => <div key={i} className="skeleton h-[150px] rounded-2xl" />)}</div>}
      {q.data && items.length === 0 && (
        <Notice title={filtered ? "No institutions match" : "No verified institutions yet"} action={filtered ? <Button variant="neutral" onClick={() => { setDraft(EMPTY); setF(EMPTY); }}>Clear filters</Button> : <Link href="/institutions/register" className={ctaPrimary}>Register your institution</Link>}>
          {filtered ? "Try a shorter name or fewer filters." : "Institutions appear here once iSchoolie has verified them."}
        </Notice>
      )}
      <ul className="grid gap-3 px-4 pb-6 sm:grid-cols-2 sm:px-8">{items.map((i) => <li key={i.id}><InstitutionCard i={i} /></li>)}</ul>
      <LoadMore hasMore={!!q.hasNextPage} loading={q.isFetchingNextPage} onLoad={() => q.fetchNextPage()} error={q.isError ? errorMessage(q.error) : null} />
    </div>
  );
}

function InstitutionCard({ i }: { i: Card }) {
  return (
    <article className="relative flex h-full flex-col rounded-2xl border border-line bg-bg p-4 shadow-card transition-colors hover:border-line-strong">
      <div className="flex items-start gap-3">
        <InstitutionLogo url={i.logoUrl} />
        <div className="min-w-0">
          <h3 className="flex items-center gap-1 font-bold">
            <Link href={`/institutions/${i.slug}`} className="truncate after:absolute after:inset-0 after:rounded-2xl">{i.name}</Link>
            {i.verified && <VerifiedMark size={17} />}
          </h3>
          <p className="text-sm text-fg2">{INSTITUTION_TYPES[i.type]} · {i.city}, {i.state}</p>
        </div>
      </div>
      {i.description && <p className="mt-3 line-clamp-2 text-sm text-fg2">{i.description}</p>}
      {i.website && <a href={i.website} target="_blank" rel="noopener noreferrer nofollow" className="relative z-[1] mt-auto w-fit pt-3 text-sm text-accent-text hover:underline">{displayUrl(i.website)}</a>}
    </article>
  );
}

// ------------------------------------------------------------------ profile

export function InstitutionView({ slug }: { slug: string }) {
  const q = useQuery({ queryKey: ["institution", slug], queryFn: ({ signal }) => get<Profile>(`/institutions/${slug}`, signal) });
  return (
    <div>
      <PageHeader title={q.data?.name ?? "Institution"} back="/institutions" />
      <Loaded q={q}>{(i) => <ProfileBody i={i} refresh={() => q.refetch()} />}</Loaded>
    </div>
  );
}

function ProfileBody({ i, refresh }: { i: Profile; refresh: () => void }) {
  const [dialog, setDialog] = useState<"staff" | "student" | null>(null);
  const requireAccount = useRequireAccount();
  const v = i.viewer;
  const pendingStaff = v.membership === "REQUESTED" || v.membership === "INVITED";
  const isStaff = v.membership === "ACTIVE";
  return (
    <div>
      {i.coverUrl && <img src={i.coverUrl} alt="" className="h-[130px] w-full object-cover sm:h-[200px]" />}
      <div className="border-b border-line px-4 pb-6 sm:px-8">
        <div className={i.coverUrl ? "-mt-9 w-fit rounded-2xl bg-bg p-1" : "pt-6"}><InstitutionLogo url={i.logoUrl} size={76} /></div>
        <div className="mt-3 flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-[1.5rem] font-bold leading-tight break-anywhere">{i.name}</h2>
            <div className="mt-1"><VerifiedMark text /></div>
            <p className="mt-1 flex items-center gap-1.5 text-fg2"><MapPin size={15} aria-hidden="true" /> {INSTITUTION_TYPES[i.type]} · {i.city}, {i.state}, {i.country}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isStaff || pendingStaff || v.student || v.claim ? (
              <>
                {pendingStaff && <Status value={v.membership!} />}
                {v.claim && <Status value={v.claim} />}
                <Link href="/workspace" className={ctaPrimary}>Open my workspaces</Link>
              </>
            ) : null}
            {!v.student && !v.claim && i.acceptsEnrollmentClaims && !isStaff && <Button variant="neutral" onClick={() => requireAccount("verify your enrollment") && setDialog("student")}>I’m a student here</Button>}
            {!isStaff && !pendingStaff && v.membership !== "SUSPENDED" && i.acceptsStaffRequests && !v.student && <Button onClick={() => requireAccount("join this institution") && setDialog("staff")}>Request to join as staff</Button>}
          </div>
        </div>
        {i.description && <p className="mt-4 max-w-[65ch] whitespace-pre-line">{i.description}</p>}
        <ul className="mt-4 flex flex-wrap gap-x-5 gap-y-1.5 text-sm">
          {i.website && <li><a href={i.website} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1.5 text-accent-text hover:underline"><ExternalLink size={15} /> {displayUrl(i.website)}</a></li>}
          {i.email && <li><a href={`mailto:${i.email}`} className="inline-flex items-center gap-1.5 text-accent-text hover:underline"><Mail size={15} /> {i.email}</a></li>}
          {i.phone && <li className="inline-flex items-center gap-1.5"><Phone size={15} /> {i.phone}</li>}
        </ul>
        {i.programs.length > 0 && <ul aria-label="Programs" className="mt-4 flex flex-wrap gap-2">{i.programs.map((p) => <li key={p} className="inline-flex items-center gap-1.5 rounded-full bg-hover-strong px-3 py-1 text-sm"><GraduationCap size={14} aria-hidden="true" /> {p}</li>)}</ul>}
      </div>
      {i.announcements.length > 0 && (
        <section aria-label="Announcements" className="border-b border-line px-4 py-5 sm:px-8">
          <h3 className="text-heading font-bold">Announcements</h3>
          {i.announcements.map((a) => (
            <article key={a.id} className="mt-3">
              <h4 className="font-semibold">{a.title}</h4>
              <p className="text-sm text-fg2">{shortDate(a.createdAt)}</p>
              <p className="mt-1 max-w-[65ch] whitespace-pre-line break-anywhere">{a.body}</p>
            </article>
          ))}
        </section>
      )}
      {i.officialHandle ? (
        <section aria-label="Official posts">
          <h3 className="px-4 pt-5 text-heading font-bold sm:px-8">Posts from <Link href={`/${i.officialHandle}`} className="text-accent-text hover:underline">@{i.officialHandle}</Link></h3>
          <Timeline queryKey={["timeline", "profile", i.officialHandle.toLowerCase(), "posts"]} path={`/users/${i.officialHandle}/timeline?tab=posts`} empty="No posts yet" />
        </section>
      ) : (
        i.announcements.length === 0 && <Notice title="Nothing published yet">Announcements and official posts will appear here.</Notice>
      )}
      <p className="px-4 py-5 text-xs text-fg2 sm:px-8">{BADGE_MEANING} It isn’t government accreditation. Verified {shortDate(i.verifiedAt)}. <Link href={`/institutions/register?claim=${i.slug}`} className="underline">Request ownership of this page</Link></p>
      {dialog === "staff" && <StaffRequest i={i} onClose={() => setDialog(null)} onDone={refresh} />}
      {dialog === "student" && <EnrollmentRequest i={i} onClose={() => setDialog(null)} onDone={refresh} />}
    </div>
  );
}

function StaffRequest({ i, onClose, onDone }: { i: Profile; onClose: () => void; onDone: () => void }) {
  const { run } = useAction();
  return (
    <FormDialog
      title={`Join ${i.name}`}
      intro="An administrator reviews every request. You get access only after they approve it."
      submit="Send request"
      fields={[
        { name: "professionalName", label: "Professional name", required: true },
        { name: "title", label: "Position", placeholder: "e.g. Mathematics teacher", required: true },
        { name: "subjects", label: "Subjects you teach", hint: "Separate with commas." },
        { name: "qualifications", label: "Qualifications", type: "multiline" },
        { name: "experience", label: "Experience", type: "multiline" },
        { name: "message", label: "Message to the institution", type: "multiline" },
      ]}
      onSubmit={async (v) => {
        const r = await run(() => post(`/institutions/${i.slug}/membership-requests`, { ...v, subjects: v.subjects.split(",").map((s: string) => s.trim()).filter(Boolean) }), "Request sent");
        if (r) onDone();
        return r;
      }}
      onClose={onClose}
    />
  );
}

function EnrollmentRequest({ i, onClose, onDone }: { i: Profile; onClose: () => void; onDone: () => void }) {
  const { run } = useAction();
  const opts = useQuery({ queryKey: ["enrollment-options", i.slug], queryFn: () => get<Json<Awaited<ReturnType<typeof enrollmentOptions>>>>(`/institutions/${i.slug}/enrollment-options`) });
  if (!opts.data) return null;
  return (
    <FormDialog
      title={`Verify your enrollment at ${i.name}`}
      intro="Your institution checks this against its own records. A roll number alone isn’t enough, so enter your one-time code if you were given one."
      submit="Send request"
      fields={[
        { name: "fullName", label: "Full name, as on school records", required: true },
        { name: "code", label: "One-time code from your institution", placeholder: "XXXX-XXXX-XXXX" },
        { name: "classId", label: "Class", type: "select", options: opts.data.classes.map((c) => ({ value: c.id, label: c.label })), when: (v) => !v.code.trim() },
        { name: "admissionNo", label: "Admission number (optional)", when: (v) => !v.code.trim() },
        { name: "rollNumber", label: "Roll number (optional)", when: (v) => !v.code.trim() },
        { name: "note", label: "Anything that helps confirm it’s you (optional)", type: "multiline", when: (v) => !v.code.trim() },
      ]}
      onSubmit={async (v) => {
        const r = await run(() => post(`/institutions/${i.slug}/enrollment-claims`, { ...v, classId: v.code.trim() ? null : v.classId || null }), "Request sent");
        if (r) onDone();
        return r;
      }}
      onClose={onClose}
    />
  );
}

// ------------------------------------------------------------------ informational pages

function Article({ title, intro, children, back = "/institutions" }: { title: string; intro: string; children: ReactNode; back?: string }) {
  return (
    <div>
      <PageHeader title={title} back={back} />
      <div className="px-4 py-8 sm:px-8">
        <p className="max-w-[60ch] text-[1.25rem] font-semibold leading-snug">{intro}</p>
        {children}
      </div>
    </div>
  );
}
const Point = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="border-t border-line py-4">
    <h3 className="font-bold">{title}</h3>
    <p className="mt-1 max-w-[65ch] text-fg2">{children}</p>
  </div>
);

const FOR = {
  institutions: { title: "For institutions", intro: "Coaching institutes, training organizations and every other place people learn: give your community one official home.", extra: ["Programs people can find", "List the programs you offer. People can filter the directory by program, city and region."] },
  schools: { title: "For schools", intro: "An official presence for your school, with classes, teachers, students and guardians connected safely.", extra: ["Guardians see their own child only", "Each guardian link is verified on its own and shows just the categories you approve."] },
  colleges: { title: "For colleges and universities", intro: "Departments, programs and faculty in one verified place, connected to the wider education network.", extra: ["Faculty keep one account", "Visiting staff can belong to several institutions. Each grants its own access, and each can end it."] },
} as const;

export function ForView({ kind }: { kind: keyof typeof FOR }) {
  const t = FOR[kind];
  return (
    <Article title={t.title} intro={t.intro}>
      <div className="my-6 flex flex-wrap gap-2">
        <Link href="/institutions/register" className={ctaPrimary}>Register your institution</Link>
        <Link href="/institutions/verification" className={ctaPlain}>How verification works</Link>
      </div>
      <Point title="A verified public page">Your profile, programs, announcements and official posts, marked with iSchoolie’s verification badge.</Point>
      <Point title={t.extra[0]}>{t.extra[1]}</Point>
      <Point title="Staff with the right access">Invite staff or review their requests. Class teachers manage their own classes; registrars verify enrollment.</Point>
      <Point title="Private stays private">Rosters, contact details and class records never appear on the social network.</Point>
    </Article>
  );
}

export function VerificationInfo() {
  return (
    <Article title="Institution verification" intro="The badge means iSchoolie has checked who the institution is and that the person running its page is authorized to.">
      <div className="mt-6" />
      <Point title="What you’ll need">Your institution’s registered details, an official email and phone, and at least one document: registration evidence, an official letter, or proof you’re authorized to represent it.</Point>
      <Point title="What happens next">A reviewer at iSchoolie checks your application and may ask for more information. You can follow its status and reply at any time.</Point>
      <Point title="If it isn’t approved">You’ll see the reason. You can correct the application and submit it again.</Point>
      <Point title="What the badge doesn’t mean">It isn’t government accreditation, a quality rating or an endorsement. If verification is suspended or ends, the badge disappears everywhere at once.</Point>
      <Point title="Identity documents">We don’t ask for Aadhaar or any other national identity number, and you should cover such numbers on documents you upload.</Point>
      <div id="support" className="border-t border-line pt-5">
        <h3 className="font-bold">Support</h3>
        <p className="mt-1 max-w-[65ch] text-fg2">Already registered? Open your application to see messages from the reviewer. If someone else runs your institution’s page, open that page and choose “Request ownership”.</p>
        <div className="mt-4 flex flex-wrap gap-2"><Link href="/workspace" className={ctaPrimary}>My applications</Link><Link href="/help" className={ctaPlain}>Help Center</Link></div>
      </div>
    </Article>
  );
}

// ------------------------------------------------------------------ registration start

export function RegisterView({ claim }: { claim?: string }) {
  const router = useRouter();
  const toast = useToast();
  const guest = useIsGuest();
  const requireAccount = useRequireAccount();
  const [busy, setBusy] = useState(false);
  const [type, setType] = useState("SCHOOL");
  const start = async () => {
    if (!requireAccount("register an institution")) return;
    setBusy(true);
    try {
      const { id } = await post<{ id: string }>("/institution-applications", claim ? { institutionSlug: claim } : {});
      if (!claim) await patch(`/institution-applications/${id}`, { type });
      router.push(`/institutions/applications/${id}`);
    } catch (e) {
      toast({ text: errorMessage(e), tone: "error" });
      setBusy(false);
    }
  };
  return (
    <Article title={claim ? "Request ownership" : "Register your institution"} intro={claim ? "Ask iSchoolie to review who should run this institution’s page. Nothing changes until a reviewer decides." : "Apply for an official, verified page and workspace. You can save your progress and come back."} back={claim ? `/institutions/${claim}` : "/institutions"}>
      {!claim && <div className="-mx-4 mt-5 max-w-[420px]"><SelectField label="What kind of institution is it?" value={type} onChange={setType} options={options(INSTITUTION_TYPES)} /></div>}
      <div className="mt-5 flex flex-wrap gap-2">
        <Button onClick={start} disabled={busy} className="!min-h-[42px]">{busy ? "Starting…" : guest ? "Sign up to start" : "Start application"}</Button>
        <Link href="/institutions/verification" className={ctaPlain}>What you’ll need</Link>
      </div>
    </Article>
  );
}
