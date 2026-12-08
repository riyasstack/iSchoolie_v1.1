/**
 * Institution ecosystem vocabulary shared by the API and the UI: permissions, role templates,
 * labels and validation. Deciding who may do what happens only on the server
 * (src/server/institutions/access.ts); the UI uses these to hide what wouldn't work.
 */
import { z } from "zod";
import { idSchema } from "./schemas";
import { normalizeText, safeHref } from "../shared/text";

// ------------------------------------------------------------------ permissions & roles
export const PERMISSIONS = [
  "institution.profile.update",
  "institution.members.read",
  "institution.members.invite",
  "institution.members.approve",
  "institution.members.revoke",
  "institution.roles.manage",
  "institution.structure.manage",
  "institution.classes.read",
  "institution.classes.create",
  "institution.classes.update",
  "institution.classes.assign_teacher",
  "institution.students.read",
  "institution.students.manage",
  "institution.students.verify_enrollment",
  "institution.guardians.review",
  "institution.announcements.publish",
  "institution.audit.read",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const p = <T extends string>(...names: T[]) => names.map((n) => `institution.${n}`) as Permission[];

/**
 * Institution-wide permissions per role. Teachers get none here: what they can do comes from
 * the classes they are assigned to. Roles for modules that don't exist yet carry no access.
 */
export const ROLE_TEMPLATES = {
  OWNER: { label: "Institution owner", permissions: [...PERMISSIONS] },
  PRINCIPAL: { label: "Principal / head of institution", permissions: PERMISSIONS.filter((x) => x !== "institution.roles.manage") },
  ACADEMIC_DIRECTOR: { label: "Academic director", permissions: p("members.read", "structure.manage", "classes.read", "classes.create", "classes.update", "classes.assign_teacher", "students.read", "announcements.publish") },
  DEPARTMENT_HEAD: { label: "Department head", permissions: p("members.read", "classes.read") },
  REGISTRAR: { label: "Registrar", permissions: p("members.read", "classes.read", "students.read", "students.manage", "students.verify_enrollment", "guardians.review") },
  ADMISSIONS_OFFICER: { label: "Admissions officer", permissions: p("classes.read", "students.read", "students.manage") },
  WELFARE_OFFICER: { label: "Student welfare officer", permissions: p("students.read", "guardians.review") },
  CLASS_TEACHER: { label: "Class teacher", permissions: [] as Permission[] },
  SUBJECT_TEACHER: { label: "Subject teacher", permissions: [] as Permission[] },
  EXAM_OFFICER: { label: "Examination officer", permissions: [] as Permission[] },
  ATTENDANCE_COORDINATOR: { label: "Attendance coordinator", permissions: [] as Permission[] },
  TIMETABLE_COORDINATOR: { label: "Timetable coordinator", permissions: [] as Permission[] },
  FINANCE_OFFICER: { label: "Finance officer", permissions: [] as Permission[] },
  ACCOUNTS_CLERK: { label: "Accounts clerk", permissions: [] as Permission[] },
  LIBRARIAN: { label: "Librarian", permissions: [] as Permission[] },
  TRANSPORT_COORDINATOR: { label: "Transport coordinator", permissions: [] as Permission[] },
  HOSTEL_ADMIN: { label: "Hostel administrator", permissions: [] as Permission[] },
  SUPPORT_STAFF: { label: "Support staff", permissions: [] as Permission[] },
} satisfies Record<string, { label: string; permissions: Permission[] }>;
export type RoleKey = keyof typeof ROLE_TEMPLATES;
export const ROLE_KEYS = Object.keys(ROLE_TEMPLATES) as RoleKey[];

export const permissionsOf = (roles: readonly string[]) =>
  new Set<Permission>(roles.flatMap((r): Permission[] => (r in ROLE_TEMPLATES ? ROLE_TEMPLATES[r as RoleKey].permissions : [])));
export const rolesWith = (perm: Permission) => ROLE_KEYS.filter((r) => (ROLE_TEMPLATES[r].permissions as Permission[]).includes(perm));

// ------------------------------------------------------------------ labels
export const INSTITUTION_TYPES = {
  SCHOOL: "School",
  COLLEGE: "College",
  UNIVERSITY: "University",
  COACHING: "Coaching institute",
  TRAINING: "Training organization",
  OTHER: "Educational organization",
} as const;
export type InstitutionTypeKey = keyof typeof INSTITUTION_TYPES;

export const BADGE_MEANING = "iSchoolie has verified this institution's identity and authorized representation.";

export const ENROLLMENT_METHODS = {
  in_person: "Checked in person with the student",
  registrar_record: "Confirmed against the registrar's identity records",
  official_contact: "Confirmed through the contact on the official record",
} as const;

export const RELATIONSHIP_METHODS = {
  admission_record: "Named as guardian on the admission record",
  legal_document: "Reviewed a legal or guardianship document",
  in_person: "Confirmed in person with the family",
} as const;

export const GUARDIAN_SCOPES = {
  CLASS: "Class and teachers",
  ANNOUNCEMENTS: "Announcements",
  RESOURCES: "Learning resources",
} as const;
export type GuardianScope = keyof typeof GUARDIAN_SCOPES;

export const EVIDENCE_KINDS = {
  registration: "Registration or recognition document",
  letter: "Official institutional letter",
  authorization: "Proof the representative is authorized",
  other: "Other evidence",
} as const;

export const CONSENT_VERSION = "2026-12";

// ------------------------------------------------------------------ validation
const line = (max: number, label: string, min = 0) =>
  z
    .string()
    .max(max * 4)
    .transform((s) => normalizeText(s).replace(/\s+/g, " ").trim())
    .refine((s) => s.length >= min, `${label} is required.`)
    .refine((s) => s.length <= max, `${label} must be ${max} characters or fewer.`);
const text = (max: number, label: string, min = 0) =>
  z
    .string()
    .max(max * 4)
    .transform((s) => normalizeText(s).trim())
    .refine((s) => s.length >= min, `${label} is required.`)
    .refine((s) => s.length <= max, `${label} must be ${max} characters or fewer.`);
const url = z
  .string()
  .max(300)
  .transform((s) => s.trim())
  .refine((s) => s === "" || !!safeHref(s), "Enter a full web address starting with https://.")
  .transform((s) => (s === "" ? "" : safeHref(s)!));
const email = z
  .string()
  .max(254)
  .transform((s) => s.trim().toLowerCase())
  .refine((s) => s === "" || /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s), "Enter a valid email address.");

/** E.164, or null. The country code is required: guessing one could reach a stranger. */
export function normalizePhone(raw: string): string | null {
  const s = raw.replace(/[\s().-]/g, "").replace(/^00/, "+");
  return /^\+[1-9]\d{7,14}$/.test(s) ? s : null;
}
const phone = z
  .string()
  .max(40)
  .refine((s) => s.trim() === "" || normalizePhone(s) !== null, "Enter the phone number with its country code, for example +44 20 7946 0958.")
  .transform((s) => (s.trim() === "" ? "" : normalizePhone(s)!));
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a date.").refine((s) => !Number.isNaN(Date.parse(s)), "Choose a valid date.");
const typeSchema = z.enum(Object.keys(INSTITUTION_TYPES) as [InstitutionTypeKey, ...InstitutionTypeKey[]]);
const roleSchema = z.enum(ROLE_KEYS as [RoleKey, ...RoleKey[]]);
const keyOf = <T extends object>(o: T) => z.enum(Object.keys(o) as [string, ...string[]]);

/** Draft: everything optional, so progress can be saved at any step. */
export const applicationDraftSchema = z
  .object({
    type: typeSchema,
    legalName: line(160, "Registered name"),
    name: line(120, "Display name"),
    website: url,
    officialEmail: email,
    officialPhone: phone,
    address: line(240, "Address"),
    city: line(80, "City"),
    state: line(80, "State or region"),
    country: line(80, "Country"),
    description: text(1000, "Description"),
    logoMediaId: idSchema.nullable(),
    repName: line(120, "Your name"),
    repPosition: line(120, "Your position"),
    repEmail: email,
    repPhone: phone,
    repAuthority: text(1000, "Your authority to represent the institution"),
  })
  .partial();

/** What must be filled in before an application can be reviewed. */
export const APPLICATION_REQUIRED = {
  legalName: "Registered name",
  name: "Display name",
  officialEmail: "Official email",
  officialPhone: "Official phone",
  address: "Address",
  city: "City",
  state: "State or region",
  country: "Country",
  description: "Description",
  repName: "Your name",
  repPosition: "Your position",
  repEmail: "Your work email",
  repAuthority: "Your authority to represent the institution",
} as const;

export const submitSchema = z.object({ acknowledged: z.literal(true, { message: "Confirm the statements to submit." }), notDuplicate: z.boolean().default(false) });
export const reviewNoteSchema = z.object({ note: text(2000, "A reason", 1) });
export const optionalNoteSchema = z.object({ note: text(2000, "Note").default("") });
export const approveApplicationSchema = z.object({ note: text(2000, "A reason", 1), replaceOwners: z.boolean().default(false) });

export const institutionProfileSchema = z
  .object({
    description: text(1000, "Description"),
    website: url,
    publicEmail: email,
    publicPhone: phone,
    programsOffered: z.array(line(80, "Program", 1)).max(40),
    logoMediaId: idSchema.nullable(),
    coverMediaId: idSchema.nullable(),
    acceptsStaffRequests: z.boolean(),
    acceptsEnrollmentClaims: z.boolean(),
  })
  .partial();

export const membershipRequestSchema = z.object({
  professionalName: line(120, "Professional name", 1),
  title: line(120, "Position", 1),
  subjects: z.array(line(60, "Subject", 1)).max(20).default([]),
  qualifications: text(1000, "Qualifications").default(""),
  experience: text(1000, "Experience").default(""),
  message: text(1000, "Message").default(""),
});
export const inviteMemberSchema = z.object({
  handle: z.string().min(1).max(31).transform((s) => s.trim().replace(/^@/, "")),
  title: line(120, "Position", 1),
  roles: z.array(roleSchema).max(10).default([]),
  expiresOn: date.nullable().default(null),
});
export const reviewMemberSchema = z.object({ approve: z.boolean(), roles: z.array(roleSchema).max(10).default([]), note: text(1000, "Note").default("") });
export const memberRolesSchema = z.object({ roles: z.array(roleSchema).max(10) });
export const memberStatusSchema = z.object({ action: z.enum(["suspend", "reinstate", "revoke"]), note: text(1000, "Note").default("") });

export const STRUCTURE_KINDS = ["years", "terms", "departments", "programs", "subjects"] as const;
export type StructureKind = (typeof STRUCTURE_KINDS)[number];
export const structureSchemas = {
  years: z.object({ name: line(60, "Name", 1), startsOn: date, endsOn: date, isCurrent: z.boolean().default(false) }),
  terms: z.object({ name: line(60, "Name", 1), yearId: idSchema, startsOn: date, endsOn: date }),
  departments: z.object({ name: line(100, "Name", 1) }),
  programs: z.object({ name: line(100, "Name", 1), departmentId: idSchema.nullable().default(null) }),
  subjects: z.object({ name: line(100, "Name", 1), code: line(20, "Code").default(""), departmentId: idSchema.nullable().default(null) }),
};

export const createClassSchema = z.object({ yearId: idSchema, grade: line(60, "Grade or program year", 1), section: line(30, "Section", 1), programId: idSchema.nullable().default(null) });
export const updateClassSchema = z.object({ grade: line(60, "Grade or program year", 1), section: line(30, "Section", 1), status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]) }).partial();
export const assignTeacherSchema = z
  .object({ membershipId: idSchema, kind: z.enum(["CLASS_TEACHER", "SUBJECT_TEACHER"]), subjectId: idSchema.nullable().default(null) })
  .refine((a) => (a.kind === "SUBJECT_TEACHER") === !!a.subjectId, "Choose a subject for subject teachers.");

export const studentSchema = z.object({
  admissionNo: line(40, "Admission number", 1),
  fullName: line(120, "Full name", 1),
  rollNumber: line(20, "Roll number").default(""),
  birthDate: date.nullable().default(null),
  classId: idSchema.nullable().default(null),
});
export const importStudentsSchema = z.object({ classId: idSchema, rows: z.array(studentSchema.omit({ classId: true })).min(1).max(500, "Import up to 500 students at a time.") });
export const moveStudentSchema = z.object({ classId: idSchema, rollNumber: line(20, "Roll number").default("") });

export const enrollmentClaimSchema = z.object({
  fullName: line(120, "Full name", 1),
  classId: idSchema.nullable().default(null),
  admissionNo: line(40, "Admission number").default(""),
  rollNumber: line(20, "Roll number").default(""),
  code: z.string().max(40).default(""),
  note: text(1000, "Note").default(""),
});
export const decideClaimSchema = z.object({
  action: z.enum(["approve", "reject", "request_info", "escalate", "duplicate", "flag"]),
  studentId: idSchema.nullable().default(null),
  method: keyOf(ENROLLMENT_METHODS).nullable().default(null),
  message: text(1000, "Message").default(""),
});

export const guardianDetailsSchema = z
  .object({ guardianName: line(120, "Guardian's name", 1), relationship: line(60, "Relationship", 1), phone: phone.default(""), email: email.default("") })
  .refine((g) => !!g.phone || !!g.email, "Add a phone number or email address for the guardian.");
export const acceptGuardianSchema = z.object({
  code: z.string().min(4).max(40),
  relationship: line(60, "Relationship", 1),
  consent: z.literal(true, { message: "Your consent is needed to link accounts." }),
});
export const decideGuardianSchema = z.object({
  action: z.enum(["approve", "reject"]),
  relationshipMethod: keyOf(RELATIONSHIP_METHODS).nullable().default(null),
  /** Staff called the number (or wrote to the address) on the official record and reached this guardian. */
  contactConfirmed: z.boolean().default(false),
  scopes: z.array(keyOf(GUARDIAN_SCOPES)).default([]),
  message: text(1000, "Message").default(""),
});

export const announcementSchema = z
  .object({ audience: z.enum(["PUBLIC", "STAFF", "MEMBERS", "CLASS"]), classId: idSchema.nullable().default(null), title: line(140, "Title", 1), body: text(4000, "Message", 1) })
  .refine((a) => (a.audience === "CLASS") === !!a.classId, "Choose a class for class announcements.");
export const resourceSchema = z.object({ title: line(140, "Title", 1), description: text(1000, "Description").default(""), url: url.default(""), subjectId: idSchema.nullable().default(null) });

/** One-time codes are typed by people: ignore case, spaces and dashes. */
export const normalizeCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** 18 or older on `now`. Unknown birth dates are treated as adult, so access is never assumed. */
export function isAdult(birthDate: Date | null, now = new Date()): boolean {
  if (!birthDate) return true;
  const eighteenth = new Date(birthDate);
  eighteenth.setUTCFullYear(eighteenth.getUTCFullYear() + 18);
  return eighteenth <= now;
}

/**
 * Whether the student's side allows a guardian link. Minors don't decide; adults must have agreed
 * as adults, so consent given before turning 18 doesn't carry over.
 */
export function studentAllowsGuardian(birthDate: Date | null, studentConsentAt: Date | null, now = new Date()): boolean {
  return !isAdult(birthDate, now) || (!!studentConsentAt && isAdult(birthDate, studentConsentAt));
}
